import type { QuerySpec } from '@pyric/rules/internal/rtdb-runtime';
import { errorPrefix, validateWrite } from './sandbox/normalize.js';

export {
  validateLimit,
  validateOrderByChildPath,
  validateCursorKey,
  normalizeOptionalEndpointValue,
} from '@pyric/rules/internal/rtdb-runtime';

const PRIORITY_ERROR =
  'Query: When ordering by priority, the first argument passed to startAt(), startAfter() endAt(), endBefore(), or equalTo() must be a valid priority value (null, a number, or a string).';
const OBJECT_ENDPOINT_ERROR =
  'Query: First argument passed to startAt(), startAfter(), endAt(), endBefore(), or equalTo() cannot be an object.';
const KEY_ENDPOINT_ERROR =
  'Query: When ordering by key, the argument passed to startAt(), startAfter(), endAt(), endBefore(), or equalTo() must be a string.';
const KEY_SECOND_ARGUMENT_ERROR =
  'Query: When ordering by key, you may only pass one argument to startAt(), endAt(), or equalTo().';

function isServerValuePriority(value: unknown): boolean {
  return (
    value !== null
    && typeof value === 'object'
    && Object.keys(value as Record<string, unknown>).length === 1
    && typeof (value as Record<string, unknown>)['.sv'] === 'string'
  );
}

/**
 * Throw the SDK's error for a query spec it refuses. `path` is the query's
 * location, which endpoint value errors name; the root names none. Uses the
 * sandbox's own-property-safe `validateWrite` so queries rooted under
 * `__proto__`, `prototype`, or `constructor` are accepted (#1251).
 */
export function validateQuerySpec(spec: QuerySpec, path = '/'): void {
  if (spec.orderBy?.kind === 'child'
    && spec.orderBy.path.split('/').filter(Boolean).length === 0) {
    throw new Error('orderByChild: cannot pass in empty path. Use orderByValue() instead.');
  }
  for (const bound of spec.bounds) {
    const value = bound.value as unknown;
    validateWrite(value, path, errorPrefix(bound.kind, 'value'));
    switch (spec.orderBy?.kind ?? 'priority') {
      case 'key':
        if (typeof value !== 'string') throw new Error(KEY_ENDPOINT_ERROR);
        if (bound.key !== undefined) throw new Error(KEY_SECOND_ARGUMENT_ERROR);
        break;
      case 'priority':
        if (
          value !== null
          && typeof value !== 'string'
          && !(typeof value === 'number' && Number.isFinite(value))
          && !isServerValuePriority(value)
        ) {
          throw new Error(PRIORITY_ERROR);
        }
        break;
      case 'child':
      case 'value':
        if (value !== null && typeof value === 'object') throw new Error(OBJECT_ENDPOINT_ERROR);
        break;
    }
  }
}
