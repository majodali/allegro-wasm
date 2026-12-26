// From a function of the kernel to the form it is compiled from (ir.ts). What is outside the
// scope is refused with the reason, and the function stays on the machine.
//
// The scope now: pure functions over integers, floats, truths, texts, symbols, structures and
// functions, and the metadata fields these carry. What a function reads of those around it is handed to it as more parameters. It reads the kernel's own classes, as the survey does.

import type { Kernel, Rest, Value } from "../next/kernel/interface.js";
import { Bits, CellV, Decided, Expr, Fn, KernelPrim, Lazy, NameRef, Param, Prim, Quoted, Refuted, RULES, Struct, Sym, Writer, type V } from "../next/kernel/values.js";
import { shipped } from "../next/prims/index.js";
import { infer } from "./infer.js";
import { Binding, Func, partsOf, PRIMITIVES, Unsupported, type Node } from "./ir.js";

/** A primitive is known by the hash of its content: one that only has the name of a shipped one is not it. */
const NAMES = new Map(shipped.map((p) => [p.hash, p.name] as const));
/** A function larger than this is not compiled. */
const LARGEST = 20_000;
/** Nor one that stands for more parts than this, written out or as values it holds. */
const MOST_PARTS = 200_000;

/** Bytes as a text of characters from 0 to 255. */
export const bytesText = (bytes: Uint8Array): string => {
  let t = "";
  for (let i = 0; i < bytes.length; i += 4096) t += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return t;
};

const calling = new WeakMap<object, Fn>();
/** A primitive as a value is compiled as the function that calls it with what it is given: one for each primitive. */
export const callingOf = (p: Prim | KernelPrim): Fn => {
  let fn = calling.get(p);
  if (fn === undefined) {
    const params = Array.from({ length: p instanceof Prim ? p.declaration.arity : p.arity }, (_, i) => new Param(`a${i}`));
    calling.set(p, (fn = new Fn(params, new Expr(p, params))));
  }
  return fn;
};

/** The place of a function that is the same wherever it stands. */
const ANYWHERE = {};

type Scope = NameRef["scope"];
type Named = Binding | { readonly fn: Fn; readonly env: Env | undefined } | { readonly tied: V; readonly env: Env; /** What the kernel evaluates to it. */ readonly source: V };
/** What is in scope: the names of a block written in a function, a function's parameters, or a scope of the program around them. */
type Env =
  | { readonly names: Map<Sym, Named>; readonly outer: Env | undefined }
  | { readonly params: readonly Param[]; readonly func: Func; readonly outer: Env | undefined }
  /** `outer` is where a value put off stands: what its own scope does not hold is read there. */
  | { readonly scope: Scope; readonly outer?: Env };
/** What tells one place to look names up from another. */
const placeOf = (env: Env | undefined): object | undefined => (env !== undefined && "scope" in env && env.outer === undefined ? env.scope : env);

/** What rests on a primitive: one record for each. */
const PRIMITIVE_RESTS = new Map<string, Rest>(shipped.map((p) => [p.hash, { kind: "primitive", hash: p.hash, name: p.name }] as const));

/**
 * What stands for a value, seen through. A value put off is left as it is where it must be read in its own scope.
 * `rests` is told what the values passed through rested on.
 */
const seenThrough = (v: V, rests?: (r: Rest) => void): V => {
  for (;;) {
    if (v instanceof Lazy) {
      const x = v.value;
      if (!v.done && (x instanceof Expr || x instanceof Struct || x instanceof Fn || x instanceof Param || x instanceof Sym)) return v;
      if (rests !== undefined) v.rests.forEach(rests);
      v = x;
    } else if (v instanceof CellV && v.filled) {
      if (v.source !== undefined) rests?.(v.source);
      v = v.value as V;
    }
    else if (v instanceof Decided) throw new Unsupported("a value carries the outcome of a claim");
    else return v;
  }
};

const NOTHING: ReadonlySet<Param | Sym> = new Set();
/**
 * The parameters and names a part leaves open: those it reads that neither a function or a block in it nor the scope of a
 * value put off in it has. A part with none is the same wherever it stands. Worked out once for each part, for
 * as long as nothing is evaluated.
 *
 * A value may hold itself, as a type holds methods that name it. So what is open in the parts found is
 * worked out from "nothing" up, until nothing changes.
 */
function openIn(): (v: V) => ReadonlySet<Param | Sym> {
  const all = new Map<V, ReadonlySet<Param | Sym>>();
  /** As `seenThrough`, but a claim's outcome is let pass: it is refused only where it is compiled. */
  const through = (v: V): V => {
    while ((v instanceof Lazy && (v.done || !(v.value instanceof Expr || v.value instanceof Struct || v.value instanceof Fn || v.value instanceof Param || v.value instanceof Sym))) || (v instanceof CellV && v.filled)) v = v.value as V;
    return v;
  };
  /** What a part is made of, and what of that it closes. */
  const madeOf = (v: V): { readonly parts: readonly V[]; readonly closes?: (x: Param | Sym) => boolean } => {
    const held = v instanceof Bits || v instanceof Struct || v instanceof Fn ? [...(v.fields?.values() ?? [])] : [];
    // What a function carries is written outside it. That its parameters are taken for closed there costs nothing: none is read there.
    if (v instanceof Fn) return { parts: [v.body, ...held], closes: (x) => x instanceof Param && v.params.includes(x) };
    if (v instanceof Lazy) return { parts: [v.value], closes: (x) => (x instanceof Param ? given(v.scope, x) : tied(v.scope, x)) };
    if (v instanceof Struct) return { parts: [...v.entries.flatMap(([key, e]) => (key === null || through(key) instanceof Sym ? [e] : [key, e])), ...held] };
    if (!(v instanceof Expr)) return { parts: held };
    const head = through(v.fn);
    const names = head instanceof KernelPrim && head.name === "block" && v.args.length > 0 ? through(v.args[0]) : undefined;
    const bound = new Set(names instanceof Struct ? names.entries.map(([key]) => (key === null ? undefined : through(key))) : []);
    return { parts: [v.fn, ...v.args], closes: bound.size === 0 ? undefined : (x) => bound.has(x) };
  };
  const given = (s: Scope, p: Param): boolean => {
    const x = s.params?.get(p);
    return x !== undefined && x !== p;
  };
  const tied = (from: Scope, name: Sym): boolean => {
    for (let s: Scope | undefined = from; s !== undefined; s = s.parent) if (s.bindings.has(name)) return true;
    return false;
  };
  return (root0) => {
    const root = through(root0);
    const known = all.get(root);
    if (known !== undefined) return known;
    // The parts of a part come before it, but where it holds itself.
    const order: { readonly v: V; readonly parts: readonly V[]; readonly closes?: (x: Param | Sym) => boolean }[] = [];
    const toRead: { readonly v?: V; readonly over?: (typeof order)[number] }[] = [{ v: root }];
    for (let next = toRead.pop(); next !== undefined; next = toRead.pop()) {
      if (next.over !== undefined) order.push(next.over);
      const { v } = next;
      if (v === undefined) continue;
      if (all.has(v)) continue;
      if (all.size > MOST_PARTS) throw new Unsupported("it is too large");
      all.set(v, v instanceof Param || v instanceof Sym ? new Set([v]) : NOTHING);
      if (v instanceof Param || v instanceof Sym) continue;
      const { parts, closes } = madeOf(v);
      if (parts.length === 0) continue;
      const own = parts.map(through);
      toRead.push({ over: { v, parts: own, closes } }, ...own.map((v) => ({ v })));
    }
    for (let changed = true; changed; ) {
      changed = false;
      for (const { v, parts, closes } of order) {
        const before = all.get(v) as ReadonlySet<Param | Sym>;
        let now: Set<Param | Sym> | undefined;
        for (const part of parts) for (const x of all.get(part) as ReadonlySet<Param | Sym>) if (!before.has(x) && !now?.has(x) && closes?.(x) !== true) (now ??= new Set(before)).add(x);
        if (now !== undefined) {
          all.set(v, now);
          changed = true;
        }
      }
    }
    return all.get(root) as ReadonlySet<Param | Sym>;
  };
}

/** What is worked out, through what stands for it; undefined where it is not. */
const workedOut = (v: V | undefined): V | undefined => {
  while (v !== undefined && ((v instanceof Lazy && v.done) || (v instanceof CellV && v.filled))) v = v.value;
  return v;
};
/** True where no primitive hands a field on: its rule gives nothing, whatever it is told. Compiled code knows no other rule. */
export const droppedByAll = (field: Sym): boolean => {
  const gives = workedOut(RULES.get(field)?.body);
  return gives instanceof Struct && gives.entries.length === 0 && gives.fields === undefined;
};

/** What evaluating something may come to: a claim, or a call of a function worked out at a run. `holds`: a claim is met in it, evaluated or not. */
interface Comes { claims: boolean; applies: boolean; holds: boolean }
/**
 * Tells where evaluating a node may decide a claim. A function only held decides none, but where something met on the
 * way calls a function worked out at a run, that may be any that is met. What functions and bindings come to is
 * worked out once for all that is asked, from "nothing" up, until nothing changes.
 */
function deciding(): (root: Node) => boolean {
  interface Body extends Comes { /** What is evaluated with it, and what it only holds. */ readonly evaluates: Set<Body>; readonly has: Set<Body> }
  const all = new Map<Func | Binding, Body>();
  const read = (root: Node, toRead: (Func | Binding)[]): Body => {
    const it: Body = { claims: false, applies: false, holds: false, evaluates: new Set(), has: new Set() };
    const nodes: (Node | undefined)[] = [root];
    const met = (of: Func | Binding): Body => {
      let b = all.get(of);
      if (b === undefined) {
        all.set(of, (b = { claims: false, applies: false, holds: false, evaluates: new Set(), has: new Set() }));
        toRead.push(of);
      }
      return b;
    };
    while (nodes.length > 0) {
      const n = nodes.pop();
      if (n === undefined) continue;
      if (n.op === "claim") it.claims = it.holds = true;
      if (n.op === "apply" || n.op === "spread") it.applies = true;
      if (n.op === "call") it.evaluates.add(met(n.callee));
      if (n.op === "constant") it.evaluates.add(met(n.func));
      if (n.op === "bound") it.evaluates.add(met(n.binding));
      if (n.op === "function") it.has.add(met(n.func));
      nodes.push(...partsOf(n));
    }
    return it;
  };
  const settle = (bodies: readonly Body[]): void => {
    for (let changed = true; changed; ) {
      changed = false;
      for (const b of bodies) {
        const [claims, applies, holds] = [b.claims, b.applies, b.holds];
        for (const x of b.evaluates) {
          b.claims ||= x.claims;
          b.applies ||= x.applies;
          b.holds ||= x.holds;
        }
        for (const x of b.has) b.holds ||= x.holds;
        changed ||= b.claims !== claims || b.applies !== applies || b.holds !== holds;
      }
    }
  };
  return (root) => {
    const toRead: (Func | Binding)[] = [];
    const it = read(root, toRead);
    const made: Body[] = [];
    for (let of = toRead.pop(); of !== undefined; of = toRead.pop()) {
      const b = all.get(of) as Body;
      const value = of instanceof Func ? of.body : of.value;
      if (value !== undefined) Object.assign(b, read(value, toRead));
      made.push(b);
    }
    // Those met last are mostly what the others call.
    settle([...made.reverse(), it]);
    return it.claims || (it.applies && it.holds);
  };
}
/**
 * A constant is evaluated once for all calls, and the claims it decides are no one call's. One the machine
 * evaluates too is left to it. One written in a function is evaluated where it stands, at each call.
 */
function settleClaims(funcs: readonly Func[], inlined: readonly Node[]): void {
  const decides = deciding();
  for (const f of funcs) {
    if (!f.constant) continue;
    if (!decides(f.body)) f.asked = undefined;
    else if (f.asked === undefined) {
      f.each = true;
      f.source = undefined;
    }
  }
  if (inlined.some(decides)) throw new Unsupported("a value put off decides a claim, and reads what is around it");
}

/**
 * The functions compiled together: the first is the one asked for. `fields`: they may be given values that carry
 * some. `handed`: the first is called as a function handed over, by code that hands what it may not need unevaluated.
 * `counting`: the machine calls it, and counts the claims it decides.
 */
export function lower(k: Kernel, root: Fn, fields = false, handed = false, counting = false): readonly Func[] {
  const funcs: Func[] = [];
  const rests = new Set<object>();
  const value = (v: V): V => seenThrough(v, (r) => void rests.add(r));
  /** One function of the kernel may stand in two places, and read other things in each. */
  const made = new Map<Fn, Map<object | undefined, Func>>();
  const open = openIn();
  /** Where a function is called or made a value: what it reads of those around it is handed over there. */
  const sites: { readonly args: Node[]; /** How many were written. */ readonly written: number; readonly callee: Func; readonly from: Func }[] = [];
  const written = new Map<Node, { readonly fn: Fn; readonly env: Env | undefined }>();
  const pending: (() => void)[] = [];
  let [bindings, nodes, depth] = [0, 0, 0];

  const funcOf = (fn: Fn, env: Env | undefined, name: string): Func => {
    let at = made.get(fn);
    if (at === undefined) made.set(fn, (at = new Map()));
    let f = at.get(ANYWHERE) ?? at.get(placeOf(env));
    if (f !== undefined) return f;
    if (k.moduleOf(fn as unknown as Value) !== undefined) throw new Unsupported("it calls a module");
    f = new Func(funcs.length, name, fn.params.length, false);
    at.set(open(fn).size === 0 ? ANYWHERE : placeOf(env), f);
    funcs.push(f);
    const it = f;
    pending.push(() => {
      it.body = node(fn.body, { params: fn.params, func: it, outer: env }, it);
    });
    return f;
  };
  /** A value of the program around the function, or a structure that reads nothing: one for all that use it. */
  const [names, structures, carriers, putOff] = [new Map<V, Node>(), new Map<V, Node>(), new Map<V, Node>(), new Map<V, Node>()];
  const primitives = new Map<V, Node>();
  /** Where a value put off is read: in its own scope, and then where it stands. One place for each, so that it is compiled once. */
  const scopes = new Map<Lazy, Map<object | undefined, Env>>();
  const scopeOf = (v: Lazy, around: Env | undefined): Env => {
    // One that leaves nothing open stands in its own scope alone, wherever it is read: that is one place, not many.
    const env = open(v).size === 0 ? undefined : around;
    let at = scopes.get(v);
    if (at === undefined) scopes.set(v, (at = new Map()));
    let own = at.get(placeOf(env));
    if (own === undefined) at.set(placeOf(env), (own = { scope: v.scope, outer: env }));
    return own;
  };
  /** What a parameter stands for: one of a function being compiled, or what a call made before was given. */
  const paramOf = (p: Param, env: Env | undefined): { readonly func: Func; readonly index: number } | { readonly given: V } | undefined => {
    for (let e = env; e !== undefined; e = e.outer) {
      const given = "scope" in e ? e.scope.params?.get(p) : undefined;
      if (given !== undefined && given !== p) return { given };
      const index = "params" in e ? e.params.indexOf(p) : -1;
      if (index >= 0 && "func" in e) return { func: e.func, index };
    }
    return undefined;
  };
  /** `asked`: what the machine evaluates to it once, for all that read it. Without that it is a value written in a function. */
  const constantOf = (constants: Map<V, Node>, v: V, name: string, body: (f: Func) => Node, source?: V, asked?: V): Node => {
    let n = constants.get(v);
    if (n === undefined) {
      const f = new Func(funcs.length, name, 0, true);
      f.source = source;
      if (counting) f.asked = asked;
      funcs.push(f);
      constants.set(v, (n = { op: "constant", func: f }));
      pending.push(() => { f.body = body(f); });
    }
    return n;
  };
  const closed = (n: Node): boolean => {
    const w = written.get(n);
    return n.op !== "param" && n.op !== "bound" && n.op !== "let" && (w === undefined || alone(w.fn, w.env)) && partsOf(n).every(closed);
  };
  const aloneAt = new Map<V, Map<object | undefined, boolean>>();
  /**
   * True where a function, or a value put off, surely reads nothing of the functions around it. Names of the
   * program it may read, and call. What calls itself is met again while it is looked into: that reads nothing more.
   */
  const alone = (it: Fn | Lazy, env: Env | undefined): boolean => {
    let known = aloneAt.get(it);
    if (known === undefined) aloneAt.set(it, (known = new Map()));
    const before = known.get(placeOf(env));
    if (before !== undefined) return before;
    const met = new Map<V, Set<object | undefined>>();
    const toRead: (readonly [V, Env | undefined])[] = [[it, env]];
    let is = true;
    for (let next = toRead.pop(); is && next !== undefined; next = toRead.pop()) {
      const [v, at] = next;
      let places = met.get(v);
      if (places === undefined) met.set(v, (places = new Set()));
      if (places.has(placeOf(at))) continue;
      places.add(placeOf(at));
      for (const x of open(v)) {
        if (x instanceof Param) {
          const p = paramOf(x, at);
          if (p === undefined || !("given" in p)) is = false;
          else toRead.push([p.given, undefined]);
        } else {
          // A name a block inside it binds is not found here, or stands for one around it: that errs on the safe side.
          const n = look(x, at);
          if (n === undefined || "tied" in n) continue;
          if ("fn" in n) toRead.push([n.fn, n.env]);
          else is = false;
        }
      }
    }
    known.set(placeOf(env), is);
    return is;
  };
  const use = (n: Node & { readonly args: readonly Node[] }, callee: Func, from: Func, fn: Fn, env: Env | undefined): Node => {
    sites.push({ args: n.args as Node[], written: n.args.length, callee, from });
    written.set(n, { fn, env });
    return n;
  };
  const asValue = (fn: Fn, env: Env | undefined, name: string, from: Func): Node => {
    const func = funcOf(fn, env, name);
    func.asValue = true;
    return carrying(fn, use({ op: "function", func, args: [] }, func, from, fn, env), env, from);
  };
  const writes = (field: Sym, x: Node, held: Node): Node => {
    if (!droppedByAll(field)) throw new Unsupported("a field has a rule that may hand it on");
    fields = true;
    return { op: "write", field, args: [x, held] };
  };
  /** What a value of the program carries, written on it. */
  const carrying = (v: Bits | Struct | Fn, content: Node, env: Env | undefined, f: Func): Node =>
    [...(v.fields ?? [])].reduce<Node>((x, [field, held]) => writes(field, x, node(held, env, f)), content);
  /** What the kernel evaluates to a value that stands in a scope of the program; undefined where it stands in a function. */
  const sourceOf = (v: V, env: Env | undefined): V | undefined => {
    if (env === undefined) return v;
    return "scope" in env && env.outer === undefined ? new Lazy(v, env.scope) : undefined;
  };

  const look = (s: Sym, env: Env | undefined): Named | undefined => {
    for (let e = env; e !== undefined; e = e.outer) {
      const n = "scope" in e ? tiedTo(e.scope, s) : "names" in e ? e.names.get(s) : undefined;
      if (n !== undefined) return n;
    }
    return undefined;
  };
  const named = (s: Sym, env: Env | undefined): Named => {
    const n = look(s, env);
    if (n === undefined) throw new Unsupported(`the name ${s.fqn} is bound nowhere in it`);
    return n;
  };
  /** What a name of the program is bound to. The names in that are looked up from where it is bound. */
  const tiedTo = (from: Scope, name: Sym): Named | undefined => {
    for (let s: Scope | undefined = from; s !== undefined; s = s.parent) {
      const b = s.bindings.get(name);
      if (b === undefined) continue;
      const [to, env] = [value(b.value), { scope: s }];
      return to instanceof Fn ? { fn: to, env } : { tied: to, env, source: new NameRef(s, name) };
    }
    return undefined;
  };
  const tied = (from: Scope, name: Sym): Named => {
    const n = tiedTo(from, name);
    if (n === undefined) throw new Unsupported(`the name ${name.fqn} is bound nowhere`);
    return n;
  };
  /** The function a callee surely is, and where it is written; undefined where that is worked out at a run. */
  const calleeOf = (v: V, env: Env | undefined): { readonly fn: Fn; readonly env: Env | undefined; readonly name: string } | undefined => {
    const f = value(v);
    if (f instanceof Fn) return { fn: f, env, name: "unnamed" };
    if (f instanceof Lazy) return f.value instanceof Fn ? { fn: f.value, env: scopeOf(f, env), name: "unnamed" } : undefined;
    if (f instanceof Param) {
      const p = paramOf(f, env);
      return p !== undefined && "given" in p ? calleeOf(p.given, undefined) : undefined;
    }
    if (f instanceof NameRef || f instanceof Sym) {
      const n = f instanceof Sym ? named(f, env) : tied(f.scope, f.sym);
      if ("fn" in n) return { ...n, name: f instanceof Sym ? f.fqn : f.sym.fqn };
    }
    return undefined;
  };

  /** A primitive by whatever name it is called, where what is called surely is one. */
  const primitiveOf = (v: V, env: Env | undefined): V => {
    if (v instanceof Param) {
      const p = paramOf(v, env);
      return p !== undefined && "given" in p ? primitiveOf(value(p.given), undefined) : v;
    }
    if (!(v instanceof Sym || v instanceof NameRef)) return v;
    const n = v instanceof Sym ? look(v, env) : tiedTo(v.scope, v.sym);
    return n !== undefined && "tied" in n && (n.tied instanceof Prim || n.tied instanceof KernelPrim) ? n.tied : v;
  };

  /** Values put off that read what is around them, and so are evaluated where they are read. */
  const inlined: Node[] = [];
  const readHere = (n: Node): Node => {
    inlined.push(n);
    return n;
  };
  const node = (v0: V, env: Env | undefined, f: Func): Node => {
    if (++nodes > LARGEST) throw new Unsupported("it is too large");
    if (++depth > 1_000) throw new Unsupported("it is nested too deep");
    try {
      return nodeOf(value(v0), env, f);
    } finally {
      depth--;
    }
  };
  const nodeOf = (v: V, env: Env | undefined, f: Func): Node => {
    if ((v instanceof Bits || v instanceof Struct) && v.fields !== undefined) {
      const x = carrying(v, contentOf(v, env, f), env, f);
      return closed(x) ? constantOf(carriers, v, "a value with fields", () => x, sourceOf(v, env)) : x;
    }
    return contentOf(v, env, f);
  };
  const contentOf = (v: V, env: Env | undefined, f: Func): Node => {
    if (v instanceof Bits) {
      if (v.bitLength === 1) return { op: "truth", value: (v.bytes[0] & 1) === 1 };
      if (v.bitLength === 64) return { op: "word", bits: new DataView(v.bytes.buffer, v.bytes.byteOffset, 8).getBigInt64(0) };
      if (!v.whole) throw new Unsupported("it holds bits that are no whole bytes");
      return { op: "text", bytes: bytesText(v.bytes) };
    }
    if (v instanceof Param) {
      const p = paramOf(v, env);
      if (p === undefined) throw new Unsupported("it reads a parameter of a function that is not in it");
      return "given" in p ? node(p.given, undefined, f) : f.reads({ owner: p.func, from: p.index });
    }
    if (v instanceof Lazy) {
      // What no run changes is evaluated once for all that read it.
      const own = scopeOf(v, env);
      const read = (f: Func): Node => node(v.value, own, f);
      return !(v.value instanceof Fn) && alone(v, env) ? constantOf(putOff, v, "a value put off", read, undefined, v) : readHere(read(f));
    }
    if (v instanceof Refuted) return { op: "refuse" };
    if (v instanceof NameRef || v instanceof Sym) {
      const [n, name] = v instanceof Sym ? [named(v, env), v.fqn] : [tied(v.scope, v.sym), v.sym.fqn];
      if ("fn" in n) return asValue(n.fn, n.env, name, f);
      if ("tied" in n) return constantOf(names, n.tied, name, (f) => node(n.tied, n.env, f), n.source, n.source);
      return f.reads({ owner: n.owner, from: worked(n) });
    }
    if (v instanceof Quoted) return { op: "symbol", symbol: v.inner };
    if (v instanceof Fn) return asValue(v, env, "unnamed", f);
    if (v instanceof Struct) {
      const keys = v.entries.map(([key]) => (key === null ? null : value(key)));
      const keyed = keys.length > 0 && keys[0] !== null;
      if (keys.some((key) => (key === null) === keyed)) throw new Unsupported("a structure has entries with a key and without");
      if (keyed && (new Set(keys).size !== keys.length || !keys.every((key) => key instanceof Sym))) throw new Unsupported("a structure's keys are not symbols, each once");
      const s: Node = { op: "structure", keys: keyed ? (keys as Sym[]) : undefined, args: v.entries.map(([, e]) => node(e, env, f)) };
      return closed(s) ? constantOf(structures, v, "a structure", () => s, v.fields === undefined ? sourceOf(v, env) : undefined) : s;
    }
    // Where it is answered it goes back as the primitive, its source.
    if (v instanceof Prim || v instanceof KernelPrim) return constantOf(primitives, v, "a primitive as a value", (f) => asValue(callingOf(v), undefined, "a primitive", f), v);
    if (!(v instanceof Expr)) throw new Unsupported("it handles a key or a cell as a value");

    const head = primitiveOf(value(v.fn), env);
    const part = (x: V): Node => node(x, env, f);
    if (head instanceof Prim) {
      const d = head.declaration;
      const name = d.purity === "pure" ? NAMES.get(d.hash) : undefined;
      if (d.purity !== "pure") throw new Unsupported(`it performs an effect: ${d.capability}.${d.part}`);
      rests.add(PRIMITIVE_RESTS.get(d.hash) ?? d);
      if (name === undefined || PRIMITIVES[name] === undefined) throw new Unsupported(`the primitive ${d.name} is not compiled`);
      return v.args.length === d.arity ? { op: "prim", name, args: v.args.map(part) } : { op: "refuse" };
    }
    if (head instanceof KernelPrim) {
      const op = head.name;
      if (v.args.length !== head.arity || op === "refuse") return { op: "refuse" };
      if (op === "if") return { op, args: [part(v.args[0]), part(v.args[1]), part(v.args[2])] };
      if (op === "put") return { op, args: [part(v.args[0]), part(v.args[1]), part(v.args[2])] };
      if (head instanceof Writer) return writes(head.field, part(v.args[0]), part(v.args[1]));
      if (op === "carried") {
        fields = true;
        return { op, args: [part(v.args[0]), part(v.args[1]), part(v.args[2])] };
      }
      if (op === "same" || op === "get" || op === "key") return { op, args: [part(v.args[0]), part(v.args[1])] };
      if (op === "count" || op === "kind" || op === "spelling") return { op, args: [part(v.args[0])] };
      if (op === "apply") {
        // With its list written out, it is the call that has the entries as its arguments.
        const list = value(v.args[1]);
        if (list instanceof Struct) return contentOf(new Expr(v.args[0], list.entries.filter(([key]) => key === null).map(([, e]) => e)), env, f);
        return { op: "spread", args: [part(v.args[0]), part(v.args[1])] };
      }
      if (op === "length" || op === "slice" || op === "join" || op === "symbol") return { op: "prim", name: op, args: v.args.map(part) };
      if (op === "also") {
        const first = value(v.args[0]);
        const claims = first instanceof Expr && value(first.fn) instanceof KernelPrim && (value(first.fn) as KernelPrim).name === "claim" && first.args.length === 1;
        return claims ? { op: "claim", ...(counting ? { site: first } : {}), args: [part(first.args[0]), part(v.args[1])] } : { op: "after", args: [part(first), part(v.args[1])] };
      }
      if (op === "claim") throw new Unsupported("it uses the outcome of a claim as a value");
      if (op === "block") {
        const given = value(v.args[0]);
        if (!(given instanceof Struct)) throw new Unsupported("a block's bindings are worked out at a run");
        const names = new Map<Sym, Named>();
        const inner: Env = { names, outer: env };
        for (const [key, e0] of given.entries) {
          const name = key === null ? undefined : value(key);
          if (!(name instanceof Sym) || names.has(name)) return { op: "refuse" };
          const e = value(e0);
          if (e instanceof Fn) names.set(name, { fn: e, env: inner });
          else {
            const b = new Binding(bindings++, name.fqn, f);
            names.set(name, b);
            unworked.set(b, () => node(e, inner, f));
          }
        }
        return { op: "let", body: node(v.args[1], inner, f) };
      }
      throw new Unsupported(`the kernel's ${op} is not compiled`);
    }
    const callee = calleeOf(head, env);
    if (callee === undefined) return { op: "apply", args: [part(head), ...v.args.map(part)] };
    if (callee.fn.params.length !== v.args.length) return { op: "refuse" };
    const to = funcOf(callee.fn, callee.env, callee.name);
    return use({ op: "call", callee: to, args: v.args.map(part) }, to, f, callee.fn, callee.env);
  };
  /** A binding is lowered when something reads it: one nothing reads stands in no function's way. */
  const unworked = new Map<Binding, () => Node>();
  const worked = (b: Binding): Binding => {
    const work = unworked.get(b);
    if (work !== undefined) {
      unworked.delete(b);
      b.value = work();
    } else if (b.value === undefined) throw new Unsupported("a binding reads itself");
    return b;
  };

  funcOf(root, undefined, "root").asValue ||= handed;
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) next();
  // What a function reads of those around it is handed over wherever it is used, and so read there too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const { args, written, callee, from } of sites) {
      for (let i = args.length - written; i < callee.captures.length; i++) {
        args.push(from.reads(callee.captures[i]));
        changed = true;
      }
    }
  }
  if (counting) settleClaims(funcs, inlined);
  for (const f of funcs) f.fields = fields;
  rests.forEach((r) => funcs[0].rests.add(r));
  infer(funcs);
  return funcs;
}
