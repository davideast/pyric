import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  NAME_CHECKED_PACKAGES,
  REPO_ROOT,
  exportsOf,
  extractCodeBlocks,
  hasRuntimeOrTypeExport,
  importsInCodeBlock,
  walkMarkdownFiles,
  type DocImport,
} from './markdown-exports-support.js';

/**
 * Every import in a TypeScript or JavaScript code block of the site docs names
 * a real entry and a real export.
 */
const CONTENT_ROOT = join(REPO_ROOT, 'packages/site-docs/src/content');

/**
 * Imported names a guide still uses because the capability it documents has
 * no public entry yet. Keyed `file: name from specifier`; an entry that no
 * longer occurs fails the suite, so the list only shrinks.
 */
const UNRESOLVED_NAMES: Record<string, string> = {};

function collectImports(): DocImport[] {
  const files: string[] = [];
  walkMarkdownFiles(CONTENT_ROOT, files);
  return files.flatMap((file) =>
    extractCodeBlocks(file, readFileSync(file, 'utf8')).flatMap(importsInCodeBlock),
  );
}

describe('docs imports', () => {
  const imports = collectImports();

  test('the scan finds the docs imports', () => {
    expect(imports.length).toBeGreaterThan(20);
  });

  test('every imported subpath is in the package exports map', () => {
    const offenders = imports.filter((entry) => !(entry.subpath in exportsOf(entry.packageName)));
    const message = offenders.map((entry) => `${entry.file}:${entry.line}: ${entry.specifier}`).join('\n');
    expect(offenders, message).toEqual([]);
  });

  async function missingNames(): Promise<Array<{ key: string; at: string }>> {
    const missing: Array<{ key: string; at: string }> = [];
    for (const entry of imports) {
      if (!NAME_CHECKED_PACKAGES.has(entry.packageName)) continue;
      if (!(entry.subpath in exportsOf(entry.packageName))) continue;
      for (const name of entry.names) {
        if (await hasRuntimeOrTypeExport(entry.packageName, entry.subpath, entry.specifier, name)) continue;
        missing.push({
          key: `${entry.file}: ${name} from ${entry.specifier}`,
          at: `${entry.file}:${entry.line}: ${name} from ${entry.specifier}`,
        });
      }
    }
    return missing;
  }

  test('every imported name from pyric and pyric-admin is exported by its entry', async () => {
    const offenders = (await missingNames()).filter((m) => !(m.key in UNRESOLVED_NAMES)).map((m) => m.at);
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  test('every unresolved name still occurs in the docs', async () => {
    const occurring = new Set((await missingNames()).map((m) => m.key));
    const stale = Object.keys(UNRESOLVED_NAMES).filter((key) => !occurring.has(key));
    expect(stale, stale.join('\n')).toEqual([]);
  });
});
