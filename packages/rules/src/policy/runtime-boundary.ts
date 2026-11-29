// Hoisted boundary sanitization (`data`) and host-value export (`exportVal`) helpers
// for standalone and shared ES modules. Validates untrusted host inputs via
// Object.getOwnPropertyDescriptor without invoking getters, enforces exact node/depth
// bounds on cache hits, verifies non-extensibility on hit (rejecting revoked Proxies),
// and caches only transitively frozen plain graphs using a module-private WeakMap.

export const boundedBoundaryRuntime = `const _frozenData = /*#__PURE__*/ new WeakMap();
let _taLen, _lf = false, _lh = 0, _on = 0;
function _inLim(){limit('Input depth or node bound exceeded');}
function _tryCache(st,v,p,nl,r,sn,h){
if(!Object.isExtensible(v)&&Object.getPrototypeOf(v)===p&&Object.getOwnPropertyNames(v).length===nl&&Object.getOwnPropertySymbols(v).length===0){
_frozenData.set(v,{v:r,n:st.i-sn,h});return true;
}
return false;
}
function data(st,v,d=0){
const t=typeof v;
if(v===null||t!=='object'){
if(++st.i>16384||d>32)_inLim();
_lf=true;_lh=0;
if(t==='number')return v===0?(1/v>0?0n:v):Number.isSafeInteger(v)?BigInt(v):v;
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
for(let i=0;i<len;i++){r[i]=data(st,r[i],d+1);if(!_lf)af=false;if(_lh>mh)mh=_lh;}
const h=mh+1;_lf=af&&seenLen&&_tryCache(st,v,Array.prototype,ns.length,r,sn,h);_lh=h;return r;
}
if(p!==null&&p!==Object.prototype)fail('Expected plain record data');
if(Object.getOwnPropertySymbols(v).length)fail('Expected plain data without symbols');
const ns=Object.getOwnPropertyNames(v),r={__proto__:null};
let cnt=0,af=true,mh=-1;
for(let i=0;i<ns.length;i++){
const k=ns[i],x=Object.getOwnPropertyDescriptor(v,k);
if(!x||!('value' in x))fail('Missing own data value');
if(x.configurable||x.writable)af=false;
if(!x.enumerable)continue;
if(++cnt>4096)limit('Record size bound exceeded');
checkKey(text(k));
r[k]=data(st,x.value,d+1);
if(!_lf)af=false;if(_lh>mh)mh=_lh;
}
const h=mh+1;_lf=af&&_tryCache(st,v,p,ns.length,r,sn,h);_lh=h;return r;
}
function _expMap(st,v,d){
const out={},ks=Object.keys(v);
for(let i=0;i<ks.length;i++){
const k=ks[i],ev=_exp(st,v[k],d+1);
if(k in out)Object.defineProperty(out,k,{value:ev,enumerable:true,writable:true,configurable:true});
else out[k]=ev;
}
return out;
}
function _exp(st,v,d){
if(++_on>16384||d>64)limit('Output depth or node bound exceeded');
rtTick(st);
const t=typeof v;
if(v===null||t==='number'||t==='string'||t==='boolean')return v;
if(t==='bigint')return v>=MIN_SAFE&&v<=MAX_SAFE?Number(v):v;
if(t!=='object')return v;
if(Array.isArray(v)){const l=v.length,o=new Array(l);for(let i=0;i<l;i++)o[i]=_exp(st,v[i],d+1);return o;}
const tag=v[VAL_TAG];
if(tag===1)return new Uint8Array(v.d);
if(tag===2)return {__type:'timestamp',seconds:v.s,nanos:v.n};
if(tag===3)return {__type:'duration',seconds:v.s,nanos:v.n};
if(tag===4){const xs=v.items,o=new Array(xs.length);for(let i=0;i<xs.length;i++)o[i]=_exp(st,xs[i],d+1);return o;}
return isMap(v)?_expMap(st,v,d):v;
}
function exportVal(st,v){_on=0;return _exp(st,v,0);}
`;
