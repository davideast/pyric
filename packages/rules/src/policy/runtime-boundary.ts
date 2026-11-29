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
const _OP=Object.prototype,_ho=Object.hasOwn,_gpd=Object.getOwnPropertyDescriptor,_gpn=Object.getOwnPropertyNames,_gps=Object.getOwnPropertySymbols,_gpo=Object.getPrototypeOf,_dp=Object.defineProperty,_ie=Object.isExtensible,_rc=Reflect.construct;
const _MV='Missing own data value',_NS='Expected plain data without symbols';
const _DEF={__proto__:null,value:undefined,enumerable:true,writable:true,configurable:true};
const _sb = /*#__PURE__*/ Object.create(null);
function _def(o,k,v){_DEF.value=v;try{_dp(o,k,_DEF);}finally{_DEF.value=undefined;}}
function _nd(x){return !x||('writable' in _OP?!_ho(x,'value'):x.writable===undefined);}
function _mkArg(n){const a=[];_DEF.value=null;try{for(let j=0;j<n;j++)_dp(a,j,_DEF);}finally{_DEF.value=undefined;}return a;}
function _mkSp(ef){const p=Object.create(null);_dp(p,_EXP,{__proto__:null,value:ef});return Object.freeze(p);}
function _regSp(ctors){const m=Object.create(null);for(let i=0;i<ctors.length;i++){const c=ctors[i],ks=Object.keys(new c()),l=ks.length,b=m[l]||(m[l]=[]);_def(b,b.length,[ks,c]);}return m;}
const _MP = /*#__PURE__*/ _mkSp(_expMap);
const _M = /*#__PURE__*/ (()=>{function _M(){}_M.prototype=_MP;return Object.freeze(_M);})();
let _modSp, _taLen, _fc = 0, _lf = false, _lh = 0, _on = 0;
function _inLim(){limit('Input depth or node bound exceeded');}
function _num(v){
if((v|0)===v)return v===0?(1/v>0?0n:v):v>=-16&&v<=512?_BI[v+16]:BigInt(v);
return v>=-2147483648&&v<=2147483647?v:Number.isSafeInteger(v)?BigInt(v):v;
}
function _prim(v,t){
return t==='number'?_num(v):v===null||t==='boolean'?v:t==='string'?text(v):t==='bigint'?checkInt64(v):fail('Expected plain data');
}
function _tryCache(st,v,p,nl,r,sn,h){
if(!_ie(v)&&_gpo(v)===p&&_gpn(v).length===nl&&_gps(v).length===0){
_frozenData.set(v,{v:r,n:st.i-sn,h});_fc=1;return true;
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
_lf=true;_lh=0;return _prim(v,t);
}
if(_fc){
const c=_frozenData.get(v);
if(c!==undefined&&!_ie(v)){
if(st.i+c.n>16384||d+c.h>32)_inLim();
st.i+=c.n;_lf=true;_lh=c.h;return c.v;
}
}
const sn=st.i;
if(++st.i>16384||d>32)_inLim();
const p=_gpo(v);
if(p!==_OP&&p!==null&&v instanceof Uint8Array){
if(p!==Uint8Array.prototype)fail('Expected plain bytes data');
let len;
try{len=(_taLen||(_taLen=_gpd(_gpo(Uint8Array.prototype),'byteLength').get)).call(v);}catch{fail('Expected plain bytes data');}
if(len>65536)limit('Bytes bound exceeded');
if(_gps(v).length)fail(_NS);
const ns=_gpn(v);
for(let i=0;i<ns.length;i++){const x=_gpd(v,ns[i]);if(x&&_nd(x))fail(_MV);}
const cp=new Uint8Array(len);
try{Uint8Array.prototype.set.call(cp,v);}catch{fail('Expected plain bytes data');}
_lf=false;_lh=0;return new BytesVal(cp);
}
if(Array.isArray(v)){
if(p!==Array.prototype)fail('Expected plain list data');
const ld=_gpd(v,'length');
if(_nd(ld)||typeof ld.value!=='number'||!Number.isInteger(ld.value)||ld.value<0)fail(_MV);
const len=ld.value;
if(len>4096)limit('List bound exceeded');
if(_gps(v).length)fail(_NS);
const ns=_gpn(v),r=new Array(len);
let filled=0,af=true,seenLen=false,mh=-1;
for(let i=0;i<ns.length;i++){
const k=ns[i],x=_gpd(v,k);
if(k==='length'){if(_nd(x))fail(_MV);if(typeof x.value==='number'&&x.value>4096)limit('List bound exceeded');if(x.value!==len)fail(_MV);if(x.configurable||x.writable)af=false;seenLen=true;continue;}
if(_nd(x))fail(_MV);
if(x.configurable||x.writable)af=false;
const idx=k>>>0;
if(idx<len&&String(idx)===k){r[idx]=x.value;filled++;}
}
if(!seenLen||filled!==len)fail(_MV);
const nd=d+1;
for(let i=0;i<len;i++){r[i]=data(st,r[i],nd);if(!_lf)af=false;if(_lh>mh)mh=_lh;}
const h=mh+1;_lf=af&&seenLen&&_tryCache(st,v,Array.prototype,ns.length,r,sn,h);_lh=h;return r;
}
if(p!==null&&p!==_OP)fail('Expected plain record data');
if(_gps(v).length)fail(_NS);
const ns=_gpn(v),nl=ns.length,nd=d+1;
const sh=st.s||_modSp;
const hit=sh&&nl>=20?_matchSp(sh,ns,nl):undefined;
if(hit!==undefined){
const ks=hit[0],pl=_sb[nl]||(_sb[nl]=[]),a=pl.pop()||_mkArg(nl);
let af=true,mh=-1,i=0,r;
try{
for(;i<nl;i++){
const k=ks[i],x=_gpd(v,k);
if(_nd(x))fail(_MV);
if(x.configurable||x.writable)af=false;
if(!x.enumerable){
const m=new _M();
for(let j=0;j<i;j++)m[ks[j]]=a[j];
for(let j=i+1;j<nl;j++){
const kj=ks[j],xj=_gpd(v,kj);
if(_nd(xj))fail(_MV);
if(xj.configurable||xj.writable)af=false;
if(!xj.enumerable)continue;
m[kj]=data(st,xj.value,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
r=m;break;
}
const val=x.value,vt=typeof val;
if(val===null||vt!=='object'){
if(++st.i>16384||nd>32)_inLim();
if(mh<0)mh=0;
a[i]=_prim(val,vt);
}else{
a[i]=data(st,val,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
}
if(r===undefined)r=_rc(hit[1],a);
}finally{
for(let j=0;j<i;j++)a[j]=null;
if(pl.length<32)_def(pl,pl.length,a);
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,nl,r,sn,h);_lh=h;return r;
}
const r=new _M();
let cnt=0,af=true,mh=-1;
for(let i=0;i<nl;i++){
const k=ns[i],x=_gpd(v,k);
if(_nd(x))fail(_MV);
if(x.configurable||x.writable)af=false;
if(!x.enumerable)continue;
if(++cnt>4096)limit('Record size bound exceeded');
if(k.length>4096)limit('String bound exceeded');
checkKey(k);
const val=x.value,vt=typeof val;
if(val===null||vt!=='object'){
if(++st.i>16384||nd>32)_inLim();
if(mh<0)mh=0;
r[k]=_prim(val,vt);
}else{
r[k]=data(st,val,nd);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,nl,r,sn,h);_lh=h;return r;
}
function _setOut(out,k,ev){if(k in _OP)_def(out,k,ev);else out[k]=ev;}
function _expMap(st,v,d){
const out={},nd=d+1;
if(v[_EXP]!==undefined||_gpo(v)===null){for(const k in v)_setOut(out,k,_exp(st,v[k],nd));return out;}
const ks=Object.keys(v);
for(let i=0;i<ks.length;i++){const k=ks[i];_setOut(out,k,_exp(st,v[k],nd));}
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
const tag=_ho(v,VAL_TAG)?v[VAL_TAG]:0;
if(tag===1)return new Uint8Array(v.d);
if(tag===2)return {__type:'timestamp',seconds:v.s,nanos:v.n};
if(tag===3)return {__type:'duration',seconds:v.s,nanos:v.n};
if(tag===4){const xs=v.items,o=new Array(xs.length);for(let i=0;i<xs.length;i++)o[i]=_exp(st,xs[i],d+1);return o;}
return isMap(v)?_expMap(st,v,d):v;
}
function exportVal(st,v,d=0,out){
const prev=_on;_on=out===undefined?0:out.n;
try{return _exp(st,v,d);}finally{if(out!==undefined)out.n=_on;_on=prev;}
}
`;
