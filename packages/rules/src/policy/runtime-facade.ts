// Static error-capturing operation wrappers, lightweight Runtime class, and
// static tree-shakeable export list for shared policy-runtime.mjs modules.
// Zero dynamic `Object.keys(operations)` loops, zero rest-array allocs, and
// direct monomorphic dispatch on hot ops (no indirect polymorphic callback wrappers).
const CATCH_RULE = 'catch(e){if(e instanceof RuleError)return e;throw e;}';

export const boundedRuntimeOps = `function opLogical(d,l,r){if(d instanceof RuleError)return d;try{return logicalImpl(d,l,r);}${CATCH_RULE}}
function opBinary(s,o,a,b){if(o instanceof RuleError)return o;if(a instanceof RuleError)return a;if(b instanceof RuleError)return b;try{return binary(s,o,a,b);}${CATCH_RULE}}
function opNeg(x){if(x instanceof RuleError)return x;try{return neg(x);}${CATCH_RULE}}
function opNot(x){if(x instanceof RuleError)return x;return typeof x==='boolean'?!x:new RuleError('Expected a boolean');}
function opChoose(c,y,n){if(c instanceof RuleError)return c;try{return bool(c)?y():n();}${CATCH_RULE}}
function opMakeList(x){if(x instanceof RuleError)return x;try{return makeList(x);}${CATCH_RULE}}
function opMakeRecord(p){if(p instanceof RuleError)return p;try{return makeRecord(p);}${CATCH_RULE}}
function opBool(x){if(x instanceof RuleError)return x;return typeof x==='boolean'?x:new RuleError('Expected a boolean');}
function opMember(x,k){if(x instanceof RuleError)return x;if(k instanceof RuleError)return k;try{return member(x,k);}${CATCH_RULE}}
function opIndex(x,i){if(x instanceof RuleError)return x;if(i instanceof RuleError)return i;try{return index(x,i);}${CATCH_RULE}}
function opIndexAt(i,x){if(i instanceof RuleError)return i;if(x instanceof RuleError)return x;try{return index(x,i);}${CATCH_RULE}}
function opSlice(s,x,a,b){return capSt3(slice,s,x,a,b);}
function opInOp(s,c,e){if(c instanceof RuleError)return c;if(e instanceof RuleError)return e;try{return inOp(s,c,e);}${CATCH_RULE}}
function opIsOp(v,t){if(v instanceof RuleError)return v;if(t instanceof RuleError)return t;return isOp(v,t);}
function opConv(n,x){return cap2(conv,n,x);}
function opFlt(n){return n instanceof RuleError?n:new FloatVal(n);}
function opBytes(a){return a instanceof RuleError?a:new BytesVal(new Uint8Array(a));}
function opSize(x){return cap1(size,x);}
function opReplaceAt(s,x,i,v){return capSt3(replaceAt,s,x,i,v);}
function opRange(s,n){return capSt1(range,s,n);}
function opLocate(s,x,v){return capSt2(locate,s,x,v);}
function opSorted(s,x){return capSt1(sorted,s,x);}
function opChain(s,x,y){return capSt2(chain,s,x,y);}
function opOmit(s,x,f){return capSt2(omit,s,x,f);}
function opEq(s,a,b){if(a instanceof RuleError)return a;if(b instanceof RuleError)return b;try{return eq(s,a,b);}${CATCH_RULE}}
function opTraverse(s,o,x,p,b){if(o instanceof RuleError)return o;if(x instanceof RuleError)return x;if(p instanceof RuleError)return p;if(b instanceof RuleError)return b;try{return traverse(s,o,x,p,b);}${CATCH_RULE}}
function opLoopList(x,b){return cap2(loopList,x,b);}
function opKind(x){return cap1(kind,x);}
function opAbs(n){return cap1(absImpl,n);}
function opSign(n){return cap1(signImpl,n);}
function opFail(msg){if(msg instanceof RuleError)return msg;let m;try{m=text(msg);}${CATCH_RULE}throw new Error(m);}
function opFold(s,x,i,f,b){try{return fold(s,x,i,f,b);}${CATCH_RULE}}
function opAppend(s,x,y,b){try{return append(s,x,y,b);}${CATCH_RULE}}
function opNsMath(fn,a0,a1){if(fn instanceof RuleError)return fn;const n=arguments.length-1;if(n>=1&&a0 instanceof RuleError)return a0;if(n>=2&&a1 instanceof RuleError)return a1;try{return nsMath(fn,a0,a1,n);}${CATCH_RULE}}
function opNsTimestamp(fn,a0,a1,a2){if(fn instanceof RuleError)return fn;const n=arguments.length-1;if(n>=1&&a0 instanceof RuleError)return a0;if(n>=2&&a1 instanceof RuleError)return a1;if(n>=3&&a2 instanceof RuleError)return a2;try{return nsTimestamp(fn,a0,a1,a2);}${CATCH_RULE}}
function opNsDuration(fn,a0,a1,a2,a3){if(fn instanceof RuleError)return fn;const n=arguments.length-1;if(n>=1&&a0 instanceof RuleError)return a0;if(n>=2&&a1 instanceof RuleError)return a1;if(n>=3&&a2 instanceof RuleError)return a2;if(n>=4&&a3 instanceof RuleError)return a3;try{return nsDuration(fn,a0,a1,a2,a3);}${CATCH_RULE}}
function opNs(sp,fn,a0,a1,a2,a3){
  if(sp instanceof RuleError)return sp;if(fn instanceof RuleError)return fn;
  const n=arguments.length-2;
  if(sp==='math'){if(n===1)return opNsMath(fn,a0);if(n===2)return opNsMath(fn,a0,a1);}
  else if(sp==='timestamp'){if(n===1)return opNsTimestamp(fn,a0);if(n===3)return opNsTimestamp(fn,a0,a1,a2);}
  else if(sp==='duration'){if(n===1)return opNsDuration(fn,a0);if(n===2)return opNsDuration(fn,a0,a1);if(n===4)return opNsDuration(fn,a0,a1,a2,a3);}
  const rest=[];for(let i=2;i<arguments.length;i++){const v=arguments[i];if(v instanceof RuleError)return v;rest.push(v);}
  try{return ns(sp,fn,...rest);}${CATCH_RULE}
}
function opMethodSize(o){if(o instanceof RuleError)return o;try{return methodSize(o);}${CATCH_RULE}}
function opMapGet(o,k,d){if(o instanceof RuleError)return o;if(k instanceof RuleError)return k;if(d instanceof RuleError)return d;try{return mapGet(o,k,d);}${CATCH_RULE}}
function opMapKeys(s,o){return capSt1(mapKeys,s,o);}
function opMapValues(s,o){return capSt1(mapValues,s,o);}
function opMapDiff(o,x){return cap2(mapDiff,o,x);}
function opMapDiffMethod(s,o,n){return capSt2(mapDiffMethod,s,o,n);}
function opBytesMethod(o,n){return cap2(bytesMethod,o,n);}
function opTemporalMethod(o,n){return cap2(temporalMethod,o,n);}
function opStrMethod(o,n){return cap2(strMethod,o,n);}
function opStrMatches(s,o,p){return capSt2(strMatches,s,o,p);}
function opStrSplit(s,o,p){return capSt2(strSplit,s,o,p);}
function opStrReplace(s,o,p,r){return capSt3(strReplace,s,o,p,r);}
function opListToSet(s,o){return capSt1(listToSet,s,o);}
function opListMethod(s,o,n,a){return capSt3(listMethod,s,o,n,a);}
function opCollHas(s,o,n,a){return capSt3(collHas,s,o,n,a);}
function opSetOp(s,o,n,a){return capSt3(setOp,s,o,n,a);}
function opMethod(s,o,n,a0,a1){
  if(o instanceof RuleError)return o;if(n instanceof RuleError)return n;
  const c=arguments.length-3;
  if(c>=1&&a0 instanceof RuleError)return a0;if(c>=2&&a1 instanceof RuleError)return a1;
  for(let i=5;i<arguments.length;i++)if(arguments[i] instanceof RuleError)return arguments[i];
  try{return methodFixed(s,o,n,c,a0,a1);}${CATCH_RULE}
}
`;

/** Lightweight hoisted Runtime class calling shared `op*` wrappers (for `emitSharedRuntime()`). */
export const boundedRuntimeClass = `class Runtime{
  constructor(b=1000000){this.b=b;this.r=b;this.i=0;}
  tick(n=1){if((this.r-=n)<0)limit('Evaluation budget exceeded');}
  used(){return this.b-this.r;}
  data(v,d=0){return data(this,v,d);}
  read(v){return read(v);}
  exportVal(v,d=0,s={n:0}){return exportVal(this,v,d,s);}
  fold(x,i,f,b){return opFold(this,x,i,f,b);}
  append(x,y,b){return opAppend(this,x,y,b);}
  logical(d,l,r){return opLogical(d,l,r);}
  binary(o,a,b){return opBinary(this,o,a,b);}
  neg(x){return opNeg(x);}
  not(x){return opNot(x);}
  choose(c,y,n){return opChoose(c,y,n);}
  makeList(x){return opMakeList(x);}
  makeRecord(p){return opMakeRecord(p);}
  bool(x){return opBool(x);}
  member(x,k){return opMember(x,k);}
  index(x,i){return opIndex(x,i);}
  indexAt(i,x){return opIndexAt(i,x);}
  slice(x,a,b){return opSlice(this,x,a,b);}
  inOp(c,e){return opInOp(this,c,e);}
  isOp(v,t){return opIsOp(v,t);}
  method(o,n,a0,a1){const c=arguments.length;return c===2?opMethod(this,o,n):c===3?opMethod(this,o,n,a0):c===4?opMethod(this,o,n,a0,a1):opMethod(this,...arguments);}
  ns(sp,fn,a0,a1,a2,a3){const c=arguments.length;return c===3?opNs(sp,fn,a0):c===4?opNs(sp,fn,a0,a1):c===5?opNs(sp,fn,a0,a1,a2):c===6?opNs(sp,fn,a0,a1,a2,a3):opNs(...arguments);}
  conv(n,x){return opConv(n,x);}
  flt(n){return opFlt(n);}
  bytes(a){return opBytes(a);}
  size(x){return opSize(x);}
  replaceAt(x,i,v){return opReplaceAt(this,x,i,v);}
  range(n){return opRange(this,n);}
  locate(x,v){return opLocate(this,x,v);}
  sorted(x){return opSorted(this,x);}
  chain(x,y){return opChain(this,x,y);}
  omit(x,f){return opOmit(this,x,f);}
  eq(a,b){return opEq(this,a,b);}
  traverse(o,x,p,b){return opTraverse(this,o,x,p,b);}
  loopList(x,b){return opLoopList(x,b);}
  kind(x){return opKind(x);}
  fail(m){return opFail(m);}
  abs(n){return opAbs(n);}
  sign(n){return opSign(n);}
}
function runtime(budget = 1000000) {
  return new Runtime(budget);
}
`;

/** Direct self-contained Runtime class omitting unused shared-only `op*` wrappers. */
export const boundedRuntimeSelf = `class Runtime{
  constructor(b=1000000){this.b=b;this.r=b;this.i=0;}
  tick(n=1){if((this.r-=n)<0)limit('Evaluation budget exceeded');}
  used(){return this.b-this.r;}
  data(v,d=0){return data(this,v,d);}
  read(v){return read(v);}
  exportVal(v,d=0,s={n:0}){return exportVal(this,v,d,s);}
  fold(x,i,f,b){try{return fold(this,x,i,f,b);}${CATCH_RULE}}
  append(x,y,b){try{return append(this,x,y,b);}${CATCH_RULE}}
  logical(d,l,r){if(d instanceof RuleError)return d;try{return logicalImpl(d,l,r);}${CATCH_RULE}}
  binary(o,a,b){if(o instanceof RuleError)return o;if(a instanceof RuleError)return a;if(b instanceof RuleError)return b;try{return binary(this,o,a,b);}${CATCH_RULE}}
  neg(x){if(x instanceof RuleError)return x;try{return neg(x);}${CATCH_RULE}}
  not(x){if(x instanceof RuleError)return x;return typeof x==='boolean'?!x:new RuleError('Expected a boolean');}
  choose(c,y,n){if(c instanceof RuleError)return c;try{return bool(c)?y():n();}${CATCH_RULE}}
  makeList(x){if(x instanceof RuleError)return x;try{return makeList(x);}${CATCH_RULE}}
  makeRecord(p){if(p instanceof RuleError)return p;try{return makeRecord(p);}${CATCH_RULE}}
  bool(x){if(x instanceof RuleError)return x;return typeof x==='boolean'?x:new RuleError('Expected a boolean');}
  member(x,k){if(x instanceof RuleError)return x;if(k instanceof RuleError)return k;try{return member(x,k);}${CATCH_RULE}}
  index(x,i){if(x instanceof RuleError)return x;if(i instanceof RuleError)return i;try{return index(x,i);}${CATCH_RULE}}
  indexAt(i,x){if(i instanceof RuleError)return i;if(x instanceof RuleError)return x;try{return index(x,i);}${CATCH_RULE}}
  slice(x,a,b){return capSt3(slice,this,x,a,b);}
  inOp(c,e){if(c instanceof RuleError)return c;if(e instanceof RuleError)return e;try{return inOp(this,c,e);}${CATCH_RULE}}
  isOp(v,t){if(v instanceof RuleError)return v;if(t instanceof RuleError)return t;return isOp(v,t);}
  method(o,n,a0,a1){
    if(o instanceof RuleError)return o;if(n instanceof RuleError)return n;
    const c=arguments.length-2;
    if(c>=1&&a0 instanceof RuleError)return a0;if(c>=2&&a1 instanceof RuleError)return a1;
    for(let i=4;i<arguments.length;i++)if(arguments[i] instanceof RuleError)return arguments[i];
    try{return methodFixed(this,o,n,c,a0,a1);}${CATCH_RULE}
  }
  ns(sp,fn,a0,a1,a2,a3){
    if(sp instanceof RuleError)return sp;if(fn instanceof RuleError)return fn;
    const c=arguments.length-2;
    if(c>=1&&a0 instanceof RuleError)return a0;if(c>=2&&a1 instanceof RuleError)return a1;
    if(c>=3&&a2 instanceof RuleError)return a2;if(c>=4&&a3 instanceof RuleError)return a3;
    try{
      if(sp==='math'&&(c===1||c===2))return nsMath(fn,a0,a1,c);
      if(sp==='timestamp'&&(c===1||c===3))return nsTimestamp(fn,a0,a1,a2);
      if(sp==='duration'&&(c===1||c===2||c===4))return nsDuration(fn,a0,a1,a2,a3);
      const rest=[];for(let i=2;i<arguments.length;i++){const v=arguments[i];if(v instanceof RuleError)return v;rest.push(v);}
      return ns(sp,fn,...rest);
    }${CATCH_RULE}
  }
  conv(n,x){return cap2(conv,n,x);}
  flt(n){return n instanceof RuleError?n:new FloatVal(n);}
  bytes(a){return a instanceof RuleError?a:new BytesVal(new Uint8Array(a));}
  size(x){return cap1(size,x);}
  replaceAt(x,i,v){return capSt3(replaceAt,this,x,i,v);}
  range(n){return capSt1(range,this,n);}
  locate(x,v){return capSt2(locate,this,x,v);}
  sorted(x){return capSt1(sorted,this,x);}
  chain(x,y){return capSt2(chain,this,x,y);}
  omit(x,f){return capSt2(omit,this,x,f);}
  eq(a,b){if(a instanceof RuleError)return a;if(b instanceof RuleError)return b;try{return eq(this,a,b);}${CATCH_RULE}}
  traverse(o,x,p,b){if(o instanceof RuleError)return o;if(x instanceof RuleError)return x;if(p instanceof RuleError)return p;if(b instanceof RuleError)return b;try{return traverse(this,o,x,p,b);}${CATCH_RULE}}
  loopList(x,b){return cap2(loopList,x,b);}
  kind(x){return cap1(kind,x);}
  fail(msg){if(msg instanceof RuleError)return msg;let m;try{m=text(msg);}${CATCH_RULE}throw new Error(m);}
  abs(n){return cap1(absImpl,n);}
  sign(n){return cap1(signImpl,n);}
}
function runtime(budget = 1000000) {
  return new Runtime(budget);
}
`;

export const SHARED_RUNTIME_EXPORT_ENTRIES: ReadonlyArray<readonly [local: string, exported: string]> = [
  ['createBudget', 'createBudget'],
  ['rtUsed', 'used'],
  ['rtTick', 'tick'],
  ['read', 'read'],
  ['data', 'data'],
  ['exportVal', 'exportVal'],
  ['runtime', 'runtime'],
  ['RuleError', 'RuleError'],
  ['ResourceLimitError', 'ResourceLimitError'],
  ['FloatVal', 'FloatVal'],
  ['BytesVal', 'BytesVal'],
  ['DurationVal', 'DurationVal'],
  ['TimestampVal', 'TimestampVal'],
  ['SetVal', 'SetVal'],
  ['MapDiffVal', 'MapDiffVal'],
  ['valTag', 'valTag'],
  ['opLogical', 'logical'],
  ['opBinary', 'binary'],
  ['opNeg', 'neg'],
  ['opNot', 'not'],
  ['opChoose', 'choose'],
  ['opMakeList', 'makeList'],
  ['opMakeRecord', 'makeRecord'],
  ['opBool', 'bool'],
  ['opMember', 'member'],
  ['opIndex', 'index'],
  ['opIndexAt', 'indexAt'],
  ['opSlice', 'slice'],
  ['opInOp', 'inOp'],
  ['opIsOp', 'isOp'],
  ['opMethod', 'method'],
  ['opNs', 'ns'],
  ['opConv', 'conv'],
  ['opFlt', 'flt'],
  ['opBytes', 'bytes'],
  ['opSize', 'size'],
  ['opReplaceAt', 'replaceAt'],
  ['opRange', 'range'],
  ['opLocate', 'locate'],
  ['opSorted', 'sorted'],
  ['opChain', 'chain'],
  ['opOmit', 'omit'],
  ['opEq', 'eq'],
  ['opTraverse', 'traverse'],
  ['opFold', 'fold'],
  ['opAppend', 'append'],
  ['opLoopList', 'loopList'],
  ['opKind', 'kind'],
  ['opFail', 'fail'],
  ['opAbs', 'abs'],
  ['opSign', 'sign'],
  ['opNsMath', 'nsMath'],
  ['opNsTimestamp', 'nsTimestamp'],
  ['opNsDuration', 'nsDuration'],
  ['opMethodSize', 'methodSize'],
  ['opMapGet', 'mapGet'],
  ['opMapKeys', 'mapKeys'],
  ['opMapValues', 'mapValues'],
  ['opMapDiff', 'mapDiff'],
  ['opMapDiffMethod', 'mapDiffMethod'],
  ['opBytesMethod', 'bytesMethod'],
  ['opTemporalMethod', 'temporalMethod'],
  ['opStrMethod', 'strMethod'],
  ['opStrMatches', 'strMatches'],
  ['opStrSplit', 'strSplit'],
  ['opStrReplace', 'strReplace'],
  ['opListToSet', 'listToSet'],
  ['opListMethod', 'listMethod'],
  ['opCollHas', 'collHas'],
  ['opSetOp', 'setOp'],
];

export const SHARED_RUNTIME_EXPORTS: readonly string[] = SHARED_RUNTIME_EXPORT_ENTRIES.map(([, name]) => name);

export const boundedSharedExports =
  'export{' +
  SHARED_RUNTIME_EXPORT_ENTRIES.map(([local, exported]) =>
    local === exported ? local : `${local} as ${exported}`,
  ).join(',') +
  '};\n';
