/**
 * Guardrail 6 — Markdown fenced-import and export-table verifier across
 * `pyric-plugin/`, `README.md`, `packages/<pkg>/README.md`, and
 * `packages/site-docs/src/content/`.
 *
 * Catches hallucinated or stale symbols in skill/README export tables such as:
 *   | `pyric/crashlytics` | `getCrashlytics`, `log`, `recordError` |
 * including `as` aliases (`sandbox as authSandbox` -> verifies `sandbox`).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  NAME_CHECKED_PACKAGES,
  REPO_ROOT,
  exportsOf,
  extractCodeBlocks,
  hasRuntimeOrTypeExport,
  importsInCodeBlock,
  packageOf,
  walkMarkdownFiles,
  type DocImport,
} from './markdown-exports-support.js';

interface TableExportRow {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly packageName: string;
  readonly subpath: string;
  readonly symbols: readonly string[];
}

function collectMarkdownFiles(): string[] {
  const files: string[] = [];
  const pluginDir = join(REPO_ROOT, 'pyric-plugin');
  if (existsSync(pluginDir)) walkMarkdownFiles(pluginDir, files);
  const rootReadme = join(REPO_ROOT, 'README.md');
  if (existsSync(rootReadme)) files.push(rootReadme);
  for (const dir of readdirSync(join(REPO_ROOT, 'packages'))) {
    const pkgReadme = join(REPO_ROOT, 'packages', dir, 'README.md');
    if (existsSync(pkgReadme)) files.push(pkgReadme);
  }
  const siteDocs = join(REPO_ROOT, 'packages/site-docs/src/content');
  if (existsSync(siteDocs)) walkMarkdownFiles(siteDocs, files);
  return [...new Set(files)].sort();
}

const IDENT_OR_ALIAS = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?$/;
const EXPORT_TABLE_HEADER = /\b(exports?|symbols?|api|helpers?|functions?|methods?)\b/i;

/**
 * Extract `| \`(pyric|pyric-admin)(/...)?\` | <backticked symbol list> |` rows
 * when the second column is an export/symbol list (identified either by the
 * table header naming exports/symbols or by cells consisting solely of
 * comma-separated backticked JS identifiers/aliases).
 */
export function extractTableExportRows(file: string): TableExportRow[] {
  const lines = readFileSync(file, 'utf8').split('\n');
  const rows: TableExportRow[] = [];
  let inFence = false;
  let tableHeaderHasExports = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.trim().startsWith('|')) {
      tableHeaderHasExports = false;
      continue;
    }
    const cells = line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 2) continue;
    // Detect header row preceding `|---|---|`.
    const next = (lines[i + 1] ?? '').trim();
    if (/^\|[\s:|-]+\|?$/.test(next)) {
      tableHeaderHasExports = EXPORT_TABLE_HEADER.test(cells[1] ?? '');
      continue;
    }
    if (/^[\s:-]+$/.test(cells[0] ?? '')) continue;

    const firstMatch = /^`((?:pyric-admin|pyric)(?:\/[^`\s*]+)?)`$/.exec(cells[0] ?? '');
    if (!firstMatch?.[1]) continue;
    const specifier = firstMatch[1];
    const owner = packageOf(specifier);
    if (!owner || !NAME_CHECKED_PACKAGES.has(owner.packageName)) continue;

    const secondCell = (cells[1] ?? '').replace(/\(.*?\)/g, '').trim();
    const tokens = [...secondCell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!.trim());
    if (tokens.length === 0) continue;

    // Skip descriptive prose rows (e.g. `| pyric/storage | Storage modular mirror, storage/sw |`)
    // unless the table header explicitly declares an export column or the entire cell is a pure identifier list.
    const remainder = secondCell.replace(/`[^`]+`/g, '').replace(/[,\s/·;+]+/g, '');
    const isPureSymbolList = remainder.length === 0;
    if (!tableHeaderHasExports && !isPureSymbolList) continue;

    const symbols: string[] = [];
    for (const token of tokens) {
      if (token.includes('/') || token.startsWith('firebase') || token.startsWith('pyric')) continue;
      const cleaned = token.replace(/\(\)$/, '').trim();
      const ident = IDENT_OR_ALIAS.exec(cleaned);
      if (ident?.[1]) symbols.push(ident[1]);
    }
    if (symbols.length === 0) continue;

    rows.push({
      file: relative(REPO_ROOT, file).replaceAll('\\', '/'),
      line: i + 1,
      specifier,
      ...owner,
      symbols,
    });
  }
  return rows;
}

describe('skill, README, and docs export-table verifier', () => {
  const files = collectMarkdownFiles();
  const nonSiteImports: DocImport[] = files
    .filter((file) => !relative(REPO_ROOT, file).startsWith('packages/site-docs/'))
    .flatMap((file) => extractCodeBlocks(file).flatMap(importsInCodeBlock));
  const tableRows = files.flatMap(extractTableExportRows);

  test('finds markdown export tables and skill/README fenced imports', () => {
    expect(files.length).toBeGreaterThan(10);
    expect(tableRows.length).toBeGreaterThan(0);
  });

  test('every fenced import in pyric-plugin/ and READMEs targets a declared subpath and real export', async () => {
    const problems: string[] = [];
    for (const entry of nonSiteImports) {
      const exportsMap = exportsOf(entry.packageName);
      if (!(entry.subpath in exportsMap)) {
        problems.push(`${entry.file}:${entry.line}: undeclared subpath ${entry.specifier}`);
        continue;
      }
      if (!NAME_CHECKED_PACKAGES.has(entry.packageName)) continue;
      for (const name of entry.names) {
        if (!(await hasRuntimeOrTypeExport(entry.packageName, entry.subpath, entry.specifier, name))) {
          problems.push(`${entry.file}:${entry.line}: missing export '${name}' from ${entry.specifier}`);
        }
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });

  test('every markdown export-table row lists real runtime or type exports (handling `as` aliases)', async () => {
    const problems: string[] = [];
    for (const row of tableRows) {
      const exportsMap = exportsOf(row.packageName);
      if (!(row.subpath in exportsMap)) {
        problems.push(`${row.file}:${row.line}: undeclared subpath ${row.specifier}`);
        continue;
      }
      for (const symbol of row.symbols) {
        if (!(await hasRuntimeOrTypeExport(row.packageName, row.subpath, row.specifier, symbol))) {
          problems.push(`${row.file}:${row.line}: missing export '${symbol}' from ${row.specifier}`);
        }
      }
    }
    expect(problems, problems.join('\n')).toEqual([]);
  });
});
