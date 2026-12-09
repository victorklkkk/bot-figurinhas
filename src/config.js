// Configurações do bot. Tudo pode ser trocado no arquivo .env (veja .env.example).
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;

const num = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const bool = (value, fallback) => (value === undefined || value === '' ? fallback : /^(1|true|sim|yes)$/i.test(value));
const nonNegative = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const LOG_LEVELS = ['silent', 'fatal', 'error'];

export const config = Object.freeze({
  // Prefixo dos comandos: !fig, !figsom... (não use PREFIX: no Termux essa variável já existe)
  prefix: env.BOT_PREFIX || '!',

  // Privacidade: cada sessão só obedece ao próprio dono, no chat "Você" (conversa consigo mesmo).
  // Mensagens de qualquer outra conversa são descartadas sem ler, sem baixar e sem log.

  // Nome do pacote e autor que aparecem ao tocar na figurinha.
  packName: env.PACK_NAME || 'vt',
  packAuthor: env.PACK_AUTHOR || 'victorklkk',

  // Figurinha animada comum: duração máxima e peso máximo do WebP.
  stickerMaxSeconds: num(env.STICKER_MAX_SECONDS, 10),
  stickerMaxBytes: num(env.STICKER_MAX_KB, 500) * 1024,
  // Esforço de compressão do WebP animado (0-6). 6 pesa ~1% menos que 5, mas no celular é ~25x mais lento
  // (minutos por figurinha). 5 é o melhor equilíbrio.
  webpCompressionLevel: /^[0-6]$/.test(String(env.WEBP_COMPRESSION_LEVEL ?? '').trim()) ? Number(env.WEBP_COMPRESSION_LEVEL) : 5,

  // Figurinha com som: duração máxima e peso total (figurinha + áudio). Acima de ~1 MB o WhatsApp
  // não deixa reencaminhar a figurinha.
  soundMaxSeconds: num(env.SOUND_MAX_SECONDS, 10),
  soundMaxTotalBytes: num(env.SOUND_MAX_TOTAL_KB, 950) * 1024,
  audioBitrateK: num(env.AUDIO_BITRATE_K, 32),

  // Vídeo/foto "quase quadrado" (diferença entre largura e altura de até 8%) não é cortado nem ganha
  // bordas: só é redimensionado para 512x512.
  nearSquareTolerance: Number.isFinite(Number(env.NEAR_SQUARE_PERCENT)) && env.NEAR_SQUARE_PERCENT !== undefined && env.NEAR_SQUARE_PERCENT !== ''
    ? Math.max(0, Number(env.NEAR_SQUARE_PERCENT)) / 100
    : 0.08,

  // Limites de uso, para o celular não travar e o número não parecer spam.
  maxDownloadBytes: num(env.MAX_DOWNLOAD_MB, 40) * 1024 * 1024,
  cooldownSeconds: num(env.COOLDOWN_SECONDS, 8),
  maxQueue: num(env.MAX_QUEUE, 10),
  // Disjuntor contra loop/spam: máximo de figurinhas por minuto. Passou disso, o bot recusa em silêncio.
  maxJobsPerMinute: num(env.MAX_JOBS_PER_MINUTE, 6),
  pendingTimeoutSeconds: num(env.PENDING_TIMEOUT_SECONDS, 120),

  // Uma pasta por número: sessions/<nome>/{auth,packs.json,tmp,session.json,status.json}
  sessionsDir: path.resolve(ROOT, env.SESSIONS_DIR || 'sessions'),
  // Sessão antiga (de antes das várias sessões): migrada uma vez para sessions/<LEGACY_SESSION_NAME>/
  legacyAuthDir: path.resolve(ROOT, env.AUTH_DIR || 'auth'),
  legacyPackFile: path.resolve(ROOT, env.DATA_DIR || 'data', 'packs.json'),
  legacySessionName: env.LEGACY_SESSION_NAME || 'victor',
  backupDir: path.join(ROOT, 'backup-antes-sessoes'),
  // Trava de instância única: um processo só abre todas as sessões.
  pidFile: path.resolve(ROOT, env.PID_FILE || 'bot.pid'),

  // Anti-ban: espera aleatória antes de cada mensagem que o bot manda (ms).
  replyDelayMinMs: nonNegative(env.REPLY_DELAY_MIN_MS, 1000),
  replyDelayMaxMs: nonNegative(env.REPLY_DELAY_MAX_MS, 3000),
  ffmpeg: env.FFMPEG_BIN || 'ffmpeg',
  ffprobe: env.FFPROBE_BIN || 'ffprobe',
  // Log interno do Baileys: no máximo "error". Nos níveis info/debug ele grava conteúdo de mensagens de
  // todas as conversas, o que este bot nunca deve fazer.
  logLevel: LOG_LEVELS.includes(env.LOG_LEVEL) ? env.LOG_LEVEL : 'silent',
  // Detalhes técnicos do ffmpeg (tamanho, fps, qualidade) no log. Nunca entra conteúdo de mensagem.
  logDetails: bool(env.LOG_DETAILS, false),

  // Log em arquivo (logs/bot.log). Tem números e IDs de conversas: não compartilhe sem olhar antes.
  logToFile: bool(env.LOG_TO_FILE, true),
  logDir: path.resolve(ROOT, env.LOG_DIR || 'logs'),
  logMaxBytes: num(env.LOG_MAX_MB, 5) * 1024 * 1024,
  // Usado nos testes, para não poluir o terminal.
  quietConsole: bool(env.LOG_QUIET, false)
});
