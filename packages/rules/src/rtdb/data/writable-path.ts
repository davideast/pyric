import { pathSegments } from './paths.js';

/**
 * `/.info` holds connection metadata the client reads; nothing writes it.
 * Production's SDK refuses a write there before it reaches the database,
 * and the database refuses one that arrives (capture
 * rtdb-modular-info-write-validation).
 */

/** Whether `path`'s first segment is `.info`. */
export function isInfoPath(path: string): boolean {
  return path.split('/').find((segment) => segment.length > 0) === '.info';
}

/** Reason reported when a client listener read under `/.info/` bypasses security rules. */
export const RTDB_INFO_READ_EXEMPTION_REASON =
  '/.info/ system metadata paths are always readable by client listeners regardless of security rules.';

/**
 * Whether an RTDB rule check targets a `/.info/` system metadata read, which
 * bypasses security rules regardless of ancestor `.read` expressions (capture
 * rtdb-modular-info-rules-exemption). Writes are never exempt; one-shot `get()`
 * and REST requests are refused by production as invalid paths rather than
 * evaluated against security rules.
 */
export function isRtdbInfoReadExempt(operation: string, path: string): boolean {
  return operation === 'read' && isInfoPath(path);
}

/**
 * Throw the SDK's error for a write API `fnName` called on a location under
 * `/.info`, such as `set failed = Can't modify data under /.info/`.
 */
export function validateWritablePath(fnName: string, path: string): void {
  if (isInfoPath(path)) throw new Error(`${fnName} failed = Can't modify data under /.info/`);
}

/** The database's rejection of a write under `/.info` that reached it. */
export function invalidInfoWrite(): Error {
  const error = new Error('INVALID_PARAMETERS: Invalid token in path') as Error & { code: string };
  error.code = 'INVALID_PARAMETERS';
  return error;
}

/** A key the SDK accepts in a path: non-empty, without `.`, `#`, `$`, `/`, `[`, `]` or a control character. */
const INVALID_KEY_CHARS = /[[\].#$/\u0000-\u001F\u007F]/;

/**
 * Validate `update()` keys as the SDK does before the write is sent: each
 * segment is a valid key, and no key is an ancestor of another. `segmentsOf`
 * splits a key into segments; the sandbox's default also refuses the
 * segments its tree cannot store.
 */
export function validateUpdatePaths(
  values: Record<string, unknown>,
  segmentsOf: (path: string) => string[] = pathSegments,
  fnName = 'update',
): void {
  for (const key of Object.keys(values)) {
    const segments = segmentsOf(key);
    segments.forEach((segment, index) => {
      const isTrailingPriority = segment === '.priority' && index === segments.length - 1;
      if (!isTrailingPriority && (segment.length === 0 || INVALID_KEY_CHARS.test(segment))) {
        throw new Error(
          `${fnName} failed: values argument contains an invalid key (${segment}) in path /${segments.join('/')}. ` +
          'Keys must be non-empty strings and can\'t contain ".", "#", "$", "/", "[", or "]"',
        );
      }
    });
  }
  const paths = Object.keys(values).map((path) => `/${segmentsOf(path).join('/')}`);
  for (let leftIndex = 0; leftIndex < paths.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < paths.length; rightIndex++) {
      const left = paths[leftIndex]!;
      const right = paths[rightIndex]!;
      const [ancestor, descendant] = left.length <= right.length
        ? [left, right]
        : [right, left];
      // The SDK's pathContains reads the root as an ancestor of every path.
      const isRoot = ancestor === '/';
      if (ancestor === descendant || isRoot || descendant.startsWith(`${ancestor}/`)) {
        throw new Error(
          `${fnName} failed: values argument contains a path ${ancestor} that is ancestor of another path ${descendant}`,
        );
      }
    }
  }
}

/**
 * Throw the SDK's error for a reference path that holds `.`, `#`, `$`, `[`
 * or `]` outside a leading `/.info`, or, unless `allowEmpty`, is empty.
 */
export function validateReferencePath(path: string, allowEmpty: boolean): void {
  // A caller without types can pass any value; the SDK refuses one that is not a string.
  const isString = typeof path === 'string';
  const normalized = isString ? path.replace(/^\/*\.info(\/|$)/, '/') : '';
  const isInvalidLength = !allowEmpty && isString && path.length === 0;
  // The SDK's path regex also refuses the control characters U+0000 to U+001F and U+007F.
  const containsForbiddenChars = /[.#$[\]\u0000-\u001F\u007F]/.test(normalized);
  if (!isString || isInvalidLength || containsForbiddenChars) {
    throw new Error(
      `child failed: path argument was an invalid path = "${path}". Paths must be non-empty strings and can't contain ".", "#", "$", "[", or "]"`,
    );
  }
}
