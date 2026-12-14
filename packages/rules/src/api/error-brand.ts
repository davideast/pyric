/**
 * Cross-copy `instanceof` branding helpers for public `@pyric/rules` error
 * classes. When duplicate installs or separate bundles of `@pyric/rules` load
 * in the same runtime, class prototype identity diverges; each public error
 * class stamps a unique `Symbol.for` brand on its instances and checks it via
 * `[Symbol.hasInstance]` while preserving native subclass and cross-class
 * semantics.
 */

export function brandError(instance: Error, brand: symbol): void {
  Object.defineProperty(instance, brand, { value: true });
}

export function isBrandedError(
  ctor: unknown,
  ownCtor: unknown,
  brand: symbol,
  value: unknown,
): boolean {
  if (typeof ctor === 'function' && Function.prototype[Symbol.hasInstance].call(ctor, value)) {
    return true;
  }
  if (ctor !== ownCtor) {
    return false;
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[brand] === true
  );
}
