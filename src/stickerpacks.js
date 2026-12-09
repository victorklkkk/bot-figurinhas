// Pacotes prontos de figurinhas (!pack) e o !salvar do editor.
//
// No repositório: packs/index.json + packs/<id>/<hash>.webp. O bot dos amigos lê tudo pelo
// raw.githubusercontent.com (config.packsUrl), com cache em data/packs-cache/: o índice é revalidado a cada
// 1 h e, sem internet, vale o que estiver no cache. Assim pacotes novos chegam sem atualizar o bot.
// As figurinhas têm o nome do próprio conteúdo (hash): o arquivo de um nome nunca muda, então o cache
// delas não precisa expirar.
//
// Com PACK_EDITOR=1 (só no celular do dono do repositório), tudo é lido da pasta packs/ local, e o
// !salvar grava nela. Para publicar: publicar-packs.sh.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isValidWebp, stripWebpMetadata, webpDimensions } from './exif.js';

export const PACK_ID_RULE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const STICKER_FILE_RULE = /^[a-z0-9][a-z0-9_-]{0,63}\.webp$/;
export const MAX_STICKER_BYTES = 1024 * 1024;
const INDEX_MAX_BYTES = 512 * 1024;
const TEXT_MAX = 60;

/** Erro com mensagem para mostrar no chat. */
export class PackError extends Error {}

/** "Memes Engraçados!" -> "memes-engracados" (id do pacote e nome da pasta). */
export function packIdFrom(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

const cleanText = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TEXT_MAX);

/**
 * Confere o index.json (que vem da internet: não confia em nada). Pacotes ou arquivos com nome estranho
 * (ex.: "../") são descartados; a quantidade é recontada.
 */
export function parseIndex(data) {
  const list = Array.isArray(data?.pacotes) ? data.pacotes : [];
  const seen = new Set();
  const pacotes = [];
  for (const raw of list) {
    const id = String(raw?.id || '');
    if (!PACK_ID_RULE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const figurinhas = [...new Set((Array.isArray(raw.figurinhas) ? raw.figurinhas : []).map(String))].filter((f) => STICKER_FILE_RULE.test(f));
    pacotes.push({ id, nome: cleanText(raw.nome) || id, descricao: cleanText(raw.descricao), quantidade: figurinhas.length, figurinhas });
  }
  return { versao: 1, pacotes };
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}

/** Confere se o arquivo é uma figurinha aceitável: WebP válido, até 1 MB, 512x512. */
export function checkStickerFile(buffer) {
  if (!buffer?.length || buffer.length > MAX_STICKER_BYTES) return 'tamanho inválido';
  if (!isValidWebp(buffer)) return 'não é WebP';
  try {
    const { width, height } = webpDimensions(buffer);
    if (width !== 512 || height !== 512) return `${width}x${height} (precisa ser 512x512)`;
  } catch {
    return 'WebP sem tamanho';
  }
  return null;
}

export class PackLibrary {
  constructor({ baseUrl, cacheDir, localDir, editor = false, ttlMs = 60 * 60 * 1000, timeoutMs = 15_000, fetchImpl = globalThis.fetch, now = Date.now, onWarn = () => {} }) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.cacheDir = cacheDir;
    this.localDir = localDir;
    this.editor = editor;
    this.ttlMs = ttlMs;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.onWarn = onWarn;
  }

  get localIndexFile() {
    return path.join(this.localDir, 'index.json');
  }

  readLocalIndex() {
    return parseIndex(readJson(this.localIndexFile) || {});
  }

  /** Índice dos pacotes: local (editor) ou da internet com cache de 1 h (sem internet: o cache). */
  async getIndex() {
    if (this.editor) return this.readLocalIndex();
    const cacheFile = path.join(this.cacheDir, 'index.json');
    const metaFile = path.join(this.cacheDir, 'index-meta.json');
    const cached = existsSync(cacheFile) ? parseIndex(readJson(cacheFile)) : null;
    const fetchedAt = Number(readJson(metaFile)?.fetchedAt) || 0;
    if (cached && this.now() - fetchedAt < this.ttlMs) return cached;
    try {
      const buffer = await this.download(`${this.baseUrl}/index.json`, INDEX_MAX_BYTES);
      const index = parseIndex(JSON.parse(buffer.toString('utf8')));
      writeJsonAtomic(cacheFile, index);
      writeJsonAtomic(metaFile, { fetchedAt: this.now() });
      this.prune(index);
      return index;
    } catch (err) {
      if (cached) {
        this.onWarn(`pacotes: não consegui atualizar a lista (${err.message}); usando o cache`);
        return cached;
      }
      throw new PackError('Não consegui baixar a lista de pacotes. Confira a internet e tente de novo daqui a pouco.');
    }
  }

  /** Acha o pacote pelo id ou pelo nome ("Memes Engraçados", "memes-engracados", "memes engracados"). */
  async find(query) {
    const id = packIdFrom(query);
    if (!id) return null;
    const { pacotes } = await this.getIndex();
    return pacotes.find((p) => p.id === id || packIdFrom(p.nome) === id) || null;
  }

  /** Figurinhas do pacote (no máximo limit), na ordem do índice. Arquivos ruins são pulados (com aviso no log). */
  async stickers(pack, limit = 15) {
    const out = [];
    for (const file of pack.figurinhas.slice(0, limit)) {
      try {
        const buffer = this.editor ? readFileSync(path.join(this.localDir, pack.id, file)) : await this.cachedSticker(pack.id, file);
        const problem = checkStickerFile(buffer);
        if (problem) throw new Error(problem);
        out.push({ file, buffer });
      } catch (err) {
        this.onWarn(`pacotes: pulei ${pack.id}/${file}: ${err.message}`);
      }
    }
    return out;
  }

  async cachedSticker(id, file) {
    const local = path.join(this.cacheDir, id, file);
    if (existsSync(local)) return readFileSync(local);
    const buffer = await this.download(`${this.baseUrl}/${id}/${file}`, MAX_STICKER_BYTES);
    const problem = checkStickerFile(buffer);
    if (problem) throw new Error(problem);
    mkdirSync(path.dirname(local), { recursive: true });
    writeFileSync(`${local}.tmp`, buffer);
    renameSync(`${local}.tmp`, local);
    return buffer;
  }

  /** GET com tempo máximo e limite de tamanho (lê aos pedaços: um arquivo gigante é cortado no limite). */
  async download(url, maxBytes) {
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs), redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (Number(res.headers?.get?.('content-length')) > maxBytes) throw new Error('arquivo grande demais');
    const parts = [];
    let total = 0;
    for await (const part of res.body) {
      total += part.length;
      if (total > maxBytes) throw new Error('arquivo grande demais');
      parts.push(Buffer.from(part));
    }
    return Buffer.concat(parts);
  }

  /** Apaga do cache pacotes e arquivos que saíram do índice. */
  prune(index) {
    if (!existsSync(this.cacheDir)) return;
    const wanted = new Map(index.pacotes.map((p) => [p.id, new Set(p.figurinhas)]));
    for (const entry of readdirSync(this.cacheDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(this.cacheDir, entry.name);
      const files = wanted.get(entry.name);
      if (!files) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      for (const f of readdirSync(dir)) if (!files.has(f)) rmSync(path.join(dir, f), { force: true });
    }
  }

  /**
   * !salvar: grava a figurinha em packs/<id>/<hash>.webp (sem os metadados de quem criou) e atualiza o índice.
   * text = "Nome do pacote" ou "Nome do pacote | descrição" (a descrição só vale ao criar o pacote).
   */
  save(text, webp) {
    if (!this.editor) throw new PackError('O !salvar está desligado neste celular.');
    const [rawName, rawDescription = ''] = String(text || '').split('|');
    const nome = cleanText(rawName);
    const id = packIdFrom(nome);
    if (!id) throw new PackError('Escreva o nome do pacote. Ex.: *!salvar memes*');
    const problem = checkStickerFile(webp);
    if (problem) throw new PackError(`Essa figurinha não dá para salvar: ${problem}.`);

    const clean = stripWebpMetadata(webp);
    const file = `${createHash('sha256').update(clean).digest('hex').slice(0, 16)}.webp`;
    const index = this.readLocalIndex();
    let pack = index.pacotes.find((p) => p.id === id);
    const created = !pack;
    if (!pack) {
      pack = { id, nome, descricao: cleanText(rawDescription), quantidade: 0, figurinhas: [] };
      index.pacotes.push(pack);
    }
    if (pack.figurinhas.includes(file)) return { pack, created: false, duplicate: true };

    mkdirSync(path.join(this.localDir, id), { recursive: true });
    writeFileSync(path.join(this.localDir, id, file), clean);
    pack.figurinhas.push(file);
    pack.quantidade = pack.figurinhas.length;
    writeJsonAtomic(this.localIndexFile, index);
    return { pack, created, duplicate: false, file };
  }
}
