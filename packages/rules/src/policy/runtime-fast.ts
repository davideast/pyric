// Hoisted module-scope fixed-arity fast-path helpers for standalone and shared
// policy runtimes. Avoids rest-parameter arrays, per-op try/catch wrappers, and
// descriptor allocations on already-sanitized internal values while preserving
// exact Rules-v2 RuleError propagation, tick accounting, fatal limits, and tree-shaking.

const ERR_CONSTS =
  `const _EB='Expected a boolean',_EO='Missing own data value',_EM='Expected numeric argument for math.';`;

function emitArith(name: string, op: string, extra = ''): string {
  return (
    `function ${name}(a,b){` +
    `const t=typeof a,u=typeof b;` +
    `if(t==='number'){if(u==='number')return a${op}b;if(u==='bigint')return a${op}Number(b);}` +
    `else if(t==='bigint'){if(u==='bigint')return _i6(a${op}b);if(u==='number')return Number(a)${op}b;}` +
    extra +
    `return _bs('${op}',a,b);}`
  );
}

function emitDivMod(name: string, op: '/' | '%'): string {
  const intExpr =
    op === '/'
      ? `b===0n?new RuleError('Divide by zero error.'):a===INT64_MIN&&b===-1n?INT64_MIN:a/b`
      : `b===0n?new RuleError('Divide by zero error.'):a%b`;
  return (
    `function ${name}(a,b){` +
    `const t=typeof a,u=typeof b;` +
    `if(t==='number'){if(u==='number')return a${op}b;if(u==='bigint')return a${op}Number(b);}` +
    `else if(t==='bigint'){if(u==='bigint')return ${intExpr};if(u==='number')return Number(a)${op}b;}` +
    `return _bs('${op}',a,b);}`
  );
}

function emitCmp(name: string, op: string): string {
  return (
    `function ${name}(a,b){` +
    `const t=typeof a,u=typeof b;` +
    `if(t==='number'){if(u==='number')return a${op}b;if(u==='bigint')return a${op}Number(b);}` +
    `else if(t==='bigint'){if(u==='bigint')return a${op}b;if(u==='number')return Number(a)${op}b;}` +
    `else if(t==='string'&&u==='string')return a${op}b;` +
    `return _bs('${op}',a,b);}`
  );
}

const STRING_ADD =
  `else if(t==='string'&&u==='string'){const r=a+b;if(r.length>4096)limit('String bound exceeded');return r;}`;

export const boundedFastRuntime =
  [
    ERR_CONSTS,
    `function _bs(o,a,b){if(a instanceof RuleError)return a;if(b instanceof RuleError)return b;try{return binary(null,o,a,b);}catch(e){if(e instanceof RuleError)return e;throw e;}}`,
    `function _i6(r){return r>=INT64_MIN&&r<=INT64_MAX?r:new RuleError('Integer value is out of range');}`,
    `function _nm(x){return x!==null&&typeof x==='object'&&(x[_EXP]!==undefined||Object.getPrototypeOf(x)===null);}`,
    `function fTk(st,v){if(--st.r<0)limit('Evaluation budget exceeded');return v;}`,
    `function fNb(x){return x instanceof RuleError?x:new RuleError(_EB);}`,
    `function fCb(x){return x===true||x===false?x:fNb(x);}`,
    `function fAn(a,b){return a===true?fCb(b):b===false?false:fNb(a);}`,
    `function fOr(a,b){return a===false?fCb(b):b===true?true:fNb(a);}`,
    `function fNt(x){return x===true?false:x===false?true:fNb(x);}`,
    `function fNg(x){return typeof x==='number'?-x:typeof x==='bigint'?_i6(-x):cap1(neg,x);}`,
    emitArith('fAdd', '+', STRING_ADD),
    emitArith('fSub', '-'),
    emitArith('fMul', '*'),
    emitDivMod('fDiv', '/'),
    emitDivMod('fMod', '%'),
    emitCmp('fLt', '<'),
    emitCmp('fLe', '<='),
    emitCmp('fGt', '>'),
    emitCmp('fGe', '>='),
    `function fEq(st,a,b){const t=typeof a,u=typeof b;if(t==='number'){if(u==='number')return fTk(st,a===b);if(u==='bigint')return fTk(st,intIsFloat(b,a));if(b===null)return fTk(st,false);}else if(t==='bigint'){if(u==='bigint')return fTk(st,a===b);if(u==='number')return fTk(st,intIsFloat(a,b));if(b===null)return fTk(st,false);}else if((t==='string'&&u==='string')||(t==='boolean'&&u==='boolean')||(a===null&&b===null))return fTk(st,a===b);else if(b===null&&!(a instanceof RuleError))return fTk(st,false);else if(a===null&&!(b instanceof RuleError))return fTk(st,false);return capSt2(eq,st,a,b);}`,
    `function fNe(st,a,b){const r=fEq(st,a,b);return typeof r==='boolean'?!r:r;}`,
    `function fMem(x,k){if(_nm(x)){const v=x[k];return v!==undefined||Object.hasOwn(x,k)?v:new RuleError(_EO);}return cap2(member,x,k);}`,
    `function fIx(i,x){if(typeof i==='string'&&_nm(x)){if(i.length>=9&&(i==='__proto__'||i==='constructor'||i==='prototype'))return new RuleError(_EO+': forbidden key '+i);const v=x[i];return v!==undefined||Object.hasOwn(x,i)?v:new RuleError(_EO);}if(typeof i==='bigint'&&Array.isArray(x)&&i>=0n&&i<=MAX_SAFE){const n=Number(i);return n<x.length?x[n]:new RuleError('Index outside collection');}return i instanceof RuleError?i:cap2(index,x,i);}`,
    `function fIn(st,c,e){return typeof e==='string'&&_nm(c)?Object.hasOwn(c,e):capSt2(inOp,st,c,e);}`,
    `function fRec(o){for(const k in o){const v=o[k];if(v!==null&&typeof v==='object'&&v instanceof RuleError)return v;}return o;}`,
    `function fMl(xs){for(let i=0;i<xs.length;i++){const v=xs[i];if(v!==null&&typeof v==='object'&&v instanceof RuleError)return v;}return xs;}`,
    `function fCf(x){return typeof x==='number'?x:typeof x==='bigint'?Number(x):cap2(conv,'float',x);}`,
    `function fCi(x){return typeof x==='bigint'?x:typeof x==='number'?saturateInt(x,Math.trunc):cap2(conv,'int',x);}`,
    `function fM1(f,n,x){return typeof x==='number'?f(x):typeof x==='bigint'?f(Number(x)):x instanceof RuleError?x:new RuleError(_EM+n);}`,
    `function fMnan(x){return typeof x==='number'?Number.isNaN(x):typeof x==='bigint'?false:x instanceof RuleError?x:new RuleError(_EM+'isNaN');}`,
    `function fMrnd(x){return typeof x==='bigint'?x:typeof x==='number'?saturateInt(x,Math.round):x instanceof RuleError?x:new RuleError(_EM+'round');}`,
    `function fMabs(x){return typeof x==='number'?Math.abs(x):typeof x==='bigint'?(x<0n&&x!==INT64_MIN?-x:x):x instanceof RuleError?x:new RuleError(_EM+'abs');}`,
    `function fMpow(a,b){const t=typeof a,u=typeof b;if(t==='number'&&u==='number')return Math.pow(a,b);if((t==='number'||t==='bigint')&&(u==='number'||u==='bigint'))return Math.pow(Number(a),Number(b));return a instanceof RuleError?a:b instanceof RuleError?b:new RuleError(_EM+'pow');}`,
  ].join('\n') + '\n';

export const FAST_RUNTIME_EXPORT_ENTRIES: ReadonlyArray<readonly [local: string, exported: string]> = [
  ['fTk', 'fTk'], ['fNb', 'fNb'], ['fCb', 'fCb'], ['fAn', 'fAn'], ['fOr', 'fOr'],
  ['fNt', 'fNt'], ['fNg', 'fNg'], ['fAdd', 'fAdd'], ['fSub', 'fSub'], ['fMul', 'fMul'],
  ['fDiv', 'fDiv'], ['fMod', 'fMod'], ['fLt', 'fLt'], ['fLe', 'fLe'], ['fGt', 'fGt'],
  ['fGe', 'fGe'], ['fEq', 'fEq'], ['fNe', 'fNe'], ['fMem', 'fMem'], ['fIx', 'fIx'],
  ['fIn', 'fIn'], ['fRec', 'fRec'], ['fMl', 'fMl'], ['fCf', 'fCf'], ['fCi', 'fCi'],
  ['fM1', 'fM1'], ['fMnan', 'fMnan'], ['fMrnd', 'fMrnd'], ['fMabs', 'fMabs'], ['fMpow', 'fMpow'],
  ['_exp', 'fExp'], ['_mkSp', 'fMkSp'], ['_regSp', 'fRegSp'], ['_M', 'fM'],
];
