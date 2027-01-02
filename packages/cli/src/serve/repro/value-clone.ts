/**
 * Dependency-free JSON-value cloning and own-property definition shared by
 * repro formatting and worker-wire token-claim sanitization without pulling
 * the repro file's Zod schema into browser-only worker bundles.
 */

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function defineOwnField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Copy a JSON value verbatim while defining every object key via
 * `Object.defineProperty` so `"__proto__"` stays an own data property.
 */
export function cloneReproValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneReproValue);
  if (!isPlainObject(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    defineOwnField(copy, key, cloneReproValue(child));
  }
  return copy;
}
