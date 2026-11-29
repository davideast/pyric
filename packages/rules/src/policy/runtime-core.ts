// Module-scope core primitives for hoisted standalone and shared policy runtimes.
// Pure standard ECMAScript (zero Node dependencies, tree-shakeable with no side effects).
export const boundedCoreRuntime = `const VAL_TAG = /*#__PURE__*/ Symbol('pyric.val');
const FORBIDDEN_KEYS = /*#__PURE__*/ new Set(['__proto__', 'constructor', 'prototype']);
class RuleError extends Error {}
class ResourceLimitError extends Error {}
function fail(m) { throw new RuleError(m); }
function limit(m) { throw new ResourceLimitError(m); }
function createBudget(b = 1000000, s) { return { b, r: b, i: 0, s }; }
function rtUsed(st) { return st.b - st.r; }
function rtTick(st, n = 1) { if ((st.r -= n) < 0) limit('Evaluation budget exceeded'); }
function read(v) { if (v instanceof RuleError) throw v; return v; }
function bool(x) { if (typeof x !== 'boolean') fail('Expected a boolean'); return x; }
function list(x) { if (!Array.isArray(x)) fail('Expected a list'); if (x.length > 4096) limit('List bound exceeded'); return x; }
function text(x) { if (typeof x !== 'string') fail('Expected a string'); if (x.length > 4096) limit('String bound exceeded'); return x; }
function valTag(x) { return x !== null && typeof x === 'object' && Object.hasOwn(x, VAL_TAG) ? x[VAL_TAG] : 0; }
function checkKey(k) { if (k.length >= 9 && (k === '__proto__' || k === 'constructor' || k === 'prototype')) fail('Missing own data value: forbidden key ' + k); return k; }
function ownData(obj, key) {
  if (typeof key === 'string') checkKey(key);
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !('value' in desc)) fail('Missing own data value');
  return desc.value;
}
function logicalImpl(determining, left, right) {
  let first;
  try { first = bool(read(left())); }
  catch (error) {
    if (!(error instanceof RuleError)) throw error;
    let second;
    try { second = bool(read(right())); }
    catch (err2) { if (!(err2 instanceof RuleError)) throw err2; throw error; }
    if (second === determining) return second;
    throw error;
  }
  return first === determining ? first : bool(read(right()));
}
function cap1(fn, a) { if (a instanceof RuleError) return a; try { return fn(a); } catch (e) { if (e instanceof RuleError) return e; throw e; } }
function cap2(fn, a, b) { if (a instanceof RuleError) return a; if (b instanceof RuleError) return b; try { return fn(a, b); } catch (e) { if (e instanceof RuleError) return e; throw e; } }
function capSt1(fn, s, a) { if (a instanceof RuleError) return a; try { return fn(s, a); } catch (e) { if (e instanceof RuleError) return e; throw e; } }
function capSt2(fn, s, a, b) { if (a instanceof RuleError) return a; if (b instanceof RuleError) return b; try { return fn(s, a, b); } catch (e) { if (e instanceof RuleError) return e; throw e; } }
function capSt3(fn, s, a, b, c) { if (a instanceof RuleError) return a; if (b instanceof RuleError) return b; if (c instanceof RuleError) return c; try { return fn(s, a, b, c); } catch (e) { if (e instanceof RuleError) return e; throw e; } }
`;
