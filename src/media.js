// Conversões com ffmpeg: imagem/vídeo -> WebP de figurinha e áudio -> OGG Opus.
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { config } from './config.js';
import { ffmpegLimiter } from './limiter.js';

const SIZE = 512;

/**
 * Escada de redução da figurinha animada, da mais bonita para a mais leve: [fps, qualidade].
 * Sempre começa em 15 fps / q75. Se passar do limite: primeiro baixa os quadros por segundo (15 -> 12 -> 10),
 * depois a qualidade (70 -> 60 -> 50, nunca menos que 50). Só se nem assim couber é que o trecho é encurtado
 * (e a escada recomeça do topo para o trecho menor). Assim a duração inteira é preservada sempre que possível.
 */
export const WEBP_LADDER = [
  [15, 75],
  [12, 75],
  [10, 75],
  [10, 70],
  [10, 60],
  [10, 50]
];
export const MIN_ANIMATED_QUALITY = 50;
export const ANIMATED_COMPRESSION_LEVEL = config.webpCompressionLevel;

/** Qualidade da figurinha estática: 90; só desce se passar do limite (muito raro em 512x512). */
export const STATIC_QUALITIES = [90, 80, 70];

/** Diferença máxima entre largura e altura para considerar o vídeo "quadrado" (padrão 8%). */
export const NEAR_SQUARE_TOLERANCE = config.nearSquareTolerance;

/** true se a imagem/vídeo já é quadrado ou quase (ex.: 1080x1080, 1080x1040). */
export function isNearSquare(width, height, tolerance = NEAR_SQUARE_TOLERANCE) {
  if (!width || !height) return false;
  return Math.max(width, height) / Math.min(width, height) <= 1 + tolerance;
}

/**
 * Modo final de enquadramento:
 * - quadrado ou quase -> "stretch": só redimensiona para 512x512, sem cortar e sem bordas;
 * - senão, o que a pessoa pediu: "fit" (inteiro, padrão) ou "crop" (opção "corta").
 */
export function frameMode(requested, width, height) {
  return isNearSquare(width, height) ? 'stretch' : requested === 'crop' ? 'crop' : 'fit';
}

/** Erro do ffmpeg/ffprobe com a saída de erro completa (vai para logs/bot.log, não para o chat). */
export class FfmpegError extends Error {
  constructor(message, { bin, args, stderr }) {
    super(message);
    this.name = 'FfmpegError';
    const tail = String(stderr || '').trim().split('\n').slice(-40).join('\n');
    this.details = `comando: ${bin} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}\nstderr:\n${tail || '(vazio)'}`;
  }
}

/** Todo ffmpeg/ffprobe passa pela trava global: 1 conversão por vez no total, entre todas as sessões. */
function run(bin, args, timeoutMs = 180_000) {
  return ffmpegLimiter.run(() => runNow(bin, args, timeoutMs));
}

function runNow(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const name = bin.split('/').pop();
        const last = String(stderr || err.message).trim().split('\n').slice(-2).join(' | ');
        const message = err.killed ? `${name} demorou demais e foi interrompido` : err.code === 'ENOENT' ? `${name} não encontrado (instale com: pkg install ffmpeg)` : `${name} falhou: ${last}`;
        reject(new FfmpegError(message, { bin, args, stderr }));
        return;
      }
      resolve(stdout);
    });
  });
}

/** O arquivo existe e não está vazio? Chamado antes de qualquer ffmpeg, para não dar ENOENT lá dentro. */
export async function assertUsableFile(file) {
  let info;
  try {
    info = await stat(file);
  } catch {
    throw new MediaFileError(`arquivo de entrada não existe: ${file}`);
  }
  if (!info.isFile() || info.size === 0) throw new MediaFileError(`arquivo de entrada vazio: ${file}`);
  return info.size;
}

/** O arquivo baixado sumiu ou veio vazio. */
export class MediaFileError extends Error {}

/** Informações do arquivo: tem vídeo? tem áudio? duração? */
export async function probe(file) {
  await assertUsableFile(file);
  const out = await run(config.ffprobe, [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height,sample_rate,channels,start_time,duration:format=format_name,duration',
    '-of', 'json',
    file
  ], 30_000);
  const data = JSON.parse(out);
  const streams = data.streams || [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audios = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s) => ({
      codec: s.codec_name,
      sampleRate: Number(s.sample_rate) || 0,
      channels: Number(s.channels) || 0,
      startTime: Number.parseFloat(s.start_time) || 0,
      duration: Number.parseFloat(s.duration) || 0
    }));
  return {
    hasVideo: Boolean(video),
    hasAudio: audios.length > 0,
    audios,
    format: data.format?.format_name || '',
    duration: Number.parseFloat(data.format?.duration) || 0,
    width: video?.width || 0,
    height: video?.height || 0
  };
}

/** Resumo curto das faixas de áudio para o log: "aac 44100Hz 2ch início 1.48s". */
export function describeAudio(info) {
  if (!info?.audios?.length) return 'sem áudio';
  return info.audios
    .map((a, i) => `#${i} ${a.codec} ${a.sampleRate}Hz ${a.channels}ch início ${a.startTime.toFixed(2)}s`)
    .join(' · ');
}

/**
 * Filtro de vídeo para 512x512.
 * fit     = "contain": mostra a imagem inteira, sem cortar, com fundo transparente nas sobras (padrão).
 * crop    = redimensiona ANTES de cortar (sem perder nitidez) e corta o centro em 512x512 (!figq / !figsomq).
 * stretch = só redimensiona para 512x512 (usado quando já é quadrado ou quase, até NEAR_SQUARE_PERCENT).
 */
export function squareFilter(mode, fps) {
  const parts = [];
  if (fps) parts.push(`fps=${fps}`);
  if (mode === 'stretch') {
    parts.push('format=rgba', `scale=${SIZE}:${SIZE}:flags=lanczos`, 'setsar=1');
  } else if (mode === 'crop') {
    parts.push('format=rgba', `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${SIZE}:${SIZE}`, 'setsar=1');
  } else {
    parts.push(
      'format=rgba',
      `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:flags=lanczos`,
      `pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=black@0`,
      'setsar=1'
    );
  }
  return parts.join(',');
}

const seekArgs = (start) => (start > 0 ? ['-ss', String(start)] : []);

/** Imagem (ou primeiro quadro) -> figurinha estática (libwebp q90). */
export async function toStaticWebp(input, output, { mode = 'fit', maxBytes = config.stickerMaxBytes, log = () => {} } = {}) {
  await assertUsableFile(input);
  for (const quality of STATIC_QUALITIES) {
    await run(config.ffmpeg, [
      '-y', '-v', 'error',
      '-i', input,
      '-vf', squareFilter(mode),
      '-frames:v', '1',
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(quality), '-compression_level', '6',
      '-an',
      output
    ]);
    const buffer = await readFile(output);
    log(`webp estático ${(buffer.length / 1024).toFixed(0)} KB (q${quality})`);
    if (buffer.length <= maxBytes) return { buffer, quality };
  }
  throw new Error('A imagem ficou pesada demais mesmo com qualidade baixa');
}

/** Próxima duração ao encurtar: só o necessário para caber (proporcional ao excesso), sempre pelo menos 10% menor. */
export function shorterDuration(duration, size, maxBytes) {
  const ratio = Math.min(0.9, (maxBytes / size) * 0.95);
  return Math.floor(duration * ratio * 10) / 10;
}

/**
 * Do topo ao fim da escada (15 fps/q75 -> 10 fps/q50) o arquivo cai para 40-52% do tamanho (medido em vídeo
 * simples e em vídeo cheio de detalhe). Se a primeira tentativa passar de 3x o limite (33%), nem o último degrau
 * salva: pula direto para ele, sem gastar 4 conversões que já se sabe que não vão caber.
 */
export const HOPELESS_RATIO = 0.33;

/**
 * Vídeo/GIF/figurinha animada -> figurinha animada (libwebp_anim, loop infinito) que caiba em maxBytes.
 * 1) Desce a escada: fps (15 -> 12 -> 10), depois qualidade (70 -> 60 -> 50), com a duração inteira.
 * 2) Só se nem 10 fps / q50 couber, encurta o trecho, ficando em 10 fps / q50 (a maior duração que cabe).
 */
export async function toAnimatedWebp(input, output, { mode = 'fit', start = 0, seconds, maxBytes, minSeconds = 2, log = () => {} }) {
  await assertUsableFile(input);
  const encode = async (duration, fps, quality) => {
    await run(config.ffmpeg, [
      '-y', '-v', 'error',
      ...seekArgs(start),
      '-i', input,
      '-t', duration.toFixed(2),
      '-vf', squareFilter(mode, fps),
      '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', String(quality),
      '-compression_level', String(ANIMATED_COMPRESSION_LEVEL),
      '-loop', '0',
      '-an',
      output
    ], 300_000);
    const { size } = await stat(output);
    log(`webp ${(size / 1024).toFixed(0)} KB (${duration.toFixed(1)}s, ${fps} fps, q${quality})${size <= maxBytes ? ' ok' : ''}`);
    return size;
  };
  const done = async (duration, fps, quality) => ({ buffer: await readFile(output), seconds: duration, fps, quality });

  // 1) Escada com a duração inteira.
  let duration = seconds;
  let size = 0;
  for (let i = 0; i < WEBP_LADDER.length; i++) {
    const [fps, quality] = WEBP_LADDER[i];
    size = await encode(duration, fps, quality);
    if (size <= maxBytes) return done(duration, fps, quality);
    if (i === 0 && size * HOPELESS_RATIO > maxBytes && WEBP_LADDER.length > 1) {
      log(`passou de 3x o limite (${(size / 1024).toFixed(0)} KB): indo direto para o último degrau`);
      i = WEBP_LADDER.length - 2; // o próximo passo do for é o último degrau
    }
  }

  // 2) Último caso: encurta, mantendo o último degrau.
  const [fps, quality] = WEBP_LADDER.at(-1);
  for (;;) {
    const next = shorterDuration(duration, size, maxBytes);
    if (next < minSeconds) break;
    log(`não coube nem em ${fps} fps / q${quality}: encurtando para ${next.toFixed(1)}s`);
    duration = next;
    size = await encode(duration, fps, quality);
    if (size <= maxBytes) return done(duration, fps, quality);
  }
  throw new Error('Não consegui deixar a figurinha leve o bastante. Tente um vídeo mais curto.');
}

/** Figurinha (WebP, animada ou não) -> PNG do primeiro quadro, para o !toimg. */
export async function stickerToPng(input, output) {
  await assertUsableFile(input);
  await run(config.ffmpeg, ['-y', '-v', 'error', '-i', input, '-frames:v', '1', '-c:v', 'png', '-pix_fmt', 'rgba', output], 60_000);
  await assertUsableFile(output);
  return readFile(output);
}

/**
 * Formato do áudio da figurinha com som. É exatamente o que funcionou no celular:
 * OGG Opus, 48000 Hz, mono, começando no tempo zero. O áudio original NUNCA é copiado: sempre é reconvertido.
 */
export const STICKER_AUDIO = Object.freeze({ container: 'ogg', codec: 'opus', sampleRate: 48000, channels: 1 });

/** Volume máximo (dB) de uma faixa de áudio no trecho escolhido. -91 = silêncio total. */
async function maxVolume(input, { stream = 0, start = 0, seconds }) {
  const out = await ffmpegLimiter.run(() => new Promise((resolve) => {
    execFile(config.ffmpeg, [
      '-v', 'info', '-nostats',
      ...seekArgs(start), '-i', input,
      ...(seconds ? ['-t', seconds.toFixed(2)] : []),
      '-map', `0:a:${stream}`, '-af', 'volumedetect', '-f', 'null', '-'
    ], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, _stdout, stderr) => resolve(err ? '' : String(stderr)));
  }));
  const match = out.match(/max_volume:\s*(-?[\d.]+|-inf) dB/);
  if (!match) return -91;
  return match[1] === '-inf' ? -91 : Number.parseFloat(match[1]);
}

/** Com mais de uma faixa de áudio, escolhe a que tem som (a mais alta), em vez da que o ffmpeg pegaria. */
export async function pickAudioStream(input, info, { start = 0, seconds } = {}) {
  const count = info?.audios?.length || 0;
  if (count <= 1) return 0;
  let best = 0;
  let bestVolume = -Infinity;
  for (let i = 0; i < count; i++) {
    const volume = await maxVolume(input, { stream: i, start, seconds });
    if (volume > bestVolume) {
      best = i;
      bestVolume = volume;
    }
  }
  return best;
}

/**
 * Confere com ffprobe se o áudio gerado está no formato certo antes de enviar.
 * Devolve a lista de problemas (vazia = tudo certo).
 */
export async function checkStickerAudio(file, { expectedSeconds } = {}) {
  const problems = [];
  const info = await probe(file);
  const a = info.audios[0];
  if (!info.format.split(',').includes(STICKER_AUDIO.container)) problems.push(`contêiner ${info.format || '?'} (esperado ogg)`);
  if (info.audios.length !== 1) problems.push(`${info.audios.length} faixas de áudio (esperado 1)`);
  if (info.hasVideo) problems.push('tem faixa de vídeo junto');
  if (a) {
    if (a.codec !== STICKER_AUDIO.codec) problems.push(`codec ${a.codec} (esperado opus)`);
    if (a.sampleRate !== STICKER_AUDIO.sampleRate) problems.push(`${a.sampleRate} Hz (esperado 48000)`);
    if (a.channels !== STICKER_AUDIO.channels) problems.push(`${a.channels} canais (esperado 1)`);
    if (Math.abs(a.startTime) > 0.01) problems.push(`começa em ${a.startTime.toFixed(3)}s (esperado 0)`);
  }
  if (info.duration < 0.5) problems.push(`duração ${info.duration.toFixed(2)}s (curta demais)`);
  if (expectedSeconds && info.duration > expectedSeconds + 0.5) problems.push(`duração ${info.duration.toFixed(2)}s (esperado até ${expectedSeconds}s)`);

  // Decodifica o arquivo inteiro: pega arquivo corrompido ou truncado.
  try {
    await run(config.ffmpeg, ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], 60_000);
  } catch (err) {
    problems.push(`não decodifica: ${err.message}`);
  }
  return { problems, info };
}

/**
 * Áudio do vídeo (ou um áudio qualquer) -> OGG Opus mono 48 kHz começando no zero.
 * - escolhe a faixa de áudio que tem som;
 * - se o áudio começa atrasado em relação ao vídeo, preenche o começo com silêncio (fica sincronizado e o
 *   arquivo começa no zero, que era o problema dos vídeos que não tocavam);
 * - confere o resultado com ffprobe e só devolve se estiver certo.
 */
export async function toStickerAudio(input, output, { start = 0, seconds, bitrateK = config.audioBitrateK, log = () => {} }) {
  await assertUsableFile(input);
  const source = await probe(input);
  if (!source.hasAudio) throw new Error('arquivo sem faixa de áudio');
  const stream = await pickAudioStream(input, source, { start, seconds });
  log(`áudio de entrada: ${describeAudio(source)}${source.audios.length > 1 ? ` -> usando #${stream}` : ''}`);

  await run(config.ffmpeg, [
    '-y', '-v', 'error',
    ...seekArgs(start),
    '-i', input,
    '-t', seconds.toFixed(2),
    '-map', `0:a:${stream}`,
    '-vn', '-sn', '-dn',
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-af', `aresample=${STICKER_AUDIO.sampleRate}:async=1:first_pts=0`,
    '-ac', String(STICKER_AUDIO.channels), '-ar', String(STICKER_AUDIO.sampleRate),
    '-c:a', 'libopus', '-b:a', `${bitrateK}k`, '-application', 'audio',
    '-f', STICKER_AUDIO.container,
    output
  ]);

  const { problems, info } = await checkStickerAudio(output, { expectedSeconds: seconds });
  const a = info.audios[0];
  log(`áudio gerado: ${a?.codec} ${a?.sampleRate}Hz ${a?.channels}ch início ${a?.startTime?.toFixed(3)}s duração ${info.duration.toFixed(2)}s`);
  if (problems.length) throw new Error(`áudio gerado fora do formato: ${problems.join('; ')}`);

  const volume = await maxVolume(output, { seconds });
  if (volume <= -80) throw new SilentAudioError('O áudio desse trecho está mudo.');

  const buffer = await readFile(output);
  return { buffer, seconds: Math.max(1, Math.round(info.duration)) };
}

/** O áudio existe mas é só silêncio. */
export class SilentAudioError extends Error {}
