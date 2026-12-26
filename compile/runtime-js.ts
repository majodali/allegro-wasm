// What compiled JavaScript stands on, as text: it is put before the functions, in each way of
// holding an integer. A value of kind "any" is held as
//   an integer   a number, or a BigInt in the exact way      a truth     a boolean
//   a float      a Float                                     a symbol    the kernel's own object
//   a text       a string, one character from 0 to 255 a byte
//   a structure  a Structure, its entries by property        a function  a Code
// 64 bits may be held in any of three ways: as an integer, a float or a text of eight bytes. What
// takes "any" treats the three alike, so it never matters which of them was made.

export type Mode = "numbers" | "bigint";

const COMMON = `const { INEXACT, REFUSE, Sym, kinds, property, properties, spelling, symbolNamed, isPrimitive, atHand, tally } = HOST;
// The steps left (Fuel, in index.ts). Work on bits costs one for each 64, as on the machine.
const FUEL = HOST.fuel;
function charge(bits) { if (bits >= 64) FUEL.spend(Math.floor(bits / 64)); }
function X() { throw INEXACT; }
function R() { throw REFUSE; }
// Counts a claim that holds, by its number.
function T(n) {
  const c = tally.get(n);
  tally.set(n, c === undefined ? 1 : c + 1);
}

// What is evaluated when first needed. \`from\`: what the kernel handed over, where it did; \`looked\`: whether that was at hand was asked.
class Thunk { constructor(f) { this.f = f; this.v = undefined; this.from = undefined; this.looked = false; } }
function force(t) {
  if (t.v === undefined) { t.v = t.f(); t.f = null; }
  return t.v;
}
function F(x) { return x instanceof Thunk ? force(x) : x; }

class Float { constructor(x) { this.x = x; } }
// \`now\`, where it has one, gives its value from arguments that are at hand, and undefined where that takes more than
// a little work. An argument that is not at hand is undefined. It takes them without the fields it does not look at.
class Code { constructor(code, arity, now) { this.code = code; this.arity = arity; this.now = now; } }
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
    const shares = o.items.length === o.length;
    if (!shares) charge(o.length);
    const items = shares ? o.items : o.items.slice(0, o.length);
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
// A call with the entries of a list as its arguments, evaluated or not. An entry with a key is none.
function spread(f, l) {
  if (!(l instanceof Structure)) R();
  const args = l instanceof List ? l.items.slice(0, l.length) : [];
  return code(f, args.length)(...args);
}
function symbolOf(t) { return t.length === 0 ? R() : symbolNamed(t); }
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

function sameText(a, b) {
  if (a.length === b.length) charge(a.length * 8);
  return a === b;
}
// The host lays a joined text out when it is read, as the machine does, which charges it then. Here that cannot
// be seen, so a long one is charged when it is joined: a step for each 64 bytes of the shorter part. That is
// little for a text that grows at its end, and stops one that is doubled again and again.
function join(a, b) {
  const t = a + b;
  if (t.length > 1024) charge(Math.min(a.length, b.length));
  return t;
}
function same(a, b) {
  const [s, t] = [typeof a, typeof b];
  if (s !== "object" && s === t) return s === "string" ? sameText(a, b) : a === b;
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
// What a parser's terminals stand on: each reads a text from a place, which may be its end.
function placeIn(t, from) {
  const at = Number(from);
  return at < 0 || at > t.length ? R() : at;
}
function starts(t, from, part) { return t.startsWith(part, placeIn(t, from)); }
function byteAt(t, from) {
  const at = placeIn(t, from);
  return at === t.length ? -1 : t.charCodeAt(at);
}
function until(t, from, part) {
  const at = placeIn(t, from);
  if (part.length === 0) R();
  const i = t.indexOf(part, at);
  return (i < 0 ? t.length : i) - at;
}
// The ranges are pairs of characters, the lowest and the highest of each.
function span(t, from, ranges) {
  const at = placeIn(t, from);
  if (ranges.length % 2 !== 0) R();
  let end = at;
  scan: for (; end < t.length; end++) {
    const c = t.charCodeAt(end);
    for (let r = 0; r < ranges.length; r += 2) if (c >= ranges.charCodeAt(r) && c <= ranges.charCodeAt(r + 1)) continue scan;
    break;
  }
  return end - at;
}
function intIn(t) {
  if (!/^-?[0-9]+$/.test(t)) R();
  const n = BigInt(t);
  return n === BigInt.asIntN(64, n) ? n : R();
}
function floatText(x) { return x !== x ? "nan" : x === Infinity ? "inf" : x === -Infinity ? "-inf" : Object.is(x, -0) ? "-0" : String(x); }

// What can be told without evaluating anything, and undefined where it cannot: an entry or an argument
// that is already there to be worked out is, so what is put off does not pile up.
function seen(x) { return x instanceof Thunk ? x.v === undefined && x.from !== undefined && !x.looked ? look(x) : x.v : x; }
function look(x) {
  x.looked = true;
  return atHand(x.from) ? force(x) : undefined;
}
function itemSeen(o, at) { return o instanceof List && (typeof at === "number" || typeof at === "bigint") && at >= 0 && at < o.length ? seen(o.items[Number(at)]) : undefined; }
function ifSeen(c, a, b) { return c === true ? a : c === false ? b : undefined; }
function sameSeen(a, b) { return typeof a !== "object" && typeof a === typeof b && a !== undefined ? a === b : undefined; }
function nothing() { return undefined; }
function nowOf(f, arity) { return f instanceof Code && f.arity === arity && f.now !== undefined ? f.now : nothing; }
function joinSeen(a, b) { return typeof a === "string" && typeof b === "string" && a.length + b.length <= 1024 ? a + b : undefined; }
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

// For code that may meet fields. A value that carries some is held, where its kind
// is "any", as a Carrying: the value, one field, and the fields written before it. What is held as an
// integer, a float, a truth or a text carries nothing. `from` is what the kernel has for a value: one
// that is answered goes back as that, with whatever is in it.
const FIELDS = `class Carrying { constructor(value, name, held, rest) { this.value = value; this.name = name; this.held = held; this.rest = rest; this.from = undefined; } }
function U(x) { return x instanceof Carrying ? x.value : x; }
function heldAt(x, name) {
  for (let c = x instanceof Carrying ? x : undefined; c !== undefined; c = c.rest) if (c.name === name) return c.held;
  return undefined;
}
function heldIn(x, name) { return name instanceof Sym ? F(heldAt(x, name)) : R(); }
// A field written again keeps its place among the others.
function again(x, name, held) { return x.name === name ? new Carrying(x.value, name, held, x.rest) : new Carrying(x.value, x.name, x.held, again(x.rest, name, held)); }
// What carries no field: the machine refutes one written on it.
function bare(x) { return x instanceof Sym || (x instanceof Code && isPrimitive(x.from)); }
function carry(x, name, held) {
  if (bare(x)) R();
  if (!(x instanceof Carrying)) return new Carrying(x, name, held, undefined);
  return heldAt(x, name) === undefined ? new Carrying(x.value, name, held, x) : again(x, name, held);
}
function carrySeen(x, name, held) { return x === undefined || bare(x) ? undefined : carry(x, name, held); }
function heldSeen(x, name, otherwise) {
  if (x === undefined) return undefined;
  const held = heldAt(x, name);
  return held === undefined ? otherwise : seen(held);
}
function from(x, v) {
  if ((x instanceof Structure || x instanceof Carrying || x instanceof Code) && x.from === undefined) x.from = v;
  return x;
}
`;

/** What the runtime gives the code compiled on it, by name. */
export const runtimeNames = (mode: Mode): readonly string[] => [...(COMMON + OWN[mode] + FIELDS).matchAll(/^(?:function|class|const) (\w+)/gm)].map((m) => m[1]);

/**
 * The text of a function body that takes HOST and gives the runtime: one for all the code compiled for a
 * kernel in one way of holding an integer, so that values pass from one function compiled to another as
 * they are. Code that meets no fields uses none of what is for them.
 */
export const runtime = (mode: Mode): string => `"use strict";\n${COMMON}${OWN[mode]}${FIELDS}return { ${runtimeNames(mode).join(", ")} };\n`;
