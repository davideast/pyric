/**
 * CLI-only `--out <path>` and clean stdout JSON handling for
 * `pyric crashlytics export`. Kept outside the sandbox method record so
 * `crashlytics.export` remains browser-safe for Studio SharedWorker bundles.
 */
import { mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { OperationResult } from '../bridge/surface/types.js';
import type { ParsedArgs } from './parse-args.js';

export type ExportOutTarget =
  | { readonly kind: 'stdout-raw' }
  | { readonly kind: 'file'; readonly rawPath: string; readonly resolvedPath: string };

/**
 * Strip `--out` from parsed flags for `crashlytics.export` before passing to
 * `argumentsFromFlags`. Returns `null` for every other method key.
 */
export function extractCrashlyticsExportOut(
  key: string,
  parsed: ParsedArgs,
  cwd: string,
):
  | { readonly parsed: ParsedArgs; readonly target: ExportOutTarget | null }
  | { readonly error: string } {
  if (key !== 'crashlytics.export') {
    return { parsed, target: null };
  }
  const hasOut = parsed.flags.has('out');
  if (!hasOut) {
    return { parsed, target: { kind: 'stdout-raw' } };
  }
  const raw = parsed.flags.get('out');
  if (Array.isArray(raw)) {
    return { error: '--out was passed more than once; pass a single path or --out -.' };
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { error: '--out needs a file path (or - for stdout). Pass --out <path>.' };
  }
  const flags = new Map(parsed.flags);
  flags.delete('out');
  const trimmed = raw.trim();
  const nextParsed: ParsedArgs = { ...parsed, flags };
  if (trimmed === '-') {
    return { parsed: nextParsed, target: { kind: 'stdout-raw' } };
  }
  const resolvedPath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
  return {
    parsed: nextParsed,
    target: { kind: 'file', rawPath: trimmed, resolvedPath },
  };
}

/**
 * Render or write the result of `crashlytics.export`. Returns an error string
 * if writing `--out <path>` fails.
 */
export function writeCrashlyticsExportOutput(
  result: OperationResult,
  target: ExportOutTarget,
  printsJson: boolean,
  stdout: { write(text: string): void },
): string | null {
  const serialized = `${JSON.stringify(result.data, null, 2)}\n`;
  if (target.kind === 'stdout-raw') {
    if (printsJson) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(serialized);
    }
    return null;
  }

  try {
    try {
      if (statSync(target.resolvedPath).isDirectory()) {
        return `--out path '${target.rawPath}' is a directory; pass a file path.`;
      }
    } catch {
      // File does not exist yet -- expected for a new export path.
    }
    mkdirSync(dirname(target.resolvedPath), { recursive: true });
    const tmpPath = `${target.resolvedPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, serialized, 'utf8');
    renameSync(tmpPath, target.resolvedPath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `Could not write Crashlytics export to '${target.rawPath}': ${detail}.`;
  }

  if (printsJson) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          out: target.rawPath,
          summary: result.summary,
          bytes: Buffer.byteLength(serialized, 'utf8'),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout.write(`Wrote Crashlytics export to ${target.rawPath} (${result.summary})\n`);
  }
  return null;
}
