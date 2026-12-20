// What compiled JavaScript stands on, as text: it is put before the functions, in each way of
// holding an integer. A value of kind "any" is held as
//   an integer   a number, or a BigInt in the exact way      a truth     a boolean
//   a float      a Float                                     a symbol    the kernel's own object
//   a text       a string, one character from 0 to 255 a byte
//   a structure  a Structure, its entries by property        a function  a Code
// 64 bits may be held in any of three ways: as an integer, a float or a text of eight bytes. What
// takes "any" treats the three alike, so it never matters which of them was made.

export type Mode = "numbers" | "bigint";

const COMMON = `const { INEXACT, REFUSE, Sym, constants, kinds, property, properties, spelling } = HOST;
function X() { throw INEXACT; }
function R() { throw REFUSE; }

// What is evaluated when first needed.
class Thunk { constructor(f) { this.f = f; this.v = undefined; } }
function force(t) {
  if (t.v === undefined) { t.v = t.f(); t.f = null; }
  return t.v;
}
function F(x) { return x instanceof Thunk ? force(x) : x; }
let q;

class Float { constructor(x) { this.x = x; } }
class Code { constructor(code, arity) { this.code = code; this.arity = arity; } }
function code(f, arity) { return f instanceof Code && f.arity === arity ? f.code : R(); }

// A structure with keys has a property for each, and their names in order. A list has its items: the
// first of them, as many as its length. A longer list made from it may hold the same ones.
class Structure {}
class List extends Structure { constructor(items) { super(); this.items = items; this.length = items.length; } }
function forced(o, name) {
  let v = o[name];
  if (v === undefined) R();
  if (v instanceof Thunk) o[name] = v = force(v);
  return v;
}
function get(o, k) {
  if (!(o instanceof Structure)) R();
  if (k instanceof Sym) return properties.has(k) ? forced(o, properties.get(k)) : R();
  const at = typeof k === "number" || typeof k === "bigint" ? Number(k) : -1;
  if (at < 0) R();
  if (o instanceof List) return at < o.length ? forced(o.items, at) : R();
  return at < o.names.length ? forced(o, o.names[at]) : R();
}
function count(o) { return o instanceof List ? o.length : o instanceof Structure ? o.names.length : R(); }
function keyAt(o, place) {
  const at = Number(place);
  if (at < 0 || at >= count(o)) R();
  return o instanceof List ? new List([]) : o.keys[at];
}
// A structure with some entries keyed and some not is the machine's.
function added(o, k, v) {
  if (k instanceof List && k.length === 0) {
    if (!(o instanceof List)) R();
    // The entry goes at the end of the same items where nothing has been added there yet.
    const items = o.items.length === o.length ? o.items : o.items.slice(0, o.length);
    items.push(v);
    return new List(items);
  }
  if (!(k instanceof Sym) || count(o) > 0 && o instanceof List) R();
  const s = new Structure();
  const [names, keys] = o instanceof List ? [[], []] : [o.names, o.keys];
  for (const name of names) s[name] = o[name];
  const p = property(k);
  const old = names.includes(p);
  s.names = old ? names : [...names, p];
  s.keys = old ? keys : [...keys, k];
  s[p] = v;
  return s;
}
function spelled(x) { return x instanceof Sym ? spelling(x) : R(); }
function kind(x) {
  return x instanceof Sym ? kinds.symbol : x instanceof Structure ? kinds.structure : x instanceof Code ? kinds.function : kinds.bits;
}

// 64 bits, however they are held.
const word = new DataView(new ArrayBuffer(8));
function put(x) {
  if (typeof x === "number" || typeof x === "bigint") word.setBigInt64(0, BigInt(x));
  else if (x instanceof Float) {
    if (x.x === x.x) word.setFloat64(0, x.x);
    else word.setBigInt64(0, 0x7ff8000000000000n);
  } else if (typeof x === "string" && x.length === 8) for (let i = 0; i < 8; i++) word.setUint8(i, x.charCodeAt(i));
  else R();
}
function toFloat(x) {
  if (x instanceof Float) return x.x;
  put(x);
  const y = word.getFloat64(0);
  // JavaScript does not keep which pattern stands for what is not a number.
  return y === y || word.getBigInt64(0) === 0x7ff8000000000000n ? y : R();
}
function toBool(x) { return typeof x === "boolean" ? x : R(); }
function toText(x) {
  if (typeof x === "string") return x;
  put(x);
  let t = "";
  for (let i = 0; i < 8; i++) t += String.fromCharCode(word.getUint8(i));
  return t;
}

function same(a, b) {
  const [s, t] = [typeof a, typeof b];
  if (s !== "object" && s === t) return a === b;
  if (a instanceof Sym && b instanceof Sym) return a === b;
  if ((s === "object" && !(a instanceof Float)) || (t === "object" && !(b instanceof Float))) return R();
  // Both are bits, held in two ways or as two floats: equal only where both are 64 bits, and those the same.
  if (s === "boolean" || t === "boolean" || (s === "string" && a.length !== 8) || (t === "string" && b.length !== 8)) return false;
  return toText(a) === toText(b);
}
function sameSymbol(x, s) { return x === s || (x instanceof Sym ? false : R()); }

// Parts that are no whole bytes are the machine's.
function slice(t, from, n) {
  const [a, l] = [Number(from), Number(n)];
  return a < 0 || l < 0 || a % 8 !== 0 || l % 8 !== 0 || a + l > t.length * 8 ? R() : t.substring(a / 8, (a + l) / 8);
}

// What can be told without evaluating anything, and undefined where it cannot: an entry or an argument
// that is already there to be worked out is, so what is put off does not pile up.
function seen(x) { return x instanceof Thunk ? x.v : x; }
function ifSeen(c, a, b) { return c === true ? a : c === false ? b : undefined; }
function sameSeen(a, b) { return typeof a !== "object" && typeof a === typeof b && a !== undefined ? a === b : undefined; }
function floatSeen(a, b, f) { return a instanceof Float && b instanceof Float ? f(a.x, b.x) : undefined; }
`;

const OWN: Readonly<Record<Mode, string>> = {
  numbers: `function C(t) { return t <= 9007199254740991 && t >= -9007199254740991 ? t : X(); }
function D(a, b) { return b === 0 ? R() : (a - a % b) / b + 0; }
function M(a, b) { return b === 0 ? R() : a % b + 0; }
function I(x) { return x - x === 0 ? C(Math.trunc(x) + 0) : R(); }
function N(x) { return x === x ? -x : R(); }
function toInt(x) {
  if (typeof x === "number") return x;
  put(x);
  return C(Number(word.getBigInt64(0)));
}
function intSeen(a, b, f) {
  if (typeof a !== "number" || typeof b !== "number") return undefined;
  const t = f(a, b);
  return typeof t === "boolean" || (t <= 9007199254740991 && t >= -9007199254740991) ? t : undefined;
}
`,
  bigint: `function W(t) { return BigInt.asIntN(64, t); }
function D(a, b) { return b === 0n ? R() : W(a / b); }
function M(a, b) { return b === 0n ? R() : a % b; }
function I(x) {
  if (x - x !== 0) return R();
  const n = BigInt(Math.trunc(x));
  return n === W(n) ? n : R();
}
function N(x) { return x === x ? -x : R(); }
function toInt(x) {
  if (typeof x === "bigint") return x;
  put(x);
  return word.getBigInt64(0);
}
function intSeen(a, b, f) {
  if (typeof a !== "bigint" || typeof b !== "bigint") return undefined;
  const t = f(a, b);
  return typeof t === "boolean" ? t : W(t);
}
`,
};

export const runtime = (mode: Mode): string => COMMON + OWN[mode];
