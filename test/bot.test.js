// Fluxo completo do bot com um socket falso: comando -> fila -> ffmpeg -> upload (criptografia real do Baileys) -> envio.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { proto } from '@whiskeysockets/baileys';
import { NO_MEDIA_TEXT, randomDelay, StickerBot } from '../src/bot.js';
import { createLimiter, ffmpegLimiter } from '../src/limiter.js';
import { acquireLock, isRunning, reconnectDelay, releaseLock } from '../src/lock.js';
import { parsePackArgs } from '../src/packs.js';
import { readSoundSticker } from '../src/soundsticker.js';

let dir;
before(() => {
  dir = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'botfig-'));
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=300:d=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'v.mp4')]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=800x800', '-frames:v', '1', path.join(dir, 'f.jpg')]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=f=600:d=4', '-c:a', 'libopus', path.join(dir, 'voz.ogg')]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720', '-frames:v', '1', path.join(dir, 'larga.jpg')]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'larga.mp4')]);
});
after(() => rmSync(dir, { recursive: true, force: true }));

const ME = '5511000000000';
const SELF = `${ME}@s.whatsapp.net`;
const SELF_LID = '99887766@lid';
const FRIEND = '5511999990000@s.whatsapp.net';

function fakeSocket() {
  const sock = {
    user: { id: `${ME}:12@s.whatsapp.net`, lid: '99887766:12@lid' },
    out: [], // tudo que o bot mandou: { jid, id, content } ou { jid, id, relayed }
    uploads: [],
    get sent() {
      return sock.out.filter((o) => o.content && !o.content.react).map((o) => o.content);
    },
    get relayed() {
      return sock.out.filter((o) => o.relayed);
    },
    get reactions() {
      return sock.out.filter((o) => o.content?.react).map((o) => o.content.react.text);
    },
    async waUploadToServer(filePath, info) {
      sock.uploads.push({ size: readFileSync(filePath).length, type: info.mediaType });
      return { mediaUrl: `https://mmg.whatsapp.net/${info.mediaType}`, directPath: `/v/${info.mediaType}` };
    },
    async sendMessage(jid, content, options = {}) {
      const id = options.messageId || `X${sock.out.length}`;
      sock.out.push({ jid, id, content });
      return { key: { id, remoteJid: jid, fromMe: true }, message: {} };
    },
    async relayMessage(jid, message, { messageId }) {
      sock.out.push({ jid, id: messageId, relayed: true, message });
    }
  };
  return sock;
}

/** Bot cujo "download" lê arquivos locais em vez do servidor do WhatsApp. */
function makeBot(files, options = {}, packFile = path.join(dir, `packs-${Math.random().toString(36).slice(2)}.json`)) {
  const bot = new StickerBot({ name: 'teste', packFile, tmpDir: path.join(dir, 'tmp'), maxJobsPerMinute: 6, replyDelay: [0, 0], packEditor: false, ...options });
  bot.fetched = [];
  bot.fetch = async (media, workDir, name) => {
    bot.fetched.push(media.node.url);
    const buffer = readFileSync(files[media.node.url]);
    const file = path.join(workDir, name);
    execFileSync('cp', [files[media.node.url], file]);
    return { buffer, file };
  };
  const sock = fakeSocket();
  bot.attach(sock);
  return { bot, sock };
}

const self = (id, message, remoteJid = SELF) => ({ key: { id, remoteJid, fromMe: true }, message });
const other = (id, message, from = FRIEND) => ({ key: { id, remoteJid: from, fromMe: false }, message });
const waitIdle = async (bot) => {
  for (let i = 0; i < 600 && (bot.working || bot.queue.length); i++) await new Promise((r) => setTimeout(r, 100));
};

/** Simula o WhatsApp devolvendo ao bot TUDO que ele mandou, como mensagens fromMe (o que acontece no chat "Você"). */
async function echoEverything(bot, sock) {
  for (const o of [...sock.out]) {
    let message;
    if (o.relayed) message = o.message;
    else if (o.content.react) message = { reactionMessage: { text: o.content.react.text } };
    else if (o.content.text) message = { conversation: o.content.text };
    else if (o.content.sticker) message = { stickerMessage: { url: 'eco', mimetype: 'image/webp', fileLength: 10 } };
    else if (o.content.audio) message = { audioMessage: { url: 'eco', mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: 10 } };
    await bot.handle(self(o.id, message, o.jid));
  }
  await waitIdle(bot);
}

const videoQuote = { videoMessage: { url: 'v', mimetype: 'video/mp4', fileLength: 1000 } };

test('chat "Você": !figsom respondendo um vídeo manda UMA figurinha com som', async () => {
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  await bot.handle(self('A1', { extendedTextMessage: { text: '!figsom', contextInfo: { quotedMessage: videoQuote } } }));
  await waitIdle(bot);

  assert.equal(sock.relayed.length, 1, 'enviou pelo relayMessage');
  assert.equal(sock.relayed[0].jid, SELF, 'respondeu no chat "Você"');
  assert.equal(sock.sent.length, 0, 'não caiu no plano B');
  assert.deepEqual(sock.reactions, ['⏳', '✅']);
  assert.deepEqual(sock.uploads.map((u) => u.type), ['sticker', 'audio']);

  const { message, id } = sock.relayed[0];
  assert.equal(message.stickerMessage.isAnimated, true, 'Baileys enxerga como figurinha');
  const decoded = proto.Message.decode(proto.Message.encode(message).finish());
  const { stickerMessage, audioMessage } = readSoundSticker(decoded);
  assert.equal(stickerMessage.mimetype, 'image/webp');
  assert.ok(audioMessage.seconds >= 5 && audioMessage.seconds <= 6);
  assert.ok(audioMessage.streamingSidecar.length >= 10);
  assert.deepEqual(Buffer.from(audioMessage.contextInfo.mediaDomainInfo.e2EeMediaKey), Buffer.from(audioMessage.mediaKey));
  assert.equal(bot.getSentMessage(id), message, 'guardado para reenvio');
});

test('chat "Você" endereçado por LID também funciona', async () => {
  const { bot, sock } = makeBot({});
  await bot.handle(self('L1', { conversation: '!menu' }, SELF_LID));
  assert.match(sock.sent.at(-1).text, /figsom/);
});

test('!figsom numa foto espera o áudio e junta os dois', async () => {
  const { bot, sock } = makeBot({ f: path.join(dir, 'f.jpg'), voz: path.join(dir, 'voz.ogg') });
  await bot.handle(self('B1', { imageMessage: { url: 'f', mimetype: 'image/jpeg', caption: '!figsom', fileLength: 100 } }));
  assert.match(sock.sent.at(-1).text, /mande .*áudio/i);
  await bot.handle(self('B2', { audioMessage: { url: 'voz', mimetype: 'audio/ogg; codecs=opus', ptt: true, fileLength: 100 } }));
  await waitIdle(bot);

  assert.equal(sock.relayed.length, 1);
  const { stickerMessage, audioMessage } = readSoundSticker(proto.Message.decode(proto.Message.encode(sock.relayed[0].message).finish()));
  assert.equal(stickerMessage.isAnimated, false, 'foto vira figurinha estática com som');
  assert.equal(audioMessage.seconds, 4);
});

test('!fig num vídeo manda figurinha animada comum até 500 KB', async () => {
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  await bot.handle(self('C1', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!fig', fileLength: 1000 } }));
  await waitIdle(bot);
  const sticker = sock.sent.find((c) => c.sticker);
  assert.ok(sticker, 'mandou figurinha');
  assert.equal(sticker.isAnimated, true);
  assert.ok(sticker.sticker.length <= 500 * 1024);
});

test('outras pessoas são ignoradas em silêncio (comando e pedido pendente)', async () => {
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  await bot.handle(other('O1', { conversation: '!menu' }));
  await bot.handle(other('O2', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!figsom', fileLength: 1000 } }));
  await bot.handle(other('O3', { conversation: '!fig' }, '120363000000000000@g.us'));
  await waitIdle(bot);
  assert.equal(sock.out.length, 0, 'nem resposta, nem reação, nem figurinha');
});

test('seus comandos em conversas com outras pessoas ou grupos são sempre ignorados', async () => {
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  await bot.handle(self('F1', { conversation: '!menu' }, FRIEND));
  await bot.handle(self('F2', { conversation: '!menu' }, '120363000000000000@g.us'));
  await bot.handle(self('F3', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!fig', fileLength: 1000 } }, FRIEND));
  await waitIdle(bot);
  assert.equal(sock.out.length, 0);
  assert.deepEqual(bot.fetched, [], 'nenhuma mídia baixada');
});

test('ninguém além do dono usa o bot, nem outro número que mande no privado', async () => {
  const { bot, sock } = makeBot({});
  await bot.handle(other('W1', { conversation: '!menu' }, '5521988887777@s.whatsapp.net'));
  await bot.handle(other('W2', { conversation: '!menu' }, SELF)); // até forjando o chat "Você" sem fromMe
  assert.equal(sock.out.length, 0);
});

test('PRIVACIDADE: mensagens de outras conversas não são lidas, baixadas nem gravadas no log', async () => {
  const { LOG_FILE } = await import('../src/logger.js');
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  // Pedido pendente no chat "Você": nem assim um áudio de outra conversa é aceito.
  await bot.handle(self('Q0', imageMsg('!figsom')));
  const secret = 'SEGREDO-conversa-privada-4242';
  const before = existsSync(LOG_FILE) ? readFileSync(LOG_FILE, 'utf8').length : 0;
  await bot.handle(other('Q1', { conversation: `${secret} !fig` }));
  await bot.handle(other('Q2', { audioMessage: { url: 'v', mimetype: 'audio/ogg', fileLength: 10, caption: secret } }));
  await bot.handle(other('Q3', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: `!figsom ${secret}`, fileLength: 1000 } }, '120363000000000000@g.us'));
  await bot.handle(self('Q4', { conversation: `!fig ${secret}` }, FRIEND));
  await waitIdle(bot);
  const after = existsSync(LOG_FILE) ? readFileSync(LOG_FILE, 'utf8').slice(before) : '';
  assert.deepEqual(bot.fetched, [], 'nada baixado');
  assert.equal(sock.out.length, 1, 'só a resposta do !figsom do chat "Você"');
  assert.equal(bot.pending.size, 1, 'o pedido continua esperando o áudio do dono');
  assert.ok(!after.includes(secret), 'texto das mensagens não vai para o log');
  assert.ok(!after.includes('5511999990000'), 'número de outras pessoas não vai para o log');
  assert.equal(after, '', 'mensagens ignoradas não geram linha nenhuma de log');
});

test('sem loop: o bot ignora o eco de tudo que mandou, mesmo com pedido pendente', async () => {
  const { bot, sock } = makeBot({ f: path.join(dir, 'f.jpg'), v: path.join(dir, 'v.mp4') });
  // Deixa um !figsom esperando áudio e força o plano B (que manda um áudio de voz no chat "Você").
  sock.relayMessage = async () => {
    throw new Error('recusado');
  };
  await bot.handle(self('P1', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!figsom', fileLength: 1000 } }));
  await waitIdle(bot);
  await bot.handle(self('P2', { imageMessage: { url: 'f', mimetype: 'image/jpeg', caption: '!figsom', fileLength: 100 } }));
  assert.equal(bot.pending.size, 1, 'pedido esperando áudio');
  assert.ok(sock.sent.some((c) => c.audio), 'o bot mandou um áudio no chat "Você"');

  const before = sock.out.length;
  await echoEverything(bot, sock);
  await echoEverything(bot, sock);
  assert.equal(sock.out.length, before, 'nenhuma mensagem nova depois dos ecos');
  assert.equal(bot.pending.size, 1, 'o áudio do próprio bot não completou o pedido');
});

test('mesmo um texto do bot que pareça comando não dispara nada', async () => {
  const { bot, sock } = makeBot({});
  await bot.handle(self('T1', { conversation: '!ping' }));
  assert.equal(sock.out.length, 1);
  const { id, jid } = sock.out[0];
  await bot.handle(self(id, { conversation: '!ping' }, jid)); // eco com o mesmo ID
  assert.equal(sock.out.length, 1);
});

test('disjuntor: no máximo N pedidos por minuto, depois silêncio', async () => {
  const { bot, sock } = makeBot({ f: path.join(dir, 'f.jpg') }, { maxJobsPerMinute: 2 });
  for (let i = 0; i < 5; i++) {
    await bot.handle(self(`R${i}`, { imageMessage: { url: 'f', mimetype: 'image/jpeg', caption: '!fig', fileLength: 100 } }));
    await waitIdle(bot);
  }
  assert.equal(sock.sent.filter((c) => c.sticker).length, 2);
  assert.equal(sock.sent.filter((c) => c.text).length, 0, 'não respondeu nada aos pedidos bloqueados');
  assert.equal(sock.reactions.filter((r) => r === '🛑').length, 1, 'avisou com 🛑 uma vez só');
});

test('plano B: se o envio nativo falhar, manda figurinha + mensagem de voz', async () => {
  const { bot, sock } = makeBot({ v: path.join(dir, 'v.mp4') });
  sock.relayMessage = async () => {
    throw new Error('servidor recusou');
  };
  await bot.handle(self('E1', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!figsom', fileLength: 1000 } }));
  await waitIdle(bot);
  assert.ok(sock.sent.some((c) => c.sticker));
  assert.ok(sock.sent.some((c) => c.audio && c.ptt));
});

test('o bot grava o log do pedido em arquivo', async () => {
  const { readFileSync: read, existsSync } = await import('node:fs');
  const { LOG_FILE } = await import('../src/logger.js');
  const { bot } = makeBot({ v: path.join(dir, 'v.mp4') });
  await bot.handle(self('G1', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!figsomq', fileLength: 1000 } }));
  await waitIdle(bot);
  assert.ok(existsSync(LOG_FILE), `existe ${LOG_FILE}`);
  const text = read(LOG_FILE, 'utf8');
  assert.match(text, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /m, 'linhas com data e hora');
  assert.match(text, /\[teste\] !figsomq$/m, 'sessão e comando');
  assert.match(text, /\[teste\] !figsomq · pronto em \d+\.\ds$/m, 'sessão, comando e tempo');
  assert.ok(!text.includes('@s.whatsapp.net') && !text.includes('@lid'), 'sem IDs de conversa');
  assert.ok(!text.includes(ME), 'sem o número do dono');
  assert.ok(!/720x1280|fps|KB/.test(text), 'detalhes técnicos só com LOG_DETAILS=true');
  assert.match(text, /ERRO .*falhou a figurinha com som nativa[\s\S]*at /, 'erros com stack completo (do teste do plano B)');
});

// ---------- comandos novos ----------

/** Lê o JSON do EXIF de uma figurinha (pacote e autor). */
function exifJson(webp) {
  const text = webp.toString('latin1');
  const start = text.indexOf('{"sticker-pack-id"');
  return JSON.parse(text.slice(start, text.indexOf('}', start) + 1));
}

/** Transparência do pixel do canto do primeiro quadro de um WebP em memória. */
function cornerAlphaOf(webp) {
  const f = path.join(dir, `canto-${Math.random().toString(36).slice(2)}.webp`);
  writeFileSync(f, webp);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  return raw[3];
}

const imageMsg = (caption) => ({ imageMessage: { url: 'img', mimetype: 'image/jpeg', fileLength: 1000, caption } });
const wideVideoQuote = { videoMessage: { url: 'larga', mimetype: 'video/mp4', fileLength: 1000 } };

test('comando sem mídia (nem junto, nem marcada) responde a mensagem combinada', async () => {
  const { bot, sock } = makeBot({});
  for (const cmd of ['!fig', '!figq', '!figsom', '!figsomq']) {
    await bot.handle(self(`N-${cmd}`, { conversation: cmd }));
    assert.equal(sock.sent.at(-1).text, NO_MEDIA_TEXT, cmd);
  }
  assert.equal(NO_MEDIA_TEXT, 'Mande ou marque uma imagem/vídeo com o comando.');
  await bot.handle(self('N-toimg', { conversation: '!toimg' }));
  assert.match(sock.sent.at(-1).text, /Marque uma figurinha/);
  assert.equal(sock.reactions.length, 0, 'nada entrou na fila');
});

test('!fig com a imagem na legenda: figurinha estática contain com EXIF do pacote padrão', async () => {
  const { bot, sock } = makeBot({ img: path.join(dir, 'larga.jpg') });
  await bot.handle(self('F1', imageMsg('!fig')));
  await waitIdle(bot);
  const { sticker, isAnimated } = sock.sent.at(-1);
  assert.ok(Buffer.isBuffer(sticker));
  assert.equal(isAnimated, false);
  assert.equal(cornerAlphaOf(sticker), 0, 'contain: sobra transparente');
  const exif = exifJson(sticker);
  assert.ok(exif['sticker-pack-name'] && 'sticker-pack-publisher' in exif);
});

test('!figq respondendo um vídeo largo: animada cortada (sem borda), até 500 KB', async () => {
  const { bot, sock } = makeBot({ larga: path.join(dir, 'larga.mp4') });
  await bot.handle(self('Q1', { extendedTextMessage: { text: '!figq', contextInfo: { quotedMessage: wideVideoQuote } } }));
  await waitIdle(bot);
  const { sticker, isAnimated } = sock.sent.at(-1);
  assert.equal(isAnimated, true);
  assert.ok(sticker.length <= 500 * 1024, `${sticker.length} bytes`);
  assert.equal(cornerAlphaOf(sticker), 255, 'cortado: canto preenchido');
});

test('!figsomq manda figurinha com som cortada', async () => {
  const { bot, sock } = makeBot({ larga: path.join(dir, 'larga.mp4') });
  await bot.handle(self('SQ1', { extendedTextMessage: { text: '!figsomq', contextInfo: { quotedMessage: wideVideoQuote } } }));
  await waitIdle(bot);
  assert.equal(sock.relayed.length, 1);
  assert.deepEqual(sock.reactions, ['⏳', '✅']);
});

test('!nome Pacote | Autor muda o EXIF das próximas figurinhas e fica salvo', async () => {
  const packFile = path.join(dir, 'packs-salvo.json');
  const { bot, sock } = makeBot({ img: path.join(dir, 'larga.jpg') }, {}, packFile);
  await bot.handle(self('P1', { conversation: '!nome Meus Memes | Victor' }));
  assert.match(sock.sent.at(-1).text, /Meus Memes.*Victor/);
  await bot.handle(self('P2', imageMsg('!fig')));
  await waitIdle(bot);
  const exif = exifJson(sock.sent.at(-1).sticker);
  assert.equal(exif['sticker-pack-name'], 'Meus Memes');
  assert.equal(exif['sticker-pack-publisher'], 'Victor');
  assert.ok(existsSync(packFile));

  // Outro bot (reinício) lê o mesmo arquivo.
  const again = makeBot({}, {}, packFile);
  await again.bot.handle(self('P3', { conversation: '!nome' }));
  assert.match(again.sock.sent.at(-1).text, /Meus Memes/);
  assert.match(again.sock.sent.at(-1).text, /!nome Pacote \| Autor/);
  await again.bot.handle(self('P4', { conversation: '!nome padrão' }));
  assert.match(again.sock.sent.at(-1).text, /Voltei ao padrão/);
});

test('parsePackArgs', () => {
  assert.equal(parsePackArgs(''), null);
  assert.deepEqual(parsePackArgs('Nome | Autor'), { name: 'Nome', author: 'Autor' });
  assert.deepEqual(parsePackArgs('Só nome'), { name: 'Só nome', author: undefined });
  assert.deepEqual(parsePackArgs('A|'), { name: 'A', author: '' });
  assert.deepEqual(parsePackArgs('reset'), { reset: true });
  assert.equal(parsePackArgs('x'.repeat(200)).name.length, 60);
});

test('!toimg respondendo uma figurinha devolve PNG', async () => {
  const webp = path.join(dir, 'fig-toimg.webp');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', path.join(dir, 'f.jpg'), '-vf', 'scale=512:512', '-c:v', 'libwebp', webp]);
  const { bot, sock } = makeBot({ fig: webp });
  const stickerQuote = { stickerMessage: { url: 'fig', mimetype: 'image/webp', fileLength: 1000 } };
  await bot.handle(self('T1', { extendedTextMessage: { text: '!toimg', contextInfo: { quotedMessage: stickerQuote } } }));
  await waitIdle(bot);
  const { image, mimetype } = sock.sent.at(-1);
  assert.equal(mimetype, 'image/png');
  assert.equal(image.subarray(1, 4).toString(), 'PNG');
});

test('pasta tmp do pedido é recriada se sumir e apagada só depois do envio', async () => {
  const { bot, sock } = makeBot({ img: path.join(dir, 'larga.jpg') });
  let dirAtSend = null;
  const original = sock.sendMessage;
  sock.sendMessage = async (jid, content, options) => {
    if (content.sticker) dirAtSend = existsSync(lastDir);
    return original(jid, content, options);
  };
  let lastDir;
  const realWorkDir = bot.workDir.bind(bot);
  bot.workDir = (msg) => {
    lastDir = realWorkDir(msg);
    return lastDir;
  };
  await bot.handle(self('W1', imageMsg('!fig')));
  await waitIdle(bot);
  assert.equal(dirAtSend, true, 'pasta ainda existia na hora de enviar');
  assert.equal(existsSync(lastDir), false, 'pasta apagada depois');
});

// ---------- trava bot.pid e reconexão ----------

test('bot.pid: segunda instância é barrada; PID velho é substituído', async () => {
  const file = path.join(dir, 'bot.pid');
  // Outro processo vivo segurando a trava.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
  try {
    writeFileSync(file, String(child.pid));
    assert.equal(isRunning(child.pid), true);
    assert.deepEqual(acquireLock(file), { ok: false, pid: child.pid });
  } finally {
    child.kill();
  }
  await new Promise((r) => child.once('exit', r));
  // Agora o PID do arquivo morreu: a trava é tomada.
  assert.deepEqual(acquireLock(file), { ok: true });
  assert.equal(readFileSync(file, 'utf8'), String(process.pid));
  releaseLock(file);
  assert.equal(existsSync(file), false);
});

test('reconexão com espera crescente até 30s', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 10].map(reconnectDelay), [2, 4, 8, 16, 30, 30, 30]);
});

// ---------- anti-ban ----------

test('atraso aleatório entre 1 e 3s antes de responder', async () => {
  for (let i = 0; i < 200; i++) {
    const ms = randomDelay(1000, 3000);
    assert.ok(ms >= 1000 && ms <= 3000, String(ms));
  }
  const { bot, sock } = makeBot({}, { replyDelay: [1000, 3000] });
  const started = Date.now();
  await bot.handle(self('D1', { conversation: '!ping' }));
  const took = Date.now() - started;
  assert.equal(sock.sent.length, 1);
  assert.ok(took >= 990 && took < 3500, `respondeu em ${took}ms`);
});

test('limitador: nunca roda mais de 1 tarefa ao mesmo tempo, na ordem de chegada', async () => {
  const limiter = createLimiter(1);
  const order = [];
  let active = 0;
  let maxActive = 0;
  const task = (n) => limiter.run(async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    order.push(n);
    active--;
    return n;
  });
  const results = await Promise.all([1, 2, 3, 4].map(task));
  assert.deepEqual(results, [1, 2, 3, 4]);
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.equal(maxActive, 1);
  await assert.rejects(limiter.run(async () => { throw new Error('x'); }), /x/);
  assert.equal(await task(5), 5, 'um erro não trava a fila');
});

test('duas sessões pedindo ao mesmo tempo: no máximo 1 ffmpeg por vez no processo', async () => {
  const a = makeBot({ v: path.join(dir, 'v.mp4') }, { name: 'a' });
  const b = makeBot({ larga: path.join(dir, 'larga.mp4') }, { name: 'b' });
  ffmpegLimiter.stats.maxActive = 0;
  const totalBefore = ffmpegLimiter.stats.total;
  await Promise.all([
    a.bot.handle(self('L1', { videoMessage: { url: 'v', mimetype: 'video/mp4', caption: '!fig', fileLength: 1000 } })),
    b.bot.handle(self('L2', { videoMessage: { url: 'larga', mimetype: 'video/mp4', caption: '!fig', fileLength: 1000 } }))
  ]);
  await Promise.all([waitIdle(a.bot), waitIdle(b.bot)]);
  assert.ok(a.sock.sent.some((c) => c.sticker) && b.sock.sent.some((c) => c.sticker), 'as duas receberam a figurinha');
  assert.ok(ffmpegLimiter.stats.total - totalBefore >= 4, 'as conversões passaram pelo limitador');
  assert.equal(ffmpegLimiter.stats.maxActive, 1);
});
