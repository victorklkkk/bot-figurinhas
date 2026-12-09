// Trava de instância única: o arquivo bot.pid guarda o PID do bot que está rodando.
// Dois bots com a mesma sessão derrubam um ao outro (erro 440, connectionReplaced), então o segundo nem inicia.
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';

/** true se existe um processo vivo com esse PID. */
export function isRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // sinal 0 = só pergunta se o processo existe
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // existe, mas é de outro usuário
  }
}

/**
 * Tenta pegar a trava. Devolve { ok: true } ou { ok: false, pid } se outro bot já estiver rodando.
 * Um bot.pid que sobrou de um processo que morreu (sem apagar o arquivo) é substituído.
 */
export function acquireLock(file) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); // wx = falha se já existir
      return { ok: true };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    let pid = 0;
    try {
      pid = Number.parseInt(readFileSync(file, 'utf8').trim(), 10);
    } catch {
      /* arquivo sumiu ou ilegível: tenta de novo */
    }
    if (pid && pid !== process.pid && isRunning(pid)) return { ok: false, pid };
    try {
      unlinkSync(file); // trava velha
    } catch {
      /* outro processo já apagou */
    }
  }
  return { ok: false, pid: 0 };
}

/** Solta a trava, só se ela ainda for deste processo. */
export function releaseLock(file) {
  try {
    if (readFileSync(file, 'utf8').trim() === String(process.pid)) unlinkSync(file);
  } catch {
    /* já não existe */
  }
}

/** Espera (em segundos) antes da tentativa N de reconexão: 2, 4, 8, 16, 30, 30... */
export function reconnectDelay(attempt) {
  return Math.min(30, 2 ** Math.max(1, attempt));
}
