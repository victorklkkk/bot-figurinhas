// Coloca o nome do pacote e do autor dentro do WebP (chunk EXIF), no mesmo formato que o WhatsApp lê.
import { randomBytes } from 'node:crypto';

export function buildStickerExif({ packName, packAuthor, packId = `bot-fig-${randomBytes(6).toString('hex')}` }) {
  const json = Buffer.from(
    JSON.stringify({
      'sticker-pack-id': packId,
      'sticker-pack-name': packName,
      'sticker-pack-publisher': packAuthor,
      emojis: ['']
    }),
    'utf8'
  );
  // Cabeçalho TIFF little-endian com uma única tag (0x5741) do tipo UNDEFINED apontando para o JSON.
  const header = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0, 0, 0, 0, 0x16, 0x00, 0x00, 0x00]);
  header.writeUInt32LE(json.length, 14);
  return Buffer.concat([header, json]);
}

function readChunks(webp) {
  if (webp.length < 12 || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('Arquivo não é um WebP válido');
  }
  const chunks = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const type = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    if (end > webp.length) throw new Error('WebP corrompido');
    chunks.push({ type, data: webp.subarray(offset + 8, end) });
    offset = end + (size % 2); // chunks são alinhados em 2 bytes
  }
  return chunks;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.write(type, 0, 'ascii');
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

/** Tamanho do quadro de um WebP simples (VP8 ou VP8L), usado para montar o cabeçalho VP8X. */
function frameSize(chunks) {
  const vp8 = chunks.find((c) => c.type === 'VP8 ');
  if (vp8 && vp8.data.length >= 10) {
    return { width: vp8.data.readUInt16LE(6) & 0x3fff, height: vp8.data.readUInt16LE(8) & 0x3fff };
  }
  const vp8l = chunks.find((c) => c.type === 'VP8L');
  if (vp8l && vp8l.data.length >= 5) {
    const bits = vp8l.data.readUInt32LE(1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  throw new Error('Não achei o tamanho da imagem no WebP');
}

/** Devolve o WebP com o chunk EXIF da figurinha (troca o EXIF antigo, se houver). */
export function injectExif(webp, exif) {
  const chunks = readChunks(Buffer.from(webp)).filter((c) => c.type !== 'EXIF');
  let vp8x = chunks.find((c) => c.type === 'VP8X');
  if (!vp8x) {
    const { width, height } = frameSize(chunks);
    const hasAlpha = chunks.some((c) => c.type === 'ALPH') || chunks.some((c) => c.type === 'VP8L');
    const data = Buffer.alloc(10);
    data[0] = hasAlpha ? 0x10 : 0;
    data.writeUIntLE(width - 1, 4, 3);
    data.writeUIntLE(height - 1, 7, 3);
    vp8x = { type: 'VP8X', data };
    chunks.unshift(vp8x);
  } else {
    vp8x.data = Buffer.from(vp8x.data);
  }
  vp8x.data[0] |= 0x08; // flag "tem EXIF"
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks.map((c) => chunk(c.type, c.data)), chunk('EXIF', exif)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

/** true se o WebP tem mais de um quadro (figurinha animada). */
export function isAnimatedWebp(webp) {
  try {
    const chunks = readChunks(Buffer.from(webp));
    const vp8x = chunks.find((c) => c.type === 'VP8X');
    return Boolean(vp8x && vp8x.data[0] & 0x02) || chunks.filter((c) => c.type === 'ANMF').length > 1;
  } catch {
    return false;
  }
}

/** true se o buffer é um WebP bem formado (RIFF/WEBP com chunks inteiros). */
export function isValidWebp(webp) {
  try {
    return readChunks(Buffer.from(webp)).length > 0;
  } catch {
    return false;
  }
}

/** Largura e altura da tela do WebP (VP8X) ou do quadro (VP8/VP8L). */
export function webpDimensions(webp) {
  const chunks = readChunks(Buffer.from(webp));
  const vp8x = chunks.find((c) => c.type === 'VP8X');
  if (vp8x && vp8x.data.length >= 10) {
    return { width: vp8x.data.readUIntLE(4, 3) + 1, height: vp8x.data.readUIntLE(7, 3) + 1 };
  }
  return frameSize(chunks);
}

/**
 * Tira os metadados (EXIF e XMP) do WebP: nome do pacote/autor de quem criou a figurinha, app usado etc.
 * Usado pelo !salvar antes de guardar no repositório público. A imagem não muda.
 */
export function stripWebpMetadata(webp) {
  const chunks = readChunks(Buffer.from(webp)).filter((c) => c.type !== 'EXIF' && c.type !== 'XMP ');
  const vp8x = chunks.find((c) => c.type === 'VP8X');
  if (vp8x) {
    vp8x.data = Buffer.from(vp8x.data);
    vp8x.data[0] &= ~(0x08 | 0x04); // flags "tem EXIF" e "tem XMP"
  }
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks.map((c) => chunk(c.type, c.data))]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}
