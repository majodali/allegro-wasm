// Compiles a function of the kernel to JavaScript, and calls it.
//
// The function is run on JavaScript numbers first; where an integer leaves what they hold
// exactly, again on BigInt; and where it refuses, or the host's stack runs out, on the
// machine, whose answer then stands. Running it again is right because it is pure.
//
// `compile` is for a host, `entry` for the machine (enter.ts). A host is answered with every entry of a
// structure worked out. The machine is not: an entry nothing has read may never end, or be refuted.
//
// Not yet: compiled code counts no steps, so no budget ends it, and it tells no observer of
// the claims it decides. Called by the machine it counts them (`told`).

import type { Kernel, Limits, Rest, Value } from "../next/kernel/interface.js";
import type { Lent } from "../next/kernel/machine.js";
import { Bits, CellV, Fn, type Expr, KernelPrim, Lazy, NameRef, Prim, Quoted, Struct, Sym, type V } from "../next/kernel/values.js";
import { emitJs, Symbols } from "./emit-js.js";
import { apart, type Shape } from "./instances.js";
import { Unsupported, type Func, type Kind } from "./ir.js";
import { bytesText, callingOf, droppedByAll, lower } from "./lower.js";
import { runtime, type Mode } from "./runtime-js.js";

export interface Answer {
  readonly value: Value;
  readonly refuted: boolean;
  /** How the evaluation ended. Compiled code ends "complete", or "limit" where the steps it was given ran out. */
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
  /** Calls it with values already worked out. The steps are for compiled code, and again for the machine where the call goes back to it. */
  call(args: readonly Value[], limits?: Limits): Answer;
}
export interface NotCompiled { readonly ok: false; readonly reason: string }

const INEXACT = { name: "inexact" };
const REFUSE = { name: "refuse" };
/** Thrown where the steps given ran out. */
const SPENT = { name: "spent" };
/**
 * The steps compiled code may take. It counts `n` down itself, one for each function entered and each turn of a
 * loop: a small integer, so that this is fast, filled up again from what else was given.
 */
class Fuel {
  n = 0;
  private rest = 0;
  private given = 0;
  start(steps: number): void {
    this.n = this.given = 0;
    this.rest = steps;
  }
  get used(): number {
    return this.given - this.n;
  }
  private fill(): void {
    const some = Math.min(this.rest, 2 ** 30);
    if (!(some > 0)) throw SPENT;
    this.rest -= some;
    this.given += some;
    this.n += some;
  }
  /** Called where the one step just taken was not there. */
  more(): void {
    this.n = 0;
    this.fill();
    this.n--;
  }
  spend(steps: number): void {
    while (steps > this.n) {
      steps -= this.n;
      this.n = 0;
      this.fill();
    }
    this.n -= steps;
  }
}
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

interface CodeValue { code: (...args: unknown[]) => unknown; readonly arity: number; /** Its value from what is at hand (runtime-js.ts). */ now?: (...args: unknown[]) => unknown; from?: V; /** What it was compiled to, where it was handed over. */ made?: Made; /** What its own values rest on, where that is shared with others. */ reads?: Reads }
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
  /** The claims counted, numbered, and how often each held in the call now answered. */
  readonly claims: Symbols;
  readonly tally: Map<number, number>;
  /** The steps left to the call now answered. */
  readonly fuel: Fuel;
  readonly runtimes: Partial<Record<Mode, Runtime>>;
  /** Where the machine calls compiled code: what it lends, and how many functions handed over were compiled of each as written. */
  lent?: Lent;
  readonly instances: WeakMap<Fn, number>;
  /** What the instances of a function made in a body are compiled as (instances.ts), by the function as written. */
  readonly shapes: WeakMap<Fn, { readonly shape: Shape; readonly versions: (fields: boolean) => Version | string }>;
  /** The structures of the kernel compiled code has met, for each way of holding an integer, with fields or not. */
  readonly kept: Record<"plain" | "fields", Record<Mode, WeakMap<Struct, Kept>>>;
  readonly handed: Record<"plain" | "fields", WeakMap<Fn, Partial<Record<Mode, CodeValue>>>>;
}
/** A function made in a body is another one at each call of that body. The first is compiled by itself, and those after it as one. */
export const ALONE = 1;
/** Where they cannot be compiled as one, so many of them are, each by itself, when the machine calls them. */
export const INSTANCES = 4;
const worlds = new WeakMap<Kernel, World>();
const worldOf = (k: Kernel): World => {
  let w = worlds.get(k);
  if (w === undefined) worlds.set(k, (w = { k, symbols: new Symbols(), claims: new Symbols(), tally: new Map(), fuel: new Fuel(), runtimes: {}, instances: new WeakMap(), shapes: new WeakMap(), kept: { plain: { numbers: new WeakMap(), bigint: new WeakMap() }, fields: { numbers: new WeakMap(), bigint: new WeakMap() } }, handed: { plain: new WeakMap(), fields: new WeakMap() } }));
  return w;
};
const isPrimitive = (v: unknown): v is Prim | KernelPrim => v instanceof Prim || v instanceof KernelPrim;
const runtimeOf = (w: World, mode: Mode): Runtime => {
  const named = (name: string): V => (w.k.symbolData(name) as unknown as Quoted).inner;
  const kinds = { bits: named("bits"), symbol: named("symbol"), structure: named("structure"), function: named("function") };
  // Bytes that are no UTF-8 are read as the kernel reads them.
  const symbolNamed = (bytes: string): V => named(new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0))));
  const spelling = (s: Sym): string => bytesText(new TextEncoder().encode(s.fqn));
  const property = (s: Sym): string => `$${w.symbols.number(s)}`;
  const properties = { has: (s: Sym) => w.symbols.has(s), get: property };
  return (w.runtimes[mode] ??= new Function("HOST", runtime(mode))({ INEXACT, REFUSE, Sym, kinds, property, properties, spelling, symbolNamed, isPrimitive, atHand: (v: V) => atHand(w, v), tally: w.tally, fuel: w.fuel }));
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
  /** And as one made from what it is given for its last parameters: the instances of one written function. */
  readonly closed: (...own: unknown[]) => CodeValue;
  /** The property an entry with this key has. */
  readonly property: (s: Sym) => string;
  /** What the call now answered read, and what the constants of this code have read. */
  readonly reads: Reads;
  readonly always: Reads;
}
/** Thrown where an answer would rest on what makes a claim weaker (`weakens`). */
const WEAKER = { name: "weaker" };
/**
 * What an answer rests on: of the values read, and the functions read, which rest on what they are compiled from.
 * What is kept from one call to the next (`Kept`) has one of its own, `shared`: what any call read in it. Two kept
 * structures, one of them in the other, share one, so that this stays a short list.
 */
class Reads {
  readonly rests = new Set<Rest>();
  readonly functions = new Set<CodeValue>();
  /** Those of the kept structures read. */
  readonly kept = new Set<Reads>();
  /** The one this was joined to. */
  private to: Reads | undefined;
  constructor(readonly shared: boolean, private readonly counting: boolean) {}
  get now(): Reads {
    let r: Reads = this;
    while (r.to !== undefined) r = r.to;
    if (r !== this) this.to = r;
    return r;
  }
  get empty(): boolean {
    return this.rests.size === 0 && this.functions.size === 0 && this.kept.size === 0;
  }
  add(r: Rest): void {
    if (this.counting && weakens(r)) throw WEAKER;
    this.now.rests.add(r);
  }
  read(f: CodeValue): void {
    this.now.functions.add(f);
  }
  /** Reads a kept structure too. */
  join(other: Reads): void {
    const [a, b] = [this.now, other.now];
    if (!this.shared) this.kept.add(b);
    else if (a !== b) {
      for (const r of b.rests) a.rests.add(r);
      for (const f of b.functions) a.functions.add(f);
      b.to = a;
    }
  }
  clear(): void {
    this.rests.clear();
    this.functions.clear();
    this.kept.clear();
  }
}
/** A structure as compiled code holds it, kept with the kernel's: made once, with the entries read in it so far. */
interface Kept { readonly x: object; readonly reads: Reads }
const make = (w: World, funcs: readonly Func[], mode: Mode, last = 0): Made => {
  const rt = runtimeOf(w, mode);
  const { text, symbols, sources } = emitJs(funcs, mode, w.symbols, w.claims, last);
  const counting = w.lent !== undefined;
  const always = new Reads(false, counting);
  for (const r of funcs[0].rests) always.rests.add(r as Rest);
  const asked = (i: number): unknown => taken(funcs[i].asked as V, "any", made, always);
  const made: Made = { ...rt, ...new Function("RT", "HOST", text)(rt, { constants: symbols, sources, asked }), world: w, mode, fields: funcs[0].fields, property: (s: Sym) => `$${w.symbols.number(s)}`, reads: new Reads(false, counting), always };
  return made;
};

/**
 * A function handed over, as compiled code holds it: compiled when first called, on the same runtime and
 * for the same fields, and called as it is. Where it is not compiled, the call that was given it goes to the
 * machine when it is first called. It goes back as the function it was.
 */
function handedOver(f: Fn | Prim | KernelPrim, made: Made): CodeValue {
  const { world: w, mode } = made;
  const fn = isPrimitive(f) ? callingOf(f) : f;
  const by = w.handed[made.fields ? "fields" : "plain"];
  let at = by.get(fn);
  if (at === undefined) by.set(fn, (at = {}));
  let c = at[mode];
  if (c === undefined) {
    const compiled = (): CodeValue => {
      const { code, now } = compiledFor(fn, made, it);
      return Object.assign(it, { code, now });
    };
    const it: CodeValue = (c = at[mode] = new made.Code((...args: unknown[]): unknown => compiled().code(...args), fn.params.length));
    it.now = (...args) => compiled().now?.(...args);
    it.from = f;
  }
  return c;
}
function compiledFor(fn: Fn, made: Made, it: CodeValue): Pick<CodeValue, "code" | "now"> {
  const leaving = (why: unknown) => ({ code: (): never => { throw why; } });
  const { lent, instances } = made.world;
  if (lent !== undefined) {
    const written = lent.writtenOf(fn);
    const n = instances.get(written) ?? 0;
    // One function is compiled for each way of holding an integer, and for fields.
    if (n >= 4 * INSTANCES) return leaving(new NotHanded("it is made anew at each call"));
    const shared = n >= ALONE ? instanceOf(made.world, fn, lent) : undefined;
    if (shared !== undefined) {
      const version = shared.versions(made.fields);
      if (typeof version === "string") return leaving(new NotHanded(version));
      if (version.funcs[0].fields && !made.fields) return leaving(CARRIES);
      it.made = version.in(made.mode);
      // Its own values are read once for all calls, as the entries of a structure are.
      const reads = (it.reads = new Reads(true, true));
      const at = it.made;
      return at.closed(...shared.own.map((v) => waiting(v, at, reads)));
    }
    instances.set(written, n + 1);
  }
  let funcs: readonly Func[];
  try {
    funcs = lower(made.world.k, fn, made.fields, true, lent !== undefined);
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    return leaving(new NotHanded(e.message));
  }
  // It meets fields, and what calls it may not: that is compiled again, for fields, and calls it again.
  if (funcs[0].fields && !made.fields) return leaving(CARRIES);
  it.made = make(made.world, funcs, made.mode);
  return it.made.value;
}

/**
 * An instance of a function made in a body, by what all of them are compiled as. Undefined where it is not one, or
 * is not compiled so: where it differs in more than the values it was made with.
 */
function instanceOf(w: World, fn: Fn, lent: Lent): { readonly versions: (fields: boolean) => Version | string; readonly own: readonly V[] } | undefined {
  const written = lent.writtenOf(fn);
  if (written === fn || w.k.moduleOf(written as unknown as Value) !== undefined) return undefined;
  let known = w.shapes.get(written);
  const it = apart(written, fn, known?.shape);
  if (it === undefined) return undefined;
  if (known === undefined) w.shapes.set(written, (known = { shape: it.shape, versions: versionsOf(w, it.shape.fn, true, it.own.length) }));
  return { versions: known.versions, own: it.own };
}

/** What a name is bound to, where that is worked out. */
const boundTo = (name: Sym, from: NameRef["scope"], rests?: Reads): V | undefined => {
  for (let s: typeof from | undefined = from; s !== undefined; s = s.parent) {
    const b = s.bindings.get(name);
    if (b !== undefined) {
      if (rests !== undefined && b.memo !== undefined) for (const r of b.rests) rests.add(r);
      return b.memo;
    }
  }
  return undefined;
};
/**
 * Through what stands for a value that is worked out, to the value; undefined where it is not. Nothing is
 * evaluated here. A type is written on a value as a name not yet looked up, so a name is. `rests` gets what it rests on.
 */
const settled = (v: V, rests?: Reads): V | undefined => {
  for (;;) {
    if (v instanceof Lazy) {
      const x: V = v.value;
      const to = v.done || x instanceof Bits || x instanceof Quoted ? x : x instanceof NameRef ? boundTo(x.sym, x.scope, rests) : x instanceof Sym ? boundTo(x, v.scope, rests) : undefined;
      if (to === undefined) return undefined;
      if (rests !== undefined) for (const r of v.rests) rests.add(r);
      v = to;
    } else if (v instanceof NameRef) {
      const to = boundTo(v.sym, v.scope, rests);
      if (to === undefined) return undefined;
      v = to;
    } else if (v instanceof CellV && v.filled) {
      if (v.source !== undefined) rests?.add(v.source);
      v = v.value as V;
    } else return v;
  }
};
/**
 * True where what was handed over is worked out, and can be taken at once though nothing may need it: that costs next to
 * nothing, refuses nothing, and makes no claim weaker.
 */
function atHand(w: World, v: V): boolean {
  const rests = new Reads(false, w.lent !== undefined);
  try {
    const x = settled(v, rests);
    return x instanceof Bits ? x.fields === undefined && (x.whole || x.bitLength === 1) && x.bitLength < 512 : x instanceof Fn ? x.fields === undefined : x instanceof Quoted || isPrimitive(x);
  } catch (e) {
    if (e === WEAKER) return false;
    throw e;
  }
}

/** Thrown where a value is needed that is not worked out. */
class NotWorkedOut {
  constructor(readonly value: Lazy) {}
}
/** What stands in the way of `settled`, where the machine may work it out. */
const unsettled = (v: V): Lazy | undefined => {
  for (;;) {
    if (v instanceof Lazy && !v.done) return v;
    if (v instanceof Lazy) v = v.value;
    else if (v instanceof NameRef) return new Lazy(v, v.scope);
    else if (v instanceof CellV && v.filled) v = v.value as V;
    else return undefined;
  }
};
/** Thrown where an answer has an entry that nothing has read. */
const PUT_OFF = { name: "put off" };
const refuse = (): never => {
  throw REFUSE;
};

/** What is taken when first needed. Where it is answered as it was given, it goes back as that. */
function waiting(v: V, made: Made, reads: Reads): object {
  return Object.assign(new made.Thunk(() => taken(v, "any", made, reads)), { from: v });
}

const keptIn = (made: Made): WeakMap<Struct, Kept> => made.world.kept[made.fields ? "fields" : "plain"][made.mode];
/** An argument as compiled code holds it, where it takes this kind. What is not of the kind is refused. `reads` is told what it rests on. */
function taken(v0: V, kind: Kind, made: Made, reads: Reads): unknown {
  const v = settled(v0, reads);
  if (!(v instanceof Struct) || kind !== "any") return takenNew(v0, v, kind, made, reads);
  // Without this, each call would make a structure again, and each start of a call: a list of many entries for one of them.
  const all = keptIn(made);
  let had = all.get(v);
  if (had === undefined) {
    const own = reads.shared ? reads : new Reads(true, made.world.lent !== undefined);
    all.set(v, (had = { x: takenNew(v0, v, kind, made, own) as object, reads: own }));
  }
  reads.join(had.reads);
  return had.x;
}
function takenNew(v0: V, v: V | undefined, kind: Kind, made: Made, reads: Reads): unknown {
  if (v === undefined) {
    const it = unsettled(v0);
    if (it !== undefined) throw new NotWorkedOut(it);
  }
  const fields = v instanceof Bits || v instanceof Struct || v instanceof Fn ? v.fields : undefined;
  if (fields !== undefined && !made.fields) throw CARRIES;
  if (fields !== undefined && ![...fields.keys()].every(droppedByAll)) return refuse();
  let x = contentTaken(v, kind, made, reads);
  if (kind !== "any") return x;
  if (!made.fields) return x instanceof made.Structure ? Object.assign(x, { from: v }) : x;
  for (const [name, held] of fields ?? []) x = made.carry(x, name, waiting(held, made, reads));
  return fields !== undefined || x instanceof made.Structure ? Object.assign(x as object, { from: v }) : x;
}
/** The longer texts taken, each made once for all calls. */
const texts = new WeakMap<Bits, string>();
const textTaken = (v: Bits): string => {
  if (v.bitLength < 512) return bytesText(v.bytes);
  let t = texts.get(v);
  if (t === undefined) texts.set(v, (t = bytesText(v.bytes)));
  return t;
};
function contentTaken(v: V | undefined, kind: Kind, made: Made, reads: Reads): unknown {
  const { mode } = made;
  if (v instanceof Bits) {
    const { bitLength, bytes } = v;
    if (bitLength === 1) return kind === "bool" || kind === "any" ? (bytes[0] & 1) === 1 : refuse();
    if (kind === "bool" || !v.whole) return refuse();
    if (bitLength !== 64) return kind === "text" || kind === "any" ? textTaken(v) : refuse();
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
  if (v instanceof Fn || isPrimitive(v)) {
    const code = handedOver(v, made);
    reads.read(code);
    return code;
  }
  if (v instanceof Struct) {
    // An entry is taken when it is read: one that is not worked out, or not taken, stands in the way of nothing else.
    const entry = (e: V): unknown => waiting(e, made, reads);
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

/** Who is answered: a host, or the machine, which gives how it makes a structure. */
interface Asked { readonly k: Kernel; readonly structure?: (entries: Struct["entries"]) => Struct }
/** Keeps what was answered, for when it is handed over. Not where an entry was handed over: this call alone knows what that rests on. */
function keep(s: Struct, x: object, entries: readonly unknown[], made: Made): void {
  const reads = new Reads(true, true);
  const all = keptIn(made);
  for (const e of entries) {
    if (e instanceof made.Thunk && (e as { from?: V }).from !== undefined) return;
    const v = made.F(e);
    if (v instanceof made.Code) reads.read(v);
    else if (v instanceof made.Structure) {
      const inner = all.get((v as { from?: V }).from as Struct);
      if (inner === undefined) return;
      reads.join(inner.reads);
    }
  }
  all.set(s, { x: Object.assign(x, { from: s }), reads });
}
/** What compiled code answers, as a value of the kernel. */
function given(to: Asked, x: unknown, kind: Kind, made: Made): Value {
  const { k, structure } = to;
  if (x instanceof made.Code) return (x.from as unknown as Value | undefined) ?? refuse();
  const from = (structure !== undefined || made.fields) && typeof x === "object" ? (x as { from?: Value }).from : undefined;
  // A constant goes back as its name: what that is tied to was worked out here, and not yet there.
  if (from !== undefined) return structure === undefined && ((from as unknown) instanceof NameRef || (from as unknown) instanceof Lazy) ? k.current(k.evaluate(from).value) : from;
  const entry = (e: unknown): V => {
    if (e instanceof made.Thunk) {
      const { from, v } = e as { from?: V; v?: unknown };
      // To a host, what was handed over without fields goes back worked out, as all else does.
      if (from !== undefined && (structure !== undefined || made.fields)) return from;
      if (structure !== undefined && v === undefined) throw PUT_OFF;
    }
    return given(to, made.F(e), "any", made) as unknown as V;
  };
  const built = (entries: Struct["entries"]): Struct => (structure ?? ((all) => new Struct(all)))(entries);
  if (made.fields && x instanceof made.Carrying) {
    const content = settled(given(to, x.value, "any", made) as unknown as V);
    // Bits were made here. A structure may be one that was handed over, which does not carry what this does.
    const v = content instanceof Bits ? content : content instanceof Struct ? built(content.entries) : refuse();
    const fields: [Sym, V][] = [];
    for (let c: Carried | undefined = x; c !== undefined; c = c.rest) fields.unshift([c.name, entry(c.held)]);
    v.fields = new Map(fields);
    return v as unknown as Value;
  }
  if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
  if (typeof x === "string") return k.bits(Uint8Array.from(x, (c) => c.charCodeAt(0)));
  if (x instanceof Sym) return new Quoted(x) as unknown as Value;
  if (x instanceof made.Structure) {
    const at: readonly (readonly [Sym | null, unknown])[] = x instanceof made.List ? x.items.slice(0, x.length).map((e) => [null, e] as const) : (x.keys as Sym[]).map((key, i) => [key, x[(x.names as string[])[i]]] as const);
    const s = built(at.map(([key, e]) => [key, entry(e)]));
    if (structure !== undefined && !made.fields) keep(s, x, at.map(([, e]) => e), made);
    return s as unknown as Value;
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

/** The functions compiled: for values that carry no fields, or for any. A string is why they are not. `in`: for a way of holding an integer. */
interface Version { readonly funcs: readonly Func[]; readonly in: (mode: Mode) => Made }
/** Each version, compiled when first asked for. `last`: how many parameters at the end are what an instance has of its own. */
const versionsOf = (w: World, fn: Fn, handed: boolean, last = 0): ((fields: boolean) => Version | string) => {
  const all = new Map<boolean, Version | string>();
  const compiled = (fields: boolean): Version | string => {
    try {
      const funcs = lower(w.k, fn, fields, handed, w.lent !== undefined);
      const made: Partial<Record<Mode, Made>> = { numbers: make(w, funcs, "numbers", last) };
      return { funcs, in: (mode) => (made[mode] ??= make(w, funcs, mode, last)) };
    } catch (e) {
      if (e instanceof Unsupported) return e.message;
      // The compiler goes through a function on the host's stack, which it may not fit.
      if (e instanceof RangeError) return "it is nested too deep";
      throw e;
    }
  };
  return (fields) => {
    let v = all.get(fields);
    if (v === undefined) all.set(fields, (v = compiled(fields)));
    // A function that handles fields itself was compiled for them the first time.
    if (!fields && typeof v !== "string" && v.funcs[0].fields) all.set(true, v);
    return v;
  };
};
const MAY_REST = "it may rest on an assumption, a sample or a limit";
/** Why a call was left to the machine that may well be answered with less room taken: its own calls, later. */
export const TOO_DEEP = "the host's stack ran out";
type Outcome<T> = { readonly value: T; readonly by: Mode } | { readonly needs: Lazy } | { readonly why: string } | { readonly spent: true; readonly by: Mode };
/**
 * Runs a version in each way of holding an integer it takes, and the one for fields where a value carries some.
 * Each run may take this many steps. Those of a run that answers nothing are only told to the machine.
 */
function answered<T>(w: World, versions: (fields: boolean) => Version | string, steps: number, run: (made: Made, funcs: readonly Func[]) => T): Outcome<T> {
  let version = versions(false);
  for (let mode: Mode = "numbers"; ; ) {
    if (typeof version === "string") return { why: version };
    try {
      const made = version.in(mode);
      // What an earlier run came to that was not answered is nothing's.
      w.tally.clear();
      made.reads.clear();
      w.fuel.start(steps);
      const value = run(made, version.funcs);
      if (w.lent !== undefined && !told(w, w.lent, made)) {
        w.lent.wasted(w.fuel.used);
        return { why: MAY_REST };
      }
      return { value, by: mode };
    } catch (e) {
      if (e === SPENT) return { spent: true, by: mode };
      w.lent?.wasted(w.fuel.used);
      if (e === INEXACT) mode = "bigint";
      else if (e === CARRIES) version = versions(true);
      else if (e === REFUSE) return { why: "it refuses, or was given what compiled code does not take" };
      else if (e === WEAKER) return { why: MAY_REST };
      else if (e === PUT_OFF) return { why: "its answer has an entry put off" };
      else if (e instanceof NotWorkedOut) return { needs: e.value };
      else if (e instanceof NotHanded) return { why: HANDED + e.why };
      // The host's stack ran out: the machine keeps a stack of its own.
      else if (e instanceof RangeError) return { why: TOO_DEEP };
      else throw e;
    }
  }
}

/**
 * A claim that rests on an assumption or a sample is weaker than decided, and what rests on a limit is not kept.
 * What is told here is what an answer may rest on, which would weaken claims that do not: only the machine can say which do.
 */
const weakens = (r: Rest): boolean => r.kind === "assumption" || r.kind === "limit" || (r.kind === "kernel" && r.sampled !== undefined);
/** What a call may rest on; undefined where it must be the machine's. */
function restsOf(made: Made): readonly Rest[] | undefined {
  const rests = new Set<Rest>();
  const met = new Set<Reads>([made.always, made.reads]);
  for (const { now, kept } of met) {
    for (const x of kept) met.add(x);
    for (const r of now.rests) rests.add(r);
    for (const f of now.functions) {
      if (f.made !== undefined) met.add(f.made.always);
      if (f.reads !== undefined) met.add(f.reads);
    }
  }
  const all = [...rests];
  return all.some(weakens) ? undefined : all;
}
/** That of calls that read nothing that rests on anything, for as long as the constants have read no more. */
const usual = new WeakMap<Made, { readonly size: number; readonly rests: readonly Rest[] | undefined }>();
/** Tells the machine the claims a call decided, and what its answer and they may rest on; or false where it must decide them. */
function told(w: World, lent: Lent, made: Made): boolean {
  const { reads, always } = made;
  const plain = reads.empty && always.functions.size === 0 && always.kept.size === 0;
  let known = plain ? usual.get(made) : undefined;
  if (known === undefined || known.size !== always.rests.size) {
    known = { size: always.rests.size, rests: restsOf(made) };
    if (plain) usual.set(made, known);
  }
  if (known.rests === undefined) return false;
  lent.answered(w.tally.size === 0 ? [] : [...w.tally].map(([n, times]) => [w.claims.all[n] as Expr, times] as const), known.rests, w.fuel.used - 1);
  return true;
}

/** Code compiled for this kernel from now on is called by its machine. */
export const lend = (k: Kernel, lent: Lent): void => {
  worldOf(k).lent = lent;
};
/**
 * A function as the machine calls it, with arguments that may not be worked out: it gives the answer, or an
 * argument, or a part of one, that it needs, or why the machine must evaluate the call, or that its steps ran out. A string is why it is
 * not compiled. `alone`: it is compiled by itself, and not as an instance of the function as written. Undefined where it is none.
 */
export function entry(k: Kernel, fn: Fn, lent: Lent, alone: boolean): ((args: readonly V[], steps: number) => Outcome<V>) | string | undefined {
  const w = worldOf(k);
  const shared = alone ? undefined : instanceOf(w, fn, lent);
  if (!alone && shared === undefined) return undefined;
  const versions = shared?.versions ?? versionsOf(w, fn, true);
  const first = versions(false);
  if (typeof first === "string") return first;
  const to: Asked = { k, structure: lent.structure };
  const codeIn = (m: Made): CodeValue["code"] => (shared === undefined ? m.value : m.closed(...shared.own.map((v) => waiting(v, m, m.reads)))).code;
  // The machine has counted the call itself, so entering the function is free.
  return (args, steps) => answered(w, versions, steps + 1, (m) => given(to, codeIn(m)(...args.map((a) => waiting(a, m, m.reads))), "any", m) as unknown as V);
}

export function compile(k: Kernel, f: Value): Compiled | NotCompiled {
  let root = f as unknown as V;
  while (root instanceof Lazy && root.done) root = root.value;
  if (!(root instanceof Fn)) return { ok: false, reason: "it is not a composed function" };
  const fn = root;
  const w = worldOf(k);
  const versions = versionsOf(w, fn, false);
  const first = versions(false);
  if (typeof first === "string") return { ok: false, reason: first };
  const { params, result } = first.funcs[0];

  const call = (args: readonly Value[], limits?: Limits): Answer => {
    const r: Outcome<Value> = args.length !== params.length ? { why: "the number of arguments" }
      : answered(w, versions, limits?.steps ?? Infinity, (m, funcs) => given({ k }, m.run(...args.map((a, i) => taken(a as unknown as V, funcs[0].params[i], m, m.reads))), funcs[0].result, m));
    if ("value" in r) return { value: r.value, refuted: false, ended: "complete", by: r.by };
    if ("spent" in r) return { value: k.expression(f, [...args]), refuted: false, ended: "limit", by: r.by };
    const on = k.evaluate(k.expression(f, [...args]), limits);
    return { value: k.current(on.value), refuted: on.refuted, ended: on.ended, by: "machine", why: "why" in r ? r.why : "it was given what is not worked out" };
  };
  return { ok: true, params, result, source: (mode) => emitJs(first.funcs, mode).text, call };
}
