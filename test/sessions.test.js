// Várias sessões num processo: isolamento de quedas (440 / loggedOut), migração de auth/, remoção e CLI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DisconnectReason } from '@whiskeysockets/baileys';
import { bigCode, bigLine } from '../src/bigtext.js';
import { formatList, statusText } from '../src/cli.js';
import {
  cleanNumber, describeSession, isValidName, listSessionNames, maskNumber, migrateLegacy, sessionPaths, SessionManager
} from '../src/sessions.js';

let dir;
before(() => {
  dir = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'botsess-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const freshRoot = () => mkdtempSync(path.join(dir, 'sessions-'));

/** Cria sessions/<nome>/auth/creds.json como se já estivesse pareada. */
function pairedSession(root, name, number, registered = true) {
  const p = sessionPaths(name, root);
  mkdirSync(p.auth, { recursive: true });
  writeFileSync(p.creds, JSON.stringify({ registered, me: { id: `${number}:3@s.whatsapp.net` } }));
  writeFileSync(p.meta, JSON.stringify({ number }));
  return p;
}

/** Socket falso: guarda os eventos e deixa o teste disparar connection.update. */
function fakeSocketFactory() {
  const sockets = [];
  const create = async ({ authDir }) => {
    const ev = new EventEmitter();
    const number = JSON.parse(readFileSync(path.join(authDir, 'creds.json'), 'utf8')).me.id.split(':')[0];
    const sock = {
      authDir,
      ev,
      user: { id: `${number}:3@s.whatsapp.net` },
      ended: false,
      loggedOut: false,
      end() {
        sock.ended = true;
      },
      async logout() {
        sock.loggedOut = true;
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } } });
      }
    };
    sockets.push(sock);
    // Conecta "na hora", como o WhatsApp faria.
    setImmediate(() => ev.emit('connection.update', { connection: 'open' }));
    return sock;
  };
  const of = (name) => sockets.filter((s) => s.authDir.includes(`${path.sep}${name}${path.sep}`));
  return { create, sockets, of };
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const closeWith = (sock, statusCode) =>
  sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode } } } });
const statusFile = (root, name) => JSON.parse(readFileSync(sessionPaths(name, root).status, 'utf8'));

test('abre todas as sessões pareadas num processo só, cada uma com pastas separadas', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  pairedSession(root, 'joao', '5521900000002');
  pairedSession(root, 'pela-metade', '5521900000003', false); // "npm run add" ainda pareando
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });

  const open = await manager.sync();
  await tick();
  assert.deepEqual(open.sort(), ['joao', 'victor']);
  assert.equal(fake.sockets.length, 2, 'a sessão não pareada não foi aberta');
  const v = manager.sessions.get('victor');
  const j = manager.sessions.get('joao');
  assert.equal(v.state, 'conectada');
  assert.equal(j.state, 'conectada');
  assert.notEqual(v.bot.tmpDir, j.bot.tmpDir);
  assert.notEqual(v.bot.packs.file, j.bot.packs.file);
  assert.equal(v.bot.packs.file, path.join(root, 'victor', 'packs.json'));
  assert.ok(existsSync(path.join(root, 'joao', 'tmp')));
  manager.stopAll();
});

test('440 numa sessão: só ela para (sem reconectar); as outras seguem', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  pairedSession(root, 'joao', '5521900000002');
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });
  await manager.sync();
  await tick();

  closeWith(fake.of('joao')[0], DisconnectReason.connectionReplaced);
  await tick();
  assert.equal(manager.sessions.get('joao').state, 'caída');
  assert.match(statusFile(root, 'joao').reason, /440/);
  assert.equal(manager.sessions.get('victor').state, 'conectada', 'a outra continua conectada');
  assert.equal(fake.of('joao').length, 1, 'não tentou reconectar (evita briga infinita)');
  assert.equal(fake.of('victor')[0].ended, false);

  // loggedOut na outra: também só ela.
  closeWith(fake.of('victor')[0], DisconnectReason.loggedOut);
  await tick();
  assert.equal(manager.sessions.get('victor').state, 'desconectada');
  assert.match(statusFile(root, 'victor').reason, /loggedOut/);
  assert.ok(existsSync(sessionPaths('victor', root).auth), 'não apaga nada sozinho');
  manager.stopAll();
});

test('queda comum reconecta só aquela sessão; restartRequired reconecta na hora', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  pairedSession(root, 'joao', '5521900000002');
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });
  await manager.sync();
  await tick();

  closeWith(fake.of('joao')[0], DisconnectReason.restartRequired);
  await tick();
  assert.equal(fake.of('joao').length, 2, 'abriu um socket novo');
  assert.equal(manager.sessions.get('joao').state, 'conectada');

  closeWith(fake.of('victor')[0], DisconnectReason.connectionLost);
  await tick();
  const v = manager.sessions.get('victor');
  assert.equal(v.state, 'reconectando');
  assert.equal(v.retries, 1);
  assert.ok(v.timer, 'reconexão agendada');
  assert.equal(manager.sessions.get('joao').state, 'conectada');
  manager.stopAll();
});

test('mensagens de cada socket vão só para o bot daquela sessão', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  pairedSession(root, 'joao', '5521900000002');
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });
  await manager.sync();
  await tick();
  const handled = { victor: [], joao: [] };
  for (const [name, s] of manager.sessions) s.bot.handle = async (msg) => handled[name].push(msg.key.id);
  fake.of('joao')[0].ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'J1' } }] });
  fake.of('joao')[0].ev.emit('messages.upsert', { type: 'append', messages: [{ key: { id: 'J-historico' } }] });
  await tick();
  assert.deepEqual(handled, { victor: [], joao: ['J1'] });
  manager.stopAll();
});

test('remover pelo bot rodando: desconecta (logout) e apaga só aquela pasta', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  const pj = pairedSession(root, 'joao', '5521900000002');
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });
  await manager.sync();
  await tick();

  writeFileSync(pj.removeFlag, ''); // o que o "npm run remove" faz antes do SIGUSR2
  await manager.sync();
  assert.equal(fake.of('joao')[0].loggedOut, true, 'desconectou do WhatsApp');
  assert.equal(existsSync(pj.dir), false, 'pasta apagada');
  assert.equal(manager.sessions.has('joao'), false);
  assert.equal(manager.sessions.get('victor').state, 'conectada');
  assert.deepEqual(listSessionNames(root), ['victor']);
  manager.stopAll();
});

test('sessão nova pareada com o bot rodando é aberta no próximo aviso (SIGUSR2)', async () => {
  const root = freshRoot();
  pairedSession(root, 'victor', '5521900000001');
  const fake = fakeSocketFactory();
  const manager = new SessionManager({ root, createSocket: fake.create, botOptions: { replyDelay: [0, 0] } });
  await manager.sync();
  pairedSession(root, 'maria', '5521900000004');
  const open = await manager.sync();
  assert.deepEqual(open.sort(), ['maria', 'victor']);
  assert.equal(fake.of('victor').length, 1, 'não reabriu a que já estava aberta');
  manager.stopAll();
});

test('migração: auth/ vai para sessions/victor/ com backup antes, sem perder arquivos', () => {
  const base = mkdtempSync(path.join(dir, 'legado-'));
  const legacyAuthDir = path.join(base, 'auth');
  const legacyPackFile = path.join(base, 'data', 'packs.json');
  const root = path.join(base, 'sessions');
  const backupDir = path.join(base, 'backup-antes-sessoes');
  mkdirSync(legacyAuthDir, { recursive: true });
  mkdirSync(path.dirname(legacyPackFile), { recursive: true });
  writeFileSync(path.join(legacyAuthDir, 'creds.json'), JSON.stringify({ registered: true, me: { id: '5521998887777:9@s.whatsapp.net' } }));
  for (let i = 0; i < 25; i++) writeFileSync(path.join(legacyAuthDir, `pre-key-${i}.json`), `{"k":${i}}`);
  writeFileSync(legacyPackFile, JSON.stringify({ eu: { packName: 'meu' } }));

  const result = migrateLegacy({ legacyAuthDir, legacyPackFile, name: 'victor', root, backupDir });
  assert.deepEqual(result, { migrated: true, name: 'victor', number: '5521998887777' });
  const p = sessionPaths('victor', root);
  assert.equal(existsSync(legacyAuthDir), false, 'auth/ antigo foi movido');
  assert.equal(readdirSync(p.auth).length, 26, 'todos os arquivos da sessão');
  assert.equal(readFileSync(p.creds, 'utf8'), readFileSync(path.join(backupDir, 'auth', 'creds.json'), 'utf8'));
  assert.equal(readdirSync(path.join(backupDir, 'auth')).length, 26, 'backup completo');
  assert.ok(existsSync(path.join(backupDir, 'packs.json')));
  assert.deepEqual(JSON.parse(readFileSync(p.packs, 'utf8')), { eu: { packName: 'meu' } });
  assert.equal(describeSession('victor', root).number, '5521998887777');
  assert.equal(describeSession('victor', root).paired, true);

  // Segunda vez: não faz nada.
  assert.equal(migrateLegacy({ legacyAuthDir, legacyPackFile, name: 'victor', root, backupDir }).migrated, false);
});

test('migração não sobrescreve uma sessão que já existe nem mexe sem auth/', () => {
  const base = mkdtempSync(path.join(dir, 'legado2-'));
  const root = path.join(base, 'sessions');
  assert.equal(migrateLegacy({ legacyAuthDir: path.join(base, 'auth'), legacyPackFile: path.join(base, 'x.json'), root, backupDir: path.join(base, 'b') }).migrated, false);
  pairedSession(root, 'victor', '5521900000001');
  mkdirSync(path.join(base, 'auth'));
  writeFileSync(path.join(base, 'auth', 'creds.json'), '{"registered":true}');
  const r = migrateLegacy({ legacyAuthDir: path.join(base, 'auth'), legacyPackFile: path.join(base, 'x.json'), name: 'victor', root, backupDir: path.join(base, 'b') });
  assert.equal(r.migrated, false);
  assert.ok(existsSync(path.join(base, 'auth', 'creds.json')), 'auth/ antigo ficou onde estava');
});

test('nomes, números e máscara', () => {
  for (const ok of ['victor', 'joao', 'maria_2', 'ze-1']) assert.equal(isValidName(ok), true, ok);
  for (const bad of ['', '../x', 'a/b', 'Joao', '-x', 'a'.repeat(33), 'joão']) assert.equal(isValidName(bad), false, bad);
  assert.equal(cleanNumber('+55 (21) 99999-8888'), '5521999998888');
  assert.equal(cleanNumber('12345'), '');
  assert.equal(maskNumber('5521999998888'), '5521•••••8888');
  assert.equal(maskNumber(''), '?');
});

test('npm run list: status de cada sessão, sem mostrar o número inteiro', () => {
  const infos = [
    { name: 'victor', number: '5521999998888', paired: true, state: 'conectada', reason: '' },
    { name: 'joao', number: '5521900000002', paired: true, state: 'caída', reason: 'outra conexão abriu esta sessão (440)' },
    { name: 'maria', number: '5521900000004', paired: false, state: null, reason: '' }
  ];
  const on = formatList(infos, true, 123);
  assert.match(on, /Bot rodando \(PID 123\)/);
  assert.match(on, /victor\s+5521•••••8888\s+conectada/);
  assert.match(on, /joao\s+.*CAÍDA: outra conexão abriu esta sessão \(440\)/);
  assert.match(on, /maria\s+.*não pareada/);
  assert.ok(!on.includes('5521999998888'));
  const off = formatList(infos, false);
  assert.match(off, /Bot DESLIGADO/);
  assert.match(off, /victor\s+\S+\s+bot desligado/, 'com o bot desligado não diz "conectada"');
  assert.equal(statusText(infos[1], false), 'CAÍDA (bot desligado)');
  assert.match(formatList([], true, 1), /Nenhuma sessão/);
});

test('código de pareamento em letras grandes, 4 por linha', () => {
  const art = bigCode('ab12-zk90');
  const blocks = art.split('\n\n');
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].split('\n').length, 5);
  assert.ok(Math.max(...art.split('\n').map((l) => l.length)) <= 26, 'cabe no Termux em pé');
  assert.equal(bigLine('A').split('\n')[2], '█████');
});
