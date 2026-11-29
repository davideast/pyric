// Hoisted zero-dependency runtime for generated standalone and shared ES modules.
// Runs identically in browsers, edge workers, Node, and Bun with Rules-v2-faithful values,
// own-data/prototype hardening, non-absorbable tick limits, and static tree-shakeable exports.
import { emitSharedRuntimeDeclarations } from './emit-declarations.js';
import { boundedCoreRuntime } from './runtime-core.js';
import {
  boundedRuntimeClass,
  boundedRuntimeOps,
  boundedRuntimeSelf,
  boundedSharedExports,
  SHARED_RUNTIME_EXPORTS,
} from './runtime-facade.js';
import { boundedRe2Bridge } from './runtime-re2-bridge.js';
import { boundedTypesRuntime } from './runtime-types.js';

export interface SharedRuntimeResult {
  target: 'shared-runtime';
  moduleSource: string;
  declarationSource: string;
  exports: string[];
}

const boundedOpsRuntime = `let _utf8Enc;
function member(xs, key) {
  if (!isMap(xs)) fail('Expected a record for member access');
  return ownData(xs, key);
}
function index(xs, i) {
  if (typeof xs === 'string' || Array.isArray(xs)) {
    const idx = intIndex(i);
    if (idx < 0 || idx >= xs.length) fail('Index outside collection');
    return typeof xs === 'string' ? text(xs)[idx] : ownData(xs, idx);
  }
  if (!isMap(xs) || typeof i !== 'string') fail('Expected a record key');
  return ownData(xs, i);
}
function indexAt(i, xs) {
  return index(xs, i);
}
function slice(st, xs, start, end) {
  const from = requireInt(start);
  const to = requireInt(end);
  if (typeof xs !== 'string' && !Array.isArray(xs)) fail('Slice not supported on this type');
  const len = BigInt(xs.length);
  if (from < 0n || from >= len) fail('Index out of bound error');
  const endIdx = to - 1n;
  if (endIdx < 0n || endIdx >= len) fail('Index out of bound error');
  if (from > to) fail('Illegal range error');
  rtTick(st, Number(to - from));
  return xs.slice(Number(from), Number(to));
}
function inOp(st, coll, el) {
  if (coll === null || coll === undefined) fail('Null value error.');
  if (Array.isArray(coll)) {
    rtTick(st, coll.length);
    return coll.some((m) => listEq(st, m, el));
  }
  if (valTag(coll) === 4) {
    rtTick(st, coll.items.length);
    return coll.has(st, el);
  }
  if (isMap(coll)) {
    if (typeof el !== 'string') fail('Expected a string key');
    return Object.hasOwn(coll, el);
  }
  fail('Function not found error: Name: [in].');
}
function isOp(v, t) {
  switch (t) {
    case 'string': return typeof v === 'string';
    case 'int': return isInt(v);
    case 'float': return isFloat(v);
    case 'number': return isNum(v);
    case 'bool': return typeof v === 'boolean';
    case 'null': return v === null;
    case 'list': return Array.isArray(v);
    case 'set': return valTag(v) === 4;
    case 'map': return isMap(v);
    case 'timestamp': return valTag(v) === 2;
    case 'duration': return valTag(v) === 3;
    case 'bytes': return valTag(v) === 1;
    default: return false;
  }
}
// Copy plain input data into the evaluation. Bound work before traversing it.
function data(st, value, depth = 0) {
  if (++st.i > 16384 || depth > 32) limit('Input depth or node bound exceeded');
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && !Object.is(value, -0) ? BigInt(value) : new FloatVal(value);
  }
  if (typeof value === 'bigint') return checkInt64(value);
  if (typeof value === 'string') return text(value);
  if (value instanceof Uint8Array) {
    if (Object.getPrototypeOf(value) !== Uint8Array.prototype) fail('Expected plain bytes data');
    if (value.length > 65536) limit('Bytes bound exceeded');
    if (Object.getOwnPropertySymbols(value).length) fail('Expected plain data without symbols');
    for (const k of Object.getOwnPropertyNames(value)) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (d && !('value' in d)) fail('Missing own data value');
    }
    return new BytesVal(Uint8Array.prototype.slice.call(value));
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) fail('Expected plain list data');
    list(value);
    if (Object.getOwnPropertySymbols(value).length) fail('Expected plain data without symbols');
    for (const k of Object.getOwnPropertyNames(value)) {
      const d = Object.getOwnPropertyDescriptor(value, k);
      if (d && !('value' in d)) fail('Missing own data value');
    }
    const result = [];
    for (let i = 0; i < value.length; i++) result.push(data(st, ownData(value, i), depth + 1));
    return result;
  }
  if (!value || typeof value !== 'object') fail('Expected plain data');
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) fail('Expected plain record data');
  if (Object.getOwnPropertySymbols(value).length) fail('Expected plain data without symbols');
  const result = Object.create(null);
  let count = 0;
  for (const key of Object.getOwnPropertyNames(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc)) fail('Missing own data value');
    if (!desc.enumerable) continue;
    if (++count > 4096) limit('Record size bound exceeded');
    checkKey(text(key));
    Object.defineProperty(result, key, { value: data(st, desc.value, depth + 1), enumerable: true, writable: true, configurable: true });
  }
  return result;
}
function exportVal(st, value, depth = 0, out = { n: 0 }) {
  if (++out.n > 16384 || depth > 64) limit('Output depth or node bound exceeded');
  rtTick(st);
  if (typeof value === 'bigint') return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value;
  if (value instanceof FloatVal) return value.v;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => exportVal(st, v, depth + 1, out));
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) {
    const copy = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, { value: exportVal(st, value[key], depth + 1, out), enumerable: true, writable: true, configurable: true });
    }
    return copy;
  }
  const tag = value[VAL_TAG];
  if (tag === 1) return new Uint8Array(value.d);
  if (tag === 2) return { __type: 'timestamp', seconds: value.s, nanos: value.n };
  if (tag === 3) return { __type: 'duration', seconds: value.s, nanos: value.n };
  if (tag === 4) return value.items.map((v) => exportVal(st, v, depth + 1, out));
  return value;
}
function makeList(xs) {
  for (const x of xs) read(x);
  if (xs.length > 4096) limit('List bound exceeded');
  return xs;
}
function makeRecord(pairs) {
  const obj = Object.create(null);
  const order = [];
  for (const pair of pairs) {
    const k = checkKey(text(read(pair[0])));
    const v = read(pair[1]);
    if (!Object.hasOwn(obj, k)) {
      if (order.length >= 4096) limit('Record size bound exceeded');
      order.push(k);
    }
    Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  mapOrder.set(obj, order);
  return obj;
}
function trimRules(s) {
  let a = 0, b = s.length;
  while (a < b && s.charCodeAt(a) <= 32) a++;
  while (b > a && s.charCodeAt(b - 1) <= 32) b--;
  return s.slice(a, b);
}
function methodSize(obj) {
  const t = valTag(obj);
  if (t === 1) return obj.size();
  if (t === 4) return BigInt(obj.items.length);
  if (typeof obj === 'string') { text(obj); return BigInt(obj.length); }
  if (Array.isArray(obj)) { list(obj); return BigInt(obj.length); }
  if (isMap(obj)) return BigInt(Object.keys(obj).length);
  fail('Unknown method size');
}
function mapGet(obj, keyArg, def) {
  if (!isMap(obj)) fail('Unknown method get');
  if (Array.isArray(keyArg)) {
    for (const seg of keyArg) if (typeof seg !== 'string') fail('Expected string path segment');
    let cur = obj;
    for (const seg of keyArg) {
      if (!isMap(cur) || !Object.hasOwn(cur, seg)) return def;
      cur = cur[seg];
    }
    return cur;
  }
  if (typeof keyArg !== 'string') fail('Expected string key');
  return Object.hasOwn(obj, keyArg) ? obj[keyArg] : def;
}
function mapKeys(st, obj) {
  if (!isMap(obj)) fail('Unknown method keys');
  const ks = Object.keys(obj);
  rtTick(st, ks.length);
  return ks.sort(cmpCodePoints);
}
function mapValues(st, obj) {
  if (!isMap(obj)) fail('Unknown method values');
  const order = mapOrder.get(obj) || Object.keys(obj);
  rtTick(st, order.length);
  return order.map((k) => obj[k]);
}
function mapDiff(obj, other) {
  if (!isMap(obj)) fail('Unknown method diff');
  if (!isMap(other)) fail('diff() requires a map');
  return new MapDiffVal(other, obj);
}
function mapDiffMethod(st, obj, name) {
  if (valTag(obj) !== 5) fail('Unknown method ' + name);
  if (name === 'addedKeys' || name === 'removedKeys' || name === 'changedKeys' || name === 'affectedKeys' || name === 'unchangedKeys') {
    return obj[name](st);
  }
  fail('Unknown map_diff method ' + name);
}
function bytesMethod(obj, name) {
  if (valTag(obj) !== 1) fail('Unknown method ' + name);
  if (name === 'toBase64') return obj.toBase64();
  if (name === 'toHexString') return obj.toHexString();
  fail('Unknown bytes method ' + name);
}
function temporalMethod(obj, name) {
  const t = valTag(obj);
  if (t === 3) {
    if (name === 'seconds') return BigInt(obj.s);
    if (name === 'nanos') return BigInt(obj.n);
    fail('Unknown duration method ' + name);
  }
  if (t !== 2) fail('Unknown method ' + name);
  const d = () => new Date(obj.toMillis());
  switch (name) {
    case 'seconds': return BigInt(((obj.s % 60) + 60) % 60);
    case 'nanos': return BigInt(obj.n);
    case 'toMillis': return BigInt(obj.toMillis());
    case 'year': return BigInt(d().getUTCFullYear());
    case 'month': return BigInt(d().getUTCMonth() + 1);
    case 'day': return BigInt(d().getUTCDate());
    case 'hours': return BigInt(d().getUTCHours());
    case 'minutes': return BigInt(d().getUTCMinutes());
    case 'dayOfWeek': { const wd = d().getUTCDay(); return BigInt(wd === 0 ? 7 : wd); }
    case 'dayOfYear': {
      const dt = d();
      return BigInt(Math.floor((obj.toMillis() - Date.UTC(dt.getUTCFullYear(), 0, 1)) / 86400000) + 1);
    }
    case 'date': { const dt = d(); return tsFromYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate()); }
    case 'time': {
      const sod = ((obj.s % 86400) + 86400) % 86400;
      return durFromNanos(BigInt(sod) * BIG_NANOS_PER_SEC + BigInt(obj.n));
    }
    default: fail('Unknown timestamp method ' + name);
  }
}
function strMethod(obj, name) {
  if (typeof obj !== 'string') fail('Unknown method ' + name);
  text(obj);
  if (name === 'lower') return obj.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  if (name === 'upper') return obj.replace(/[a-z]+/g, (s) => s.toUpperCase());
  if (name === 'trim') return trimRules(obj);
  if (name === 'toUtf8') return new BytesVal((_utf8Enc ??= new TextEncoder()).encode(obj));
  fail('Unknown string method ' + name);
}
function strMatches(st, obj, pat) {
  if (typeof obj !== 'string') fail('Unknown method matches');
  text(obj);
  return re2MatchesSt(st, obj, pat);
}
function strSplit(st, obj, pat) {
  if (typeof obj !== 'string') fail('Unknown method split');
  text(obj);
  return re2SplitSt(st, obj, pat);
}
function strReplace(st, obj, pat, rep) {
  if (typeof obj !== 'string') fail('Unknown method replace');
  text(obj);
  return re2ReplaceSt(st, obj, pat, rep);
}
function listToSet(st, obj) {
  if (!Array.isArray(obj)) fail('Unknown method toSet');
  list(obj);
  return new SetVal(st, obj);
}
function listMethod(st, obj, name, arg) {
  if (!Array.isArray(obj)) fail('Unknown method ' + name);
  list(obj);
  if (name === 'concat') {
    const other = list(arg);
    rtTick(st, obj.length + other.length);
    if (obj.length + other.length > 4096) limit('List result bound exceeded');
    return obj.concat(other);
  }
  if (name === 'join') {
    const sep = text(arg);
    rtTick(st, obj.length);
    return text(obj.map((el) => conv('string', el)).join(sep));
  }
  if (name === 'removeAll') {
    const rem = list(arg);
    rtTick(st, obj.length * Math.max(1, rem.length));
    return obj.filter((v) => !rem.some((r) => listEq(st, v, r)));
  }
  fail('Unknown list method ' + name);
}
function collHas(st, obj, name, arg) {
  if (valTag(obj) === 4) {
    const arr = valTag(arg) === 4 ? arg.items : Array.isArray(arg) ? arg : fail('Expected list or set');
    rtTick(st, obj.items.length + arr.length);
    if (name === 'hasAll') return arr.every((k) => obj.has(st, k));
    if (name === 'hasAny') return arr.some((k) => obj.has(st, k));
    if (name === 'hasOnly') return obj.items.every((item) => arr.some((k) => setEq(st, item, k)));
    fail('Unknown set method ' + name);
  }
  if (Array.isArray(obj)) {
    list(obj);
    const cand = list(arg);
    rtTick(st, obj.length * Math.max(1, cand.length));
    if (name === 'hasAll') return cand.every((c) => obj.some((m) => listEq(st, m, c)));
    if (name === 'hasAny') return cand.some((c) => obj.some((m) => listEq(st, m, c)));
    if (name === 'hasOnly') return obj.every((m) => cand.some((c) => listEq(st, m, c)));
    fail('Unknown list method ' + name);
  }
  fail('Unknown method ' + name);
}
function setOp(st, obj, name, arg) {
  if (valTag(obj) !== 4) fail('Unknown method ' + name);
  if (valTag(arg) !== 4) fail('Expected a set');
  rtTick(st, obj.items.length + arg.items.length);
  if (name === 'union') return new SetVal(st, [...obj.items, ...arg.items]);
  if (name === 'difference') return new SetVal(st, obj.items.filter((x) => !arg.has(st, x)));
  if (name === 'intersection') return new SetVal(st, obj.items.filter((x) => arg.has(st, x)));
  fail('Unknown set method ' + name);
}
function methodFixed(st, obj, name, argc, a0, a1) {
  if (argc === 0 && name === 'size') return methodSize(obj);
  if (argc === 2 && name === 'get') return mapGet(obj, a0, a1);
  if (argc === 0) {
    if (name === 'keys') return mapKeys(st, obj);
    if (name === 'values') return mapValues(st, obj);
    if (name === 'toSet') return listToSet(st, obj);
    if (name === 'lower' || name === 'upper' || name === 'trim' || name === 'toUtf8') return strMethod(obj, name);
    if (name === 'toBase64' || name === 'toHexString') return bytesMethod(obj, name);
    if (name === 'addedKeys' || name === 'removedKeys' || name === 'changedKeys' || name === 'affectedKeys' || name === 'unchangedKeys') {
      return mapDiffMethod(st, obj, name);
    }
    const t = valTag(obj);
    if (t === 2 || t === 3) return temporalMethod(obj, name);
    fail('Unknown method ' + name);
  }
  if (argc === 1) {
    if (name === 'matches') return strMatches(st, obj, a0);
    if (name === 'split') return strSplit(st, obj, a0);
    if (name === 'concat' || name === 'join' || name === 'removeAll') return listMethod(st, obj, name, a0);
    if (name === 'hasAll' || name === 'hasAny' || name === 'hasOnly') return collHas(st, obj, name, a0);
    if (name === 'union' || name === 'difference' || name === 'intersection') return setOp(st, obj, name, a0);
    if (name === 'diff') return mapDiff(obj, a0);
    fail('Unknown method ' + name);
  }
  if (argc === 2 && name === 'replace') return strReplace(st, obj, a0, a1);
  fail('Unknown method ' + name);
}
function binary(st, op, left, right) {
  if (op === '==') return eq(st, left, right);
  if (op === '!=') return !eq(st, left, right);
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    if (isInt(left) && isInt(right)) {
      return op === '<' ? left < right : op === '<=' ? left <= right : op === '>' ? left > right : left >= right;
    }
    if (isNum(left) && isNum(right)) {
      const a = asDouble(left), b = asDouble(right);
      return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
    }
    if (typeof left === 'string' && typeof right === 'string') {
      return op === '<' ? left < right : op === '<=' ? left <= right : op === '>' ? left > right : left >= right;
    }
    const lt = valTag(left);
    if (lt >= 1 && lt <= 3 && lt === valTag(right)) {
      const c = left.cmp(right);
      return op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
    }
    fail('Operator ' + op + ' is not defined for operand types');
  }
  if (op === '+') {
    if (typeof left === 'string' && typeof right === 'string') return text(left + right);
    if (isInt(left) && isInt(right)) return intOp('+', left, right);
    if (isNum(left) && isNum(right)) return floatOp('+', asDouble(left), asDouble(right));
    const lt = valTag(left), rt = valTag(right);
    if (lt === 2 && rt === 3) return left.addDur(right);
    if (lt === 3 && rt === 2) return right.addDur(left);
    if (lt === 3 && rt === 3) return left.addDur(right);
    fail('Operator + is not defined for operand types');
  }
  if (op === '-') {
    if (isInt(left) && isInt(right)) return intOp('-', left, right);
    if (isNum(left) && isNum(right)) return floatOp('-', asDouble(left), asDouble(right));
    const lt = valTag(left), rt = valTag(right);
    if (lt === 2 && rt === 2) return left.subTs(right);
    if (lt === 2 && rt === 3) return left.subDur(right);
    if (lt === 3 && rt === 3) return left.subDur(right);
    fail('Operator - is not defined for operand types');
  }
  if (op === '*' || op === '/' || op === '%') {
    if (isInt(left) && isInt(right)) return intOp(op, left, right);
    if (isNum(left) && isNum(right)) return floatOp(op, asDouble(left), asDouble(right));
    fail('Operator ' + op + ' is not defined for operand types');
  }
  fail('Unknown operation ' + op);
}
function neg(x) {
  if (isInt(x)) return checkInt64(-x);
  if (isFloat(x)) return new FloatVal(-x.v);
  if (valTag(x) === 3) return x.negated();
  fail('Unsupported unary minus');
}
function notImpl(x) { return !bool(x); }
function absImpl(n) {
  return isInt(n) ? (n < 0n && n !== INT64_MIN ? -n : n) : isFloat(n) ? new FloatVal(Math.abs(n.v)) : fail('Expected a number');
}
function signImpl(n) {
  return isInt(n) ? (n < 0n ? -1n : n > 0n ? 1n : 0n) : isFloat(n) ? new FloatVal(Math.sign(n.v)) : fail('Expected a number');
}
function size(x) {
  if (typeof x === 'string') return BigInt(text(x).length);
  if (Array.isArray(x)) return BigInt(list(x).length);
  if (isMap(x)) return BigInt(Object.keys(x).length);
  const t = valTag(x);
  if (t === 4) return BigInt(x.items.length);
  if (t === 1) return x.size();
  fail('Expected a sized collection');
}
function replaceAt(st, xs, i, v) {
  list(xs);
  const idx = intIndex(i);
  if (idx < 0 || idx >= xs.length) fail('Index outside collection');
  rtTick(st, xs.length);
  const copy = [...xs];
  copy[idx] = v;
  return copy;
}
function range(st, n) {
  const k = intIndex(n);
  if (k < 0 || k > 256) limit('Range bound exceeded');
  rtTick(st, k);
  return Array.from({ length: k }, (_, i) => BigInt(i));
}
function locate(st, xs, v) {
  if (typeof xs === 'string') {
    text(xs); rtTick(st, xs.length);
    return BigInt(xs.indexOf(text(v)));
  }
  list(xs); rtTick(st, xs.length);
  for (let i = 0; i < xs.length; i++) if (listEq(st, xs[i], v)) return BigInt(i);
  return -1n;
}
function sorted(st, xs) {
  list(xs); rtTick(st, xs.length * Math.max(1, Math.ceil(Math.log2(xs.length + 1))));
  if (!xs.every((v) => typeof v === 'string')) fail('Expected strings');
  return [...xs].sort();
}
function chain(st, xs, ys) {
  list(xs); list(ys);
  rtTick(st, xs.length + ys.length);
  if (xs.length + ys.length > 4096) limit('List result bound exceeded');
  return xs.concat(ys);
}
function omit(st, s, flag) { text(s); text(flag); rtTick(st, s.length); return s.replace(flag, ''); }
function kind(x) {
  if (Array.isArray(x)) return 'list';
  if (x === null) return 'null';
  if (isNum(x)) return 'number';
  const t = valTag(x);
  if (t === 1) return 'bytes';
  if (t === 2) return 'timestamp';
  if (t === 3) return 'duration';
  if (t === 4) return 'set';
  if (t === 5) return 'map_diff';
  return typeof x;
}
function traverse(st, op, xs, pred, bound) {
  list(xs);
  if (xs.length > bound) limit('Traversal bound exceeded');
  const result = [];
  let firstError;
  let count = 0;
  for (let i = 0; i < xs.length; i++) {
    rtTick(st);
    const value = ownData(xs, i);
    let answer;
    try {
      answer = pred(value);
    } catch (err) {
      if (err instanceof RuleError) answer = err;
      else throw err;
    }
    if (op === 'any' || op === 'all' || op === 'select' || op === 'count') answer = cap1(bool, answer);
    if (op === 'flatMap') answer = cap1(list, answer);
    if (answer instanceof RuleError) {
      firstError ??= answer;
      continue;
    }
    if (op === 'any') { if (answer) return true; }
    else if (op === 'all') { if (!answer) return false; }
    else if (op === 'count') { if (answer) count++; }
    else if (op === 'select') { if (answer) result.push(value); }
    else if (op === 'map') { result.push(answer); }
    else {
      const part = list(answer);
      if (part.length + result.length > 4096) limit('List result bound exceeded');
      rtTick(st, part.length);
      result.push(...part);
    }
  }
  if (firstError) return firstError;
  if (op === 'any') return false;
  if (op === 'all') return true;
  if (op === 'count') return BigInt(count);
  return result;
}
function fold(st, xs, init, step, bound) {
  let err;
  if (xs instanceof RuleError) { err = xs; }
  else {
    try { list(xs); if (xs.length > bound) limit('Traversal bound exceeded'); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (err) return err;
  let acc = read(init);
  for (let i = 0; i < xs.length; i++) {
    rtTick(st);
    const value = ownData(xs, i);
    acc = read(step(acc, value));
  }
  return acc;
}
function append(st, xs, ys, bound) {
  let err;
  let lx, ly;
  if (xs instanceof RuleError) err = xs;
  else {
    try { lx = list(xs); if (lx.length > bound) limit('Append exceeds declared limit ' + bound); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (ys instanceof RuleError) err ??= ys;
  else {
    try { ly = list(ys); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (err) return err;
  if (lx.length + ly.length > bound) limit('Append exceeds declared limit ' + bound);
  rtTick(st, lx.length + ly.length);
  return lx.concat(ly);
}
function loopList(xs, bound) {
  list(xs);
  if (xs.length > bound) limit('Loop input length ' + xs.length + ' exceeds declared bound ' + bound);
  return xs;
}
`;

const boundedRuntimeBase =
  boundedCoreRuntime + boundedTypesRuntime + boundedRe2Bridge + boundedOpsRuntime;

/** Default self-contained hoisted runtime embedded at module scope in emitted ES modules. */
export const boundedRuntime = boundedRuntimeBase + boundedRuntimeSelf;

/**
 * Emit a standalone, zero-dependency, tree-shakeable shared runtime ES module
 * (e.g. `policy-runtime.mjs`) with static named exports, plus a matching `.d.mts` stub.
 */
export function emitSharedRuntime(): SharedRuntimeResult {
  return {
    target: 'shared-runtime',
    moduleSource: boundedRuntimeBase + boundedRuntimeOps + boundedRuntimeClass + boundedSharedExports,
    declarationSource: emitSharedRuntimeDeclarations(),
    exports: [...SHARED_RUNTIME_EXPORTS],
  };
}
