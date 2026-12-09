// Testes sem WhatsApp: ffmpeg, EXIF, montagem da figurinha com som e codificação no protobuf do Baileys.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { proto } from '@whiskeysockets/baileys';
import { buildStickerExif, injectExif, isAnimatedWebp } from '../src/exif.js';
import {
  checkStickerAudio, FfmpegError, frameMode, HOPELESS_RATIO, isNearSquare, MediaFileError, probe, shorterDuration, SilentAudioError, squareFilter, stickerToPng,
  toAnimatedWebp, toStaticWebp, toStickerAudio, WEBP_LADDER
} from '../src/media.js';
import { buildSoundStickerMessage, readSoundSticker, soundStickerAudio, streamingSidecar } from '../src/soundsticker.js';
import { parseOptions } from '../src/bot.js';
import { getMedia } from '../src/messages.js';

let dir;
const ff = (...args) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args]);

before(() => {
  dir = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), 'botfig-'));
  // Vídeo 16:9 de 15s com som e uma foto vertical.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=15', '-f', 'lavfi', '-i', 'sine=f=440:d=15',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(dir, 'video.mp4'));
  ff('-f', 'lavfi', '-i', 'testsrc2=s=600x900', '-frames:v', '1', path.join(dir, 'foto.jpg'));
  ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720', '-frames:v', '1', path.join(dir, 'larga.jpg'));
  // Vídeo de 9s cujo áudio (estéreo 44,1 kHz) começa 1,5s depois da imagem: gerava OGG começando em 1,48s.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=9', '-itsoffset', '1.5', '-f', 'lavfi', '-i', 'sine=f=440:d=7.5:sample_rate=44100',
    '-map', '0:v', '-map', '1:a', '-ac', '2', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(dir, 'atrasado.mp4'));
  // Vídeo com duas faixas de áudio, a primeira muda: o ffmpeg sozinho escolhia a muda.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=6', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-f', 'lavfi', '-i', 'sine=f=440:d=6',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(dir, 'duas.mp4'));
  // Vídeo só com silêncio.
  ff('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=4', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-t', '4',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', path.join(dir, 'mudo.mp4'));
  // Áudio fora do formato (MP3 estéreo 44,1 kHz) para o verificador reclamar.
  ff('-f', 'lavfi', '-i', 'sine=f=440:d=3:sample_rate=44100', '-ac', '2', '-c:a', 'libvorbis', path.join(dir, 'errado.ogg'));
});

/** Transparência (alfa 0-255) do pixel do canto superior esquerdo do primeiro quadro. */
function cornerAlpha(file) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  return raw[3];
}

const audioOf = (file) =>
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels,start_time', '-of', 'csv=p=0', file]).toString().trim();
const loudness = (file, args = []) => {
  const out = execFileSync('sh', ['-c', `ffmpeg -v info -nostats -i "${file}" ${args.join(' ')} -af volumedetect -f null - 2>&1`]).toString();
  return Number.parseFloat(out.match(/max_volume: (-?[\d.]+) dB/)?.[1] ?? '-91');
};
after(() => rmSync(dir, { recursive: true, force: true }));

test('opções do comando', () => {
  assert.deepEqual(parseOptions([]), { mode: 'fit', start: 0 }, 'padrão: vídeo inteiro');
  assert.deepEqual(parseOptions(['corta']), { mode: 'crop', start: 0 });
  assert.deepEqual(parseOptions(['Corta', '12']), { mode: 'crop', start: 12 });
  assert.deepEqual(parseOptions(['inteiro']), { mode: 'fit', start: 0 });
  assert.deepEqual(parseOptions(['1:05']), { mode: 'fit', start: 65 });
});

test('foto vira figurinha estática 512x512 com EXIF', async () => {
  const { buffer } = await toStaticWebp(path.join(dir, 'foto.jpg'), path.join(dir, 'foto.webp'));
  const out = injectExif(buffer, buildStickerExif({ packName: 'Teste', packAuthor: 'Victor' }));
  assert.equal(out.toString('ascii', 0, 4), 'RIFF');
  assert.equal(out.readUInt32LE(4), out.length - 8);
  assert.ok(out.includes(Buffer.from('"sticker-pack-name":"Teste"')));
  assert.equal(isAnimatedWebp(out), false);
  const file = path.join(dir, 'foto-exif.webp');
  execFileSync('sh', ['-c', `cat > "${file}"`], { input: out });
  const info = await probe(file);
  assert.equal(info.width, 512);
  assert.equal(info.height, 512);
});

test('vídeo vira figurinha com som dentro do limite de peso', async () => {
  const video = path.join(dir, 'video.mp4');
  const ogg = await toStickerAudio(video, path.join(dir, 'som.ogg'), { start: 2, seconds: 10 });
  assert.equal(readFileSync(path.join(dir, 'som.ogg')).toString('ascii', 0, 4), 'OggS');
  assert.ok(ogg.seconds >= 9 && ogg.seconds <= 10, `áudio com ${ogg.seconds}s`);
  const audioInfo = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'csv=p=0', path.join(dir, 'som.ogg')]).toString().trim();
  assert.equal(audioInfo, 'opus,48000,1');
  assert.deepEqual((await checkStickerAudio(path.join(dir, 'som.ogg'))).problems, []);

  const budget = 950 * 1024 - ogg.buffer.length - 2048;
  const anim = await toAnimatedWebp(video, path.join(dir, 'anim.webp'), { start: 2, seconds: 10, maxBytes: budget });
  const sticker = injectExif(anim.buffer, buildStickerExif({ packName: 'P', packAuthor: 'A' }));
  assert.ok(isAnimatedWebp(sticker));
  assert.ok(sticker.length + ogg.buffer.length <= 950 * 1024, `total ${sticker.length + ogg.buffer.length}`);
  console.log(`   figurinha ${(sticker.length / 1024).toFixed(0)} KB (${anim.seconds}s, ${anim.fps}fps q${anim.quality}) + áudio ${(ogg.buffer.length / 1024).toFixed(0)} KB`);
});

test('sidecar: 10 bytes por trecho de 64 KiB, com IV na frente e sem o MAC final', () => {
  const iv = randomBytes(16);
  const macKey = randomBytes(32);
  const enc = randomBytes(150_000);
  const sidecar = streamingSidecar(enc, { iv, macKey });
  const data = Buffer.concat([iv, enc.subarray(0, enc.length - 10)]);
  assert.equal(sidecar.length, Math.ceil(data.length / 65536) * 10);
  const first = createHmac('sha256', macKey).update(data.subarray(0, 65536 + 16)).digest().subarray(0, 10);
  assert.deepEqual(sidecar.subarray(0, 10), first);
});

test('mensagem da figurinha com som codifica e decodifica nos campos certos', () => {
  const mediaKey = randomBytes(32);
  const stickerMessage = proto.Message.StickerMessage.fromObject({
    url: 'https://mmg.whatsapp.net/x', mimetype: 'image/webp', fileSha256: randomBytes(32), fileEncSha256: randomBytes(32),
    mediaKey: randomBytes(32), fileLength: 1234, isAnimated: true, width: 512, height: 512, directPath: '/x'
  });
  const audioMessage = proto.Message.AudioMessage.fromObject({
    url: 'https://mmg.whatsapp.net/y', mimetype: 'audio/ogg; codecs=opus', seconds: 7, ptt: true, waveform: randomBytes(64),
    mediaKey, fileSha256: randomBytes(32), fileEncSha256: randomBytes(32), fileLength: 5000, directPath: '/y'
  });
  const sidecar = randomBytes(10);
  const message = buildSoundStickerMessage(stickerMessage, soundStickerAudio(audioMessage, sidecar));

  // O Baileys enxerga a figurinha (para mandar como "sticker")...
  assert.ok(message.stickerMessage);
  assert.equal(Object.hasOwn(message, 'stickerMessage'), false);

  const bytes = proto.Message.encode(message).finish();
  const decoded = proto.Message.decode(bytes);
  // ...mas ela não vai solta fora do envelope.
  assert.equal(decoded.stickerMessage, null);
  assert.equal(decoded.messageContextInfo.messageSecret.length, 32);

  const { stickerMessage: s, audioMessage: a } = readSoundSticker(decoded);
  assert.equal(s.isAnimated, true);
  assert.equal(s.width, 512);
  assert.equal(a.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(a.seconds, 7);
  assert.ok(!a.ptt, 'sem ptt');
  assert.ok(!a.waveform?.length, 'sem waveform');
  assert.deepEqual(Buffer.from(a.streamingSidecar), sidecar);
  assert.equal(a.contextInfo.mediaDomainInfo.mediaKeyDomain, proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE);
  assert.deepEqual(Buffer.from(a.contextInfo.mediaDomainInfo.e2EeMediaKey), mediaKey);

  // Números dos campos no fio: 134 no Message, 26 no StickerMessage, 74 no ContextInfo.
  const hex = Buffer.from(bytes).toString('hex');
  assert.ok(hex.includes((Buffer.from([0xb2, 0x08])).toString('hex')), 'tag do campo 134');

  // E o bot reconhece uma figurinha com som recebida.
  assert.equal(getMedia(decoded).kind, 'soundSticker');
  assert.ok(getMedia(decoded).audioNode);
});

test('inteiro é o padrão (bordas transparentes); "corta" preenche 512x512 sem bordas', async () => {
  const img = path.join(dir, 'larga.jpg');
  await toStaticWebp(img, path.join(dir, 'corte.webp'), { mode: 'crop' });
  await toStaticWebp(img, path.join(dir, 'inteiro.webp'));
  assert.equal(cornerAlpha(path.join(dir, 'corte.webp')), 255, 'corte: canto preenchido');
  assert.equal(cornerAlpha(path.join(dir, 'inteiro.webp')), 0, 'inteiro: canto transparente (borda)');

  const video = path.join(dir, 'video.mp4');
  await toAnimatedWebp(video, path.join(dir, 'corte-anim.webp'), { mode: 'crop', seconds: 2, maxBytes: 500 * 1024 });
  await toAnimatedWebp(video, path.join(dir, 'inteiro-anim.webp'), { seconds: 2, maxBytes: 500 * 1024 });
  assert.equal(cornerAlpha(path.join(dir, 'corte-anim.webp')), 255);
  assert.equal(cornerAlpha(path.join(dir, 'inteiro-anim.webp')), 0);
  for (const f of ['corte.webp', 'corte-anim.webp']) {
    const info = await probe(path.join(dir, f));
    assert.equal(`${info.width}x${info.height}`, '512x512');
  }
});

test('vídeo de 9s com áudio atrasado: OGG começa no zero, no formato certo e sincronizado', async () => {
  const out = path.join(dir, 'atrasado.ogg');
  const lines = [];
  const ogg = await toStickerAudio(path.join(dir, 'atrasado.mp4'), out, { seconds: 9, log: (l) => lines.push(l) });
  assert.equal(audioOf(out), 'opus,48000,1,0.000000', 'opus 48 kHz mono começando em 0');
  assert.equal(ogg.seconds, 9);
  assert.ok(loudness(out, ['-t', '1.2']) < -80, 'o atraso virou silêncio no começo (som sincronizado com o vídeo)');
  assert.ok(loudness(out, ['-ss', '2']) > -30, 'depois do atraso tem som');
  assert.ok(lines.some((l) => l.includes('início 1.4')), 'o log mostra o atraso da entrada');
  assert.ok(lines.some((l) => l.includes('áudio gerado: opus 48000Hz 1ch início 0.000s')));
});

test('duas faixas de áudio: usa a que tem som', async () => {
  const out = path.join(dir, 'duas.ogg');
  const lines = [];
  await toStickerAudio(path.join(dir, 'duas.mp4'), out, { seconds: 6, log: (l) => lines.push(l) });
  assert.ok(loudness(out) > -30, 'saiu com som');
  assert.ok(lines.some((l) => l.includes('usando #1')));
});

test('áudio mudo é recusado antes de enviar', async () => {
  await assert.rejects(toStickerAudio(path.join(dir, 'mudo.mp4'), path.join(dir, 'mudo.ogg'), { seconds: 4 }), SilentAudioError);
});

test('verificador com ffprobe reclama de áudio fora do formato', async () => {
  const { problems } = await checkStickerAudio(path.join(dir, 'errado.ogg'));
  assert.ok(problems.some((p) => p.includes('codec vorbis')));
  assert.ok(problems.some((p) => p.includes('44100 Hz')));
  assert.ok(problems.some((p) => p.includes('2 canais')));
});

test('quadrado ou quase quadrado: só redimensiona, nunca corta nem põe borda', () => {
  assert.equal(isNearSquare(1080, 1080), true);
  assert.equal(isNearSquare(1080, 1040), true, '3,8% de diferença');
  assert.equal(isNearSquare(1000, 1080), true, '8% de diferença (limite)');
  assert.equal(isNearSquare(1080, 960), false, '12,5% de diferença');
  assert.equal(isNearSquare(720, 1280), false);
  assert.equal(frameMode('fit', 1080, 1040), 'stretch');
  assert.equal(frameMode('crop', 1080, 1040), 'stretch', 'mesmo com "corta", quadrado não é cortado');
  assert.equal(frameMode('fit', 720, 1280), 'fit');
  assert.equal(frameMode('crop', 720, 1280), 'crop');
});

test('vídeo quase quadrado vira 512x512 inteiro: sem borda e sem cortar a imagem', async () => {
  // 1000x960 com um quadro branco de 8px colado em todas as bordas: se cortasse, a borda branca sumiria.
  const src = path.join(dir, 'quase.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=1000x960:r=15:d=2', '-vf', 'drawbox=x=0:y=0:w=iw:h=ih:color=white:t=8',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', src);
  const out = path.join(dir, 'quase.webp');
  await toAnimatedWebp(src, out, { mode: frameMode('fit', 1000, 960), seconds: 2, maxBytes: 500 * 1024 });
  const info = await probe(out);
  assert.equal(`${info.width}x${info.height}`, '512x512');
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', out, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  const px = (x, y) => [...raw.subarray((y * 512 + x) * 4, (y * 512 + x) * 4 + 4)];
  for (const [x, y] of [[1, 1], [510, 1], [1, 510], [510, 510], [256, 1], [1, 256], [510, 256], [256, 510]]) {
    const [r, g, b, a] = px(x, y);
    assert.equal(a, 255, `pixel ${x},${y} sem transparência`);
    assert.ok(r > 200 && g > 200 && b > 200, `pixel ${x},${y} ainda é a borda branca (nada foi cortado): ${[r, g, b]}`);
  }
  const [r, g, b] = px(256, 256);
  assert.ok(b > 150 && r < 80 && g < 80, 'centro azul');
});

test('escada: começa em 15 fps / q75; quando não cabe baixa fps (15->12->10), depois qualidade, e só então encurta', async () => {
  const short = path.join(dir, 'curto.mp4');
  ff('-f', 'lavfi', '-i', 'testsrc=s=720x720:r=30:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', short);
  const ok = await toAnimatedWebp(short, path.join(dir, 'curto.webp'), { mode: 'stretch', seconds: 6, maxBytes: 900 * 1024 });
  assert.deepEqual([ok.fps, ok.quality, ok.seconds], [15, 75, 6], 'manteve qualidade máxima e o vídeo todo');

  // Limite um pouco menor: o primeiro corte é nos quadros por segundo, mantendo q75 e a duração inteira.
  const steps = [];
  const tight = await toAnimatedWebp(short, path.join(dir, 'apertado.webp'), {
    mode: 'stretch', seconds: 6, maxBytes: Math.floor(ok.buffer.length * 0.93), log: (l) => steps.push(l)
  });
  assert.ok(tight.buffer.length <= ok.buffer.length * 0.93);
  assert.equal(tight.quality, 75, 'qualidade mantida');
  assert.ok(tight.fps < 15, `fps ${tight.fps}`);
  assert.equal(tight.seconds, 6, 'duração mantida');
  assert.match(steps[0], /15 fps, q75/);
  assert.match(steps[1], /12 fps, q75/);

  // Limite que exige encurtar: testa os degraus (até q50) com a duração inteira e só então encurta, ficando em 10 fps / q50.
  // Vídeo cheio de detalhe (testsrc2): mede quanto 4s pesam no último degrau e pede um limite 10% abaixo disso.
  const busy = path.join(dir, 'video.mp4');
  const probeSteps = [];
  await toAnimatedWebp(busy, path.join(dir, 'medida.webp'), { seconds: 4, minSeconds: 99, maxBytes: 1, log: (l) => probeSteps.push(l) }).catch(() => {});
  const firstBytes = Number(probeSteps[0].match(/webp (\d+) KB/)[1]) * 1024;
  const lastBytes = Number(probeSteps.find((l) => /4\.0s, 10 fps, q50/.test(l)).match(/webp (\d+) KB/)[1]) * 1024;
  const limit = Math.floor(lastBytes * 0.9);
  assert.ok(limit > firstBytes * HOPELESS_RATIO, 'limite não cai no pulo de 3x');
  const steps2 = [];
  const tiny = await toAnimatedWebp(busy, path.join(dir, 'minusculo.webp'), {
    seconds: 4, minSeconds: 1, maxBytes: limit, log: (l) => steps2.push(l)
  });
  const firstCut = steps2.findIndex((l) => /encurtando/.test(l));
  assert.equal(firstCut, WEBP_LADDER.length, 'só encurta depois de testar os 6 degraus');
  assert.match(steps2[firstCut - 1], /4\.0s, 10 fps, q50/);
  assert.deepEqual([tiny.fps, tiny.quality], [10, 50], 'encurtado fica no último degrau');
  assert.ok(tiny.seconds < 4 && tiny.seconds >= 3, `encurtou só o necessário: ${tiny.seconds}s`);
  assert.ok(steps2.every((l) => !/q(4\d|3\d|2\d)\b/.test(l)), 'nunca abaixo de q50');

  // Muito acima do limite (>2,5x): pula direto do primeiro para o último degrau.
  const steps3 = [];
  await toAnimatedWebp(short, path.join(dir, 'pulo.webp'), {
    mode: 'stretch', seconds: 6, minSeconds: 0.5, maxBytes: Math.floor(ok.buffer.length * 0.15), log: (l) => steps3.push(l)
  });
  assert.match(steps3[0], /15 fps, q75/);
  assert.match(steps3[1], /direto para o último degrau/);
  assert.match(steps3[2], /6\.0s, 10 fps, q50/);
});

test('ladder e limites seguem o combinado', () => {
  assert.deepEqual(WEBP_LADDER.map(([f]) => f), [15, 12, 10, 10, 10, 10]);
  assert.deepEqual(WEBP_LADDER.map(([, q]) => q), [75, 75, 75, 70, 60, 50]);
  assert.equal(Math.min(...WEBP_LADDER.map(([, q]) => q)), 50);
  assert.ok(shorterDuration(10, 600 * 1024, 500 * 1024) <= 9, 'encurta pelo menos 10%');
});

test('contain usa o filtro pedido; corte redimensiona antes de cortar', () => {
  assert.equal(squareFilter('fit'), 'format=rgba,scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1');
  assert.match(squareFilter('crop', 15), /^fps=15,format=rgba,scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512/);
});

test('arquivo inexistente ou vazio é barrado antes do ffmpeg (sem ENOENT do ffmpeg)', async () => {
  await assert.rejects(toStaticWebp(path.join(dir, 'nao-existe.jpg'), path.join(dir, 'x.webp')), MediaFileError);
  const empty = path.join(dir, 'vazio.mp4');
  writeFileSync(empty, '');
  await assert.rejects(toAnimatedWebp(empty, path.join(dir, 'y.webp'), { seconds: 2, maxBytes: 1e6 }), MediaFileError);
});

test('erro do ffmpeg traz o stderr completo e o comando (para o log)', async () => {
  const broken = path.join(dir, 'quebrado.mp4');
  writeFileSync(broken, 'isto não é um vídeo');
  const err = await toStaticWebp(broken, path.join(dir, 'z.webp')).catch((e) => e);
  assert.ok(err instanceof FfmpegError, String(err));
  assert.match(err.details, /comando: .*ffmpeg/);
  assert.match(err.details, /stderr:/);
});

test('!toimg: figurinha estática e animada viram PNG 512x512', async () => {
  const stat = path.join(dir, 'foto.webp');
  await toStaticWebp(path.join(dir, 'foto.jpg'), stat);
  const png = await stickerToPng(stat, path.join(dir, 'foto.png'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  const anim = path.join(dir, 'anim-toimg.webp');
  await toAnimatedWebp(path.join(dir, 'video.mp4'), anim, { seconds: 2, maxBytes: 500 * 1024 });
  const png2 = await stickerToPng(anim, path.join(dir, 'anim.png'));
  const info = await probe(path.join(dir, 'anim.png'));
  assert.equal(png2.subarray(1, 4).toString(), 'PNG');
  assert.equal(`${info.width}x${info.height}`, '512x512');
});
