// Várias sessões (números) num processo só. Cada uma em sessions/<nome>/:
//   auth/         chaves do WhatsApp (quem tiver esta pasta controla o número!)
//   packs.json    pacote/autor do !pack
//   tmp/          arquivos de cada pedido (apagados depois do envio)
//   session.json  número e data de criação
//   status.json   conectada / caída / desconectada (lido pelo "npm run list")
// Se uma sessão cair com 440 ou for desconectada (loggedOut), só ela para; as outras seguem.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import { config } from './config.js';
import { StickerBot } from './bot.js';
import { reconnectDelay } from './lock.js';
import { log, logError } from './logger.js';

export const NAME_RULE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Nome de sessão válido: letras minúsculas, números, - e _ (até 32). Vira nome de pasta, então nada de "../". */
export function isValidName(name) {
  return NAME_RULE.test(String(name || ''));
}

/** Número com DDI e DDD, só dígitos (10 a 15). */
export function cleanNumber(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
}

/** 5521999998888 -> 5521•••••8888 (o número inteiro não aparece na tela nem no log). */
export function maskNumber(number) {
  const d = String(number || '');
  if (d.length < 8) return d ? '•••' : '?';
  return `${d.slice(0, 4)}${'•'.repeat(d.length - 8)}${d.slice(-4)}`;
}

export function sessionPaths(name, root = config.sessionsDir) {
  const dir = path.join(root, name);
  return {
    dir,
    auth: path.join(dir, 'auth'),
    creds: path.join(dir, 'auth', 'creds.json'),
    packs: path.join(dir, 'packs.json'),
    tmp: path.join(dir, 'tmp'),
    meta: path.join(dir, 'session.json'),
    status: path.join(dir, 'status.json'),
    removeFlag: path.join(dir, 'REMOVER')
  };
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** Grava JSON de uma vez (arquivo .tmp + rename): não corrompe se o celular desligar no meio. */
export function writeJson(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

/** A sessão terminou o pareamento? (só essas são abertas pelo bot; as outras estão no meio do "npm run add") */
export function isPaired(name, root = config.sessionsDir) {
  return readJson(sessionPaths(name, root).creds)?.registered === true;
}

/** Nomes das sessões existentes (pastas válidas dentro de sessions/), em ordem alfabética. */
export function listSessionNames(root = config.sessionsDir) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && isValidName(d.name))
    .map((d) => d.name)
    .sort();
}

/** Resumo de uma sessão para o "npm run list". */
export function describeSession(name, root = config.sessionsDir) {
  const p = sessionPaths(name, root);
  const meta = readJson(p.meta) || {};
  const status = readJson(p.status) || {};
  const creds = readJson(p.creds);
  const number = meta.number || creds?.me?.id?.split(':')[0]?.split('@')[0] || '';
  return { name, number, paired: creds?.registered === true, state: status.state || null, reason: status.reason || '', since: status.since || meta.createdAt || null };
}

export function writeStatus(name, state, reason = '', root = config.sessionsDir) {
  try {
    writeJson(sessionPaths(name, root).status, { state, reason, since: new Date().toISOString() });
  } catch {
    /* status é só informativo */
  }
}

/**
 * Migra a sessão antiga (auth/ + data/packs.json, de antes das várias sessões) para sessions/<nome>/,
 * sem precisar parear de novo: é só mover a pasta. Antes de mover, garante um backup em backup-antes-sessoes/.
 * Não faz nada se não houver auth/ antigo ou se a sessão de destino já existir.
 */
export function migrateLegacy({
  legacyAuthDir = config.legacyAuthDir,
  legacyPackFile = config.legacyPackFile,
  name = config.legacySessionName,
  root = config.sessionsDir,
  backupDir = config.backupDir
} = {}) {
  const legacyCreds = readJson(path.join(legacyAuthDir, 'creds.json'));
  if (!legacyCreds) return { migrated: false, reason: 'sem auth/ antigo' };
  const p = sessionPaths(name, root);
  if (existsSync(p.auth)) return { migrated: false, reason: `sessions/${name}/auth já existe (auth/ antigo ficou onde estava)` };

  // Backup antes de mover (se ainda não existir).
  const backupAuth = path.join(backupDir, 'auth');
  if (!existsSync(path.join(backupAuth, 'creds.json'))) {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    cpSync(legacyAuthDir, backupAuth, { recursive: true, preserveTimestamps: true });
    if (existsSync(legacyPackFile)) cpSync(legacyPackFile, path.join(backupDir, 'packs.json'), { preserveTimestamps: true });
  }

  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  renameSync(legacyAuthDir, p.auth);
  if (existsSync(legacyPackFile) && !existsSync(p.packs)) renameSync(legacyPackFile, p.packs);
  const number = String(legacyCreds.me?.id || '').split(':')[0].split('@')[0];
  writeJson(p.meta, { number, createdAt: new Date().toISOString(), migratedFrom: 'auth/' });
  return { migrated: true, name, number };
}

// ---------- socket ----------

let cachedVersion;
/** Versão do WhatsApp Web: busca uma vez só para todas as sessões. */
export async function waVersion() {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    ({ version: cachedVersion } = await fetchLatestBaileysVersion());
  } catch {
    cachedVersion = null; // usa a versão embutida no Baileys
  }
  return cachedVersion;
}

/** Abre o socket do Baileys de uma pasta auth. */
export async function openSocket({ authDir, logger, getMessage }) {
  await mkdir(authDir, { recursive: true, mode: 0o700 });
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const version = await waVersion();
  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger,
    browser: Browsers.ubuntu('Chrome'),
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    markOnlineOnConnect: false,
    syncFullHistory: false,
    // Privacidade: não pede o histórico de conversas ao conectar.
    shouldSyncHistoryMessage: () => false,
    getMessage
  });
  sock.ev.on('creds.update', saveCreds);
  return sock;
}

const statusOf = (lastDisconnect) => lastDisconnect?.error?.output?.statusCode;

/**
 * Abre uma conexão só para desconectar o aparelho (logout). Usado quando a sessão não está conectada
 * (bot desligado ou sessão caída). Devolve true se o WhatsApp confirmou, false se não deu (ex.: já desconectada).
 */
export async function logoutFresh(authDir, { logger, createSocket = openSocket, timeoutMs = 25_000 } = {}) {
  if (!readJson(path.join(authDir, 'creds.json'))?.registered) return false;
  const sock = await createSocket({ authDir, logger, getMessage: async () => undefined });
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock.end?.(undefined);
      } catch {
        /* já fechado */
      }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.ev.on('connection.update', async ({ connection }) => {
      if (connection === 'open') {
        try {
          await sock.logout();
          finish(true);
        } catch {
          finish(false);
        }
      } else if (connection === 'close') finish(false);
    });
  });
}

/** Uma sessão rodando: socket + bot + reconexão própria. */
export class Session {
  constructor(name, { root = config.sessionsDir, logger, createSocket = openSocket, botOptions = {} } = {}) {
    this.name = name;
    this.paths = sessionPaths(name, root);
    this.root = root;
    this.logger = logger;
    this.createSocket = createSocket;
    this.bot = new StickerBot({ name, packFile: this.paths.packs, tmpDir: this.paths.tmp, ...botOptions });
    this.sock = null;
    this.retries = 0;
    this.state = 'parada';
    this.stopped = false;
    this.removing = false;
    this.timer = null;
    this.firstStart = true;
  }

  setState(state, reason = '') {
    this.state = state;
    writeStatus(this.name, state, reason, this.root);
  }

  async start() {
    if (this.stopped) return;
    // Só limpa sobras de pedidos antigos na primeira vez: numa reconexão pode ter pedido em andamento.
    if (this.firstStart) await rm(this.paths.tmp, { recursive: true, force: true });
    this.firstStart = false;
    await mkdir(this.paths.tmp, { recursive: true, mode: 0o700 });
    if (this.state !== 'conectada') this.setState('conectando');

    const sock = await this.createSocket({ authDir: this.paths.auth, logger: this.logger, getMessage: async (key) => this.bot.getSentMessage(key.id) });
    this.sock = sock;
    this.bot.attach(sock);

    sock.ev.on('connection.update', (update) => this.onConnection(sock, update));
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' || sock !== this.sock) return;
      for (const msg of messages) {
        this.bot.handle(msg).catch((err) => logError(`[${this.name}] erro ao tratar mensagem`, err));
      }
    });
  }

  onConnection(sock, { connection, lastDisconnect }) {
    if (sock !== this.sock) return; // evento de um socket antigo
    if (connection === 'open') {
      this.retries = 0;
      this.setState('conectada');
      log(`[${this.name}] conectada (${maskNumber(sock.user?.id?.split(':')[0])}).`);
      return;
    }
    if (connection !== 'close') return;

    const status = statusOf(lastDisconnect);
    if (this.removing || this.stopped) return; // remoção/desligamento pedido por nós

    if (status === DisconnectReason.loggedOut) {
      this.halt('desconectada', 'o WhatsApp desconectou este aparelho (loggedOut)');
      log(`[${this.name}] CAIU: desconectada pelo WhatsApp (loggedOut). As outras sessões seguem. Para parear de novo: npm run remove -- ${this.name} e depois npm run add.`);
      return;
    }
    if (status === DisconnectReason.connectionReplaced) {
      // Outra instância abriu a mesma sessão. Reconectar viraria briga infinita entre as duas.
      this.halt('caída', 'outra conexão abriu esta sessão (440)');
      log(`[${this.name}] CAIU: outra conexão abriu esta sessão (440). As outras sessões seguem. Feche a outra e reinicie o bot.`);
      return;
    }
    if (status === DisconnectReason.restartRequired) {
      this.start().catch((err) => logError(`[${this.name}] falha ao reiniciar a conexão`, err));
      return;
    }
    this.retries += 1;
    const wait = reconnectDelay(this.retries);
    this.setState('reconectando', `código ${status ?? '?'}`);
    log(`[${this.name}] conexão caiu (${status ?? 'sem código'}). Tentativa ${this.retries}: reconectando em ${wait}s...`);
    this.timer = setTimeout(() => this.start().catch((err) => logError(`[${this.name}] falha ao reconectar`, err)), wait * 1000);
    this.timer.unref?.();
  }

  /** Para só esta sessão (sem tentar reconectar). */
  halt(state, reason) {
    this.stopped = true;
    clearTimeout(this.timer);
    this.setState(state, reason);
    try {
      this.sock?.end?.(undefined);
    } catch {
      /* já fechado */
    }
  }

  /** Desliga sem desconectar o aparelho (o bot vai ligar de novo depois). */
  stop() {
    if (this.stopped) return;
    this.halt('parada', 'bot desligado');
  }

  /** Desconecta o aparelho do WhatsApp (some de "Dispositivos conectados"). */
  async logout() {
    this.removing = true;
    this.stopped = true;
    clearTimeout(this.timer);
    try {
      await this.sock?.logout?.();
    } catch (err) {
      logError(`[${this.name}] não consegui desconectar no WhatsApp (a pasta será apagada mesmo assim)`, err);
    }
    try {
      this.sock?.end?.(undefined);
    } catch {
      /* já fechado */
    }
  }
}

/** Todas as sessões do processo. */
export class SessionManager {
  constructor({ root = config.sessionsDir, logger, createSocket = openSocket, botOptions = {} } = {}) {
    this.root = root;
    this.logger = logger;
    this.createSocket = createSocket;
    this.botOptions = botOptions;
    this.sessions = new Map();
  }

  async open(name) {
    if (this.sessions.has(name)) return this.sessions.get(name);
    const session = new Session(name, { root: this.root, logger: this.logger, createSocket: this.createSocket, botOptions: this.botOptions });
    this.sessions.set(name, session);
    try {
      await session.start();
    } catch (err) {
      session.halt('caída', `erro ao abrir: ${err.message}`);
      logError(`[${name}] não consegui abrir a sessão (as outras seguem)`, err);
    }
    return session;
  }

  /**
   * Confere a pasta sessions/: abre sessões novas já pareadas e remove as marcadas com REMOVER.
   * Chamado ao ligar e quando o "npm run add/remove" avisa o bot (sinal SIGUSR2).
   */
  async sync() {
    const names = listSessionNames(this.root);
    for (const name of names) {
      const p = sessionPaths(name, this.root);
      if (existsSync(p.removeFlag)) {
        await this.remove(name);
        continue;
      }
      if (this.sessions.has(name)) continue;
      if (!isPaired(name, this.root)) {
        log(`[${name}] ainda não pareada: ignorando (termine com npm run add -- ${name} <numero>).`);
        continue;
      }
      await this.open(name);
    }
    // Pasta apagada à mão com o bot rodando: fecha a sessão.
    for (const [name, session] of this.sessions) {
      if (!names.includes(name)) {
        session.stop();
        this.sessions.delete(name);
        log(`[${name}] pasta sumiu: sessão fechada.`);
      }
    }
    return [...this.sessions.keys()];
  }

  /** Desconecta do WhatsApp e apaga sessions/<nome>/. */
  async remove(name) {
    const session = this.sessions.get(name);
    if (session?.state === 'conectada') {
      await session.logout();
    } else {
      session?.stop();
      await logoutFresh(sessionPaths(name, this.root).auth, { logger: this.logger, createSocket: this.createSocket }).catch(() => false);
    }
    this.sessions.delete(name);
    rmSync(sessionPaths(name, this.root).dir, { recursive: true, force: true });
    log(`[${name}] sessão removida.`);
  }

  stopAll() {
    for (const session of this.sessions.values()) session.stop();
  }
}
