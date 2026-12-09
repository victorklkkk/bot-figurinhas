// Liga o bot: um processo só abre todas as sessões de sessions/<nome>/ (seu número + amigos).
// Novas sessões: npm run add -- <nome> <numero>. O "add"/"remove" avisa este processo com o sinal SIGUSR2.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import pino from 'pino';
import { config, ROOT } from './config.js';
import { acquireLock, releaseLock } from './lock.js';
import { LOG_FILE, log, logError } from './logger.js';
import { migrateLegacy, SessionManager } from './sessions.js';
import { pickNotifySession, UpdateWatcher } from './updates.js';

// Só um bot por vez (trava global): dois processos com as mesmas sessões derrubam um ao outro (erro 440).
const lock = acquireLock(config.pidFile);
if (!lock.ok) {
  log(lock.pid
    ? `O bot já está rodando (PID ${lock.pid}). Feche ele antes (Ctrl+C no outro terminal ou: kill ${lock.pid}).`
    : 'Não consegui criar o arquivo bot.pid. Confira se já existe outro bot rodando.');
  process.exit(1);
}
process.on('exit', () => releaseLock(config.pidFile));

// Logs internos do Baileys (no máximo "error", por privacidade) vão para logs/baileys.log.
function baileysLogger() {
  if (config.logLevel === 'silent' || !config.logToFile) return pino({ level: 'silent' });
  mkdirSync(config.logDir, { recursive: true, mode: 0o700 });
  return pino({ level: config.logLevel }, pino.destination({ dest: path.join(config.logDir, 'baileys.log'), mkdir: true, sync: false }));
}

const manager = new SessionManager({ logger: baileysLogger() });

let syncing = Promise.resolve();
/** Confere sessions/ (uma conferência por vez, mesmo com vários sinais seguidos). */
function sync() {
  syncing = syncing
    .then(() => manager.sync())
    .then((open) => {
      if (!open.length) log('Nenhuma sessão aberta. Crie uma com: npm run add -- <nome> <numero>');
    })
    .catch((err) => logError('erro ao conferir as sessões', err));
  return syncing;
}

process.on('unhandledRejection', (err) => logError('erro inesperado', err));
process.on('uncaughtException', (err) => {
  logError('erro fatal', err);
  manager.stopAll();
  process.exit(1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    manager.stopAll();
    log('Bot desligado.');
    process.exit(0);
  });
}
// "npm run add/remove" avisa que algo mudou em sessions/.
process.on('SIGUSR2', () => {
  log('Aviso recebido: conferindo as sessões...');
  sync();
});

log(`Iniciando bot. Log em ${config.logToFile ? LOG_FILE : '(desligado)'}`);
try {
  const result = migrateLegacy();
  if (result.migrated) {
    log(`Sessão antiga (auth/) movida para sessions/${result.name}/ sem precisar parear de novo. Backup em backup-antes-sessoes/.`);
  }
} catch (err) {
  logError('Não consegui migrar a sessão antiga (auth/). Nada foi apagado; confira as pastas', err);
}
log(`Só respondo no chat "Você" de cada número. Mande ${config.prefix}menu lá.`);
sync();

// Aviso de atualização: confere o GitHub 30 s depois de ligar (dá tempo de conectar) e a cada 6 h.
// A mensagem vai só para a sessão dona (nunca para amigos pareados neste celular).
if (config.updateCheck) {
  const watcher = new UpdateWatcher({
    root: ROOT,
    stateFile: path.join(config.dataDir, 'update.json'),
    branch: config.updateBranch,
    intervalMs: config.updateCheckMs,
    log,
    notify: async (text) => {
      const name = pickNotifySession([...manager.sessions.keys()], { configured: config.updateNotifySession, legacy: config.legacySessionName });
      const session = name ? manager.sessions.get(name) : null;
      if (session?.state !== 'conectada') return false;
      return session.bot.notifyOwner(text);
    }
  });
  watcher.start();
}
// Mantém o processo vivo mesmo sem nenhuma sessão aberta (esperando um "npm run add").
setInterval(() => {}, 1 << 30);
