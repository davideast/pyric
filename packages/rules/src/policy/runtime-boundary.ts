// Hoisted boundary sanitization (`data`) and host-value export (`exportVal`) helpers
// with compile-time static record shape matching, fast-mode null-prototype-chain
// internal records, inline primitive conversion with small BigInt cache, descriptor-
// only Array length validation, brand-safe Uint8Array copying, and transitively
// frozen graph caching. Note: `!Object.isExtensible(v)` on cache hit fails closed
// for revoked root Proxies (nested revoked Proxies inside an already-cached frozen
// outer object are not re-walked on hit).

export const boundedBoundaryRuntime = `const _frozenData = /*#__PURE__*/ new WeakMap();
const _EXP = /*#__PURE__*/ Symbol('pyric.rec');
const _BI = /*#__PURE__*/ Array.from({length:529},(_,i)=>BigInt(i-16));
const _OP = Object.prototype;
function _mkSp(ef){const p=Object.create(null);Object.defineProperty(p,_EXP,{__proto__:null,value:ef});return Object.freeze(p);}
function _regSp(ctors){const m=[];for(let i=0;i<ctors.length;i++){const c=ctors[i],ks=Object.keys(new c()),l=ks.length;(m[l]||(m[l]=[])).push([ks,c]);}return m;}
const _MP = /*#__PURE__*/ _mkSp(_expMap);
function _M(){}
_M.prototype = _MP;
let _modSp, _taLen, _lf = false, _lh = 0, _on = 0;
function _inLim(){limit('Input depth or node bound exceeded');}
function _num(v){
if((v|0)===v)return v===0?(1/v>0?0n:v):v>=-16&&v<=512?_BI[v+16]:BigInt(v);
return v>=-2147483648&&v<=2147483647?v:Number.isSafeInteger(v)?BigInt(v):v;
}
function _tryCache(st,v,p,nl,r,sn,h){
if(!Object.isExtensible(v)&&Object.getPrototypeOf(v)===p&&Object.getOwnPropertyNames(v).length===nl&&Object.getOwnPropertySymbols(v).length===0){
_frozenData.set(v,{v:r,n:st.i-sn,h});return true;
}
return false;
}
function _matchSp(sh,ns,nl){
const cs=sh[nl];
if(!cs)return undefined;
const k0=ns[0],kl=ns[nl-1];
for(let c=0;c<cs.length;c++){
const e=cs[c],ks=e[0];
if(ks[0]!==k0||ks[nl-1]!==kl)continue;
let ok=true;
for(let j=1;j<nl-1;j++)if(ks[j]!==ns[j]){ok=false;break;}
if(ok)return e;
}
return undefined;
}
function data(st,v,d=0){
const t=typeof v;
if(v===null||t!=='object'){
if(++st.i>16384||d>32)_inLim();
_lf=true;_lh=0;
if(t==='number')return _num(v);
if(v===null||t==='boolean')return v;
if(t==='string')return text(v);
if(t==='bigint')return checkInt64(v);
fail('Expected plain data');
}
const c=_frozenData.get(v);
if(c!==undefined&&!Object.isExtensible(v)){
if(st.i+c.n>16384||d+c.h>32)_inLim();
st.i+=c.n;_lf=true;_lh=c.h;return c.v;
}
const sn=st.i;
if(++st.i>16384||d>32)_inLim();
const p=Object.getPrototypeOf(v);
if(v instanceof Uint8Array){
if(p!==Uint8Array.prototype)fail('Expected plain bytes data');
if(Object.getOwnPropertySymbols(v).length)fail('Expected plain data without symbols');
const ns=Object.getOwnPropertyNames(v);
for(let i=0;i<ns.length;i++){const x=Object.getOwnPropertyDescriptor(v,ns[i]);if(x&&!('value' in x))fail('Missing own data value');}
const len=(_taLen||(_taLen=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype),'byteLength').get)).call(v);
if(len>65536)limit('Bytes bound exceeded');
const cp=new Uint8Array(len);
Uint8Array.prototype.set.call(cp,v);
_lf=false;_lh=0;return new BytesVal(cp);
}
if(Array.isArray(v)){
if(p!==Array.prototype)fail('Expected plain list data');
const ld=Object.getOwnPropertyDescriptor(v,'length');
if(!ld||!('value' in ld)||typeof ld.value!=='number'||!Number.isInteger(ld.value)||ld.value<0)fail('Missing own data value');
const len=ld.value;
if(len>4096)limit('List bound exceeded');
if(Object.getOwnPropertySymbols(v).length)fail('Expected plain data without symbols');
const ns=Object.getOwnPropertyNames(v),r=new Array(len);
let filled=0,af=true,seenLen=false,mh=-1;
for(let i=0;i<ns.length;i++){
const k=ns[i],x=Object.getOwnPropertyDescriptor(v,k);
if(k==='length'){if(!x||!('value' in x))fail('Missing own data value');if(typeof x.value==='number'&&x.value>4096)limit('List bound exceeded');if(x.value!==len)fail('Missing own data value');if(x.configurable||x.writable)af=false;seenLen=true;continue;}
if(!x||!('value' in x))fail('Missing own data value');
if(x.configurable||x.writable)af=false;
const idx=k>>>0;
if(idx<len&&String(idx)===k){r[idx]=x.value;filled++;}
}
if(!seenLen||filled!==len)fail('Missing own data value');
const nd=d+1;
for(let i=0;i<len;i++){r[i]=data(st,r[i],nd);if(!_lf)af=false;if(_lh>mh)mh=_lh;}
const h=mh+1;_lf=af&&seenLen&&_tryCache(st,v,Array.prototype,ns.length,r,sn,h);_lh=h;return r;
}
if(p!==null&&p!==_OP)fail('Expected plain record data');
if(Object.getOwnPropertySymbols(v).length)fail('Expected plain data without symbols');
const ns=Object.getOwnPropertyNames(v),nl=ns.length,nd=d+1;
const sh=st.s||_modSp;
const hit=sh&&nl>=20?_matchSp(sh,ns,nl):undefined;
if(hit!==undefined){
const ks=hit[0],r=new hit[1]();
let af=true,mh=-1;
for(let i=0;i<nl;i++){
const k=ks[i],x=Object.getOwnPropertyDescriptor(v,k);
if(!x||!('value' in x))fail('Missing own data value');
if(x.configurable||x.writable)af=false;
if(!x.enumerable){
const m=new _M();
for(let j=0;j<i;j++)m[ks[j]]=r[ks[j]];
for(let j=i+1;j<nl;j++){
const kj=ks[j],xj=Object.getOwnPropertyDescriptor(v,kj);
if(!xj||!('value' in xj))fail('Missing own data value');
if(xj.configurable||xj.writable)af=false;
if(!xj.enumerable)continue;
m[kj]=data(st,xj.value,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,nl,m,sn,h);_lh=h;return m;
}
const val=x.value,vt=typeof val;
if(val===null||vt!=='object'){
if(++st.i>16384||nd>32)_inLim();
if(mh<0)mh=0;
r[k]=vt==='number'?_num(val):val===null||vt==='boolean'?val:vt==='string'?text(val):vt==='bigint'?checkInt64(val):fail('Expected plain data');
}else{
r[k]=data(st,val,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,nl,r,sn,h);_lh=h;return r;
}
const r=new _M();
let cnt=0,af=true,mh=-1;
for(let i=0;i<nl;i++){
const k=ns[i],x=Object.getOwnPropertyDescriptor(v,k);
if(!x||!('value' in x))fail('Missing own data value');
if(x.configurable||x.writable)af=false;
if(!x.enumerable)continue;
if(++cnt>4096)limit('Record size bound exceeded');
if(k.length>4096)limit('String bound exceeded');
checkKey(k);
const val=x.value,vt=typeof val;
if(val===null||vt!=='object'){
if(++st.i>16384||nd>32)_inLim();
if(mh<0)mh=0;
r[k]=vt==='number'?_num(val):val===null||vt==='boolean'?val:vt==='string'?text(val):vt==='bigint'?checkInt64(val):fail('Expected plain data');
}else{
r[k]=data(st,val,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,nl,r,sn,h);_lh=h;return r;
}
function _expMap(st,v,d){
const out={},nd=d+1;
if(v[_EXP]!==undefined||Object.getPrototypeOf(v)===null){
for(const k in v){
const ev=_exp(st,v[k],nd);
if(k in _OP)Object.defineProperty(out,k,{__proto__:null,value:ev,enumerable:true,writable:true,configurable:true});
else out[k]=ev;
}
return out;
}
const ks=Object.keys(v);
for(let i=0;i<ks.length;i++){
const k=ks[i],ev=_exp(st,v[k],nd);
if(k in _OP)Object.defineProperty(out,k,{__proto__:null,value:ev,enumerable:true,writable:true,configurable:true});
else out[k]=ev;
}
return out;
}
function _exp(st,v,d){
if(++_on>16384||d>64)limit('Output depth or node bound exceeded');
if(--st.r<0)limit('Evaluation budget exceeded');
const t=typeof v;
if(t==='number'||t==='string'||t==='boolean'||v===null)return v;
if(t==='bigint')return v>=MIN_SAFE&&v<=MAX_SAFE?Number(v):v;
if(t!=='object')return v;
const ef=v[_EXP];
if(ef!==undefined)return ef(st,v,d);
if(Array.isArray(v)){const l=v.length,o=new Array(l);for(let i=0;i<l;i++)o[i]=_exp(st,v[i],d+1);return o;}
const tag=Object.hasOwn(v,VAL_TAG)?v[VAL_TAG]:0;
if(tag===1)return new Uint8Array(v.d);
if(tag===2)return {__type:'timestamp',seconds:v.s,nanos:v.n};
if(tag===3)return {__type:'duration',seconds:v.s,nanos:v.n};
if(tag===4){const xs=v.items,o=new Array(xs.length);for(let i=0;i<xs.length;i++)o[i]=_exp(st,xs[i],d+1);return o;}
return isMap(v)?_expMap(st,v,d):v;
}
function exportVal(st,v,d=0,out){
if(out===undefined){_on=0;return _exp(st,v,d);}
const prev=_on;_on=out.n;
try{return _exp(st,v,d);}finally{out.n=_on;_on=prev;}
}
`;
