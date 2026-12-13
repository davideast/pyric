import { pathSegments } from './paths.js';

/** True for invalid Firebase keys. Mirrors `INVALID_KEY_REGEX_`
 *  (`validation.ts:45`): `.`, `#`, `$`, `/`, `[`, `]`, control chars. */
const INVALID_KEY_REGEX = /[[\].#$/\u0000-\u001F\u007F]/;
const MAX_LEAF_BYTES = 10 * 1024 * 1024;
const MAX_PATH_BYTES = 768;
const MAX_PATH_DEPTH = 32;

interface ValidationPath {
  readonly prefix: string;
  readonly parts: string[];
  bytes: number;
}

/** UTF-8 byte length matching `@firebase/util`'s `stringLength`. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      bytes += 1;
    } else if (code < 2048) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** A valid Firebase key -- non-empty string, no forbidden chars. Mirrors
 *  `isValidKey` (`validation.ts:58`). The `.priority` / `.value` / `.sv`
 *  metadata keys are handled by the caller before this check. */
function isValidKey(key: string): boolean {
  return key.length !== 0 && !INVALID_KEY_REGEX.test(key);
}

/** True for a number RTDB rejects (NaN / +-Infinity). Mirrors
 *  `isInvalidJSONNumber` (`util.ts`). */
export function isInvalidJSONNumber(value: unknown): boolean {
  return (
    typeof value === 'number' &&
    (Number.isNaN(value) || value === Infinity || value === -Infinity)
  );
}

/** Where in a write a validation error points, as the SDK prints it: the
 *  path's segments joined with `.`, or nothing at the root
 *  (`validationPathToErrorString`). */
function describePath(path: ValidationPath): string {
  return path.parts.length === 0 ? '' : `in property '${path.parts.join('.')}'`;
}

function checkPathLimits(path: ValidationPath): void {
  if (path.bytes > MAX_PATH_BYTES) {
    throw new Error(`${path.prefix}has a key path longer than ${MAX_PATH_BYTES} bytes (${path.bytes}).`);
  }
  if (path.parts.length > MAX_PATH_DEPTH) {
    throw new Error(
      `${path.prefix}path specified exceeds the maximum depth that can be written (${MAX_PATH_DEPTH}) ` +
        `or object contains a cycle ${describePath(path)}`,
    );
  }
}

function startPath(prefix: string, segments: readonly string[]): ValidationPath {
  let bytes = Math.max(1, segments.length);
  for (const part of segments) {
    bytes += utf8Length(part);
  }
  const path: ValidationPath = { prefix, parts: [...segments], bytes };
  checkPathLimits(path);
  return path;
}

function pushPart(path: ValidationPath, part: string): void {
  if (path.parts.length > 0) path.bytes += 1;
  path.parts.push(part);
  path.bytes += utf8Length(part);
  checkPathLimits(path);
}

function popPart(path: ValidationPath): void {
  const last = path.parts.pop() ?? '';
  path.bytes -= utf8Length(last);
  if (path.parts.length > 0) path.bytes -= 1;
}

/** The start of the SDK's error for a refused argument, such as
 *  `push failed: value argument ` (`util.errorPrefix`). */
export function errorPrefix(fnName: string, argName: string): string {
  return `${fnName} failed: ${argName} argument `;
}

/**
 * Validate a value against RTDB's write rules, throwing the SDK's error (a
 * plain `Error` with the same text) on the first violation. Mirrors
 * `validateFirebaseData` / `ValidationPath` (`@firebase/database`):
 * `undefined`, a function, `NaN` or an infinity anywhere, an invalid key, a
 * `.value` key beside real children, UTF-8 key paths past 768 bytes, path
 * depth past 32 segments (including cycles), and UTF-8 string leaves past
 * 10 MiB. An array hole is skipped, as the SDK's `each` skips it; an element
 * that is explicitly `undefined` is not. `path` is the path the SDK names in
 * the error (for `push`, the parent's), and `prefix` names the call, as
 * {@link errorPrefix} builds it.
 */
export function validateWrite(value: unknown, path: string, prefix = errorPrefix('set', 'value')): void {
  validateData(value, pathSegments(path), prefix);
}

function checkData(value: unknown, path: ValidationPath): void {
  const where = describePath(path);
  if (value === undefined) {
    throw new Error(`${path.prefix}contains undefined ${where}`);
  }
  if (typeof value === 'function') {
    throw new Error(`${path.prefix}contains a function ${where} with contents = ${String(value)}`);
  }
  if (isInvalidJSONNumber(value)) {
    throw new Error(`${path.prefix}contains ${String(value)} ${where}`);
  }
  if (typeof value === 'string') {
    if (value.length > MAX_LEAF_BYTES / 3 && utf8Length(value) > MAX_LEAF_BYTES) {
      throw new Error(
        `${path.prefix}contains a string greater than ${MAX_LEAF_BYTES} utf8 bytes ${where} ('${value.substring(0, 50)}...')`,
      );
    }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  let hasDotValue = false;
  let hasActualChild = false;
  // Own enumerable keys, as the SDK's `each` walks them: an array hole is
  // not a key, so it is skipped.
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === '.value') {
      hasDotValue = true;
    } else if (key !== '.priority' && key !== '.sv') {
      hasActualChild = true;
      if (!isValidKey(key)) {
        throw new Error(
          `${path.prefix} contains an invalid key (${key}) ${describePath(path)}.  Keys must be non-empty strings ` +
            'and can\'t contain ".", "#", "$", "/", "[", or "]"',
        );
      }
    }
    pushPart(path, key);
    checkData(child, path);
    popPart(path);
  }
  if (hasDotValue && hasActualChild) {
    throw new Error(`${path.prefix} contains ".value" child ${describePath(path)} in addition to actual children.`);
  }
}

export function validateData(value: unknown, segments: readonly string[], prefix: string): void {
  checkData(value, startPath(prefix, segments));
}
