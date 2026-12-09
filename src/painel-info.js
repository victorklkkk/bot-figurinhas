// Informações para o painel (painel-bot.sh). Imprime linhas CHAVE=valor, que o painel lê sem eval.
// De propósito não importa o Baileys (sessions.js/cli.js): só config + JSON, para o menu abrir rápido no celular.
//
// Instalação de amigo = uma sessão só (o dono do celular). A sessão usada pelo painel é:
//   a primeira sessão pareada; senão a primeira pasta de sessions/; senão "eu" (criada na opção 1).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { isRunning } from './lock.js';

const NAME_RULE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEFAULT_SESSION = 'eu';

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** 5521999998888 -> 5521•••••8888 (igual ao maskNumber de sessions.js). */
function maskNumber(number) {
  const d = String(number || '');
  if (d.length < 8) return d ? '•••' : '';
  return `${d.slice(0, 4)}${'•'.repeat(d.length - 8)}${d.slice(-4)}`;
}

function sessionInfo(name) {
  const dir = path.join(config.sessionsDir, name);
  const meta = readJson(path.join(dir, 'session.json')) || {};
  const status = readJson(path.join(dir, 'status.json')) || {};
  const creds = readJson(path.join(dir, 'auth', 'creds.json'));
  const number = meta.number || creds?.me?.id?.split(':')[0]?.split('@')[0] || '';
  return { name, number, paired: creds?.registered === true, state: status.state || '', reason: status.reason || '', since: status.since || '' };
}

function botPid() {
  try {
    const pid = Number.parseInt(readFileSync(config.pidFile, 'utf8').trim(), 10);
    return isRunning(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

const names = existsSync(config.sessionsDir)
  ? readdirSync(config.sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory() && NAME_RULE.test(d.name)).map((d) => d.name).sort()
  : [];
const infos = names.map(sessionInfo);
const chosen = infos.find((i) => i.paired) || infos[0] || { name: DEFAULT_SESSION, number: '', paired: false, state: '', reason: '', since: '' };
const sinceMs = Date.parse(chosen.since);

// Valores sem quebra de linha (o painel lê uma linha por chave).
const clean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ');
const out = {
  SESSAO: chosen.name,
  PAREADO: chosen.paired ? 1 : 0,
  NUMERO: maskNumber(chosen.number),
  ESTADO: chosen.state,
  MOTIVO: chosen.reason,
  DESDE_S: Number.isFinite(sinceMs) ? Math.max(0, Math.round((Date.now() - sinceMs) / 1000)) : '',
  TOTAL_SESSOES: infos.length,
  PID: botPid(),
  PIDFILE: config.pidFile,
  LOGFILE: path.join(config.logDir, 'bot.log')
};
process.stdout.write(`${Object.entries(out).map(([k, v]) => `${k}=${clean(v)}`).join('\n')}\n`);
