// Log do bot: mostra no terminal e grava em logs/bot.log (com data e hora), para ler depois quando der erro.
// O arquivo é girado ao passar de LOG_MAX_MB: bot.log -> bot.log.1 -> bot.log.2 (guarda 3 arquivos).
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export const LOG_FILE = path.join(config.logDir, 'bot.log');
const KEEP = 3;

let fileOk = true;
let checkCounter = 0;

function rotateIfNeeded() {
  if (++checkCounter % 50 !== 1) return; // não precisa olhar o tamanho a cada linha
  try {
    if (!existsSync(LOG_FILE) || statSync(LOG_FILE).size < config.logMaxBytes) return;
    for (let i = KEEP - 1; i >= 1; i--) {
      const from = i === 1 ? LOG_FILE : `${LOG_FILE}.${i - 1}`;
      if (existsSync(from)) renameSync(from, `${LOG_FILE}.${i}`);
    }
  } catch {
    /* se não der para girar, continua escrevendo no mesmo */
  }
}

function writeToFile(line) {
  if (!fileOk || !config.logToFile) return;
  try {
    mkdirSync(config.logDir, { recursive: true, mode: 0o700 });
    rotateIfNeeded();
    appendFileSync(LOG_FILE, `${line}\n`, { mode: 0o600 });
  } catch (err) {
    fileOk = false; // não derruba o bot se o armazenamento falhar
    console.error('Não consegui gravar o log em arquivo:', err.message);
  }
}

const stamp = () => {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const format = (args) =>
  args
    .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'object' ? JSON.stringify(a) : String(a)))
    .join(' ');

/** Linha normal: terminal (só a hora) + arquivo (data e hora). */
export function log(...args) {
  const text = format(args);
  if (!config.quietConsole) console.log(new Date().toLocaleTimeString('pt-BR'), text);
  writeToFile(`${stamp()} ${text}`);
}

/** Erro: no terminal a mensagem curta, no arquivo também o caminho completo do erro (stack). */
export function logError(context, err) {
  const short = err?.message || String(err);
  if (!config.quietConsole) console.log(new Date().toLocaleTimeString('pt-BR'), `${context}: ${short}`);
  // err.details: saída de erro completa do ffmpeg e o comando usado (só no arquivo, é longa).
  const details = err?.details ? `\n${String(err.details).replace(/^/gm, '    ')}` : '';
  writeToFile(`${stamp()} ERRO ${context}: ${err?.stack || short}${details}`);
}

/**
 * Log de uma sessão. Por privacidade, o bot só registra: nome da sessão, comando, tempo e erro.
 * Nunca vai para o log número de quem mandou, ID de conversa ou texto de mensagem.
 * detail(): dados técnicos da conversão (tamanho, fps...), só com LOG_DETAILS=true.
 */
export function sessionLogger(name) {
  const tag = `[${name}]`;
  return {
    log: (...args) => log(tag, ...args),
    logError: (context, err) => logError(`${tag} ${context}`, err),
    detail: (...args) => {
      if (config.logDetails) log(tag, '  ', ...args);
    }
  };
}
