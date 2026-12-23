// Compiles a function of the kernel to JavaScript, and calls it.
//
// The function is run on JavaScript numbers first; where an integer leaves what they hold
// exactly, again on BigInt; and where it refuses, or the host's stack runs out, on the
// machine, whose answer then stands. Running it again is right because it is pure.
//
// Not yet: compiled code counts no steps, so no budget ends it, and it tells no observer of
// the claims it decides. A structure is answered with its entries worked out.

import type { Kernel, Limits, Value } from "../next/kernel/interface.js";
import { Bits, CellV, Fn, KernelPrim, Lazy, NameRef, Prim, Quoted, Struct, Sym, type V } from "../next/kernel/values.js";
import { emitJs, Symbols } from "./emit-js.js";
import { Unsupported, type Func, type Kind } from "./ir.js";
import { bytesText, droppedByAll, lower } from "./lower.js";
import { runtime, type Mode } from "./runtime-js.js";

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
/** Thrown where code that knows nothing of fields is given a value that carries some. */
const CARRIES = { name: "carries" };
const PLAIN_NAN = 0x7ff8000000000000n;
/** Thrown where what was handed over is not compiled: the call goes to the machine, for this reason. */
class NotHanded {
  constructor(readonly why: string) {}
}
/** What a call that hands over what is not compiled is answered with, and why. */
export const HANDED = "what it was handed is not compiled: ";

interface Carried { readonly value: unknown; readonly name: Sym; readonly held: unknown; readonly rest: Carried | undefined; from: V | undefined }

interface CodeValue { code: (...args: unknown[]) => unknown; readonly arity: number; from?: V }
/** The runtime (runtime-js.ts): the classes values are held in, and what reads them. */
interface Runtime {
  readonly Thunk: new (f: () => unknown) => object;
  readonly Float: new (x: number) => { readonly x: number };
  readonly Structure: new () => { names?: string[]; keys?: Sym[]; [property: string]: unknown };
  readonly List: new (items: unknown[]) => { readonly items: unknown[]; readonly length: number };
  readonly Code: new (code: (...args: unknown[]) => unknown, arity: number) => CodeValue;
  readonly F: (x: unknown) => unknown;
  /** A Carrying holds the fields written before its own in `rest`. */
  readonly Carrying: new () => Carried;
  readonly carry: (x: unknown, name: Sym, held: unknown) => Carried;
}
/**
 * What all the code compiled for one kernel shares: a runtime for each way of holding an integer, and how
 * symbols are numbered. A function handed over is compiled once, for code that meets fields or not.
 */
interface World {
  readonly k: Kernel;
  readonly symbols: Symbols;
  readonly runtimes: Partial<Record<Mode, Runtime>>;
  readonly handed: Record<"plain" | "fields", WeakMap<Fn, Partial<Record<Mode, CodeValue>>>>;
}
const worlds = new WeakMap<Kernel, World>();
const worldOf = (k: Kernel): World => {
  let w = worlds.get(k);
  if (w === undefined) worlds.set(k, (w = { k, symbols: new Symbols(), runtimes: {}, handed: { plain: new WeakMap(), fields: new WeakMap() } }));
  return w;
};
const runtimeOf = (w: World, mode: Mode): Runtime => {
  const named = (name: string): V => (w.k.symbolData(name) as unknown as Quoted).inner;
  const kinds = { bits: named("bits"), symbol: named("symbol"), structure: named("structure"), function: named("function") };
  // Bytes that are no UTF-8 are read as the kernel reads them.
  const symbolNamed = (bytes: string): V => named(new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))));
  const spelling = (s: Sym): string => bytesText(new TextEncoder().encode(s.fqn));
  const property = (s: Sym): string => `$${w.symbols.number(s)}`;
  const properties = { has: (s: Sym) => w.symbols.has(s), get: property };
  return (w.runtimes[mode] ??= new Function("HOST", runtime(mode))({ INEXACT, REFUSE, Sym, kinds, property, properties, spelling, symbolNamed }));
};

/** The compiled functions in one way of holding an integer, on the runtime of their kernel. */
interface Made extends Runtime {
  readonly world: World;
  readonly mode: Mode;
  /** True where the code may meet fields. */
  readonly fields: boolean;
  readonly run: (...args: unknown[]) => unknown;
  /** The first function as a value. */
  readonly value: CodeValue;
  /** The property an entry with this key has. */
  readonly property: (s: Sym) => string;
}
const make = (w: World, funcs: readonly Func[], mode: Mode): Made => {
  const rt = runtimeOf(w, mode);
  const { text, symbols, sources } = emitJs(funcs, mode, w.symbols);
  const made = new Function("RT", "HOST", text)(rt, { constants: symbols, sources });
  return { ...rt, ...made, world: w, mode, fields: funcs[0].fields, property: (s: Sym) => `$${w.symbols.number(s)}` };
};

/**
 * A function handed over, as compiled code holds it: compiled when first called, on the same runtime and
 * for the same fields, and called as it is. Where it is not compiled, the call that was given it goes to the
 * machine when it is first called. It goes back as the function it was.
 */
function handedOver(fn: Fn, made: Made): CodeValue {
  const { world: w, mode } = made;
  const by = w.handed[made.fields ? "fields" : "plain"];
  let at = by.get(fn);
  if (at === undefined) by.set(fn, (at = {}));
  let c = at[mode];
  if (c === undefined) {
    const it: CodeValue = (c = at[mode] = new made.Code((...args: unknown[]): unknown => (it.code = compiledFor(fn, made))(...args), fn.params.length));
    it.from = fn;
  }
  return c;
}
function compiledFor(fn: Fn, made: Made): (...args: unknown[]) => unknown {
  let funcs: readonly Func[];
  try {
    funcs = lower(made.world.k, fn, made.fields, true);
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    const why = new NotHanded(e.message);
    return () => { throw why; };
  }
  // It meets fields, and what calls it may not: that is compiled again, for fields, and calls it again.
  if (funcs[0].fields && !made.fields) return () => { throw CARRIES; };
  return make(made.world, funcs, made.mode).value.code;
}

/** What a name is bound to, where that is worked out. */
const boundTo = (name: Sym, from: NameRef["scope"]): V | undefined => {
  for (let s: typeof from | undefined = from; s !== undefined; s = s.parent) {
    const b = s.bindings.get(name);
    if (b !== undefined) return b.memo;
  }
  return undefined;
};
/**
 * Through what stands for a value that is worked out, to the value; undefined where it is not. Nothing is
 * evaluated here. A type is written on a value as a name not yet looked up, so a name is.
 */
const settled = (v: V): V | undefined => {
  for (;;) {
    if (v instanceof Lazy) {
      const x: V = v.value;
      const to = v.done || x instanceof Bits || x instanceof Quoted ? x : x instanceof NameRef ? boundTo(x.sym, x.scope) : x instanceof Sym ? boundTo(x, v.scope) : undefined;
      if (to === undefined) return undefined;
      v = to;
    } else if (v instanceof CellV && v.filled) v = v.value as V;
    else return v;
  }
};
const refuse = (): never => {
  throw REFUSE;
};

/** What is taken when first needed. Where it is answered as it was given, it goes back as that. */
function waiting(v: V, mode: Mode, made: Made): object {
  const t = new made.Thunk(() => taken(v, "any", mode, made));
  return made.fields ? Object.assign(t, { from: v }) : t;
}

/** An argument as compiled code holds it, where it takes this kind. What is not of the kind is refused. */
function taken(v0: V, kind: Kind, mode: Mode, made: Made): unknown {
  const v = settled(v0);
  const fields = v instanceof Bits || v instanceof Struct || v instanceof Fn ? v.fields : undefined;
  if (fields !== undefined && !made.fields) throw CARRIES;
  if (fields !== undefined && ![...fields.keys()].every(droppedByAll)) return refuse();
  let x = contentTaken(v, kind, mode, made);
  if (!made.fields || kind !== "any") return x;
  for (const [name, held] of fields ?? []) x = made.carry(x, name, waiting(held, mode, made));
  return fields !== undefined || x instanceof made.Structure ? Object.assign(x as object, { from: v }) : x;
}
function contentTaken(v: V | undefined, kind: Kind, mode: Mode, made: Made): unknown {
  if (v instanceof Bits) {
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
  if (v instanceof Fn) return handedOver(v, made);
  if (v instanceof Prim || v instanceof KernelPrim) throw new NotHanded("a primitive, as a value");
  if (v instanceof Struct) {
    // An entry is taken when it is read: one that is not worked out, or not taken, stands in the way of nothing else.
    const entry = (e: V): unknown => waiting(e, mode, made);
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
  if (x instanceof made.Code) return (x.from as unknown as Value | undefined) ?? refuse();
  const from = made.fields && typeof x === "object" ? (x as { from?: Value }).from : undefined;
  // A constant goes back as its name: what that is tied to was worked out here, and not yet there.
  if (from !== undefined) return (from as unknown) instanceof NameRef || (from as unknown) instanceof Lazy ? k.current(k.evaluate(from).value) : from;
  const entry = (e: unknown): Value => (e instanceof made.Thunk && (e as { from?: Value }).from) || given(k, made.F(e), "any", made);
  if (made.fields && x instanceof made.Carrying) {
    const content = settled(given(k, x.value, "any", made) as unknown as V);
    // Bits were made here. A structure may be one that was handed over, which does not carry what this does.
    const v = content instanceof Bits ? content : content instanceof Struct ? new Struct(content.entries) : refuse();
    const fields: [Sym, V][] = [];
    for (let c: Carried | undefined = x; c !== undefined; c = c.rest) fields.unshift([c.name, entry(c.held) as unknown as V]);
    v.fields = new Map(fields);
    return v as unknown as Value;
  }
  if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
  if (typeof x === "string") return k.bits(Uint8Array.from(x, (c) => c.charCodeAt(0)));
  if (x instanceof Sym) return new Quoted(x) as unknown as Value;
  if (x instanceof made.Structure) {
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
  const fn = root;
  const w = worldOf(k);
  /** The functions compiled: for values that carry no fields, or for any. A string is why they are not. */
  interface Version { readonly funcs: readonly Func[]; readonly made: Partial<Record<Mode, Made>> }
  const versionOf = (fields: boolean): Version | string => {
    try {
      const funcs = lower(k, fn, fields);
      return { funcs, made: { numbers: make(w, funcs, "numbers") } };
    } catch (e) {
      if (e instanceof Unsupported) return e.message;
      // The compiler goes through a function on the host's stack, which it may not fit.
      if (e instanceof RangeError) return "it is nested too deep";
      throw e;
    }
  };
  const first = versionOf(false);
  if (typeof first === "string") return { ok: false, reason: first };
  const { params, result } = first.funcs[0];
  /** Made when a value that carries fields is first handed over, where the function itself handles none. */
  let other: Version | string | undefined = first.funcs[0].fields ? first : undefined;

  const call = (args: readonly Value[], limits?: Limits): Answer => {
    const machine = (why: string): Answer => {
      const r = k.evaluate(k.expression(f, [...args]), limits);
      return { value: k.current(r.value), refuted: r.refuted, ended: r.ended, by: "machine", why };
    };
    if (args.length !== params.length) return machine("the number of arguments");
    let version = first;
    for (let mode: Mode = "numbers"; ; ) {
      const { funcs, made } = version;
      try {
        const m = (made[mode] ??= make(w, funcs, mode));
        const value = given(k, m.run(...args.map((a, i) => taken(a as unknown as V, funcs[0].params[i], mode, m))), funcs[0].result, m);
        return { value, refuted: false, ended: "complete", by: mode };
      } catch (e) {
        if (e === INEXACT) mode = "bigint";
        else if (e === CARRIES) {
          other ??= versionOf(true);
          if (typeof other === "string") return machine(other);
          version = other;
        } else if (e === REFUSE) return machine("it refuses, or was given what compiled code does not take");
        else if (e instanceof NotHanded) return machine(HANDED + e.why);
        // The host's stack ran out: the machine keeps a stack of its own.
        else if (e instanceof RangeError) return machine("the host's stack ran out");
        else throw e;
      }
    }
  };
  return { ok: true, params, result, source: (mode) => emitJs(first.funcs, mode).text, call };
}
