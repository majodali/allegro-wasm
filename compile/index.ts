// Compiles a function of the kernel to JavaScript, and calls it.
//
// The function is run on JavaScript numbers first; where an integer leaves what they hold
// exactly, again on BigInt; and where it refuses, or the host's stack runs out, on the
// machine, whose answer then stands. Running it again is right because it is pure.
//
// Not yet: compiled code counts no steps, so no budget ends it, and it tells no observer of
// the claims it decides. A structure is answered with its entries worked out.

import type { Kernel, Limits, Value } from "../next/kernel/interface.js";
import { Bits, CellV, Fn, Lazy, Quoted, Struct, Sym, type V } from "../next/kernel/values.js";
import { emitJs } from "./emit-js.js";
import { Unsupported, type Kind } from "./ir.js";
import { bytesText, lower } from "./lower.js";
import type { Mode } from "./runtime-js.js";

export interface Answer {
  readonly value: Value;
  readonly refuted: boolean;
  /** How the evaluation ended. Compiled code always ends "complete". */
  readonly ended: "complete" | "limit" | "paused";
  readonly by: Mode | "machine";
  /** Where the machine answered: why. */
  readonly why?: string;
}
export interface Compiled {
  readonly ok: true;
  readonly params: readonly Kind[];
  readonly result: Kind;
  source(mode: Mode): string;
  /** Calls it with values already worked out. The limits are the machine's, where the call goes back to it. */
  call(args: readonly Value[], limits?: Limits): Answer;
}
export interface NotCompiled { readonly ok: false; readonly reason: string }

const INEXACT = { name: "inexact" };
const REFUSE = { name: "refuse" };
const PLAIN_NAN = 0x7ff8000000000000n;

/** The compiled functions in one way of holding an integer, and the classes it holds values in (runtime-js.ts). */
interface Made {
  readonly run: (...args: unknown[]) => unknown;
  readonly Thunk: new (f: () => unknown) => object;
  readonly Float: new (x: number) => { readonly x: number };
  readonly Structure: new () => { names?: string[]; keys?: Sym[]; [property: string]: unknown };
  readonly List: new (items: unknown[]) => { readonly items: unknown[]; readonly length: number };
  readonly F: (x: unknown) => unknown;
  /** The property an entry with this key has. */
  readonly property: (s: Sym) => string;
}

/** Through what stands for a value that is worked out, to the value; undefined where it is not. */
const settled = (v: V): V | undefined => {
  for (;;) {
    if (v instanceof Lazy) {
      if (!v.done) return undefined;
      v = v.value;
    } else if (v instanceof CellV && v.filled) v = v.value as V;
    else return v;
  }
};
const refuse = (): never => {
  throw REFUSE;
};

/** An argument as compiled code holds it, where it takes this kind. What is not of the kind, or carries more than its value, is refused. */
function taken(v0: V, kind: Kind, mode: Mode, made: Made): unknown {
  const v = settled(v0);
  if (v instanceof Bits && v.fields === undefined) {
    const { bitLength, bytes } = v;
    if (bitLength === 1) return kind === "bool" || kind === "any" ? (bytes[0] & 1) === 1 : refuse();
    if (kind === "bool" || !v.whole) return refuse();
    if (bitLength !== 64) return kind === "text" || kind === "any" ? bytesText(bytes) : refuse();
    const d = new DataView(bytes.buffer, bytes.byteOffset, 8);
    const n = d.getBigInt64(0);
    if (kind === "float") {
      const x = d.getFloat64(0);
      return Number.isNaN(x) && n !== PLAIN_NAN ? refuse() : x;
    }
    if (kind === "text") return bytesText(bytes);
    if (mode === "bigint") return n;
    if (Number.isSafeInteger(Number(n))) return Number(n);
    if (kind === "int") throw INEXACT;
    return bytesText(bytes);
  }
  if (kind !== "any") return refuse();
  if (v instanceof Quoted && v.inner instanceof Sym) return v.inner;
  if (v instanceof Struct && v.fields === undefined) {
    // An entry is taken when it is read: one that is not worked out, or not taken, stands in the way of nothing else.
    const entry = (e: V): unknown => new made.Thunk(() => taken(e, "any", mode, made));
    if (v.entries.every(([key]) => key === null)) return new made.List(v.entries.map(([, e]) => entry(e)));
    const keys = v.entries.map(([key]) => (key === null ? undefined : settled(key)));
    if (!keys.every((key) => key instanceof Sym)) return refuse();
    const s = new made.Structure();
    s.keys = keys as Sym[];
    s.names = s.keys.map(made.property);
    v.entries.forEach(([, e], i) => { s[(s.names as string[])[i]] = entry(e); });
    return s;
  }
  return refuse();
}

/** What compiled code answers, as a value of the kernel. */
function given(k: Kernel, x: unknown, kind: Kind, made: Made): Value {
  if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
  if (typeof x === "string") return k.bits(Uint8Array.from(x, (c) => c.charCodeAt(0)));
  if (x instanceof Sym) return new Quoted(x) as unknown as Value;
  if (x instanceof made.Structure) {
    const entry = (e: unknown): Value => given(k, made.F(e), "any", made);
    if (x instanceof made.List) return k.structure(x.items.slice(0, x.length).map((e) => [null, entry(e)] as const));
    return k.structure((x.keys as Sym[]).map((key, i) => [key as unknown as Value, entry(x[(x.names as string[])[i]])] as const));
  }
  const bytes = new Uint8Array(8);
  const d = new DataView(bytes.buffer);
  const float = x instanceof made.Float ? x.x : kind === "float" ? (x as number) : undefined;
  if (float === undefined) {
    if (typeof x !== "number" && typeof x !== "bigint") return refuse();
    d.setBigInt64(0, BigInt(x));
  } else if (Number.isNaN(float)) d.setBigInt64(0, PLAIN_NAN);
  else d.setFloat64(0, float);
  return k.bits(bytes);
}

export function compile(k: Kernel, f: Value): Compiled | NotCompiled {
  let root = f as unknown as V;
  while (root instanceof Lazy && root.done) root = root.value;
  if (!(root instanceof Fn)) return { ok: false, reason: "it is not a composed function" };
  let funcs: ReturnType<typeof lower>;
  const kindName = (name: string): V => (k.symbolData(name) as unknown as Quoted).inner;
  const kinds = { bits: kindName("bits"), symbol: kindName("symbol"), structure: kindName("structure"), function: kindName("function") };
  const spelling = (s: Sym): string => bytesText(new TextEncoder().encode(s.fqn));
  const make = (mode: Mode): Made => {
    const { text, symbols } = emitJs(funcs, mode);
    const properties = new Map(symbols.map((s, i) => [s as Sym, `$${i}`] as const));
    const property = (s: Sym): string => {
      let p = properties.get(s);
      if (p === undefined) properties.set(s, (p = `$${properties.size}`));
      return p;
    };
    return { ...new Function("HOST", text)({ INEXACT, REFUSE, Sym, constants: symbols, kinds, property, properties, spelling }), property } as Made;
  };
  const made: Partial<Record<Mode, Made>> = {};
  try {
    funcs = lower(k, root);
    made.numbers = make("numbers");
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, reason: e.message };
    throw e;
  }
  const { params, result } = funcs[0];

  const call = (args: readonly Value[], limits?: Limits): Answer => {
    const machine = (why: string): Answer => {
      const r = k.evaluate(k.expression(f, [...args]), limits);
      return { value: k.current(r.value), refuted: r.refuted, ended: r.ended, by: "machine", why };
    };
    if (args.length !== params.length) return machine("the number of arguments");
    const by = (mode: Mode): Answer => {
      const m = (made[mode] ??= make(mode));
      const value = given(k, m.run(...args.map((a, i) => taken(a as unknown as V, params[i], mode, m))), result, m);
      return { value, refuted: false, ended: "complete", by: mode };
    };
    try {
      try {
        return by("numbers");
      } catch (e) {
        if (e !== INEXACT) throw e;
        return by("bigint");
      }
    } catch (e) {
      if (e === REFUSE) return machine("it refuses, or was given what compiled code does not take");
      // The host's stack ran out: the machine keeps a stack of its own.
      if (e instanceof RangeError) return machine("the host's stack ran out");
      throw e;
    }
  };
  return { ok: true, params, result, source: (mode) => emitJs(funcs, mode).text, call };
}
