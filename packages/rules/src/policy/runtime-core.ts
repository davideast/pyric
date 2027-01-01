// Module-scope core primitives for hoisted standalone and shared policy runtimes.
// Pure standard ECMAScript (zero Node dependencies, tree-shakeable with no side effects).
const MISSING_OWN_DATA = 'Missing own data value';
export const UNKNOWN_RECORD_FIELD = 'Unknown record field';
const MAX_ERROR_KEY_CHARS = 64;

function formatErrorKey(key: string | number): string {
  const raw = String(key);
  const truncated = raw.length > MAX_ERROR_KEY_CHARS;
  let end = MAX_ERROR_KEY_CHARS;
  if (truncated && (raw.charCodeAt(MAX_ERROR_KEY_CHARS - 1) & 0xfc00) === 0xd800) {
    end = MAX_ERROR_KEY_CHARS - 1;
  }
  const sliced = truncated ? raw.slice(0, end) : raw;
  const safe = sliced.replace(
    /[\x00-\x1f\x7f]/g,
    (ch) => '\\x' + ch.charCodeAt(0).toString(16).padStart(2, '0'),
  );
  const display = raw === '' ? '""' : safe;
  const suffix = truncated ? '...(truncated)' : '';
  return display + suffix;
}

/** Format a `Missing own data value` message with a bounded, control-escaped key when known. */
export function formatMissingOwnData(key?: unknown): string {
  if (typeof key !== 'string' && typeof key !== 'number') return MISSING_OWN_DATA;
  return `${MISSING_OWN_DATA}: ${formatErrorKey(key)}`;
}

/** Format an `Unknown record field` message with a bounded, control-escaped key. */
export function formatUnknownRecordField(key: string): string {
  return `${UNKNOWN_RECORD_FIELD}: ${formatErrorKey(key)}`;
}

/** Format the interpreter's resource-limit message when a `bounded.*` input exceeds its limit. */
export function formatBoundedInputLimit(
  op: string,
  count: number,
  limit: number,
  suffix?: unknown,
): string {
  if (op === 'append') {
    const total = count + (Array.isArray(suffix) ? suffix.length : 0);
    return `Append exceeds declared limit ${limit}: ${total} items`;
  }
  if (op === 'concat') {
    return `Concat exceeds declared limit ${limit}: ${count} items`;
  }
  return `Collection exceeds declared limit ${limit}: ${count} items`;
}

export const boundedCoreRuntime = `const VAL_TAG = /*#__PURE__*/ Symbol('pyric.val');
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
const _MV='${MISSING_OWN_DATA}';
function _fk(k){const r=String(k),t=r.length>${MAX_ERROR_KEY_CHARS},e=t&&(r.charCodeAt(${MAX_ERROR_KEY_CHARS - 1})&0xfc00)===0xd800?${MAX_ERROR_KEY_CHARS - 1}:${MAX_ERROR_KEY_CHARS},s=(t?r.slice(0,e):r).replace(/[\\x00-\\x1f\\x7f]/g,(c)=>'\\\\x'+c.charCodeAt(0).toString(16).padStart(2,'0'));return (r===''?'""':s)+(t?'...(truncated)':'');}
function _mv(k){return typeof k!=='string'&&typeof k!=='number'?_MV:_MV+': '+_fk(k);}
function _mve(k){return new RuleError(_mv(k));}
function checkKey(k) { if (k.length >= 9 && (k === '__proto__' || k === 'constructor' || k === 'prototype')) fail(_MV + ': forbidden key ' + k); return k; }
function ownData(obj, key) {
  if (typeof key === 'string') checkKey(key);
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (!desc || !Object.hasOwn(desc, 'value')) throw _mve(key);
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
function concat(st, lists, bound) {
  list(lists);
  let err;
  let total = 0;
  for (let i = 0; i < lists.length; i++) {
    rtTick(st);
    const part = lists[i];
    if (part instanceof RuleError) { err ??= part; continue; }
    if (!Array.isArray(part)) { err ??= new RuleError('Expected a list'); continue; }
    if (part.length > 4096) limit('List bound exceeded');
    total += part.length;
  }
  if (total > bound) limit('Concat exceeds declared limit ' + bound + ': ' + total + ' items');
  if (err) return err;
  rtTick(st, total);
  const out = [];
  for (let i = 0; i < lists.length; i++) {
    const part = lists[i];
    for (let j = 0; j < part.length; j++) out.push(part[j]);
  }
  return out;
}
`;
