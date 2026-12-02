/**
 * Shared Markdown import and workspace-export inspection helpers used by
 * `docs-imports.test.ts` and `skill-exports.test.ts` (Guardrail 6).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';

export const REPO_ROOT = resolve(import.meta.dir, '../../..');
export const CODE_LANGUAGES = new Set(['ts', 'typescript', 'tsx', 'js', 'javascript', 'jsx', 'mjs']);
export const NAME_CHECKED_PACKAGES = new Set(['pyric', 'pyric-admin']);

export interface DocImport {
  readonly file: string;
  readonly line: number;
  readonly specifier: string;
  readonly packageName: string;
  readonly subpath: string;
  readonly names: readonly string[];
}

export interface CodeBlock {
  readonly file: string;
  readonly startLine: number;
  readonly source: string;
}

export function walkMarkdownFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry === '.astro') continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) walkMarkdownFiles(full, out);
    else if (/\.mdx?$/.test(entry)) out.push(full);
  }
}

export function extractCodeBlocks(file: string, content: string = readFileSync(file, 'utf8')): CodeBlock[] {
  const lines = content.split('\n');
  const blocks: CodeBlock[] = [];
  let open: { lang: string; startLine: number; body: string[] } | null = null;
  lines.forEach((line, index) => {
    if (open === null) {
      const fence = /^\s*```\s*([A-Za-z0-9_-]*)/.exec(line);
      if (fence) open = { lang: (fence[1] ?? '').toLowerCase(), startLine: index + 2, body: [] };
      return;
    }
    if (/^\s*```\s*$/.test(line)) {
      if (CODE_LANGUAGES.has(open.lang)) {
        blocks.push({ file, startLine: open.startLine, source: open.body.join('\n') });
      }
      open = null;
      return;
    }
    open.body.push(line);
  });
  return blocks;
}

export function packageOf(specifier: string): { packageName: string; subpath: string } | null {
  const match = /^(pyric-admin|pyric|@pyric\/[a-z0-9-]+)(\/.*)?$/.exec(specifier);
  if (!match?.[1]) return null;
  return { packageName: match[1], subpath: match[2] ? `.${match[2]}` : '.' };
}

export function importsInCodeBlock(block: CodeBlock): DocImport[] {
  const found: DocImport[] = [];
  const source = ts.createSourceFile(
    'block.tsx',
    block.source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  );
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const owner = packageOf(specifier);
    if (!owner) continue;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;
    const names: string[] = [];
    if (clause?.name) names.push('default');
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        names.push((element.propertyName ?? element.name).text);
      }
    }
    const { line } = source.getLineAndCharacterOfPosition(statement.getStart(source));
    found.push({
      file: relative(REPO_ROOT, block.file).replaceAll('\\', '/'),
      line: block.startLine + line,
      specifier,
      ...owner,
      names,
    });
  }
  return found;
}

export type ExportTarget = string | { [condition: string]: ExportTarget } | null;

interface WorkspaceManifest {
  readonly name?: string;
  readonly exports?: Record<string, ExportTarget>;
}

const WORKSPACE_PACKAGE_DIRS: ReadonlyMap<string, string> = new Map(
  readdirSync(join(REPO_ROOT, 'packages')).flatMap((dir): [string, string][] => {
    const file = join(REPO_ROOT, 'packages', dir, 'package.json');
    let manifest: WorkspaceManifest;
    try {
      manifest = JSON.parse(readFileSync(file, 'utf8')) as WorkspaceManifest;
    } catch {
      return [];
    }
    return manifest.name === undefined ? [] : [[manifest.name, join(REPO_ROOT, 'packages', dir)]];
  }),
);

export function packageDirOf(packageName: string): string {
  const dir = WORKSPACE_PACKAGE_DIRS.get(packageName);
  if (dir === undefined) throw new Error(`${packageName} is not a workspace package under packages/`);
  return dir;
}

const exportsCache = new Map<string, Record<string, ExportTarget>>();

export function exportsOf(packageName: string): Record<string, ExportTarget> {
  const cached = exportsCache.get(packageName);
  if (cached) return cached;
  const manifest = JSON.parse(
    readFileSync(join(packageDirOf(packageName), 'package.json'), 'utf8'),
  ) as WorkspaceManifest;
  const result = manifest.exports ?? {};
  exportsCache.set(packageName, result);
  return result;
}

export function typesFileOf(packageName: string, subpath: string): string | null {
  const entry = exportsOf(packageName)[subpath];
  if (!entry || typeof entry !== 'object' || typeof entry.types !== 'string') return null;
  return join(packageDirOf(packageName), entry.types);
}

const typeExportCache = new Map<string, Set<string>>();

export function typeExportsOf(typesFile: string): Set<string> {
  const cached = typeExportCache.get(typesFile);
  if (cached) return cached;
  const program = ts.createProgram([typesFile], { noEmit: true, skipLibCheck: true });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(typesFile);
  const moduleSymbol = sourceFile ? checker.getSymbolAtLocation(sourceFile) : undefined;
  const names = new Set<string>();
  if (moduleSymbol) {
    for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
      const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      if (target.flags & ts.SymbolFlags.Type) names.add(symbol.name);
    }
  }
  typeExportCache.set(typesFile, names);
  return names;
}

const moduleCache = new Map<string, Record<string, unknown>>();

export async function hasRuntimeOrTypeExport(
  packageName: string,
  subpath: string,
  specifier: string,
  name: string,
): Promise<boolean> {
  let mod = moduleCache.get(specifier);
  if (mod === undefined) {
    mod = (await import(specifier)) as Record<string, unknown>;
    moduleCache.set(specifier, mod);
  }
  if (name in mod) return true;
  const typesFile = typesFileOf(packageName, subpath);
  return typesFile !== null && typeExportsOf(typesFile).has(name);
}
