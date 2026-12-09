import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

/** Single Brotli-compressed archive holding embedded static docs files under
 * `dist/serve/site-ui/`. Internal storage artifact — never served directly. */
export const DOCS_ARCHIVE_FILENAME = 'docs-archive.br';

const ARCHIVE_MAGIC = Buffer.from('PYDA', 'ascii');
const ARCHIVE_VERSION = 1;
const HEADER_BYTES = 9; // 4-byte magic + 1-byte version + 4-byte entry count

export interface DocsArchiveEntry {
  /** Posix relative path inside `site-ui/` (e.g. `docs/overview/index.html`). */
  path: string;
  body: Buffer;
}

export interface DocsArchiveLookup {
  /** Resolved posix path (used to derive Content-Type). */
  path: string;
  body: Buffer;
}

export interface DocsArchive {
  /** True when `relativePath` matches a virtual directory inside the archive. */
  hasDirectory(relativePath: string): boolean;
  /** Resolve a file or directory `index.html` inside the archive. */
  lookup(relativePath: string): DocsArchiveLookup | null;
  readonly fileCount: number;
}

function normalizeArchiveKey(relativePath: string): string | null {
  if (relativePath.includes('\\') || relativePath.includes('\0')) return null;
  const trimmed = relativePath.replace(/^\/+/, '');
  if (trimmed === '') return null;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

/** Deterministically pack entries (lexicographically sorted by posix path) into
 * a single Brotli stream. */
export function encodeDocsArchive(entries: readonly DocsArchiveEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const chunks: Buffer[] = [];
  const header = Buffer.allocUnsafe(HEADER_BYTES);
  ARCHIVE_MAGIC.copy(header, 0);
  header.writeUInt8(ARCHIVE_VERSION, 4);
  header.writeUInt32BE(sorted.length, 5);
  chunks.push(header);

  for (const entry of sorted) {
    const normalized = normalizeArchiveKey(entry.path);
    if (normalized === null) {
      throw new Error(`docs-archive: invalid entry path '${entry.path}'`);
    }
    const pathBuf = Buffer.from(normalized, 'utf8');
    if (pathBuf.byteLength > 0xffff) {
      throw new Error(`docs-archive: entry path too long '${normalized}'`);
    }
    const entryMeta = Buffer.allocUnsafe(2 + pathBuf.byteLength + 4);
    entryMeta.writeUInt16BE(pathBuf.byteLength, 0);
    pathBuf.copy(entryMeta, 2);
    entryMeta.writeUInt32BE(entry.body.byteLength, 2 + pathBuf.byteLength);
    chunks.push(entryMeta, entry.body);
  }

  return brotliCompressSync(Buffer.concat(chunks), {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 10,
      [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  });
}

/** Decompress and index a `docs-archive.br` payload into zero-copy Buffer views. */
export function decodeDocsArchive(compressed: Buffer): DocsArchive {
  const raw = brotliDecompressSync(compressed);
  if (raw.byteLength < HEADER_BYTES || !raw.subarray(0, 4).equals(ARCHIVE_MAGIC)) {
    throw new Error('docs-archive: invalid archive magic');
  }
  const version = raw.readUInt8(4);
  if (version !== ARCHIVE_VERSION) {
    throw new Error(`docs-archive: unsupported archive version ${version}`);
  }
  const count = raw.readUInt32BE(5);
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  let offset = HEADER_BYTES;

  for (let i = 0; i < count; i += 1) {
    if (offset + 2 > raw.byteLength) {
      throw new Error('docs-archive: truncated entry path length');
    }
    const pathLen = raw.readUInt16BE(offset);
    offset += 2;
    if (offset + pathLen + 4 > raw.byteLength) {
      throw new Error('docs-archive: truncated entry header');
    }
    const relPath = raw.subarray(offset, offset + pathLen).toString('utf8');
    offset += pathLen;
    const bodyLen = raw.readUInt32BE(offset);
    offset += 4;
    if (offset + bodyLen > raw.byteLength) {
      throw new Error(`docs-archive: truncated body for '${relPath}'`);
    }
    files.set(relPath, raw.subarray(offset, offset + bodyLen));
    offset += bodyLen;

    let slash = relPath.indexOf('/');
    while (slash !== -1) {
      directories.add(relPath.slice(0, slash));
      slash = relPath.indexOf('/', slash + 1);
    }
  }

  return {
    fileCount: files.size,
    hasDirectory(relativePath: string): boolean {
      const key = normalizeArchiveKey(relativePath);
      return key !== null && directories.has(key);
    },
    lookup(relativePath: string): DocsArchiveLookup | null {
      const key = normalizeArchiveKey(relativePath);
      if (key === null) return null;
      const trailingSlash = relativePath.endsWith('/');
      if (!trailingSlash) {
        const direct = files.get(key);
        if (direct !== undefined) return { path: key, body: direct };
      }
      const indexPath = `${key}/index.html`;
      const indexBody = files.get(indexPath);
      if (indexBody !== undefined) return { path: indexPath, body: indexBody };
      return null;
    },
  };
}

/** Returns a lazy archive getter for `siteRoot/docs-archive.br` (decompressed at
 * most once, only when a docs route misses on disk). */
export function createLazyDocsArchive(siteRoot: string): () => DocsArchive | null {
  const archivePath = join(siteRoot, DOCS_ARCHIVE_FILENAME);
  if (!existsSync(archivePath)) {
    return () => null;
  }
  let loaded: DocsArchive | null = null;
  return () => {
    if (loaded === null) {
      loaded = decodeDocsArchive(readFileSync(archivePath));
    }
    return loaded;
  };
}
