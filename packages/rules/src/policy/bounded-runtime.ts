// Hoisted zero-dependency runtime for generated standalone and shared ES modules.
// Runs identically in browsers, edge workers, Node, and Bun with Rules-v2-faithful values,
// own-data/prototype hardening, non-absorbable tick limits, and static tree-shakeable exports.
import { emitSharedRuntimeDeclarations } from './emit-declarations.js';
import { boundedBoundaryRuntime } from './runtime-boundary.js';
import { boundedCoreRuntime, UNKNOWN_RECORD_FIELD } from './runtime-core.js';
import {
  boundedRuntimeClass,
  boundedRuntimeOps,
  boundedRuntimeSelf,
  boundedSharedExports,
  SHARED_RUNTIME_EXPORTS,
} from './runtime-facade.js';
import { boundedFastRuntime } from './runtime-fast.js';
import { boundedRe2Bridge } from './runtime-re2-bridge.js';
import { boundedTypesRuntime } from './runtime-types.js';

export interface SharedRuntimeResult {
  target: 'shared-runtime';
  moduleSource: string;
  declarationSource: string;
  exports: string[];
}

const boundedOpsRuntime = `let _utf8Enc;
function uMeth(n) { fail('Unknown method ' + n); }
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
${boundedBoundaryRuntime}function makeList(xs) {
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
  uMeth('size');
}
function mapGet(obj, keyArg, def) {
  if (!isMap(obj)) uMeth('get');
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
  if (!isMap(obj)) uMeth('keys');
  const ks = Object.keys(obj);
  rtTick(st, ks.length);
  return ks.sort(cmpCodePoints);
}
function mapValues(st, obj) {
  if (!isMap(obj)) uMeth('values');
  const order = mapOrder.get(obj) || Object.keys(obj);
  rtTick(st, order.length);
  return order.map((k) => obj[k]);
}
function mapDiff(obj, other) {
  if (!isMap(obj)) uMeth('diff');
  if (!isMap(other)) fail('diff() requires a map');
  return new MapDiffVal(other, obj);
}
function mapDiffMethod(st, obj, name) {
  if (valTag(obj) !== 5) uMeth(name);
  if (name === 'addedKeys' || name === 'removedKeys' || name === 'changedKeys' || name === 'affectedKeys' || name === 'unchangedKeys') {
    return obj[name](st);
  }
  fail('Unknown map_diff method ' + name);
}
function bytesMethod(obj, name) {
  if (valTag(obj) !== 1) uMeth(name);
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
  if (t !== 2) uMeth(name);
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
  if (typeof obj !== 'string') uMeth(name);
  text(obj);
  if (name === 'lower') return obj.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  if (name === 'upper') return obj.replace(/[a-z]+/g, (s) => s.toUpperCase());
  if (name === 'trim') return trimRules(obj);
  if (name === 'toUtf8') return new BytesVal((_utf8Enc ??= new TextEncoder()).encode(obj));
  fail('Unknown string method ' + name);
}
function strMatches(st, obj, pat) {
  if (typeof obj !== 'string') uMeth('matches');
  text(obj);
  return re2MatchesSt(st, obj, pat);
}
function strSplit(st, obj, pat) {
  if (typeof obj !== 'string') uMeth('split');
  text(obj);
  return re2SplitSt(st, obj, pat);
}
function strReplace(st, obj, pat, rep) {
  if (typeof obj !== 'string') uMeth('replace');
  text(obj);
  return re2ReplaceSt(st, obj, pat, rep);
}
function listToSet(st, obj) {
  if (!Array.isArray(obj)) uMeth('toSet');
  list(obj);
  return new SetVal(st, obj);
}
function listMethod(st, obj, name, arg) {
  if (!Array.isArray(obj)) uMeth(name);
  list(obj);
  if (name === 'concat') {
    const other = list(arg);
    rtTick(st, obj.length + other.length);
    if (obj.length + other.length > 4096) _rLim(obj.length + other.length);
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
  uMeth(name);
}
function setOp(st, obj, name, arg) {
  if (valTag(obj) !== 4) uMeth(name);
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
    uMeth(name);
  }
  if (argc === 1) {
    if (name === 'matches') return strMatches(st, obj, a0);
    if (name === 'split') return strSplit(st, obj, a0);
    if (name === 'concat' || name === 'join' || name === 'removeAll') return listMethod(st, obj, name, a0);
    if (name === 'hasAll' || name === 'hasAny' || name === 'hasOnly') return collHas(st, obj, name, a0);
    if (name === 'union' || name === 'difference' || name === 'intersection') return setOp(st, obj, name, a0);
    if (name === 'diff') return mapDiff(obj, a0);
    uMeth(name);
  }
  if (argc === 2 && name === 'replace') return strReplace(st, obj, a0, a1);
  uMeth(name);
}
function _tn(x){return isInt(x)?'int':isFloat(x)?'float':typeof x==='boolean'?'bool':isMap(x)?'map':kind(x);}
function _opErr(op,l,r){const a=_tn(l),b=_tn(r);let h='';if(op==='+'){if(a==='list'&&b==='list')h='; use bounded.append';else{const o=a==='string'?b:b==='string'?a:'';if(o==='int'||o==='float'||o==='bool'||o==='null')h='; use string(x)';}}fail('Operator '+op+' is not defined for '+a+' and '+b+h);}
function _bLim(p,n,b){limit(p+': '+n+' items, limit '+b);}
function _tLim(n,b){_bLim('Traversal bound exceeded',n,b);}
function _rLim(n){_bLim('List result bound exceeded',n,4096);}
function _aLim(n,b){limit('Append exceeds declared limit '+b+': '+n+' items');}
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
    _opErr(op, left, right);
  }
  if (op === '+') {
    if (typeof left === 'string' && typeof right === 'string') return text(left + right);
    if (isInt(left) && isInt(right)) return intOp('+', left, right);
    if (isNum(left) && isNum(right)) return floatOp('+', asDouble(left), asDouble(right));
    const lt = valTag(left), rt = valTag(right);
    if (lt === 2 && rt === 3) return left.addDur(right);
    if (lt === 3 && rt === 2) return right.addDur(left);
    if (lt === 3 && rt === 3) return left.addDur(right);
    _opErr('+', left, right);
  }
  if (op === '-') {
    if (isInt(left) && isInt(right)) return intOp('-', left, right);
    if (isNum(left) && isNum(right)) return floatOp('-', asDouble(left), asDouble(right));
    const lt = valTag(left), rt = valTag(right);
    if (lt === 2 && rt === 2) return left.subTs(right);
    if (lt === 2 && rt === 3) return left.subDur(right);
    if (lt === 3 && rt === 3) return left.subDur(right);
    _opErr('-', left, right);
  }
  if (op === '*' || op === '/' || op === '%') {
    if (isInt(left) && isInt(right)) return intOp(op, left, right);
    if (isNum(left) && isNum(right)) return floatOp(op, asDouble(left), asDouble(right));
    _opErr(op, left, right);
  }
  fail('Unknown operation ' + op);
}
function neg(x) {
  if (isInt(x)) return checkInt64(-x);
  if (isFloat(x)) return -x;
  if (valTag(x) === 3) return x.negated();
  fail('Unsupported unary minus');
}
function absImpl(n) {
  return isInt(n) ? (n < 0n && n !== INT64_MIN ? -n : n) : isFloat(n) ? Math.abs(n) : fail('Expected a number');
}
function signImpl(n) {
  return isInt(n) ? (n < 0n ? -1n : n > 0n ? 1n : 0n) : isFloat(n) ? Math.sign(n) : fail('Expected a number');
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
  const out = new Array(k);
  for (let i = 0; i < k; i++) out[i] = _BI[i + 16];
  return out;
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
  if (xs.length + ys.length > 4096) _rLim(xs.length + ys.length);
  return xs.concat(ys);
}
function omit(st, s, flag) { text(s); text(flag); rtTick(st, s.length); return s.replace(flag, ''); }
function _pickWith(rec, upd, k) {
  checkKey(text(k));
  const ud = _gpd(upd, k);
  const d = ud && ud.enumerable ? ud : _gpd(rec, k);
  if (_nd(d)) throw _mve(k);
  return read(d.value);
}
function withRecord(st, rec, upd) {
  if (!isMap(rec) || !isMap(upd)) fail('Expected two records');
  const saved = mapOrder.get(rec);
  const ks = saved || Object.keys(rec);
  const uks = mapOrder.get(upd) || Object.keys(upd);
  const nl = ks.length, ul = uks.length;
  if (nl > 4096 || ul > 4096) limit('Record size bound exceeded');
  rtTick(st, nl + ul);
  for (let i = 0; i < ul; i++) {
    const k = checkKey(text(uks[i]));
    const rd = _gpd(rec, k);
    if (!rd || !rd.enumerable) fail('${UNKNOWN_RECORD_FIELD}: ' + _fk(k));
    if (_nd(rd)) throw _mve(k);
    const ud = _gpd(upd, k);
    if (_nd(ud)) throw _mve(k);
    read(ud.value);
  }
  const sh = st.s || _modSp;
  const hit = !saved && sh && nl >= 20 ? _matchSp(sh, ks, nl) : undefined;
  if (hit !== undefined) {
    const pl = _sb[nl] || (_sb[nl] = []), a = pl.pop() || _mkArg(nl);
    let i = 0;
    try {
      for (; i < nl; i++) a[i] = _pickWith(rec, upd, ks[i]);
      return _rc(hit[1], a);
    } finally {
      for (let j = 0; j < i; j++) a[j] = null;
      if (pl.length < 32) _def(pl, pl.length, a);
    }
  }
  const out = new _M();
  for (let i = 0; i < nl; i++) {
    const k = ks[i];
    out[k] = _pickWith(rec, upd, k);
  }
  if (saved) mapOrder.set(out, saved);
  return out;
}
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
  if (xs.length > bound) _tLim(xs.length, bound);
  const result = [];
  let firstError;
  let count = 0;
  for (let i = 0; i < xs.length; i++) {
    rtTick(st);
    const value = xs[i];
    let answer;
    try {
      answer = pred(value);
    } catch (err) {
      if (err instanceof RuleError) answer = err;
      else throw err;
    }
    if (op === 'any' || op === 'all' || op === 'select' || op === 'count') {
      if (answer !== true && answer !== false && !(answer instanceof RuleError)) answer = new RuleError('Expected a boolean');
    }
    if (op === 'flatMap') {
      if (!Array.isArray(answer)) { if (!(answer instanceof RuleError)) answer = new RuleError('Expected a list'); }
      else if (answer.length > 4096) limit('List bound exceeded');
    }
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
      if (part.length + result.length > 4096) _rLim(part.length + result.length);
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
    try { list(xs); if (xs.length > bound) _tLim(xs.length, bound); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (err) return err;
  let acc = read(init);
  for (let i = 0; i < xs.length; i++) {
    rtTick(st);
    acc = read(step(acc, xs[i]));
  }
  return acc;
}
function append(st, xs, ys, bound) {
  let err;
  let lx, ly;
  if (xs instanceof RuleError) err = xs;
  else {
    try { lx = list(xs); if (lx.length > bound) _aLim(lx.length + (Array.isArray(ys) ? ys.length : 0), bound); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (ys instanceof RuleError) err ??= ys;
  else {
    try { ly = list(ys); }
    catch (e) { if (e instanceof RuleError) err = e; else throw e; }
  }
  if (err) return err;
  if (lx.length + ly.length > bound) _aLim(lx.length + ly.length, bound);
  rtTick(st, lx.length + ly.length);
  return lx.concat(ly);
}
function loopList(xs, bound) {
  list(xs);
  if (xs.length > bound) limit('Loop input length ' + xs.length + ' exceeds declared bound ' + bound);
  return xs;
}
`;

function compactRuntimeSource(src: string): string {
  // Emitted runtime uses only single-line string literals (no template strings).
  return src.replace(/^[ \t]+/gm, '').replace(/^\/\/[^\n]*\n/gm, '').replace(/\n{2,}/g, '\n');
}

const boundedRuntimeBase =
  boundedCoreRuntime + boundedTypesRuntime + boundedRe2Bridge + boundedOpsRuntime + boundedFastRuntime;

/** Default self-contained hoisted runtime embedded at module scope in emitted ES modules. */
export const boundedRuntime = compactRuntimeSource(boundedRuntimeBase + boundedRuntimeSelf);

/**
 * Emit a standalone, zero-dependency, tree-shakeable shared runtime ES module
 * (e.g. `policy-runtime.mjs`) with static named exports, plus a matching `.d.mts` stub.
 */
export function emitSharedRuntime(): SharedRuntimeResult {
  return {
    target: 'shared-runtime',
    moduleSource: compactRuntimeSource(
      boundedRuntimeBase + boundedRuntimeOps + boundedRuntimeClass + boundedSharedExports,
    ),
    declarationSource: emitSharedRuntimeDeclarations(),
    exports: [...SHARED_RUNTIME_EXPORTS],
  };
}
