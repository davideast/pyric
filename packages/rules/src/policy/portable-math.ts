// Portable, bit-exact IEEE-754 binary64 sin, cos, and log1p for standalone policy
// evaluation and emitted ES modules. Uses only ECMAScript-specified exact-rounding
// operations (+, -, *, /, Math.abs, Math.floor, bitwise ops, BigInt, Number, and
// explicit big-endian DataView) with no host transcendental calls and no dynamic
// code evaluation, so Node, Bun, and browsers produce identical bits.
//
// Algorithm (from first principles; constants computed from pi, ln(2), and sqrt(2)):
// - sin/cos: 3-part Cody-Waite reduction for |x| < 2^19 away from k*pi/2, falling
//   back to 1280-bit BigInt 2/pi reduction (keeping 256 fractional bits, >190 bits
//   after the ~61-bit worst-case binary64 cancellation) for large angles and
//   near-multiples of pi/2; Taylor kernels on [-pi/4, pi/4] (to x^17 / x^18) with
//   Veltkamp/Dekker splitting and FastTwoSum on the leading terms.
// - log1p: exact FastTwoSum(1, x), big-endian DataView exponent extraction into
//   [sqrt(2)/2, sqrt(2)), atanh series in s = f / (2 + f) to s^23 with Veltkamp
//   splitting on f^2 and 39-bit-exact split ln(2) (exact for |k| <= 1024).
// - Accuracy: <= 1 ULP vs. exact real value (measured <= 0.64 ULP across 46,280
//   inputs against an 80-digit decimal reference).
//
// Keep the TS block between BEGIN/END_PORTABLE_MATH and boundedMathRuntime identical
// in arithmetic; standalone-math-trig.test.ts enforces token-level equality.

// floor((2 / pi) * 2^1280) and round((pi / 2) * 2^128).
const PM_2OPI_HEX =
  '0xa2f9836e4e441529fc2757d1f534ddc0db6295993c439041fe5163abdebbc561' +
  'b7246e3a424dd2e006492eea09d1921cfe1deb1cb129a73ee88235f52ebb4484' +
  'e99c7026b45f7e413991d639835339f49c845f8bbdf9283b1ff897ffde05980f' +
  'ef2f118b5a0a6d1f6d367ecf27cb09b74f463f669e5fea2d7527bac7ebe5f17b' +
  '3d0739f78a5292ea6bfb5fb11f8d5d0856033046fc7b6babf0cfbc209af4361d';
const PM_PIO2_HEX = '0x1921fb54442d18469898cc51701b839a2';

const _pmDv = /*#__PURE__*/ new DataView(/*#__PURE__*/ new ArrayBuffer(8));
const _PM_2OPI = /*#__PURE__*/ BigInt(PM_2OPI_HEX);
const _PM_PIO2 = /*#__PURE__*/ BigInt(PM_PIO2_HEX);
const _PM_H255 = 1n << 255n;
const _PM_M256 = (1n << 256n) - 1n;
const _PM_M258 = (1n << 258n) - 1n;

// BEGIN_PORTABLE_MATH
function _pmKSin(x: number, y: number): number {
  if (Math.abs(x) < 7.450580596923828e-9) return x + y;
  const c = 134217729 * x, xh = c - (c - x), xl = x - xh;
  const z = x * x, ze = ((xh * xh - z) + 2 * xh * xl) + xl * xl;
  const cz = 134217729 * z, zh = cz - (cz - z), zl = z - zh;
  const v = z * x, ve = (((zh * xh - v) + zh * xl) + zl * xh) + zl * xl + ze * x;
  const q = v / 6, qe = ((v - 4 * q) - 2 * q + ve) / 6;
  const r = 1 / 120 + z * (-1 / 5040 + z * (1 / 362880 + z * (-1 / 39916800 + z * (1 / 6227020800 + z * (-1 / 1307674368000 + z / 355687428096000)))));
  const t = x - q, te = (x - t) - q;
  return t + (z * v * r + (te - qe + y * (1 - 0.5 * z)));
}
function _pmKCos(x: number, y: number): number {
  if (Math.abs(x) < 7.450580596923828e-9) return 1;
  const c = 134217729 * x, xh = c - (c - x), xl = x - xh;
  const z = x * x, ze = ((xh * xh - z) + 2 * xh * xl) + xl * xl;
  const hz = 0.5 * z, w = 1 - hz, we = (1 - w) - hz - 0.5 * ze;
  const r = z * z * (1 / 24 + z * (-1 / 720 + z * (1 / 40320 + z * (-1 / 3628800 + z * (1 / 479001600 + z * (-1 / 87178291200 + z * (1 / 20922789888000 - z / 6402373705728000)))))));
  return w + (r + (we - x * y * (1 - z / 6)));
}
function _pmTrig(x: number, c: number): number {
  const ax = Math.abs(x);
  if (ax < 7.450580596923828e-9) return c ? 1 : x;
  if (ax <= 0.7853981633974483) return c ? _pmKCos(ax, 0) : _pmKSin(x, 0);
  if (!(ax < Infinity)) return NaN;
  let n = 0, y0 = 0, y1 = 0, exact = true;
  if (ax < 524288) {
    const fn = Math.floor(ax * 0.6366197723675814 + 0.5);
    const t1 = ax - fn * 1.5707963267341256;
    if (Math.abs(t1) >= 0.001) {
      const w = fn * 6.07710049817245e-11;
      const s = t1 - w;
      const e = (t1 - s) - w - fn * 8.333742918520879e-20;
      y0 = s + e;
      y1 = (s - y0) + e;
      n = fn & 3;
      exact = false;
    }
  }
  if (exact) {
    _pmDv.setFloat64(0, ax, false);
    const bits = _pmDv.getBigUint64(0, false);
    const e = Number(bits >> 52n) - 1023;
    const m = (1n << 52n) | (bits & 0xfffffffffffffn);
    const q = ((m * _PM_2OPI) >> BigInt(1076 - e)) & _PM_M258;
    const qr = q + _PM_H255;
    n = Number((qr >> 256n) & 3n);
    const frac = (qr & _PM_M256) - _PM_H255;
    const rb = frac * _PM_PIO2;
    const rh = Number(rb);
    y0 = rh * 2.5379418373156492e-116;
    y1 = Number(rb - BigInt(rh)) * 2.5379418373156492e-116;
  }
  const qn = (n + c) & 3;
  const v = (qn & 1) === 0 ? _pmKSin(y0, y1) : _pmKCos(y0, y1);
  return ((qn >> 1) ^ (c === 0 && x < 0 ? 1 : 0)) !== 0 ? -v : v;
}
function fMsin(x: number): number { return _pmTrig(x, 0); }
function fMcos(x: number): number { return _pmTrig(x, 1); }
function fMlog1p(x: number): number {
  if (x !== x || x < -1) return NaN;
  if (x === -1) return -Infinity;
  if (x === Infinity) return Infinity;
  if (Math.abs(x) < 5.551115123125783e-17) return x;
  let k = 0, f = x, c = 0;
  if (x < -0.2928932188134525 || x > 0.41421356237309503) {
    let u = x;
    if (x < 18014398509481984) {
      u = 1 + x;
      c = (x < 1 ? x - (u - 1) : 1 - (u - x)) / u;
    }
    _pmDv.setFloat64(0, u, false);
    const hi = _pmDv.getUint32(0, false);
    k = (hi >>> 20) - 1023;
    _pmDv.setUint32(0, (hi & 0xfffff) | 0x3ff00000, false);
    let m = _pmDv.getFloat64(0, false);
    if (m >= 1.4142135623730951) { m *= 0.5; k += 1; }
    f = m - 1;
  }
  const cf = 134217729 * f, fh = cf - (cf - f), fl = f - fh;
  const f2 = f * f, f2e = ((fh * fh - f2) + 2 * fh * fl) + fl * fl;
  const h = 0.5 * f2;
  const s = f / (2 + f), z = s * s;
  const r = z * (2 / 3 + z * (0.4 + z * (2 / 7 + z * (2 / 9 + z * (2 / 11 + z * (2 / 13 + z * (2 / 15 + z * (2 / 17 + z * (2 / 19 + z * (2 / 21 + z * (2 / 23)))))))))));
  const t = f - h, te = (f - t) - h;
  const tail = s * (h + r) + (te - 0.5 * f2e + c);
  if (k === 0) return t + tail;
  const kh = k * 0.6931471805582987;
  const a = kh + t, ae = (kh - a) + t;
  return a + (tail + (ae + k * 1.6465949582897082e-12));
}
// END_PORTABLE_MATH

export { fMsin as portableSin, fMcos as portableCos, fMlog1p as portableLog1p };

/** Compact module-scope JS source for emitted standalone and shared policy runtimes. */
export const boundedMathRuntime = `const _pmDv = /*#__PURE__*/ new DataView(/*#__PURE__*/ new ArrayBuffer(8));
const _PM_2OPI=${PM_2OPI_HEX}n;
const _PM_PIO2=${PM_PIO2_HEX}n;
const _PM_H255=1n<<255n,_PM_M256=(1n<<256n)-1n,_PM_M258=(1n<<258n)-1n;
function _pmKSin(x,y){
if(Math.abs(x)<7.450580596923828e-9)return x+y;
const c=134217729*x,xh=c-(c-x),xl=x-xh;
const z=x*x,ze=((xh*xh-z)+2*xh*xl)+xl*xl;
const cz=134217729*z,zh=cz-(cz-z),zl=z-zh;
const v=z*x,ve=(((zh*xh-v)+zh*xl)+zl*xh)+zl*xl+ze*x;
const q=v/6,qe=((v-4*q)-2*q+ve)/6;
const r=1/120+z*(-1/5040+z*(1/362880+z*(-1/39916800+z*(1/6227020800+z*(-1/1307674368000+z/355687428096000)))));
const t=x-q,te=(x-t)-q;
return t+(z*v*r+(te-qe+y*(1-0.5*z)));
}
function _pmKCos(x,y){
if(Math.abs(x)<7.450580596923828e-9)return 1;
const c=134217729*x,xh=c-(c-x),xl=x-xh;
const z=x*x,ze=((xh*xh-z)+2*xh*xl)+xl*xl;
const hz=0.5*z,w=1-hz,we=(1-w)-hz-0.5*ze;
const r=z*z*(1/24+z*(-1/720+z*(1/40320+z*(-1/3628800+z*(1/479001600+z*(-1/87178291200+z*(1/20922789888000-z/6402373705728000)))))));
return w+(r+(we-x*y*(1-z/6)));
}
function _pmTrig(x,c){
const ax=Math.abs(x);
if(ax<7.450580596923828e-9)return c?1:x;
if(ax<=0.7853981633974483)return c?_pmKCos(ax,0):_pmKSin(x,0);
if(!(ax<Infinity))return NaN;
let n=0,y0=0,y1=0,exact=true;
if(ax<524288){
const fn=Math.floor(ax*0.6366197723675814+0.5);
const t1=ax-fn*1.5707963267341256;
if(Math.abs(t1)>=0.001){
const w=fn*6.07710049817245e-11;
const s=t1-w;
const e=(t1-s)-w-fn*8.333742918520879e-20;
y0=s+e;
y1=(s-y0)+e;
n=fn&3;
exact=false;
}
}
if(exact){
_pmDv.setFloat64(0,ax,false);
const bits=_pmDv.getBigUint64(0,false);
const e=Number(bits>>52n)-1023;
const m=(1n<<52n)|(bits&0xfffffffffffffn);
const q=((m*_PM_2OPI)>>BigInt(1076-e))&_PM_M258;
const qr=q+_PM_H255;
n=Number((qr>>256n)&3n);
const frac=(qr&_PM_M256)-_PM_H255;
const rb=frac*_PM_PIO2;
const rh=Number(rb);
y0=rh*2.5379418373156492e-116;
y1=Number(rb-BigInt(rh))*2.5379418373156492e-116;
}
const qn=(n+c)&3;
const v=(qn&1)===0?_pmKSin(y0,y1):_pmKCos(y0,y1);
return ((qn>>1)^(c===0&&x<0?1:0))!==0?-v:v;
}
function fMsin(x){return _pmTrig(x,0);}
function fMcos(x){return _pmTrig(x,1);}
function fMlog1p(x){
if(x!==x||x<-1)return NaN;
if(x===-1)return -Infinity;
if(x===Infinity)return Infinity;
if(Math.abs(x)<5.551115123125783e-17)return x;
let k=0,f=x,c=0;
if(x<-0.2928932188134525||x>0.41421356237309503){
let u=x;
if(x<18014398509481984){
u=1+x;
c=(x<1?x-(u-1):1-(u-x))/u;
}
_pmDv.setFloat64(0,u,false);
const hi=_pmDv.getUint32(0,false);
k=(hi>>>20)-1023;
_pmDv.setUint32(0,(hi&0xfffff)|0x3ff00000,false);
let m=_pmDv.getFloat64(0,false);
if(m>=1.4142135623730951){m*=0.5;k+=1;}
f=m-1;
}
const cf=134217729*f,fh=cf-(cf-f),fl=f-fh;
const f2=f*f,f2e=((fh*fh-f2)+2*fh*fl)+fl*fl;
const h=0.5*f2;
const s=f/(2+f),z=s*s;
const r=z*(2/3+z*(0.4+z*(2/7+z*(2/9+z*(2/11+z*(2/13+z*(2/15+z*(2/17+z*(2/19+z*(2/21+z*(2/23)))))))))));
const t=f-h,te=(f-t)-h;
const tail=s*(h+r)+(te-0.5*f2e+c);
if(k===0)return t+tail;
const kh=k*0.6931471805582987;
const a=kh+t,ae=(kh-a)+t;
return a+(tail+(ae+k*1.6465949582897082e-12));
}
`;
