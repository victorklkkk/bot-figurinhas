// Comandos de terminal das sessões:
//   npm run add -- <nome> <numero>   cria a sessão e mostra o código de pareamento grande
//   npm run list                     lista as sessões e o status
//   npm run remove -- <nome>         desconecta do WhatsApp e apaga a sessão
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import { DisconnectReason } from '@whiskeysockets/baileys';
import pino from 'pino';
import { bigCode } from './bigtext.js';
import { config } from './config.js';
import { isRunning } from './lock.js';
import {
  cleanNumber, describeSession, isPaired, isValidName, listSessionNames, logoutFresh, maskNumber, openSocket, sessionPaths, writeJson, writeStatus
} from './sessions.js';

const PAIR_TIMEOUT_MS = 3 * 60 * 1000;
// Chamado pelo painel (painel-bot.sh): mensagens sem comandos npm, para quem não é programador.
const FROM_PANEL = process.env.BOT_PAINEL === '1';
const silent = pino({ level: 'silent' });

const STATE_TEXT = {
  conectada: 'conectada',
  conectando: 'conectando…',
  reconectando: 'reconectando…',
  caída: 'CAÍDA',
  desconectada: 'DESCONECTADA',
  parada: 'parada'
};

/** PID do bot rodando, ou 0. */
export function runningBotPid(pidFile = config.pidFile) {
  try {
    const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    return isRunning(pid) ? pid : 0;
  } catch {
    return 0;
  }
}

/** Avisa o bot rodando que sessions/ mudou. Devolve true se havia bot para avisar. */
function notifyBot() {
  const pid = runningBotPid();
  if (!pid) return false;
  try {
    process.kill(pid, 'SIGUSR2');
    return true;
  } catch {
    return false;
  }
}

/** Texto do status de uma sessão para a tabela do "list". */
export function statusText(info, botRunning) {
  if (!info.paired) return 'não pareada';
  const state = STATE_TEXT[info.state] || 'sem status';
  if (!botRunning) {
    // Com o bot desligado, "conectada" seria mentira: mostra o último estado só como referência.
    return info.state === 'caída' || info.state === 'desconectada' ? `${state} (bot desligado)` : 'bot desligado';
  }
  return info.reason && info.state !== 'conectada' ? `${state}: ${info.reason}` : state;
}

const pad = (text, width) => {
  const s = String(text);
  return s + ' '.repeat(Math.max(0, width - [...s].length));
};

/** Tabela do "npm run list". */
export function formatList(infos, botRunning, botPid = 0) {
  const lines = [botRunning ? `Bot rodando (PID ${botPid}).` : 'Bot DESLIGADO (ligue com: npm start).', ''];
  if (!infos.length) {
    lines.push('Nenhuma sessão. Crie com: npm run add -- <nome> <numero>');
    return lines.join('\n');
  }
  const rows = infos.map((i) => [i.name, maskNumber(i.number), statusText(i, botRunning)]);
  const widths = [0, 1].map((col) => Math.max(col ? 6 : 4, ...rows.map((r) => [...r[col]].length)));
  lines.push(`${pad('NOME', widths[0])}  ${pad('NÚMERO', widths[1])}  STATUS`);
  for (const r of rows) lines.push(`${pad(r[0], widths[0])}  ${pad(r[1], widths[1])}  ${r[2]}`);
  return lines.join('\n');
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

// ---------- list ----------

function list() {
  const pid = runningBotPid();
  console.log(`\n${formatList(listSessionNames().map((n) => describeSession(n)), Boolean(pid), pid)}\n`);
}

// ---------- add ----------

async function add(name, rawNumber) {
  if (!name || !rawNumber) fail('Uso: npm run add -- <nome> <numero>\n  Ex.: npm run add -- joao 5521999998888');
  name = String(name).toLowerCase();
  if (!isValidName(name)) fail('Nome inválido. Use letras minúsculas, números, - ou _ (até 32). Ex.: joao, maria_2');
  const number = cleanNumber(rawNumber);
  if (!number) fail('Número inválido. Use DDI + DDD + número, só dígitos. Ex.: 5521999998888');

  for (const other of listSessionNames()) {
    if (other !== name && describeSession(other).number === number) fail(`Esse número já está na sessão "${other}".`);
  }
  const p = sessionPaths(name);
  if (isPaired(name)) fail(`A sessão "${name}" já existe e está pareada. Para refazer: npm run remove -- ${name}`);

  // Sessão nova (ou pareamento anterior que não terminou): começa do zero.
  rmSync(p.auth, { recursive: true, force: true });
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  writeJson(p.meta, { number, createdAt: new Date().toISOString() });
  writeStatus(name, 'parada', 'pareando');

  let finished = false;
  const cleanupIfUnpaired = () => {
    if (!finished && !isPaired(name)) rmSync(p.dir, { recursive: true, force: true });
  };
  process.on('SIGINT', () => {
    cleanupIfUnpaired();
    console.log('\nCancelado. Nada foi salvo.');
    process.exit(130);
  });

  console.log(`\nPareando a sessão "${name}" (${maskNumber(number)})...`);
  const ok = await pair(p.auth, number);
  finished = true;
  if (!ok) {
    rmSync(p.dir, { recursive: true, force: true });
    fail(`Não pareou (tempo esgotado ou código recusado). Nada foi salvo. ${FROM_PANEL ? 'Escolha a opção 1 de novo' : 'Rode o comando de novo'} para outro código.`);
  }
  writeStatus(name, 'parada', 'pareada, esperando o bot');
  console.log(`\n✔ Sessão "${name}" pareada!`);
  if (notifyBot()) console.log(FROM_PANEL ? '  O bot já está ligado e vai começar a responder neste número.' : '  O bot que está rodando já vai abrir esta sessão (confira com: npm run list).');
  else if (!FROM_PANEL) console.log('  O bot está desligado. Ligue com: npm start');
  console.log(`  A pessoa usa mandando ${config.prefix}menu no chat "Você" (conversa com ela mesma) no WhatsApp dela.\n`);
  process.exit(0);
}

/** Conecta, pede o código de pareamento e espera a pessoa digitar no celular. */
function pair(authDir, number) {
  return new Promise((resolve) => {
    let done = false;
    let codeShown = false;
    let reconnects = 0;
    let sock;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        sock?.end?.(undefined);
      } catch {
        /* já fechado */
      }
      // Dá um instante para o Baileys terminar de gravar as chaves (creds.update).
      setTimeout(() => resolve(ok), 1500);
    };
    const timer = setTimeout(() => {
      console.log('\nTempo esgotado (3 min) sem confirmar o código.');
      finish(false);
    }, PAIR_TIMEOUT_MS);

    const connect = async () => {
      sock = await openSocket({ authDir, logger: silent, getMessage: async () => undefined });
      const current = sock;
      current.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (done || current !== sock) return;
        if (qr && !codeShown && !current.authState.creds.registered) {
          codeShown = true;
          try {
            const code = await current.requestPairingCode(number);
            showCode(code);
          } catch (err) {
            console.log(`Não consegui pedir o código: ${err.message}`);
            finish(false);
          }
        }
        if (connection === 'open') return finish(true);
        if (connection === 'close') {
          const status = lastDisconnect?.error?.output?.statusCode;
          // Logo depois de digitar o código o WhatsApp pede para reconectar (515): é o fim normal do pareamento.
          if ((status === DisconnectReason.restartRequired || current.authState.creds.registered) && reconnects++ < 5) {
            connect().catch(() => finish(false));
            return;
          }
          if (status === DisconnectReason.loggedOut) return finish(false);
          if (!codeShown && reconnects++ < 5) {
            connect().catch(() => finish(false)); // caiu antes de mostrar o código: tenta de novo
            return;
          }
          console.log(`Conexão caiu durante o pareamento (código ${status ?? '?'}).`);
          finish(false);
        }
      });
    };
    connect().catch((err) => {
      console.log(`Não consegui conectar: ${err.message}`);
      finish(false);
    });
  });
}

function showCode(code) {
  const pretty = String(code).match(/.{1,4}/g)?.join('-') || code;
  console.log(`\nCÓDIGO DE PAREAMENTO:\n\n${bigCode(code)}\n\n      ${pretty}\n`);
  console.log('No celular desse número:');
  console.log('  1. WhatsApp > ⋮ (ou Configurações) > Dispositivos conectados');
  console.log('  2. Conectar dispositivo > Conectar com número de telefone');
  console.log('  3. Digite o código acima. Você tem cerca de 3 minutos.\n');
  console.log('Esperando a confirmação... (Ctrl+C cancela)');
}

// ---------- remove ----------

async function confirm(question) {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(question);
  rl.close();
  return /^s(im)?$/i.test(answer.trim());
}

async function remove(name, ...flags) {
  if (!name) fail('Uso: npm run remove -- <nome>');
  name = String(name).toLowerCase();
  if (!isValidName(name)) fail('Nome inválido.');
  const p = sessionPaths(name);
  if (!existsSync(p.dir)) fail(`Não existe a sessão "${name}". Veja as sessões com: npm run list`);
  const info = describeSession(name);

  const yes = flags.some((f) => /^(-y|--sim|--yes)$/.test(f));
  if (!yes && !(await confirm(`Desconectar e APAGAR a sessão "${name}" (${maskNumber(info.number)})? Isso não tem volta. [s/N] `))) {
    console.log('Nada foi feito.');
    process.exit(0);
  }

  const pid = runningBotPid();
  if (pid) {
    // O bot rodando é quem desconecta (ele tem a conexão aberta): marca a pasta e avisa.
    writeFileSync(p.removeFlag, '', { mode: 0o600 });
    notifyBot();
    console.log('Pedindo ao bot para desconectar...');
    for (let i = 0; i < 60 && existsSync(p.dir); i++) await new Promise((r) => setTimeout(r, 500));
    if (existsSync(p.dir)) fail(`O bot não confirmou em 30s. Confira logs/bot.log e rode de novo.`);
  } else {
    console.log('Desconectando do WhatsApp...');
    const ok = await logoutFresh(p.auth, { logger: silent }).catch(() => false);
    if (!ok) console.log('  (não consegui confirmar no WhatsApp; se ainda aparecer em "Dispositivos conectados", remova por lá)');
    rmSync(p.dir, { recursive: true, force: true });
  }
  console.log(`✔ Sessão "${name}" removida.\n`);
  process.exit(0);
}

// ---------- main ----------

// Só roda quando chamado pelo terminal (os testes importam as funções acima sem executar nada).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  const commands = { add, list, remove };
  if (!commands[command]) fail('Comandos: add <nome> <numero> · list · remove <nome>');
  Promise.resolve(commands[command](...args)).catch((err) => fail(err.message));
}
