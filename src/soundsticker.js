/**
 * Figurinha com som (formato novo do WhatsApp, nov/2026): uma única mensagem com o ícone de alto-falante,
 * que toca o áudio quando a pessoa toca na figurinha.
 *
 * Estrutura (os campos já existem no proto do Baileys 7.1.1):
 *
 *   Message
 *    ├─ messageContextInfo { messageSecret: 32 bytes aleatórios }
 *    └─ audioStickerMessage (134) { message: {
 *          stickerMessage { ...figurinha normal (webp 512x512),
 *             audioMessage (26) { ...áudio OGG Opus, sem ptt e sem waveform,
 *                contextInfo.mediaDomainInfo (74) { mediaKeyDomain: E2EE, e2EeMediaKey: a mediaKey do próprio áudio },
 *                streamingSidecar (18) } } } }
 *
 * A receita (mediaDomainInfo + sidecar "IV + arquivo cifrado sem os 10 bytes finais") é a mesma que o projeto
 * github.com/AlekingXP/sticker-sonoro-bot testou num celular real. Se o WhatsApp mudar o formato,
 * o bot cai no modo clássico: figurinha + mensagem de voz.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getMediaKeys, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';

const SIDECAR_CHUNK = 64 * 1024;

/**
 * Assinaturas por trecho do arquivo cifrado, para o celular tocar o áudio em partes.
 * Cada trecho = 64 KiB (+16 bytes do próximo) de "IV + arquivo cifrado sem o MAC de 10 bytes do final";
 * a assinatura é o começo (10 bytes) do HMAC-SHA256 com a macKey do arquivo.
 */
export function streamingSidecar(encFile, { iv, macKey }) {
  const body = encFile.subarray(0, Math.max(0, encFile.length - 10));
  const data = Buffer.concat([Buffer.from(iv), body]);
  const parts = [];
  for (let start = 0; start < data.length; start += SIDECAR_CHUNK) {
    const piece = data.subarray(start, start + SIDECAR_CHUNK + 16);
    parts.push(createHmac('sha256', macKey).update(piece).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

/** Ajusta o áudio já enviado para o jeito que a figurinha com som espera. */
export function soundStickerAudio(audioMessage, sidecar) {
  const audio = { ...audioMessage };
  delete audio.ptt;
  delete audio.waveform;
  audio.contextInfo = {
    mediaDomainInfo: {
      mediaKeyDomain: proto.MediaKeyDomain.MEDIA_KEY_DOMAIN_E2EE,
      e2EeMediaKey: audio.mediaKey
    }
  };
  if (sidecar) audio.streamingSidecar = sidecar;
  return audio;
}

/**
 * Monta a mensagem para sock.relayMessage.
 * O Baileys decide o tipo do envio (mediatype="sticker") olhando message.stickerMessage, mas a figurinha não
 * pode ir solta fora do envelope. Por isso ela fica no protótipo: o Baileys enxerga, o protobuf não grava
 * (ele só grava propriedades próprias do objeto).
 */
export function buildSoundStickerMessage(stickerMessage, audioMessage) {
  const message = Object.create({ stickerMessage });
  message.messageContextInfo = { messageSecret: randomBytes(32) };
  message.audioStickerMessage = {
    message: { stickerMessage: { ...stickerMessage, audioMessage } }
  };
  return message;
}

/** Envia a figurinha e o áudio para o servidor do WhatsApp e devolve a mensagem pronta. */
export async function prepareSoundSticker(sock, { webp, animated, ogg, seconds }) {
  const options = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 90_000 };

  const { stickerMessage } = await prepareWAMessageMedia(
    { sticker: webp, isAnimated: Boolean(animated), width: 512, height: 512, mimetype: 'image/webp' },
    options
  );

  // O sidecar precisa do arquivo cifrado, que o Baileys apaga logo depois de enviar: guardamos uma cópia no upload.
  let encFile = null;
  const { audioMessage } = await prepareWAMessageMedia(
    { audio: ogg, mimetype: 'audio/ogg; codecs=opus', seconds },
    {
      ...options,
      upload: async (encFilePath, info) => {
        encFile = await readFile(encFilePath);
        return sock.waUploadToServer(encFilePath, info);
      }
    }
  );
  if (!encFile || !audioMessage?.mediaKey) throw new Error('Não consegui preparar o áudio da figurinha');

  const keys = await getMediaKeys(audioMessage.mediaKey, 'audio');
  const audio = soundStickerAudio(audioMessage, streamingSidecar(encFile, keys));
  return buildSoundStickerMessage(stickerMessage, audio);
}

/** Lê uma figurinha com som recebida: { stickerMessage, audioMessage } ou null. */
export function readSoundSticker(message) {
  const sticker = message?.audioStickerMessage?.message?.stickerMessage;
  if (!sticker) return null;
  return { stickerMessage: sticker, audioMessage: sticker.audioMessage || null };
}
