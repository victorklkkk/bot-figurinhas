// Conversões com ffmpeg: imagem/vídeo -> WebP de figurinha e áudio -> OGG Opus.
import { execFile } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { config } from './config.js';
import { ffmpegLimiter } from './limiter.js';

const SIZE = 512;

/**
 * Escada da figurinha animada, da mais bonita para a mais leve, sempre com a duração inteira:
 * fps 15 -> 12 -> 10 -> 8, qualidade 75 -> 35, e denoise leve (hqdn3d) a partir do 2º degrau (o ruído do
 * sensor do celular pesa muito no WebP). Só se nem o último degrau couber é que o trecho é encurtado, com
 * busca binária pela maior duração que cabe. No máximo MAX_WEBP_ATTEMPTS conversões no total.
 *
 * ratio = tamanho esperado em relação ao 1º degrau (medido em vídeo de celular com ruído, 10s, 720x1280).
 * Serve para pular direto para o primeiro degrau que deve caber, sem gastar conversões que já se sabe
 * que não vão caber.
 */
export const WEBP_LADDER = [
  { fps: 15, quality: 75, denoise: false, ratio: 1 },
  { fps: 12, quality: 70, denoise: true, ratio: 0.77 },
  { fps: 10, quality: 60, denoise: true, ratio: 0.59 },
  { fps: 10, quality: 50, denoise: true, ratio: 0.53 },
  { fps: 8, quality: 50, denoise: true, ratio: 0.42 },
  { fps: 8, quality: 35, denoise: true, ratio: 0.33 }
];
export const MIN_ANIMATED_QUALITY = 35;
export const MIN_ANIMATED_FPS = 8;
/** Máximo de conversões ffmpeg por figurinha animada (escada + busca binária). */
export const MAX_WEBP_ATTEMPTS = 8;
/** Denoise leve: só tira o chiado, sem borrar (padrão do hqdn3d é 4:3:6:4.5). */
export const DENOISE_FILTER = 'hqdn3d=2:1.5:4:3';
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
export function squareFilter(mode, fps, { denoise = false } = {}) {
  if (denoise) return denoisedFilter(mode, fps);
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

/**
 * Mesmo enquadramento, com denoise leve depois de reduzir (mais barato em 512 px). O hqdn3d trabalha em YUV
 * e perderia a transparência: por isso só é usado em vídeo (que não tem transparência), e o format=rgba
 * vem depois dele (as bordas do "fit" continuam transparentes).
 */
function denoisedFilter(mode, fps) {
  const parts = [];
  if (fps) parts.push(`fps=${fps}`);
  if (mode === 'stretch') {
    parts.push(`scale=${SIZE}:${SIZE}:flags=lanczos`, DENOISE_FILTER, 'format=rgba', 'setsar=1');
  } else if (mode === 'crop') {
    parts.push(`scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${SIZE}:${SIZE}`, DENOISE_FILTER, 'format=rgba', 'setsar=1');
  } else {
    parts.push(
      `scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease:flags=lanczos`,
      DENOISE_FILTER,
      'format=rgba',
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

/**
 * Margem do primeiro chute da busca binária (8% abaixo da estimativa, para o 1º chute já caber).
 * Para escolher o degrau não há margem: pula para o primeiro cuja estimativa cabe e, se errar, desce um.
 */
const ESTIMATE_MARGIN = 0.92;
/** A busca binária para quando o intervalo entre "cabe" e "não cabe" fica menor que isto (segundos). */
const SEARCH_PRECISION = 0.3;
const round1 = (n) => Math.floor(n * 10) / 10;

/**
 * Vídeo/GIF/figurinha animada -> figurinha animada (libwebp_anim, loop infinito) que caiba em maxBytes.
 * 1) Converte no 1º degrau (15 fps / q75) com a duração inteira. Coube: pronto.
 * 2) Pela medida do 1º, pula para o primeiro degrau que deve caber e desce até o último (8 fps / q35 + denoise),
 *    sempre com a duração inteira.
 * 3) Nem o último coube: busca binária pela MAIOR duração que cabe, no último degrau.
 * No máximo MAX_WEBP_ATTEMPTS conversões. denoise: false para fontes com transparência (figurinha/GIF animado).
 */
export async function toAnimatedWebp(input, output, {
  mode = 'fit', start = 0, seconds, maxBytes, minSeconds = 2, denoise = true, maxAttempts = MAX_WEBP_ATTEMPTS, log = () => {}
}) {
  await assertUsableFile(input);
  let attempts = 0;
  const encode = async (duration, step) => {
    attempts++;
    const useDenoise = denoise && step.denoise;
    await run(config.ffmpeg, [
      '-y', '-v', 'error',
      ...seekArgs(start),
      '-i', input,
      '-t', duration.toFixed(2),
      '-vf', squareFilter(mode, step.fps, { denoise: useDenoise }),
      '-c:v', 'libwebp_anim', '-lossless', '0', '-q:v', String(step.quality),
      '-compression_level', String(ANIMATED_COMPRESSION_LEVEL),
      '-loop', '0',
      '-an',
      output
    ], 300_000);
    const { size } = await stat(output);
    log(`webp ${(size / 1024).toFixed(0)} KB (${duration.toFixed(1)}s, ${step.fps} fps, q${step.quality}${useDenoise ? ', denoise' : ''})${size <= maxBytes ? ' ok' : ''}`);
    return size;
  };
  const result = async (duration, step, buffer) => ({
    buffer: buffer || (await readFile(output)), seconds: duration, fps: step.fps, quality: step.quality,
    denoise: denoise && step.denoise, attempts
  });

  const full = seconds;
  const floor = WEBP_LADDER.at(-1);

  // 1) Degrau mais bonito, duração inteira.
  const firstSize = await encode(full, WEBP_LADDER[0]);
  if (firstSize <= maxBytes) return result(full, WEBP_LADDER[0]);

  // 2) Pula para o primeiro degrau que a estimativa diz que cabe e desce a partir dele.
  let floorSize = 0; // tamanho medido do último degrau com a duração inteira (0 = não medido)
  let next = WEBP_LADDER.findIndex((step, i) => i > 0 && firstSize * step.ratio <= maxBytes);
  if (next === -1) {
    log(`nem 8 fps / q35 deve caber (1º degrau: ${(firstSize / 1024).toFixed(0)} KB): vou encurtar`);
  } else {
    if (next > 1) log(`pulando para ${WEBP_LADDER[next].fps} fps / q${WEBP_LADDER[next].quality} (estimativa)`);
    for (; next < WEBP_LADDER.length && attempts < maxAttempts; next++) {
      const size = await encode(full, WEBP_LADDER[next]);
      if (size <= maxBytes) return result(full, WEBP_LADDER[next]);
      if (next === WEBP_LADDER.length - 1) floorSize = size;
    }
  }

  // 3) Busca binária pela maior duração que cabe, no último degrau.
  // hi = duração que NÃO cabe (a inteira); lo = a maior que coube até agora.
  let hi = full;
  let hiSize = floorSize || firstSize * floor.ratio; // medido, ou estimado pelo 1º degrau
  let best = null;
  while (attempts < maxAttempts) {
    let guess;
    if (!best) {
      // Ainda nada coube: estimativa proporcional (o peso cresce mais ou menos junto com a duração), com margem.
      guess = round1(hi * (maxBytes / hiSize) * ESTIMATE_MARGIN);
    } else {
      if (hi - best.seconds <= SEARCH_PRECISION) break;
      guess = round1((best.seconds + hi) / 2);
      if (guess <= best.seconds) break;
    }
    if (guess < minSeconds) {
      if (best || minSeconds > hi) break;
      guess = minSeconds; // última chance: o mínimo permitido
    }
    log(`buscando a maior duração que cabe: testando ${guess.toFixed(1)}s`);
    const size = await encode(guess, floor);
    if (size <= maxBytes) {
      best = { seconds: guess, buffer: await readFile(output) };
    } else {
      hi = guess;
      hiSize = size;
      if (guess <= minSeconds) break;
    }
  }
  if (best) {
    await writeFile(output, best.buffer); // a última conversão pode ter sido uma que não coube
    return result(best.seconds, floor, best.buffer);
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
