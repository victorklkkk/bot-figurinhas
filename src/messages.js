// Ajudantes para ler as mensagens do WhatsApp: texto, mídia da mensagem ou da mensagem respondida, remetente.
import { downloadContentFromMessage, jidDecode } from '@whiskeysockets/baileys';
import { readSoundSticker } from './soundsticker.js';

/** Tira os envelopes (temporária, visualização única, documento com legenda...). */
export function unwrap(message) {
  let current = message;
  for (let i = 0; i < 6 && current; i++) {
    const inner =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
    if (!inner) break;
    current = inner;
  }
  return current || null;
}

export function getText(message) {
  const m = unwrap(message);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

const VIDEO_MIME = /^video\//;
const IMAGE_MIME = /^image\/(jpeg|png|webp|gif)/;
const AUDIO_MIME = /^audio\//;

/**
 * Descobre a mídia de uma mensagem.
 * Devolve { kind, node, downloadType, bytes, animated, hasSound } ou null.
 * kind: image | video | sticker | soundSticker | audio
 */
export function getMedia(message) {
  const m = unwrap(message);
  if (!m) return null;
  const size = (node) => Number(node?.fileLength || 0);

  const sound = readSoundSticker(m);
  if (sound) {
    return {
      kind: 'soundSticker',
      node: sound.stickerMessage,
      downloadType: 'sticker',
      audioNode: sound.audioMessage,
      bytes: size(sound.stickerMessage) + size(sound.audioMessage),
      animated: Boolean(sound.stickerMessage.isAnimated)
    };
  }
  if (m.imageMessage) return { kind: 'image', node: m.imageMessage, downloadType: 'image', bytes: size(m.imageMessage) };
  if (m.videoMessage) {
    return { kind: 'video', node: m.videoMessage, downloadType: 'video', bytes: size(m.videoMessage), gif: Boolean(m.videoMessage.gifPlayback) };
  }
  if (m.ptvMessage) return { kind: 'video', node: m.ptvMessage, downloadType: 'video', bytes: size(m.ptvMessage) };
  if (m.stickerMessage) {
    return { kind: 'sticker', node: m.stickerMessage, downloadType: 'sticker', bytes: size(m.stickerMessage), animated: Boolean(m.stickerMessage.isAnimated) };
  }
  if (m.audioMessage) return { kind: 'audio', node: m.audioMessage, downloadType: 'audio', bytes: size(m.audioMessage) };

  // Arquivos mandados como documento.
  const doc = m.documentMessage;
  if (doc?.mimetype) {
    if (VIDEO_MIME.test(doc.mimetype)) return { kind: 'video', node: doc, downloadType: 'document', bytes: size(doc) };
    if (IMAGE_MIME.test(doc.mimetype)) return { kind: 'image', node: doc, downloadType: 'document', bytes: size(doc) };
    if (AUDIO_MIME.test(doc.mimetype)) return { kind: 'audio', node: doc, downloadType: 'document', bytes: size(doc) };
  }
  return null;
}

/** A mensagem que foi respondida (citada), se houver. */
export function getQuoted(message) {
  const m = unwrap(message);
  if (!m) return null;
  for (const value of Object.values(m)) {
    const quoted = value && typeof value === 'object' ? value.contextInfo?.quotedMessage : null;
    if (quoted) return quoted;
  }
  return null;
}

/** Baixa e descriptografa a mídia, respeitando um limite de tamanho. */
export async function download(node, type, maxBytes) {
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) {
      stream.destroy?.();
      throw new UserError(`Arquivo grande demais (máximo ${Math.round(maxBytes / 1024 / 1024)} MB).`);
    }
    chunks.push(chunk);
  }
  if (!total) throw new UserError('Não consegui baixar a mídia. Ela pode ter expirado: mande de novo.');
  return Buffer.concat(chunks);
}

/** Número de telefone (só dígitos) de quem mandou a mensagem, quando o WhatsApp informa. */
export function senderNumber(msg) {
  const key = msg.key || {};
  const candidates = [key.participant, key.participantAlt, key.participantPn, key.remoteJid, key.remoteJidAlt, key.senderPn];
  for (const jid of candidates) {
    if (typeof jid === 'string' && jid.endsWith('@s.whatsapp.net')) return jidDecode(jid)?.user || '';
  }
  return '';
}

/** Identificador estável de quem mandou (número ou LID), para limites de uso. */
export function senderId(msg) {
  const key = msg.key || {};
  return key.participant || key.remoteJid || 'desconhecido';
}

/** Erro com mensagem amigável para mostrar no chat. */
export class UserError extends Error {}
