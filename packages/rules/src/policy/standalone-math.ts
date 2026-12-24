// Standalone-only math namespace extensions not present in Firebase Rules v2.
// Kept outside simulator/math-builtins.ts so Firestore and Storage evaluators stay conformant.
import { portableCos, portableLog1p, portableSin } from './portable-math.js';

export const STANDALONE_MATH_METHODS: ReadonlyMap<string, number> = new Map([
  ['sin', 1],
  ['cos', 1],
  ['log1p', 1],
]);

export function isStandaloneMathCall(
  object: { readonly type: string; readonly name?: unknown },
  method: string,
): boolean {
  return object.type === 'identifier' && object.name === 'math' && STANDALONE_MATH_METHODS.has(method);
}

export function applyStandaloneMath(method: string, value: number): number | undefined {
  if (method === 'sin') return portableSin(value);
  if (method === 'cos') return portableCos(value);
  if (method === 'log1p') return portableLog1p(value);
  return undefined;
}
