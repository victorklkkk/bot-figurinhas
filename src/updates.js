// Aviso de atualização: ao ligar e a cada 6 h, compara o commit local com o último do main no GitHub
// (git fetch silencioso). Se houver versão nova, manda UMA mensagem no chat "Você" do dono (no máximo um
// aviso por versão; o último avisado fica em data/update.json). O painel mostra "ATUALIZAÇÃO DISPONÍVEL".
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const UPDATE_MESSAGE = 'Atualização disponível. Abra o Termux, digite bot e escolha [6].';
/** Se a sessão dona ainda não conectou, tenta avisar de novo depois disto (em vez de esperar 6 h). */
const RETRY_MS = 5 * 60 * 1000;

function git(args, { cwd, gitBin = 'git', timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    execFile(gitBin, args, { cwd, timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || '').trim() });
    });
  });
}

/**
 * { available, local, remote } — available só quando o GitHub tem commits que este celular não tem.
 * Celular à frente do GitHub (commits ainda não publicados, como no celular do dono) não é "atualização".
 */
export async function checkForUpdate({ root, branch = 'main', remote = 'origin', gitBin = 'git' }) {
  if (!existsSync(path.join(root, '.git'))) return { available: false, reason: 'pasta sem git' };
  const opts = { cwd: root, gitBin };
  const fetched = await git(['fetch', '--quiet', remote, branch], opts);
  if (fetched.code !== 0) return { available: false, reason: 'sem acesso ao GitHub' };
  const local = (await git(['rev-parse', 'HEAD'], opts)).stdout;
  const remoteSha = (await git(['rev-parse', `refs/remotes/${remote}/${branch}`], opts)).stdout;
  if (!local || !remoteSha) return { available: false, reason: 'não achei os commits' };
  if (local === remoteSha) return { available: false, local, remote: remoteSha };
  // 0 = o commit do GitHub já está no histórico local (em dia ou à frente); 1 = falta baixar.
  const ancestor = await git(['merge-base', '--is-ancestor', remoteSha, local], opts);
  return { available: ancestor.code === 1, local, remote: remoteSha };
}

/** Sessão que recebe o aviso: a configurada; senão a única; senão a "dona" (LEGACY_SESSION_NAME). */
export function pickNotifySession(names, { configured = '', legacy = '' } = {}) {
  if (configured) return names.includes(configured) ? configured : null;
  if (names.length === 1) return names[0];
  return names.includes(legacy) ? legacy : null;
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

export class UpdateWatcher {
  /**
   * notify(text) -> true se a mensagem saiu (false = sessão dona desconectada: tenta de novo em 5 min).
   */
  constructor({ root, stateFile, branch = 'main', intervalMs = 6 * 60 * 60 * 1000, check = checkForUpdate, notify, log = () => {} }) {
    this.root = root;
    this.stateFile = stateFile;
    this.branch = branch;
    this.intervalMs = intervalMs;
    this.check = check;
    this.notify = notify;
    this.log = log;
    this.running = false;
    this.timers = [];
  }

  start(firstDelayMs = 30_000) {
    const first = setTimeout(() => this.run(), firstDelayMs);
    const every = setInterval(() => this.run(), this.intervalMs);
    first.unref?.();
    every.unref?.();
    this.timers.push(first, every);
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  saveState(state) {
    mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(`${this.stateFile}.tmp`, this.stateFile);
  }

  /** Uma conferência. Devolve o estado salvo. */
  async run() {
    if (this.running) return null;
    this.running = true;
    try {
      const result = await this.check({ root: this.root, branch: this.branch });
      const state = { ...readJson(this.stateFile), checkedAt: new Date().toISOString(), available: Boolean(result.available) };
      if (result.local) state.local = result.local;
      if (result.remote) state.remote = result.remote;
      if (result.available && state.notified !== result.remote) {
        let sent = false;
        try {
          sent = await this.notify(UPDATE_MESSAGE);
        } catch (err) {
          this.log(`atualização: não consegui avisar (${err.message})`);
        }
        if (sent) {
          state.notified = result.remote;
          this.log(`atualização disponível (${result.remote.slice(0, 7)}): dono avisado no chat "Você".`);
        } else {
          const retry = setTimeout(() => this.run(), RETRY_MS);
          retry.unref?.();
          this.timers.push(retry);
        }
      }
      this.saveState(state);
      return state;
    } catch (err) {
      this.log(`atualização: não consegui conferir (${err.message})`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
