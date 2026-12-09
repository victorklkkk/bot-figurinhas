// Pacotes prontos (!pack), !salvar, menu sem emoji, aviso de duração curta e aviso de atualização.
// O "GitHub" é um fetch falso servindo arquivos de memória; o pacote de exemplo (3 figurinhas) só existe aqui.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { durationNotice, menuText, packListText, StickerBot } from '../src/bot.js';
import { config } from '../src/config.js';
import { buildStickerExif, injectExif, isAnimatedWebp } from '../src/exif.js';
import { checkStickerFile, PackError, PackLibrary, packIdFrom, parseIndex } from '../src/stickerpacks.js';
import { checkForUpdate, pickNotifySession, UPDATE_MESSAGE, UpdateWatcher } from '../src/updates.js';

const BASE = 'https://raw.example/packs';
const ME = '5511000000000';
const SELF = `${ME}@s.whatsapp.net`;
const FRIEND = '5511999990000@s.whatsapp.net';

let dir;
const stickers = {}; // nome -> buffer
before(() => {
  dir = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'botfig-packs-'));
  const ff = (...args) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args]);
  // Pacote de exemplo: 2 estáticas e 1 animada, 512x512, no padrão do WhatsApp.
  ff('-f', 'lavfi', '-i', 'color=c=red:s=512x512', '-frames:v', '1', '-c:v', 'libwebp', path.join(dir, 'a.webp'));
  ff('-f', 'lavfi', '-i', 'testsrc2=s=512x512', '-frames:v', '1', '-c:v', 'libwebp', path.join(dir, 'b.webp'));
  ff('-f', 'lavfi', '-i', 'testsrc=s=512x512:r=10:d=1', '-c:v', 'libwebp_anim', '-loop', '0', path.join(dir, 'c.webp'));
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=300x300', '-frames:v', '1', '-c:v', 'libwebp', path.join(dir, 'pequena.webp'));
  for (const n of ['a', 'b', 'c', 'pequena']) stickers[n] = readFileSync(path.join(dir, `${n}.webp`));
});
after(() => rmSync(dir, { recursive: true, force: true }));

/** "GitHub" falso: url -> buffer. offline = true faz toda requisição falhar. */
function fakeGithub(files) {
  const gh = {
    files,
    offline: false,
    calls: [],
    async fetch(url) {
      gh.calls.push(url);
      if (gh.offline) throw new TypeError('fetch failed');
      const body = gh.files[url];
      if (!body) return { ok: false, status: 404, headers: new Map(), body: [] };
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      // Corpo em pedaços, como o fetch de verdade.
      const parts = [];
      for (let i = 0; i < buf.length; i += 64 * 1024) parts.push(buf.subarray(i, i + 64 * 1024));
      return { ok: true, status: 200, headers: new Map(), body: parts };
    }
  };
  return gh;
}

function examplePack(extra = {}) {
  const index = {
    versao: 1,
    pacotes: [
      { id: 'exemplo', nome: 'Exemplo', descricao: 'pacote de teste', quantidade: 3, figurinhas: ['aaaa.webp', 'bbbb.webp', 'cccc.webp'] },
      ...(extra.pacotes || [])
    ]
  };
  return {
    [`${BASE}/index.json`]: index,
    [`${BASE}/exemplo/aaaa.webp`]: stickers.a,
    [`${BASE}/exemplo/bbbb.webp`]: stickers.b,
    [`${BASE}/exemplo/cccc.webp`]: stickers.c,
    ...(extra.files || {})
  };
}

function library(gh, options = {}) {
  const warnings = [];
  const lib = new PackLibrary({
    baseUrl: BASE, cacheDir: path.join(dir, `cache-${Math.random().toString(36).slice(2)}`), localDir: path.join(dir, 'nao-usado'),
    fetchImpl: gh.fetch, onWarn: (l) => warnings.push(l), ...options
  });
  lib.warnings = warnings;
  return lib;
}

function fakeSocket() {
  const sock = {
    user: { id: `${ME}:12@s.whatsapp.net`, lid: '99887766:12@lid' },
    out: [],
    get sent() {
      return sock.out.filter((o) => o.content && !o.content.react).map((o) => o.content);
    },
    async sendMessage(jid, content, options = {}) {
      sock.out.push({ jid, id: options.messageId, content, at: Date.now() });
      return { key: { id: options.messageId, remoteJid: jid, fromMe: true }, message: {} };
    }
  };
  return sock;
}

function makeBot(lib, options = {}) {
  const bot = new StickerBot({
    name: 'teste', packFile: path.join(dir, `nome-${Math.random().toString(36).slice(2)}.json`), tmpDir: path.join(dir, 'tmp'),
    replyDelay: [0, 0], packDelay: [0, 0], packEditor: false, packLibrary: lib, ...options
  });
  const sock = fakeSocket();
  bot.attach(sock);
  return { bot, sock };
}

const self = (id, text, remoteJid = SELF) => ({ key: { id, remoteJid, fromMe: true }, message: { conversation: text } });
const exifOf = (webp) => {
  const text = webp.toString('latin1');
  const start = text.indexOf('{"sticker-pack-id"');
  return JSON.parse(text.slice(start, text.indexOf('}', start) + 1));
};

// ---------- índice e cache ----------

test('index.json da internet é conferido: nada de "../", arquivos que não são .webp ou quantidade mentirosa', () => {
  const index = parseIndex({
    pacotes: [
      { id: '../etc', nome: 'x', figurinhas: ['a.webp'] },
      { id: 'ok', nome: 'Ok', quantidade: 99, figurinhas: ['a.webp', '../../segredo.webp', 'b.png', 'a.webp', 'B.webp', 'c.webp'] },
      { id: 'ok', nome: 'repetido', figurinhas: ['z.webp'] }
    ]
  });
  assert.equal(index.pacotes.length, 1);
  assert.deepEqual(index.pacotes[0].figurinhas, ['a.webp', 'c.webp']);
  assert.equal(index.pacotes[0].quantidade, 2, 'recontada');
  assert.deepEqual(parseIndex(null), { versao: 1, pacotes: [] });
  assert.equal(packIdFrom('  Memes Engraçados!! '), 'memes-engracados');
});

test('cache: busca o índice uma vez, revalida depois de 1 h e, sem internet, usa o cache', async () => {
  const gh = fakeGithub(examplePack());
  let now = 1_000_000;
  const lib = library(gh, { now: () => now });
  assert.equal((await lib.getIndex()).pacotes[0].nome, 'Exemplo');
  await lib.getIndex();
  assert.equal(gh.calls.filter((u) => u.endsWith('index.json')).length, 1, 'dentro de 1 h não busca de novo');

  now += 61 * 60 * 1000;
  gh.files[`${BASE}/index.json`] = { pacotes: [{ id: 'novo', nome: 'Novo', figurinhas: ['aaaa.webp'] }] };
  assert.equal((await lib.getIndex()).pacotes[0].id, 'novo', 'pacote novo chega sem atualizar o bot');

  now += 61 * 60 * 1000;
  gh.offline = true;
  assert.equal((await lib.getIndex()).pacotes[0].id, 'novo', 'sem internet: cache');
  assert.match(lib.warnings.join('\n'), /usando o cache/);

  const fresh = library(fakeGithub({}));
  fresh.fetchImpl = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(fresh.getIndex(), PackError, 'sem internet e sem cache: mensagem amigável');
});

test('figurinhas: guardadas no cache (sem baixar de novo); arquivo grande, não-WebP ou fora de 512x512 é pulado', async () => {
  const gh = fakeGithub(examplePack({
    pacotes: [{ id: 'ruim', nome: 'Ruim', figurinhas: ['grande.webp', 'texto.webp', 'pequena.webp', 'aaaa.webp'] }],
    files: {
      [`${BASE}/ruim/grande.webp`]: Buffer.concat([stickers.a, Buffer.alloc(1100 * 1024)]),
      [`${BASE}/ruim/texto.webp`]: '<html>não é figurinha</html>',
      [`${BASE}/ruim/pequena.webp`]: stickers.pequena,
      [`${BASE}/ruim/aaaa.webp`]: stickers.a
    }
  }));
  const lib = library(gh);
  const ex = await lib.find('exemplo');
  assert.equal((await lib.stickers(ex)).length, 3);
  const before = gh.calls.length;
  gh.offline = true;
  assert.equal((await lib.stickers(ex)).length, 3, 'sem internet: figurinhas do cache');
  assert.equal(gh.calls.length, before, 'nem tentou baixar de novo');

  gh.offline = false;
  const ruim = await lib.find('Ruim');
  const got = await lib.stickers(ruim);
  assert.deepEqual(got.map((g) => g.file), ['aaaa.webp']);
  assert.equal(lib.warnings.length, 3, lib.warnings.join('\n'));
  assert.equal(checkStickerFile(stickers.pequena), '300x300 (precisa ser 512x512)');
});

// ---------- !pack ----------

test('!pack lista os pacotes (nome e quantidade) no estilo do menu', async () => {
  const { bot, sock } = makeBot(library(fakeGithub(examplePack())));
  await bot.handle(self('L1', '!pack'));
  const text = sock.sent.at(-1).text;
  assert.match(text, /^```PACOTES\n/);
  assert.match(text, /Exemplo \.+ 3 figs/);
  assert.match(text, /!pack nome \.+ envia pacote```$/);
});

test('!pack exemplo: manda as 3 figurinhas, uma por uma, com o nome/autor do !nome de quem pediu', async () => {
  const gh = fakeGithub(examplePack());
  const { bot, sock } = makeBot(library(gh), { packDelay: [40, 60] });
  await bot.handle(self('N1', '!nome Meu Pacote | Eu'));
  const t0 = Date.now();
  await bot.handle(self('P1', '!pack exemplo'));
  assert.ok(bot.packTask, 'envio em segundo plano');
  await bot.packTask;

  const out = sock.sent.slice(1);
  assert.match(out[0].text, /Mandando 3 figurinhas do pacote \*Exemplo\*/);
  const figs = out.filter((c) => c.sticker);
  assert.equal(figs.length, 3);
  for (const f of figs) {
    const exif = exifOf(f.sticker);
    assert.equal(exif['sticker-pack-name'], 'Meu Pacote');
    assert.equal(exif['sticker-pack-publisher'], 'Eu');
  }
  assert.deepEqual(figs.map((f) => f.isAnimated), [false, false, true]);
  assert.ok(isAnimatedWebp(figs[2].sticker));
  assert.ok(sock.out.filter((o) => o.content.sticker).every((o) => o.jid === SELF), 'só no chat "Você"');
  // 3 esperas de 40-60 ms entre as figurinhas.
  const times = sock.out.filter((o) => o.content.sticker).map((o) => o.at);
  assert.ok(times[2] - times[0] >= 80 && Date.now() - t0 >= 120, 'esperou entre cada figurinha');
  // Espera combinada: 2 a 4 s, no máximo 15 figurinhas, cooldown de 2 min.
  assert.deepEqual([config.packDelayMinMs, config.packDelayMaxMs, config.packMaxStickers, config.packCooldownSeconds], [2000, 4000, 15, 120]);
});

test('!pack: pedido novo durante o envio é recusado com aviso; o mesmo pacote só de novo depois de 2 min', async () => {
  const gh = fakeGithub(examplePack({
    pacotes: [{ id: 'outro', nome: 'Outro', figurinhas: ['aaaa.webp'] }],
    files: { [`${BASE}/outro/aaaa.webp`]: stickers.a }
  }));
  const { bot, sock } = makeBot(library(gh), { packDelay: [30, 30] });
  await bot.handle(self('B1', '!pack exemplo'));
  await bot.handle(self('B2', '!pack outro'));
  assert.match(sock.sent.at(-1).text, /Ainda estou mandando o pacote \*Exemplo\*/);
  await bot.packTask;
  assert.equal(sock.sent.filter((c) => c.sticker).length, 3, 'o segundo pedido não mandou nada');

  await bot.handle(self('B3', '!pack exemplo'));
  assert.match(sock.sent.at(-1).text, /pediu o pacote \*Exemplo\* há pouco\. Espere 2 min/);
  await bot.handle(self('B4', '!pack Outro'));
  await bot.packTask;
  assert.equal(sock.sent.filter((c) => c.sticker).length, 4, 'outro pacote pode');
});

test('!pack: no máximo 15 figurinhas; pacote que não existe; só no chat "Você" (outras conversas nem buscam)', async () => {
  const files = {};
  const many = Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}.webp`);
  for (const f of many) files[`${BASE}/muitas/${f}`] = stickers.b;
  const gh = fakeGithub(examplePack({ pacotes: [{ id: 'muitas', nome: 'Muitas', figurinhas: many }], files }));
  const { bot, sock } = makeBot(library(gh));
  await bot.handle(self('M1', '!pack muitas'));
  await bot.packTask;
  assert.match(sock.sent[0].text, /Mandando 15 figurinhas .*de 20; mando as 15 primeiras/);
  assert.equal(sock.sent.filter((c) => c.sticker).length, 15);

  await bot.handle(self('M2', '!pack nao-existe'));
  assert.match(sock.sent.at(-1).text, /Não achei o pacote "nao-existe"/);

  const calls = gh.calls.length;
  const before = sock.out.length;
  await bot.handle({ key: { id: 'X1', remoteJid: FRIEND, fromMe: false }, message: { conversation: '!pack exemplo' } });
  await bot.handle(self('X2', '!pack exemplo', FRIEND));
  await bot.handle(self('X3', '!pack', '120363000000000000@g.us'));
  assert.equal(sock.out.length, before, 'nenhuma resposta fora do chat "Você"');
  assert.equal(gh.calls.length, calls, 'nem buscou no GitHub');
});

// ---------- !salvar ----------

test('!salvar: desligado sem PACK_EDITOR (ignorado como comando desconhecido)', async () => {
  const { bot, sock } = makeBot(library(fakeGithub({})));
  await bot.handle({ key: { id: 'S0', remoteJid: SELF, fromMe: true }, message: { extendedTextMessage: { text: '!salvar memes', contextInfo: { quotedMessage: { stickerMessage: { url: 's', mimetype: 'image/webp' } } } } } });
  assert.equal(sock.out.length, 0);
  assert.ok(!menuText({ editor: false }).includes('!salvar'));
  assert.match(menuText({ editor: true }), /!salvar \.+ fig -> pacote/);
});

test('!salvar (editor): grava em packs/<id>/ sem os metadados de quem criou, atualiza o index.json e recusa repetida', async () => {
  const localDir = path.join(dir, 'packs-local');
  const lib = library(fakeGithub({}), { editor: true, localDir });
  const { bot, sock } = makeBot(lib, { packEditor: true });
  const original = injectExif(stickers.a, buildStickerExif({ packName: 'Pacote de Outra Pessoa', packAuthor: 'Fulano 11999990000' }));
  bot.downloadMedia = async () => original;
  const salvar = (id, text, quoted = { stickerMessage: { url: 's', mimetype: 'image/webp', fileLength: original.length } }) =>
    bot.handle({ key: { id, remoteJid: SELF, fromMe: true }, message: { extendedTextMessage: { text, contextInfo: { quotedMessage: quoted } } } });

  await salvar('S1', '!salvar Memes Engraçados | os melhores');
  assert.match(sock.sent.at(-1).text, /Salva no pacote \*Memes Engraçados\* \(novo\): 1 figurinha\./);
  const index = JSON.parse(readFileSync(path.join(localDir, 'index.json'), 'utf8'));
  assert.deepEqual(index.pacotes.map((p) => [p.id, p.nome, p.descricao, p.quantidade]), [['memes-engracados', 'Memes Engraçados', 'os melhores', 1]]);
  const [file] = readdirSync(path.join(localDir, 'memes-engracados'));
  assert.match(file, /^[a-f0-9]{16}\.webp$/);
  const saved = readFileSync(path.join(localDir, 'memes-engracados', file));
  assert.ok(!saved.includes(Buffer.from('Fulano')) && !saved.includes(Buffer.from('sticker-pack')), 'metadados removidos');
  assert.equal(checkStickerFile(saved), null, 'continua uma figurinha válida');

  await salvar('S2', '!salvar memes engracados');
  assert.match(sock.sent.at(-1).text, /já está no pacote/);
  await salvar('S3', '!salvar memes', { imageMessage: { url: 'i', mimetype: 'image/jpeg' } });
  assert.match(sock.sent.at(-1).text, /Responda uma \*figurinha\*/);
  await salvar('S4', '!salvar');
  assert.match(sock.sent.at(-1).text, /Escreva o nome do pacote/);

  // Editor: o !pack lê a pasta local (dá para conferir antes de publicar).
  await bot.handle(self('S5', '!pack'));
  assert.match(sock.sent.at(-1).text, /Memes Engraçados \.+ 1 fig\b/);
});

// ---------- menu e avisos ----------

test('menu do WhatsApp: sem emoji, seções em maiúsculas e colunas alinhadas', () => {
  const text = menuText({ editor: true });
  assert.ok(!/\p{Extended_Pictographic}/u.test(text), 'sem emoji');
  const block = text.slice(3, text.indexOf('```', 3)).split('\n');
  assert.deepEqual(block.filter((l) => /^[A-Z]+$/.test(l)), ['FIGURINHAS', 'PACOTES', 'UTIL']);
  const cols = block.filter((l) => l.startsWith('!')).map((l) => l.search(/\. [^.]/) + 2);
  assert.ok(cols.length >= 12 && cols.every((c) => c === cols[0]), `colunas: ${cols}`);
  assert.match(text, /!fig \.{7} img\/vid sem corte/);
  const list = packListText([{ nome: 'gatos fofos', quantidade: 1 }, { nome: 'memes', quantidade: 12 }]);
  assert.ok(!/\p{Extended_Pictographic}/u.test(list));
});

test('aviso de duração: só abaixo de 70% do enviado, dizendo o motivo', () => {
  assert.equal(durationNotice(5, 5, 10), null);
  assert.equal(durationNotice(10, 7.1, 10), null, '71%: sem aviso');
  assert.match(durationNotice(10, 6.4, 10), /6,4s de 10s enviados: o vídeo é detalhado demais/);
  assert.match(durationNotice(30, 10, 10), /10s de 30s enviados: o máximo é 10s/);
  assert.match(durationNotice(12, 6.4, 10), /detalhado demais/, 'encurtado abaixo do máximo: culpa do peso');
  assert.equal(durationNotice(0, 3, 10), null);
});

// ---------- aviso de atualização ----------

test('sessão que recebe o aviso: a configurada, a única, ou a dona entre várias', () => {
  assert.equal(pickNotifySession(['victor'], {}), 'victor');
  assert.equal(pickNotifySession(['eu'], { legacy: 'victor' }), 'eu');
  assert.equal(pickNotifySession(['joao', 'victor'], { legacy: 'victor' }), 'victor');
  assert.equal(pickNotifySession(['joao', 'maria'], { legacy: 'victor' }), null, 'nunca avisa um amigo pareado');
  assert.equal(pickNotifySession(['joao', 'victor'], { configured: 'joao' }), 'joao');
  assert.equal(pickNotifySession([], {}), null);
});

test('aviso de atualização: uma mensagem por versão; sessão desconectada tenta de novo depois', async () => {
  let result = { available: true, local: 'a1', remote: 'b2' };
  const sentTexts = [];
  let connected = true;
  const watcher = new UpdateWatcher({
    root: dir, stateFile: path.join(dir, 'data', 'update.json'),
    check: async () => result,
    notify: async (text) => {
      if (!connected) return false;
      sentTexts.push(text);
      return true;
    }
  });
  await watcher.run();
  await watcher.run();
  assert.deepEqual(sentTexts, [UPDATE_MESSAGE], 'mesma versão: um aviso só');
  assert.equal(UPDATE_MESSAGE, 'Atualização disponível. Abra o Termux, digite bot e escolha [6].');

  result = { available: true, local: 'a1', remote: 'c3' };
  connected = false;
  const state = await watcher.run();
  assert.equal(state.notified, 'b2', 'não marcou como avisado');
  connected = true;
  await watcher.run();
  assert.equal(sentTexts.length, 2, 'versão nova: avisou quando conectou');

  result = { available: false, local: 'c3', remote: 'c3' };
  await watcher.run();
  assert.equal(sentTexts.length, 2);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'data', 'update.json'), 'utf8')).available, false);
  watcher.stop();
});

test('checkForUpdate com git de verdade: GitHub à frente = disponível; em dia ou celular à frente = não', async () => {
  const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e.x', ...args], { cwd, stdio: 'pipe' }).toString().trim();
  const remote = path.join(dir, 'remoto.git');
  const dev = path.join(dir, 'dev');
  const amigo = path.join(dir, 'amigo');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  mkdirSync(dev);
  g(dev, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dev, 'a.txt'), '1');
  g(dev, 'add', '.');
  g(dev, 'commit', '-qm', 'v1');
  g(dev, 'remote', 'add', 'origin', remote);
  g(dev, 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', '--depth', '1', remote, amigo]); // como o instalador

  assert.equal((await checkForUpdate({ root: amigo })).available, false, 'em dia');
  writeFileSync(path.join(dev, 'a.txt'), '2');
  g(dev, 'commit', '-qam', 'v2');
  assert.equal((await checkForUpdate({ root: dev })).available, false, 'celular à frente do GitHub não é atualização');
  g(dev, 'push', '-q', 'origin', 'main');
  const r = await checkForUpdate({ root: amigo });
  assert.equal(r.available, true, 'GitHub à frente');
  assert.equal(r.remote, g(dev, 'rev-parse', 'HEAD'));
  g(amigo, 'pull', '-q', '--ff-only');
  assert.equal((await checkForUpdate({ root: amigo })).available, false, 'depois do pull: em dia');
  assert.equal((await checkForUpdate({ root: path.join(dir, 'tmp') })).available, false, 'pasta sem git');
  assert.ok(existsSync(path.join(amigo, 'a.txt')));
});
