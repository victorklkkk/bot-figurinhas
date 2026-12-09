// Nome do pacote e autor de cada pessoa (!nome Pacote | Autor), salvos em sessions/<nome>/packs.json para não perder ao reiniciar.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildStickerExif } from './exif.js';

export const PACK_TEXT_MAX = 60;

/** Limpa o texto: tira caracteres de controle, junta espaços e corta no tamanho máximo. */
export function cleanPackText(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PACK_TEXT_MAX);
}

/**
 * Lê os argumentos de "!nome Pacote | Autor".
 * Devolve { name, author } (author pode faltar = mantém o atual), { reset: true } ou null (sem argumentos).
 */
export function parsePackArgs(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^(padr[aã]o|reset|limpar|default)$/i.test(raw)) return { reset: true };
  const [namePart, ...rest] = raw.split('|');
  const name = cleanPackText(namePart);
  const author = rest.length ? cleanPackText(rest.join('|')) : undefined;
  return { name, author };
}

export class PackStore {
  constructor({ file, defaults }) {
    this.file = file;
    this.defaults = defaults; // { packName, packAuthor }
    this.data = {};
    this.exifCache = new Map();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') this.data = parsed;
    } catch {
      /* ainda não existe ou está corrompido: começa vazio */
    }
  }

  get(user) {
    const saved = this.data[user] || {};
    return {
      packName: saved.packName || this.defaults.packName,
      packAuthor: saved.packAuthor ?? this.defaults.packAuthor
    };
  }

  set(user, { name, author }) {
    const current = this.get(user);
    const next = {
      packName: name || current.packName,
      packAuthor: author === undefined ? current.packAuthor : author
    };
    this.data[user] = next;
    this.exifCache.delete(user);
    this.save();
    return next;
  }

  reset(user) {
    delete this.data[user];
    this.exifCache.delete(user);
    this.save();
    return this.get(user);
  }

  /** EXIF pronto para a figurinha dessa pessoa (mesmo ID de pacote enquanto o nome não mudar). */
  exif(user) {
    if (!this.exifCache.has(user)) this.exifCache.set(user, buildStickerExif(this.get(user)));
    return this.exifCache.get(user);
  }

  save() {
    if (!this.file) return;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.file); // troca de uma vez: não corrompe se o celular desligar no meio
    } catch {
      /* se não der para salvar, continua valendo até reiniciar */
    }
  }
}
