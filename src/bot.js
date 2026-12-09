// Lógica do bot: comandos, fila de trabalho, figurinhas comuns e com som.
import { mkdirSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { generateMessageIDV2, isJidBroadcast, isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidDecode, jidNormalizedUser } from '@whiskeysockets/baileys';
import { config } from './config.js';
import { injectExif, isAnimatedWebp } from './exif.js';
import { sessionLogger } from './logger.js';
import {
  assertUsableFile, describeAudio, frameMode, MediaFileError, probe, SilentAudioError, stickerToPng, toAnimatedWebp, toStaticWebp, toStickerAudio
} from './media.js';
import { PackStore, parsePackArgs } from './packs.js';
import { MAX_STICKER_BYTES, PackError, PackLibrary } from './stickerpacks.js';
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
  nome: ['nome', 'autor'],
  pack: ['pack', 'pacote', 'pacotes'],
  salvar: ['salvar'],
  audio: ['audio', 'tirarsom', 'extrairsom'],
  cancel: ['cancelar', 'cancela', 'parar'],
  ping: ['ping']
};
/** Comandos que só existem com PACK_EDITOR=1 (nos outros celulares são ignorados como desconhecidos). */
const EDITOR_COMMANDS = new Set(['salvar']);
const commandOf = (word, editor = false) => Object.keys(COMMANDS).find((name) => COMMANDS[name].includes(word) && (editor || !EDITOR_COMMANDS.has(name)));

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

/** Uma linha do menu em colunas: "!fig ....... img/vid sem corte" (o bloco é monoespaçado no WhatsApp). */
const MENU_COLUMN = 12;
export function menuLine(command, description, column = MENU_COLUMN) {
  return `${command} ${'.'.repeat(Math.max(1, column - command.length - 1))} ${description}`;
}

/** Menu do WhatsApp: sem emoji, seções em maiúsculas, colunas alinhadas (dentro de ``` para ficar monoespaçado). */
export function menuText({ editor = config.packEditor } = {}) {
  const p = config.prefix;
  const L = (cmd, desc) => menuLine(`${p}${cmd}`, desc);
  const lines = [
    'FIGURINHAS',
    L('fig', 'img/vid sem corte'),
    L('figq', 'quadrada (corte)'),
    L('figsom', 'com som'),
    L('figsomq', 'com som (corte)'),
    L('fig 12', 'começa no seg 12'),
    'PACOTES',
    L('pack', 'lista pacotes'),
    L('pack nome', 'envia pacote'),
    ...(editor ? [L('salvar', 'fig -> pacote')] : []),
    'UTIL',
    L('toimg', 'fig -> imagem'),
    L('audio', 'fig som -> áudio'),
    L('nome', 'nome/autor'),
    L('cancelar', 'cancela pedido'),
    L('ping', 'status')
  ];
  return [
    `\`\`\`${lines.join('\n')}\`\`\``,
    `Mande a mídia com o comando na legenda ou responda uma mídia. Animada: até ${config.stickerMaxSeconds}s. Com som: até ${config.soundMaxSeconds}s.`,
    `Nome/autor: *${p}nome Pacote | Autor* (*${p}nome padrão* volta ao original).`
  ].join('\n');
}

/** Lista do !pack, no mesmo estilo do menu. */
export function packListText(pacotes) {
  const p = config.prefix;
  const names = pacotes.map((x) => (x.nome.length > 22 ? `${x.nome.slice(0, 21)}…` : x.nome));
  const column = Math.max(MENU_COLUMN, ...names.map((n) => n.length + 2));
  const lines = [
    'PACOTES',
    ...pacotes.map((x, i) => menuLine(names[i], `${x.quantidade} fig${x.quantidade === 1 ? '' : 's'}`, column)),
    menuLine(`${p}pack nome`, 'envia pacote', column)
  ];
  return `\`\`\`${lines.join('\n')}\`\`\``;
}

/** Abaixo disto (fração da duração enviada) o bot avisa no chat que a figurinha ficou curta. */
export const SHORT_RESULT_RATIO = 0.7;
const secs = (n) => `${(Math.round(n * 10) / 10).toString().replace('.', ',')}s`;

/**
 * Aviso quando a figurinha ficou com menos de 70% do que foi enviado (ou null).
 * sent = duração enviada (a partir do início escolhido); final = duração da figurinha; cap = máximo permitido.
 */
export function durationNotice(sent, final, cap) {
  if (!sent || !final || final >= sent * SHORT_RESULT_RATIO) return null;
  const shortened = final < Math.min(sent, cap) - 0.05;
  if (shortened) {
    return `A figurinha ficou com ${secs(final)} de ${secs(sent)} enviados: o vídeo é detalhado demais para caber no limite de peso do WhatsApp, mesmo com qualidade menor. Para ficar mais longa, mande o vídeo já cortado (quadrado e mais curto) ou escolha um trecho com menos movimento.`;
  }
  return `A figurinha ficou com ${secs(final)} de ${secs(sent)} enviados: o máximo é ${secs(cap)}. Para pegar outro trecho, use o comando com o segundo de início (ex.: *${config.prefix}fig 12*).`;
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
    logger = sessionLogger(name),
    packEditor = config.packEditor,
    packLibrary = null,
    packDelay = [config.packDelayMinMs, config.packDelayMaxMs],
    packCooldownMs = config.packCooldownSeconds * 1000,
    packMax = config.packMaxStickers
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
    // Nome do pacote e autor das figurinhas que o bot faz (!nome). Sem !nome, vale PACK_NAME / PACK_AUTHOR do .env.
    this.packs = new PackStore({ file: packFile, defaults: { packName: config.packName, packAuthor: config.packAuthor } });
    // Pacotes prontos (!pack) e o !salvar do editor.
    this.packEditor = packEditor;
    this.library = packLibrary || new PackLibrary({
      baseUrl: config.packsUrl, cacheDir: config.packsCacheDir, localDir: config.packsDir, editor: packEditor,
      ttlMs: config.packsCacheMs, onWarn: (line) => this.log(line)
    });
    this.packDelay = packDelay;
    this.packCooldownMs = packCooldownMs;
    this.packMax = packMax;
    this.packSending = new Map(); // pessoa -> nome do pacote que está sendo enviado
    this.packCooldown = new Map(); // "pessoa|pacote" -> horário do pedido
    this.packTask = null; // envio em andamento (os testes esperam por ele)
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

  async send(jid, content, options = {}, { pause = true } = {}) {
    if (pause) await this.pause();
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
      const command = commandOf(word.toLowerCase(), this.packEditor);
      if (!command) return;
      this.log(`${config.prefix}${command}`);
      const rawArgs = body.slice(word.length).trim(); // texto inteiro depois do comando (!nome, !pack, !salvar)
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
      case 'nome':
        return this.setName(msg, rawArgs);
      case 'pack':
        return this.packCommand(msg, rawArgs);
      case 'salvar':
        return this.saveSticker(msg, media, rawArgs);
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

  setName(msg, rawArgs) {
    const p = config.prefix;
    const user = senderId(msg);
    const parsed = parsePackArgs(rawArgs);
    if (!parsed) {
      const { packName, packAuthor } = this.packs.get(user);
      return this.reply(msg, `Pacote atual: *${packName}* · Autor: *${packAuthor || '(vazio)'}*\nPara mudar: *${p}nome Pacote | Autor*`);
    }
    if (parsed.reset) {
      const { packName, packAuthor } = this.packs.reset(user);
      return this.reply(msg, `Voltei ao padrão: pacote *${packName}* · autor *${packAuthor}*.`);
    }
    if (!parsed.name) return this.reply(msg, `Escreva o nome do pacote. Ex.: *${p}nome Meu pacote | Eu*`);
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

    if (await this.breakerBlocks(msg)) return undefined;

    this.busyUsers.add(user);
    this.queue.push({ msg, task, user, label });
    await this.react(msg, '⏳');
    this.pump();
    return undefined;
  }

  /**
   * Trava 3 (disjuntor): se algo der errado e virar loop, ou se for muita coisa de uma vez, para por 1 minuto.
   * Devolve true se o pedido deve ser ignorado; senão conta o pedido.
   */
  async breakerBlocks(msg) {
    const now = Date.now();
    this.jobTimes = this.jobTimes.filter((t) => now - t < 60_000);
    if (this.jobTimes.length >= this.maxJobsPerMinute) {
      if (now - this.lastBreakerLog > 10_000) {
        this.lastBreakerLog = now;
        this.log(`disjuntor: ${this.jobTimes.length} pedidos no último minuto, ignorando novos por enquanto`);
        // Só no seu chat "Você" (sem risco de ban): uma reação 🛑 para você saber por que não saiu.
        if (msg.key.fromMe && this.isSelfChat(msg.key.remoteJid)) await this.react(msg, '🛑');
      }
      return true;
    }
    this.jobTimes.push(now);
    return false;
  }

  // ---------- pacotes prontos (!pack) ----------

  async packCommand(msg, rawArgs) {
    const p = config.prefix;
    const user = senderId(msg);
    const query = String(rawArgs || '').trim();
    try {
      if (!query) {
        const list = (await this.library.getIndex()).pacotes.filter((x) => x.quantidade > 0);
        if (!list.length) return this.reply(msg, 'Ainda não tem nenhum pacote. Volte mais tarde.');
        return this.reply(msg, packListText(list));
      }
      if (this.packSending.has(user)) {
        return this.reply(msg, `Ainda estou mandando o pacote *${this.packSending.get(user)}*. Espere terminar para pedir outro.`);
      }
      const pack = await this.library.find(query);
      if (!pack || !pack.quantidade) return this.reply(msg, `Não achei o pacote "${query.slice(0, 40)}". Mande *${p}pack* para ver a lista.`);
      const key = `${user}|${pack.id}`;
      const wait = this.packCooldownMs - (Date.now() - (this.packCooldown.get(key) || 0));
      if (wait > 0) {
        const left = wait >= 60_000 ? `${Math.ceil(wait / 60_000)} min` : `${Math.ceil(wait / 1000)}s`;
        return this.reply(msg, `Você pediu o pacote *${pack.nome}* há pouco. Espere ${left} para pedir de novo.`);
      }
      if (await this.breakerBlocks(msg)) return undefined;
      this.packSending.set(user, pack.nome);
      this.packCooldown.set(key, Date.now());
      // Em segundo plano: o envio leva até ~1 min e não pode segurar os outros comandos.
      this.packTask = this.sendPack(msg, pack, user).finally(() => {
        this.packSending.delete(user);
        this.packTask = null;
      });
      return undefined;
    } catch (err) {
      if (err instanceof PackError) return this.reply(msg, err.message);
      this.logError(`${p}pack · erro`, err);
      return this.reply(msg, 'Deu erro ao buscar os pacotes. Tente de novo daqui a pouco.');
    }
  }

  /** Manda as figurinhas uma por uma, com 2 a 4s aleatórios entre cada (anti-ban), no máximo 15. */
  async sendPack(msg, pack, user) {
    const jid = msg.key.remoteJid;
    const started = Date.now();
    try {
      const items = await this.library.stickers(pack, this.packMax);
      if (!items.length) return this.reply(msg, 'Não consegui baixar as figurinhas desse pacote. Tente de novo mais tarde.');
      const extra = pack.quantidade > items.length ? ` (de ${pack.quantidade}; mando as ${items.length} primeiras)` : '';
      await this.reply(msg, `Mandando ${items.length} figurinha${items.length === 1 ? '' : 's'} do pacote *${pack.nome}*${extra}.`);
      const exif = this.packs.exif(user); // com o nome/autor do !nome de quem pediu
      for (const item of items) {
        const [min, max] = this.packDelay;
        if (max) await sleep(randomDelay(min, max));
        const sticker = injectExif(item.buffer, exif);
        await this.send(jid, { sticker, isAnimated: isAnimatedWebp(sticker) }, {}, { pause: false });
      }
      this.log(`${config.prefix}pack ${pack.id} · ${items.length} figurinhas em ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (err) {
      this.logError(`${config.prefix}pack ${pack.id} · erro`, err);
      await this.reply(msg, err instanceof PackError ? err.message : 'Deu erro ao mandar o pacote. Tente de novo daqui a pouco.');
    }
    return undefined;
  }

  /** !salvar nome (respondendo uma figurinha): só com PACK_EDITOR=1. Grava em packs/ e atualiza o index.json. */
  async saveSticker(msg, media, rawArgs) {
    const p = config.prefix;
    if (!this.packEditor) return undefined;
    if (!String(rawArgs || '').trim()) return this.reply(msg, `Escreva o nome do pacote. Ex.: responda uma figurinha com *${p}salvar memes*`);
    if (media?.kind !== 'sticker' && media?.kind !== 'soundSticker') {
      return this.reply(msg, `Responda uma *figurinha* com *${p}salvar nome-do-pacote*.`);
    }
    try {
      if (media.bytes && media.bytes > MAX_STICKER_BYTES) throw new PackError('Essa figurinha passa de 1 MB.');
      const buffer = await this.downloadMedia(media, MAX_STICKER_BYTES);
      if (!buffer?.length) throw new PackError('Não consegui baixar a figurinha. Ela pode ter expirado: mande de novo.');
      const r = this.library.save(rawArgs, buffer);
      if (r.duplicate) return this.reply(msg, `Essa figurinha já está no pacote *${r.pack.nome}*.`);
      this.log(`${p}salvar ${r.pack.id} · ${r.pack.quantidade} figurinhas`);
      const over = r.pack.quantidade > this.packMax ? ` O ${p}pack manda só as ${this.packMax} primeiras.` : '';
      return this.reply(msg, `Salva no pacote *${r.pack.nome}*${r.created ? ' (novo)' : ''}: ${r.pack.quantidade} figurinha${r.pack.quantidade === 1 ? '' : 's'}.${over}\nPara os amigos receberem: rode o publicar-packs.sh no Termux.`);
    } catch (err) {
      if (err instanceof PackError || err instanceof UserError) return this.reply(msg, err.message);
      this.logError(`${p}salvar · erro`, err);
      return this.reply(msg, 'Deu erro ao salvar a figurinha (o detalhe ficou em logs/bot.log).');
    }
  }

  /** Baixa a mídia do WhatsApp (separado para os testes trocarem por um arquivo local). */
  downloadMedia(media, maxBytes) {
    return download(media.node, media.downloadType, maxBytes);
  }

  /** Aviso no chat "Você" do dono (usado pelo aviso de atualização). true se a mensagem saiu. */
  async notifyOwner(text) {
    const id = this.sock?.user?.id;
    if (!id) return false;
    await this.send(jidNormalizedUser(id), { text });
    return true;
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
      let notice = null;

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
          const sent = info.duration ? Math.max(0, info.duration - start) : 0;
          const seconds = Math.min(config.stickerMaxSeconds, Math.max(0.5, sent || config.stickerMaxSeconds));
          const out = await toAnimatedWebp(input.file, path.join(dir, 'fig.webp'), {
            mode, start, seconds, minSeconds: Math.min(1, seconds),
            maxBytes: Math.min(config.stickerTargetBytes, config.stickerMaxBytes - EXIF_MARGIN),
            // Denoise só em vídeo: em figurinha/imagem animada ele apagaria a transparência.
            denoise: media.kind === 'video',
            log: (line) => this.detail(line)
          });
          webp = out.buffer;
          notice = durationNotice(sent, out.seconds, config.stickerMaxSeconds);
          this.detail(`final: ${out.seconds.toFixed(1)}s de ${sent.toFixed(1)}s, ${out.fps} fps, q${out.quality}, ${out.attempts} conversões`);
        } else {
          webp = (await toStaticWebp(input.file, path.join(dir, 'fig.webp'), { mode, maxBytes: config.stickerMaxBytes - EXIF_MARGIN, log: (line) => this.detail(line) })).buffer;
        }
      }

      const sticker = injectExif(webp, this.packs.exif(senderId(msg)));
      await this.send(msg.key.remoteJid, { sticker, isAnimated: animated }, { quoted: msg });
      if (notice) await this.reply(msg, notice);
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
      let notice = null;
      const isAnimatedSource = visual.kind === 'video' || ((visual.kind === 'sticker' || visual.kind === 'soundSticker') && isAnimatedWebp(vis.buffer));

      if (isSticker && vis.buffer.length <= budget) {
        webp = vis.buffer; // figurinha já é quadrada: usa como está
        animated = isAnimatedWebp(webp);
      } else if (isAnimatedSource) {
        const out = await toAnimatedWebp(vis.file, path.join(dir, 'fig.webp'), {
          mode, start: videoStart, seconds, minSeconds: Math.min(2, seconds), maxBytes: budget,
          denoise: visual.kind === 'video',
          log: (line) => this.detail(line)
        });
        if (visual.kind === 'video' && visInfo.duration) {
          notice = durationNotice(Math.max(0, visInfo.duration - videoStart), out.seconds, config.soundMaxSeconds);
        }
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
      if (notice) await this.reply(msg, notice);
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
