#!/usr/bin/env bun
/**
 * Pack embedded static docs under `packages/cli/dist/serve/site-ui/docs/`
 * (everything except `docs/index.html`, which stays on disk for packaging
 * presence checks) into a single Brotli archive `docs-archive.br` and remove
 * the archived files and now-empty directories.
 *
 * `packages/site-docs/dist/` (used for the static public site deploy) is left
 * untouched.
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  DOCS_ARCHIVE_FILENAME,
  encodeDocsArchive,
  type DocsArchiveEntry,
} from '../src/serve/docs-archive.js';

const KEEP_ON_DISK = new Set(['docs/index.html']);

export function packSiteDocsArchive(siteUiRoot: string): {
  archivedFiles: number;
  rawBytes: number;
  archiveBytes: number;
} {
  const root = resolve(siteUiRoot);
  const docsDir = join(root, 'docs');
  if (!existsSync(docsDir) || !statSync(docsDir).isDirectory()) {
    throw new Error(`pack-site-docs-archive: missing docs directory at ${docsDir}`);
  }

  const entries: DocsArchiveEntry[] = [];
  const toDelete: string[] = [];
  const dirsToPrune: string[] = [];
  let rawBytes = 0;

  const walk = (dir: string): void => {
    const children = readdirSync(dir).sort();
    for (const name of children) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) {
        walk(abs);
        dirsToPrune.push(abs);
      } else if (st.isFile()) {
        const rel = relative(root, abs).split(sep).join('/');
        if (KEEP_ON_DISK.has(rel)) continue;
        const body = readFileSync(abs);
        rawBytes += body.byteLength;
        entries.push({ path: rel, body });
        toDelete.push(abs);
      }
    }
  };
  walk(docsDir);

  const archive = encodeDocsArchive(entries);
  writeFileSync(join(root, DOCS_ARCHIVE_FILENAME), archive);

  for (const abs of toDelete) {
    unlinkSync(abs);
  }
  for (const dir of dirsToPrune) {
    if (readdirSync(dir).length === 0) {
      rmdirSync(dir);
    }
  }

  return {
    archivedFiles: entries.length,
    rawBytes,
    archiveBytes: archive.byteLength,
  };
}

if (import.meta.main) {
  const target = process.argv[2] ?? resolve(import.meta.dir, '..', 'dist', 'serve', 'site-ui');
  const stats = packSiteDocsArchive(target);
  console.log(
    `packed ${stats.archivedFiles} docs files (${(stats.rawBytes / 1e6).toFixed(2)} MB raw -> ` +
      `${(stats.archiveBytes / 1e6).toFixed(3)} MB ${DOCS_ARCHIVE_FILENAME})`,
  );
}
