// Lógica do bot: comandos, fila de trabalho, figurinhas comuns e com som.
import { mkdirSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateMessageIDV2, isJidBroadcast, isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidDecode } from '@whiskeysockets/baileys';
import { config } from './config.js';
import { injectExif, isAnimatedWebp } from './exif.js';
import { sessionLogger } from './logger.js';
import {
  assertUsableFile, describeAudio, frameMode, MediaFileError, probe, SilentAudioError, stickerToPng, toAnimatedWebp, toStaticWebp, toStickerAudio
} from './media.js';
import { PackStore, parsePackArgs } from './packs.js';
import { download, getMedia, getQuoted, getText, senderId, unwrap, UserError } from './messages.js';
import { prepareSoundSticker } from './soundsticker.js';

const EXIF_MARGIN = 2 * 1024;
const MODE_NAMES = { fit: 'inteiro (com bordas)', crop: 'corte centralizado', stretch: 'quadrado: só redimensiona' };
const CACHE_LIMIT = 300;

export const NO_MEDIA_TEXT = 'Mande ou marque uma imagem/vídeo com o comando.';

const COMMANDS = {
  menu: ['menu', 'ajuda', 'help', 'comandos'],
  fig: ['fig', 'f', 's', 'sticker', 'figurinha'],
  figq: ['figq', 'fq', 'sq'],
  figsom: ['figsom', 'fs', 'sa', 'som', 'figurinhasom'],
  figsomq: ['figsomq', 'fsq', 'saq'],
  toimg: ['toimg', 'img', 'imagem', 'toimage'],
  pack: ['pack', 'pacote'],
  audio: ['audio', 'tirarsom', 'extrairsom'],
  cancel: ['cancelar', 'cancela', 'parar'],
  ping: ['ping']
};
const commandOf = (word) => Object.keys(COMMANDS).find((name) => COMMANDS[name].includes(word));

/**
 * Lê as opções do comando.
 * Padrão: mostra o vídeo/foto inteiro, com bordas transparentes se não for quadrado.
 * "corta" (ou cortar/crop/quadrado): corte centralizado preenchendo o quadrado 512x512.
 * "inteiro": o padrão, aceito para quem já se acostumou.
 * Vídeo quadrado ou quase quadrado: nunca é cortado, só redimensionado (decidido em frameMode).
 * "12" ou "1:05": segundo de início.
 */
export function parseOptions(args) {
  const options = { mode: 'fit', start: 0 };
  for (const token of args) {
    const t = token.toLowerCase();
    if (['inteiro', 'inteira', 'todo', 'toda', 'bordas', 'borda', 'fit', 'completo'].includes(t)) options.mode = 'fit';
    else if (['crop', 'cortar', 'corta', 'quadrado', 'cheio'].includes(t)) options.mode = 'crop';
    else if (/^\d{1,2}:\d{2}$/.test(t)) {
      const [m, s] = t.split(':').map(Number);
      options.start = m * 60 + s;
    } else if (/^\d+(\.\d+)?s?$/.test(t)) options.start = Number.parseFloat(t);
  }
  return options;
}

export function menuText() {
  const p = config.prefix;
  return [
    '*Bot de Figurinhas*',
    '',
    'Mande a mídia com o comando na legenda *ou* responda (marque) uma mídia com o comando.',
    '',
    `*${p}fig*: foto, GIF ou vídeo vira figurinha inteira, sem cortar (sobras transparentes).`,
    `*${p}figq*: figurinha quadrada, cortada no centro.`,
    `*${p}figsom*: vídeo com som vira figurinha *com som* (toca quando tocam nela), sem cortar.`,
    `*${p}figsomq*: figurinha com som, cortada em quadrado.`,
    `   • Numa foto/figurinha, o bot pede um áudio depois (ou o contrário: áudio primeiro, imagem depois).`,
    `   • *${p}figsom 12* começa no segundo 12 · *${p}figsom 1:05* começa em 1min05.`,
    `*${p}toimg*: responda uma figurinha para receber ela como imagem.`,
    `*${p}pack Nome | Autor*: muda o pacote e o autor das suas próximas figurinhas (*${p}pack* mostra o atual, *${p}pack padrão* volta ao original).`,
    `*${p}audio*: responda uma figurinha com som para receber só o áudio.`,
    `*${p}cancelar*: cancela um pedido que está esperando foto ou áudio.`,
    '',
    '*Dica:* vídeo quadrado (1:1) não ganha borda nem é cortado; vídeo curto fica com qualidade máxima.',
    `Animada: até ${config.stickerMaxSeconds}s. Com som: até ${config.soundMaxSeconds}s.`
  ].join('\n');
}

/** Espera aleatória entre min e max (ms). */
export function randomDelay(min, max) {
  const lo = Math.max(0, Math.min(min, max));
  const hi = Math.max(min, max);
  return lo + Math.random() * (hi - lo);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class StickerBot {
  /**
   * Um bot por sessão (número). Tudo que é da sessão fica separado: pacotes, temporários, fila e disjuntor.
   * O ffmpeg é que é compartilhado: no máximo 1 conversão por vez no processo inteiro (limiter.js).
   */
  constructor({
    name = 'bot',
    packFile = path.join(config.sessionsDir, name, 'packs.json'),
    tmpDir = path.join(config.sessionsDir, name, 'tmp'),
    maxJobsPerMinute = config.maxJobsPerMinute,
    replyDelay = [config.replyDelayMinMs, config.replyDelayMaxMs],
    logger = sessionLogger(name)
  } = {}) {
    this.name = name;
    this.tmpDir = tmpDir;
    this.sock = null;
    this.queue = [];
    this.working = false;
    this.busyUsers = new Set();
    this.lastJob = new Map();
    this.pending = new Map();
    this.sentIds = new Set();
    this.sentCache = new Map(); // id -> mensagem, para o WhatsApp pedir reenvio
    this.jobTimes = []; // horários dos últimos pedidos aceitos (disjuntor)
    this.lastBreakerLog = 0;
    this.maxJobsPerMinute = maxJobsPerMinute;
    this.replyDelay = replyDelay;
    this.log = logger.log;
    this.logError = logger.logError;
    this.detail = logger.detail;
    // Pacote e autor (!pack). Sem !pack, vale PACK_NAME / PACK_AUTHOR do .env.
    this.packs = new PackStore({ file: packFile, defaults: { packName: config.packName, packAuthor: config.packAuthor } });
  }

  attach(sock) {
    this.sock = sock;
  }

  /** Números/LIDs (só a parte do usuário) da conta conectada. */
  ownUsers() {
    const user = this.sock?.user;
    return [user?.id, user?.lid].map((jid) => (jid ? jidDecode(jid)?.user : null)).filter(Boolean);
  }

  /** É o chat "Você" (conversa consigo mesmo)? */
  isSelfChat(jid) {
    const user = jidDecode(jid)?.user;
    return Boolean(user) && !isJidGroup(jid) && this.ownUsers().includes(user);
  }

  /** Usado pelo Baileys (getMessage) quando alguém pede reenvio de uma mensagem nossa. */
  getSentMessage(id) {
    return this.sentCache.get(id);
  }

  remember(id, message) {
    if (!id) return;
    this.sentIds.add(id);
    if (message) this.sentCache.set(id, message);
    while (this.sentCache.size > CACHE_LIMIT) this.sentCache.delete(this.sentCache.keys().next().value);
    while (this.sentIds.size > CACHE_LIMIT * 2) this.sentIds.delete(this.sentIds.values().next().value);
  }

  /**
   * PRIVACIDADE: só o dono da sessão, no chat "Você" dele. Nada de outras pessoas, grupos ou outras conversas
   * (nem os comandos do próprio dono digitados no chat de um amigo).
   */
  canUse(msg) {
    return Boolean(msg.key?.fromMe) && this.isSelfChat(msg.key.remoteJid);
  }

  /** Anti-ban: espera de 1 a 3s (REPLY_DELAY_MIN_MS / MAX) antes de cada mensagem que sai. */
  pause() {
    const [min, max] = this.replyDelay;
    if (!max) return Promise.resolve();
    return sleep(randomDelay(min, max));
  }

  // ---------- envio ----------

  /**
   * Toda mensagem do bot ganha o ID ANTES de sair e já entra na lista "enviado por mim". Assim, quando o WhatsApp
   * devolve a própria mensagem (no chat "Você" isso acontece), o bot reconhece e ignora: nada de loop.
   */
  newMessageId() {
    const id = generateMessageIDV2(this.sock?.user?.id);
    this.remember(id);
    return id;
  }

  async send(jid, content, options = {}) {
    await this.pause();
    const messageId = this.newMessageId();
    const sent = await this.sock.sendMessage(jid, content, { ...options, messageId });
    this.remember(sent?.key?.id || messageId, sent?.message);
    return sent;
  }

  async reply(msg, text) {
    try {
      await this.send(msg.key.remoteJid, { text }, { quoted: msg });
    } catch (err) {
      this.logError('não consegui responder', err);
    }
  }

  async react(msg, emoji) {
    try {
      await this.pause();
      await this.sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }, { messageId: this.newMessageId() });
    } catch {
      /* reação é só enfeite */
    }
  }

  // ---------- entrada ----------

  async handle(msg) {
    const jid = msg.key?.remoteJid;
    if (!msg.message || !jid) return;
    // PRIVACIDADE, antes de qualquer outra coisa: mensagem que não é do dono no chat "Você" é descartada aqui,
    // sem ler o texto, sem baixar mídia e sem log. Vale também para o !figsom esperando áudio.
    if (!this.canUse(msg)) return;
    if (isJidBroadcast(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) return;
    // Trava 1 contra loop: qualquer mensagem que o próprio bot mandou (figurinha, áudio, texto, reação) é ignorada.
    if (this.sentIds.has(msg.key.id)) return;
    if (unwrap(msg.message)?.protocolMessage || unwrap(msg.message)?.reactionMessage) return;

    const text = getText(msg.message);
    const pendingKey = `${jid}|${senderId(msg)}`;

    if (text.startsWith(config.prefix)) {
      const body = text.slice(config.prefix.length).trim();
      const [word = '', ...args] = body.split(/\s+/);
      const command = commandOf(word.toLowerCase());
      if (!command) return;
      this.log(`${config.prefix}${command}`);
      const rawArgs = body.slice(word.length).trim(); // texto inteiro depois do comando (para o !pack)
      await this.runCommand(command, msg, args, pendingKey, rawArgs);
      return;
    }

    // Sem comando: talvez seja o áudio/foto que um !figsom está esperando.
    const pending = this.pending.get(pendingKey);
    if (pending) await this.fulfillPending(msg, pending, pendingKey);
  }

  async runCommand(command, msg, args, pendingKey, rawArgs = args.join(' ')) {
    const own = getMedia(msg.message);
    const quoted = getQuoted(msg.message);
    const media = own || (quoted ? getMedia(quoted) : null);
    const options = parseOptions(args);
    if (command === 'figq' || command === 'figsomq') options.mode = 'crop';

    switch (command) {
      case 'menu':
        return this.reply(msg, menuText());
      case 'ping':
        return this.reply(msg, `pong! Fila: ${this.queue.length} pedido(s).`);
      case 'cancel': {
        const had = this.clearPending(pendingKey);
        return this.reply(msg, had ? 'Pedido cancelado.' : 'Você não tem nenhum pedido esperando.');
      }
      case 'fig':
      case 'figq':
        if (!media || media.kind === 'audio') return this.reply(msg, NO_MEDIA_TEXT);
        return this.enqueue(msg, () => this.makeSticker(msg, media, options), command);
      case 'toimg':
        if (!media) return this.reply(msg, `Marque uma figurinha com *${config.prefix}toimg*.`);
        if (media.kind !== 'sticker' && media.kind !== 'soundSticker') {
          return this.reply(msg, `Isso não é uma figurinha. Marque uma figurinha com *${config.prefix}toimg*.`);
        }
        return this.enqueue(msg, () => this.makeImage(msg, media), command);
      case 'pack':
        return this.setPack(msg, rawArgs);
      case 'audio':
        if (media?.kind !== 'soundSticker' || !media.audioNode) {
          return this.reply(msg, `Responda uma *figurinha com som* com *${config.prefix}audio*.`);
        }
        return this.enqueue(msg, () => this.extractAudio(msg, media), command);
      case 'figsom':
      case 'figsomq':
        return this.startSoundSticker(msg, media, options, pendingKey, command);
      default:
        return undefined;
    }
  }

  async startSoundSticker(msg, media, options, pendingKey, command = 'figsom') {
    const p = config.prefix;
    if (!media) return this.reply(msg, NO_MEDIA_TEXT);
    if (media.kind === 'soundSticker') {
      return this.reply(msg, `Essa já é uma figurinha com som. Use *${p}audio* para pegar o áudio dela, ou responda com *${p}figsom* um áudio para trocar o som.`);
    }
    if (media.kind === 'audio') {
      this.setPending(pendingKey, { need: 'visual', audio: media, options, command });
      return this.reply(msg, `Áudio recebido! Agora mande (ou responda) a *foto, vídeo ou figurinha* que vai tocar esse som. Você tem ${config.pendingTimeoutSeconds}s. (${p}cancelar para desistir)`);
    }
    if (media.kind === 'video') {
      // GIF do WhatsApp não tem som: pede o áudio.
      if (!media.gif) return this.enqueue(msg, () => this.makeSoundSticker(msg, media, null, options), command);
    }
    this.setPending(pendingKey, { need: 'audio', visual: media, options, command });
    const what = media.kind === 'video' ? 'Esse GIF não tem som' : 'Imagem recebida';
    return this.reply(msg, `${what}! Agora mande (ou responda) o *áudio* (mensagem de voz ou arquivo de áudio). Você tem ${config.pendingTimeoutSeconds}s. (${p}cancelar para desistir)`);
  }

  setPack(msg, rawArgs) {
    const p = config.prefix;
    const user = senderId(msg);
    const parsed = parsePackArgs(rawArgs);
    if (!parsed) {
      const { packName, packAuthor } = this.packs.get(user);
      return this.reply(msg, `Pacote atual: *${packName}* · Autor: *${packAuthor || '(vazio)'}*\nPara mudar: *${p}pack Nome | Autor*`);
    }
    if (parsed.reset) {
      const { packName, packAuthor } = this.packs.reset(user);
      return this.reply(msg, `Voltei ao padrão: pacote *${packName}* · autor *${packAuthor}*.`);
    }
    if (!parsed.name) return this.reply(msg, `Escreva o nome do pacote. Ex.: *${p}pack Meu pacote | Eu*`);
    const { packName, packAuthor } = this.packs.set(user, parsed);
    return this.reply(msg, `Pronto! Suas próximas figurinhas: pacote *${packName}* · autor *${packAuthor || '(vazio)'}*.`);
  }

  setPending(key, data) {
    this.clearPending(key);
    const timer = setTimeout(() => this.pending.delete(key), config.pendingTimeoutSeconds * 1000);
    timer.unref?.();
    this.pending.set(key, { ...data, timer });
  }

  clearPending(key) {
    const old = this.pending.get(key);
    if (old) clearTimeout(old.timer);
    return this.pending.delete(key);
  }

  async fulfillPending(msg, pending, key) {
    const own = getMedia(msg.message);
    const quoted = getQuoted(msg.message);
    const media = own || (quoted ? getMedia(quoted) : null);
    if (!media) return;

    if (pending.need === 'audio') {
      const audio = media.kind === 'audio' ? media : media.kind === 'video' && !media.gif ? media : null;
      if (!audio) return; // ignora outras coisas enquanto espera o áudio
      this.clearPending(key);
      return this.enqueue(msg, () => this.makeSoundSticker(msg, pending.visual, audio, pending.options), pending.command);
    }
    if (pending.need === 'visual') {
      if (!['image', 'video', 'sticker', 'soundSticker'].includes(media.kind)) return;
      this.clearPending(key);
      return this.enqueue(msg, () => this.makeSoundSticker(msg, media, pending.audio, pending.options), pending.command);
    }
    return undefined;
  }

  // ---------- fila ----------

  async enqueue(msg, task, label = 'pedido') {
    const user = senderId(msg);
    if (this.busyUsers.has(user)) return this.reply(msg, 'Calma! Ainda estou fazendo seu pedido anterior.');
    const wait = config.cooldownSeconds * 1000 - (Date.now() - (this.lastJob.get(user) || 0));
    if (wait > 0 && !msg.key.fromMe) return this.reply(msg, `Espere ${Math.ceil(wait / 1000)}s para o próximo pedido.`);
    if (this.queue.length >= config.maxQueue) return this.reply(msg, 'Estou com muitos pedidos agora. Tente daqui a pouco.');

    // Trava 3 (disjuntor): se algo der errado e virar loop, ou se for muita coisa de uma vez, para por 1 minuto.
    const now = Date.now();
    this.jobTimes = this.jobTimes.filter((t) => now - t < 60_000);
    if (this.jobTimes.length >= this.maxJobsPerMinute) {
      if (now - this.lastBreakerLog > 10_000) {
        this.lastBreakerLog = now;
        this.log(`disjuntor: ${this.jobTimes.length} pedidos no último minuto, ignorando novos por enquanto`);
        // Só no seu chat "Você" (sem risco de ban): uma reação 🛑 para você saber por que não saiu.
        if (msg.key.fromMe && this.isSelfChat(msg.key.remoteJid)) await this.react(msg, '🛑');
      }
      return undefined;
    }
    this.jobTimes.push(now);

    this.busyUsers.add(user);
    this.queue.push({ msg, task, user, label });
    await this.react(msg, '⏳');
    this.pump();
    return undefined;
  }

  async pump() {
    if (this.working) return;
    const job = this.queue.shift();
    if (!job) return;
    this.working = true;
    const started = Date.now();
    try {
      await job.task();
      await this.react(job.msg, '✅');
      this.log(`${config.prefix}${job.label} · pronto em ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (err) {
      await this.react(job.msg, '❌');
      const friendly = err instanceof UserError ? err.message : 'Deu erro ao fazer a figurinha. Tente outro arquivo (o detalhe ficou em logs/bot.log).';
      const took = ((Date.now() - started) / 1000).toFixed(1);
      if (err instanceof UserError) this.log(`${config.prefix}${job.label} · recusado em ${took}s: ${err.message}`);
      else this.logError(`${config.prefix}${job.label} · erro em ${took}s`, err);
      await this.reply(job.msg, friendly);
    } finally {
      this.busyUsers.delete(job.user);
      this.lastJob.set(job.user, Date.now());
      this.working = false;
      this.pump();
    }
  }

  /** Pasta só deste pedido. Recria tmp/ se alguém apagou com o bot rodando (era a causa do ENOENT). */
  workDir(msg) {
    const dir = path.join(this.tmpDir, `${Date.now()}-${String(msg.key.id).replace(/[^\w-]/g, '').slice(0, 40)}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  checkSize(media) {
    if (media.bytes && media.bytes > config.maxDownloadBytes) {
      throw new UserError(`Arquivo grande demais (máximo ${Math.round(config.maxDownloadBytes / 1024 / 1024)} MB).`);
    }
  }

  async fetch(media, dir, name) {
    this.checkSize(media);
    const buffer = await download(media.node, media.downloadType, config.maxDownloadBytes);
    if (!buffer?.length) throw new UserError('Não consegui baixar a mídia. Ela pode ter expirado: mande de novo.');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    await writeFile(file, buffer);
    // Confere se o arquivo foi mesmo salvo e não está vazio antes de chamar o ffmpeg.
    try {
      await assertUsableFile(file);
    } catch (err) {
      if (err instanceof MediaFileError) {
        this.logError('mídia baixada mas o arquivo não ficou salvo', err);
        throw new UserError('Não consegui salvar a mídia para converter. Tente de novo.');
      }
      throw err;
    }
    return { buffer, file };
  }

  // ---------- figurinha comum ----------

  async makeSticker(msg, media, { mode, start }) {
    const dir = this.workDir(msg);
    try {
      const input = await this.fetch(media, dir, 'entrada');
      let webp;
      let animated = false;

      this.detail(`${mode === 'crop' ? 'figq' : 'fig'}: ${media.kind}, ${(input.buffer.length / 1024).toFixed(0)} KB`);
      if (media.kind === 'sticker' || media.kind === 'soundSticker') {
        webp = input.buffer; // figurinha já é quadrada: só troca o nome do pacote
        animated = isAnimatedWebp(webp);
      } else {
        const info = await probe(input.file);
        if (!info.hasVideo) throw new UserError('Não reconheci a imagem/vídeo desse arquivo.');
        mode = frameMode(mode, info.width, info.height);
        this.detail(`${info.width}x${info.height} ${info.duration.toFixed(1)}s, enquadramento: ${MODE_NAMES[mode]}`);
        animated = media.kind === 'video' || (media.kind !== 'image' && isAnimatedWebp(input.buffer));
        if (animated) {
          const seconds = Math.min(config.stickerMaxSeconds, Math.max(0.5, (info.duration || config.stickerMaxSeconds) - start));
          const out = await toAnimatedWebp(input.file, path.join(dir, 'fig.webp'), {
            mode, start, seconds, minSeconds: Math.min(1, seconds), maxBytes: config.stickerMaxBytes - EXIF_MARGIN,
            log: (line) => this.detail(line)
          });
          webp = out.buffer;
        } else {
          webp = (await toStaticWebp(input.file, path.join(dir, 'fig.webp'), { mode, maxBytes: config.stickerMaxBytes - EXIF_MARGIN, log: (line) => this.detail(line) })).buffer;
        }
      }

      const sticker = injectExif(webp, this.packs.exif(senderId(msg)));
      await this.send(msg.key.remoteJid, { sticker, isAnimated: animated }, { quoted: msg });
    } finally {
      // Só depois de enviar (ou de dar erro) a pasta do pedido é apagada.
      await rm(dir, { recursive: true, force: true });
    }
  }

  // ---------- figurinha -> imagem ----------

  async makeImage(msg, media) {
    const dir = this.workDir(msg);
    try {
      const input = await this.fetch(media, dir, 'figurinha.webp');
      const animated = isAnimatedWebp(input.buffer);
      const png = await stickerToPng(input.file, path.join(dir, 'imagem.png'));
      this.detail(`toimg: ${animated ? 'animada (primeiro quadro)' : 'estática'}, ${(png.length / 1024).toFixed(0)} KB`);
      await this.send(
        msg.key.remoteJid,
        { image: png, mimetype: 'image/png', ...(animated ? { caption: 'Figurinha animada: mandei o primeiro quadro.' } : {}) },
        { quoted: msg }
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  // ---------- figurinha com som ----------

  /**
   * visual: vídeo/foto/figurinha. audio: mídia de áudio separada (ou null = usa o som do próprio vídeo).
   */
  async makeSoundSticker(msg, visual, audio, { mode, start }) {
    const dir = this.workDir(msg);
    try {
      const vis = await this.fetch(visual, dir, 'visual');
      const isSticker = visual.kind === 'sticker' || visual.kind === 'soundSticker';
      const visInfo = await probe(vis.file);
      if (!visInfo.hasVideo) throw new UserError('Não reconheci a imagem/vídeo desse arquivo.');
      mode = frameMode(mode, visInfo.width, visInfo.height);
      this.detail(`${mode === 'crop' ? 'figsomq' : 'figsom'}: ${visual.kind} ${visInfo.width}x${visInfo.height} ${visInfo.duration.toFixed(1)}s ${(vis.buffer.length / 1024).toFixed(0)} KB, ${describeAudio(visInfo)}, enquadramento: ${isSticker ? 'figurinha (sem mudar)' : MODE_NAMES[mode]}, início ${start}s${audio ? `, áudio separado (${audio.kind})` : ''}`);

      // De onde vem o som e de onde começa cada parte.
      let soundFile = vis.file;
      let soundStart = start;
      let videoStart = start;
      let soundDuration = visInfo.duration || 0;
      if (audio) {
        const snd = await this.fetch(audio, dir, 'som');
        const sndInfo = await probe(snd.file);
        if (!sndInfo.hasAudio) throw new UserError('Esse áudio não tem som que eu consiga usar.');
        this.detail(`áudio separado: ${sndInfo.duration.toFixed(1)}s, ${describeAudio(sndInfo)}`);
        soundFile = snd.file;
        soundDuration = sndInfo.duration;
        // Com áudio separado, o "começa em" vale para o vídeo se houver vídeo; senão, para o áudio.
        if (visual.kind === 'video') soundStart = 0;
        else videoStart = 0;
      } else if (!visInfo.hasAudio) {
        throw new UserError(`Esse vídeo não tem som. Responda uma foto/vídeo com *${config.prefix}figsom* e depois mande um áudio.`);
      }

      const available = Math.max(0, soundDuration - soundStart);
      if (soundDuration && available < 0.5) throw new UserError('O início escolhido passa do fim do áudio/vídeo.');
      let seconds = Math.min(config.soundMaxSeconds, available || config.soundMaxSeconds);
      if (visual.kind === 'video' && visInfo.duration) {
        seconds = Math.min(seconds, Math.max(0.5, visInfo.duration - videoStart));
      }

      const oggPath = path.join(dir, 'som.ogg');
      const audioLog = (line) => this.detail(line);
      const makeAudio = async (secs) => {
        try {
          return await toStickerAudio(soundFile, oggPath, { start: soundStart, seconds: secs, log: audioLog });
        } catch (err) {
          if (err instanceof SilentAudioError) {
            throw new UserError('O som desse trecho está mudo. Escolha outro trecho (ex.: *' + config.prefix + 'figsom 5*) ou mande um áudio.');
          }
          throw err;
        }
      };
      let ogg = await makeAudio(seconds);
      const budget = config.soundMaxTotalBytes - ogg.buffer.length - EXIF_MARGIN;

      let webp;
      let animated;
      const isAnimatedSource = visual.kind === 'video' || ((visual.kind === 'sticker' || visual.kind === 'soundSticker') && isAnimatedWebp(vis.buffer));

      if (isSticker && vis.buffer.length <= budget) {
        webp = vis.buffer; // figurinha já é quadrada: usa como está
        animated = isAnimatedWebp(webp);
      } else if (isAnimatedSource) {
        const out = await toAnimatedWebp(vis.file, path.join(dir, 'fig.webp'), {
          mode, start: videoStart, seconds, minSeconds: Math.min(2, seconds), maxBytes: budget,
          log: (line) => this.detail(line)
        });
        webp = out.buffer;
        animated = true;
        // Se precisou encurtar o vídeo para caber, corta o som junto para ficarem iguais.
        if (!audio && out.seconds < seconds - 0.2) {
          ogg = await makeAudio(out.seconds);
        }
      } else {
        webp = (await toStaticWebp(vis.file, path.join(dir, 'fig.webp'), { mode, maxBytes: budget, log: (line) => this.detail(line) })).buffer;
        animated = false;
      }

      const sticker = injectExif(webp, this.packs.exif(senderId(msg)));
      this.detail(`figurinha ${(sticker.length / 1024).toFixed(0)} KB + áudio ${(ogg.buffer.length / 1024).toFixed(0)} KB (${ogg.seconds}s)`);
      await this.sendSoundSticker(msg, { webp: sticker, animated, ogg: ogg.buffer, seconds: ogg.seconds });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async sendSoundSticker(msg, parts) {
    const jid = msg.key.remoteJid;
    try {
      const message = await prepareSoundSticker(this.sock, parts);
      const messageId = this.newMessageId();
      this.remember(messageId, message);
      await this.pause();
      await this.sock.relayMessage(jid, message, { messageId });
      this.detail('figurinha com som enviada');
    } catch (err) {
      // Plano B: figurinha + mensagem de voz, que funciona em qualquer versão do WhatsApp.
      this.logError('falhou a figurinha com som nativa, mandando figurinha + áudio', err);
      await this.send(jid, { sticker: parts.webp, isAnimated: parts.animated }, { quoted: msg });
      await this.send(jid, { audio: parts.ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: parts.seconds });
    }
  }

  async extractAudio(msg, media) {
    this.checkSize(media);
    const ogg = await download(media.audioNode, 'audio', config.maxDownloadBytes);
    await this.send(
      msg.key.remoteJid,
      { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: Number(media.audioNode.seconds) || undefined },
      { quoted: msg }
    );
  }
}
