import { validateUpdatePaths as validateRuleUpdatePaths } from '@pyric/rules/internal/rtdb-runtime';
import { pathSegments } from './sandbox/data-tree.js';

export { isInfoPath, validateWritablePath, invalidInfoWrite, validateReferencePath } from '@pyric/rules/internal/rtdb-runtime';

/**
 * Validate `update()` keys as the SDK does before the write is sent: each
 * segment is a valid key, and no key is an ancestor of another. Defaults to
 * the own-property-safe `pathSegments` splitter so `__proto__`, `prototype`,
 * and `constructor` are accepted as ordinary keys (#1251).
 */
export function validateUpdatePaths(
  values: Record<string, unknown>,
  segmentsOf: (path: string) => string[] = pathSegments,
  fnName = 'update',
): void {
  validateRuleUpdatePaths(values, segmentsOf, fnName);
}
