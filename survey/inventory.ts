// What a specialized function is made of, and what stands in the way of compiling it with
// its arguments evaluated eagerly. It reads the kernel's own classes: the interface does not
// tell a symbol that is data from a name.

import { Bits, CellV, Decided, Expr, Fn, Key, KernelPrim, Lazy, NameRef, Param, Prim, Quoted, Refuted, Struct, Sym, type V } from "../next/kernel/values.js";

/** Through what stands for a value, to the value. */
export const plain = (v: V): V => {
  for (;;) {
    if (v instanceof Lazy) v = v.value;
    else if (v instanceof Decided) v = v.inner;
    else if (v instanceof CellV && v.filled) v = v.value as V;
    else return v;
  }
};

/** What a name tied to a scope is bound to: part of the program around the function, and closed. */
export const tiedTo = (v: NameRef): V | undefined => {
  for (let s: NameRef["scope"] | undefined = v.scope; s !== undefined; s = s.parent) {
    const b = s.bindings.get(v.sym);
    if (b !== undefined) return plain(b.value);
  }
  return undefined;
};

/** The names in scope, innermost first. */
interface Env { readonly names: ReadonlyMap<Sym, V>; readonly outer: Env | undefined }
const lookup = (s: Sym, env: Env | undefined): { value: V; env: Env } | undefined => {
  for (let e = env; e !== undefined; e = e.outer) {
    const v = e.names.get(s);
    if (v !== undefined) return { value: v, env: e };
  }
  return undefined;
};
const blockOf = (e: Expr, env: Env | undefined): { env: Env; bindings: Struct; body: V } | undefined => {
  const f = plain(e.fn);
  if (!(f instanceof KernelPrim) || f.name !== "block") return undefined;
  const b = plain(e.args[0]);
  if (!(b instanceof Struct)) return undefined;
  return { env: { names: new Map(b.entries.map(([k, v]) => [plain(k as V) as Sym, plain(v)] as const)), outer: env }, bindings: b, body: e.args[1] };
};

/** The function a callee surely is, where the text says. */
const calleeOf = (fn: V, env: Env | undefined): Fn | undefined => {
  let v = plain(fn);
  let e = env;
  for (let i = 0; i < 100; i++) {
    if (v instanceof Fn) return v;
    if (v instanceof NameRef) {
      const to = tiedTo(v);
      if (to === undefined) return undefined;
      [v, e] = [to, undefined];
      continue;
    }
    if (!(v instanceof Sym)) return undefined;
    const found = lookup(v, e);
    if (found === undefined) return undefined;
    [v, e] = [plain(found.value), found.env];
  }
  return undefined;
};

/** Which arguments a kernel primitive needs whenever it is applied. */
const NEEDS: Readonly<Record<string, readonly number[]>> = {
  if: [0], block: [], carried: [0, 1], put: [0, 1], then: [0, 1], also: [1], get: [0, 1], key: [0, 1], count: [0], same: [0, 1],
  length: [0], slice: [0, 1, 2], join: [0, 1], claim: [0], kind: [0],
};

type Needed = ReadonlySet<object> | "all";
const union = (a: Needed, b: Needed): Needed => (a === "all" || b === "all" ? "all" : new Set([...a, ...b]));
const both = (a: Needed, b: Needed): Needed => (a === "all" ? b : b === "all" ? a : new Set([...a].filter((x) => b.has(x))));
const NONE: Needed = new Set();

/** The parameters each function surely needs: the greatest answer, found by going down from "all of them". */
export class Strictness {
  readonly of = new Map<Fn, Set<Param>>();
  private readonly envs = new Map<Fn, Env | undefined>();
  constructor(fns: ReadonlyMap<Fn, Env | undefined>) {
    for (const [f, e] of fns) {
      this.envs.set(f, e);
      this.of.set(f, new Set(f.params));
    }
    for (let changed = true; changed; ) {
      changed = false;
      this.memo = new Map();
      for (const [f, e] of this.envs) {
        const n = this.needs(f.body, e, new Set());
        const held = this.of.get(f) as Set<Param>;
        for (const p of [...held]) if (n !== "all" && !n.has(p)) {
          held.delete(p);
          changed = true;
        }
      }
    }
  }
  /** The answers of this round: what is left shares its parts, and walking each way to them does not end in reasonable time. */
  private memo = new Map<V, Needed>();
  /** What evaluating an expression surely needs: parameters, and the bindings of blocks by their values. */
  needs(v0: V, env: Env | undefined, open: Set<object>): Needed {
    const v = plain(v0);
    if (!(v instanceof Expr)) return this.worked(v, env, open);
    let n = this.memo.get(v);
    if (n === undefined) this.memo.set(v, (n = this.worked(v, env, open)));
    return n;
  }
  private worked(v: V, env: Env | undefined, open: Set<object>): Needed {
    if (v instanceof Param) return new Set([v]);
    if (v instanceof Refuted) return "all";
    if (v instanceof Sym) {
      const b = lookup(v, env);
      if (b === undefined) return NONE;
      const bound = plain(b.value);
      if (open.has(bound) || bound instanceof Fn) return new Set([bound]);
      open.add(bound);
      const n = this.needs(bound, b.env, open);
      open.delete(bound);
      return union(new Set([bound]), n);
    }
    if (!(v instanceof Expr)) return NONE;
    const f = plain(v.fn);
    const of = (is: readonly number[]): Needed => is.reduce<Needed>((a, i) => union(a, this.needs(v.args[i], env, open)), NONE);
    if (f instanceof Prim) return of(v.args.map((_, i) => i));
    if (f instanceof KernelPrim) {
      if (f.name === "refuse") return "all";
      const block = blockOf(v, env);
      if (block !== undefined) return this.needs(block.body, block.env, open);
      const always = of(NEEDS[f.name] ?? []);
      return f.name === "if" ? union(always, both(this.needs(v.args[1], env, open), this.needs(v.args[2], env, open))) : always;
    }
    const callee = calleeOf(f, env);
    const strict = callee === undefined ? undefined : this.of.get(callee);
    if (callee === undefined || strict === undefined) return this.needs(f, env, open);
    return of(callee.params.flatMap((p, i) => (strict.has(p) ? [i] : [])));
  }
}

/** True where evaluating this may call a composed function: it may then run long, or not end. */
const callsMemo = new WeakMap<object, boolean>();
const calls = (v0: V, env: Env | undefined, open = new Set<V>()): boolean => {
  const v = plain(v0);
  const told = callsMemo.get(v);
  if (told !== undefined) return told;
  const r = callsIn(v, env, open);
  if (v instanceof Expr || v instanceof Struct) callsMemo.set(v, r);
  return r;
};
const callsIn = (v: V, env: Env | undefined, open: Set<V>): boolean => {
  if (v instanceof Sym) {
    const b = lookup(v, env);
    if (b === undefined) return false;
    const bound = plain(b.value);
    if (bound instanceof Fn || open.has(bound)) return false;
    open.add(bound);
    const r = calls(bound, b.env, open);
    open.delete(bound);
    return r;
  }
  if (v instanceof Struct) return v.entries.some(([, e]) => calls(e, env, open));
  if (!(v instanceof Expr)) return false;
  const f = plain(v.fn);
  if (!(f instanceof Prim || f instanceof KernelPrim)) return true;
  const block = blockOf(v, env);
  if (block !== undefined) return calls(block.body, block.env, open) || block.bindings.entries.some(([, e]) => calls(e, block.env, open));
  return v.args.some((a) => calls(a, env, open));
};

export interface Inventory {
  readonly nodes: Record<string, number>;
  readonly primitives: Record<string, number>;
  readonly kernel: Record<string, number>;
  readonly calls: { known: number; self: number; unknown: string[] };
  readonly functions: { name: string; params: number; strict: number }[];
  /** Places the language puts off, sorted by whether evaluating them eagerly is safe, given that a refusal falls back to the machine. */
  readonly arguments: Lateness;
  readonly entries: Lateness;
  readonly bindings: Lateness;
  readonly blockers: string[];
}
export interface Lateness { simple: number; needed: number; unsafe: string[] }

export function inventory(root: Fn): Inventory {
  const bump = (r: Record<string, number>, k: string): void => void (r[k] = (r[k] ?? 0) + 1);
  const nodes: Record<string, number> = {}, primitives: Record<string, number> = {}, kernel: Record<string, number> = {};
  const inv: Inventory = { nodes, primitives, kernel, calls: { known: 0, self: 0, unknown: [] }, functions: [], arguments: { simple: 0, needed: 0, unsafe: [] }, entries: { simple: 0, needed: 0, unsafe: [] }, bindings: { simple: 0, needed: 0, unsafe: [] }, blockers: [] };
  // Every function, with the names in scope where it is written.
  const fns = new Map<Fn, Env | undefined>();
  const names = new Map<Fn, string>();
  const seen = new Set<V>();
  const collect = (v0: V, env: Env | undefined): void => {
    const v = plain(v0);
    if (typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (v instanceof Fn) {
      fns.set(v, env);
      collect(v.body, env);
    } else if (v instanceof NameRef) {
      const to = tiedTo(v);
      if (to instanceof Fn) names.set(to, v.sym.fqn);
      if (to !== undefined) collect(to, undefined);
    } else if (v instanceof Struct) for (const [, e] of v.entries) collect(e, env);
    else if (v instanceof Expr) {
      const block = blockOf(v, env);
      if (block !== undefined) {
        for (const [k, e] of block.bindings.entries) {
          const b = plain(e);
          if (b instanceof Fn) names.set(b, (plain(k as V) as Sym).fqn);
          collect(b, block.env);
        }
        return collect(block.body, block.env);
      }
      collect(v.fn, env);
      for (const a of v.args) collect(a, env);
    }
  };
  collect(root, undefined);
  names.set(root, "(made)");
  const strictness = new Strictness(fns);
  for (const [f] of fns) inv.functions.push({ name: names.get(f) ?? "(unnamed)", params: f.params.length, strict: (strictness.of.get(f) as Set<Param>).size });

  const sort = (l: Lateness, v: V, env: Env | undefined, needed: boolean): void => {
    if (!calls(v, env)) l.simple++;
    else if (needed) l.needed++;
    else l.unsafe.push(show(v, 0, 400).slice(0, 160));
  };
  const walked = new Set<V>();
  const walk = (v0: V, env: Env | undefined, within: Fn): void => {
    if (v0 instanceof Lazy) bump(nodes, v0.done ? "value worked out" : "value put off");
    if (v0 instanceof Decided) bump(nodes, "outcome mark");
    const v = plain(v0);
    if (v instanceof Param) return bump(nodes, "parameter");
    if (v instanceof Sym) return bump(nodes, lookup(v, env) === undefined ? "free name" : "name");
    if (walked.has(v)) return bump(nodes, "shared part");
    walked.add(v);
    if (v instanceof Bits) {
      bump(nodes, "bits");
      if (v.fields !== undefined) inv.blockers.push("a value carries fields");
    } else if (v instanceof Quoted) bump(nodes, "symbol as data");
    else if (v instanceof Fn) {
      bump(nodes, "function");
      walk(v.body, env, v);
    } else if (v instanceof Struct) {
      bump(nodes, "structure");
      for (const [, e] of v.entries) {
        sort(inv.entries, e, env, false);
        walk(e, env, within);
      }
    } else if (v instanceof Expr) {
      const f = plain(v.fn);
      const block = blockOf(v, env);
      if (block !== undefined) {
        bump(kernel, "block");
        const needed = strictness.needs(block.body, block.env, new Set());
        for (const [, e] of block.bindings.entries) {
          const b = plain(e);
          if (!(b instanceof Fn)) sort(inv.bindings, b, block.env, needed === "all" || needed.has(b));
          walk(e, block.env, within);
        }
        return walk(block.body, block.env, within);
      }
      if (f instanceof Prim) {
        bump(primitives, primName(f));
        if (f.declaration.purity === "effectful") inv.blockers.push(`an effect: ${primName(f)}`);
      } else if (f instanceof KernelPrim) bump(kernel, f.name);
      else {
        const callee = calleeOf(f, env);
        if (callee === undefined) inv.calls.unknown.push(show(v, 0, 400).slice(0, 160));
        else {
          inv.calls.known++;
          if (callee === within) inv.calls.self++;
        }
        const strict = callee === undefined ? undefined : strictness.of.get(callee);
        v.args.forEach((a, i) => sort(inv.arguments, a, env, callee !== undefined && strict?.has(callee.params[i]) === true));
        if (callee === undefined) walk(f, env, within);
      }
      for (const a of v.args) walk(a, env, within);
    } else if (v instanceof NameRef && tiedTo(v) !== undefined) {
      bump(nodes, "name of the program");
      walk(tiedTo(v) as V, undefined, within);
    } else {
      const kind = v instanceof Refuted ? "refutation" : v instanceof Key ? "key" : v instanceof CellV ? "cell" : v instanceof NameRef ? "name tied to a scope" : v instanceof Prim || v instanceof KernelPrim ? "primitive as a value" : "other";
      bump(nodes, kind);
      if (["refutation", "cell", "key", "name tied to a scope", "other"].includes(kind)) inv.blockers.push(kind);
    }
  };
  walk(root, undefined, root);
  return inv;
}

const primName = (p: Prim): string => (p.declaration.purity === "pure" ? p.declaration.name : `${p.declaration.capability}.${p.declaration.part}`);
const decoder = new TextDecoder();
const bitsText = (b: Bits): string => {
  if (b.bitLength === 1) return b.bytes[0] !== 0 ? "true" : "false";
  if (b.bitLength === 64) return String(new DataView(b.bytes.buffer, b.bytes.byteOffset, 8).getBigInt64(0));
  return b.bitLength % 8 === 0 ? JSON.stringify(decoder.decode(b.bytes)) : `bits(${b.bitLength})`;
};
/** The characters still to be written of the text being made. */
let room = 0;
/** A function as text, to be read by a person, cut at `limit` characters. A 64-bit value is shown as an integer. */
export function show(v: V, depth: number, limit = 200_000): string {
  room = limit;
  return shown(v, depth, new Set());
}
function shown(v0: V, depth: number, path: ReadonlySet<V>): string {
  if (room <= 0) return "…";
  room -= 8;
  const v = plain(v0);
  const pad = "  ".repeat(depth);
  if (v instanceof Bits) return bitsText(v);
  if (v instanceof Param) return `${v.name}_${v.serial}`;
  if (v instanceof Sym) return v.fqn;
  if (v instanceof Quoted) return `\`${shown(v.inner, depth, path)}`;
  if (v instanceof Prim) return primName(v);
  if (v instanceof KernelPrim) return v.name;
  if (v instanceof Refuted) return `<refuted: ${v.reason}>`;
  if (v instanceof NameRef) return `@${v.sym.fqn}`;
  if (!(v instanceof Fn || v instanceof Struct || v instanceof Expr)) return `<${v.constructor.name}>`;
  if (path.has(v)) return "<itself>";
  const inner = new Set([...path, v]);
  const s = (x: V, d = depth): string => shown(x, d, inner);
  if (v instanceof Fn) return `(${v.params.map((p) => s(p)).join(", ")}) => ${s(v.body, depth)}`;
  if (v instanceof Struct) return `{${v.entries.map(([k, e]) => (k === null ? s(e) : `${s(k)}: ${s(e)}`)).join(", ")}}`;
  const f = plain(v.fn);
  if (f instanceof KernelPrim && f.name === "block") {
    const b = plain(v.args[0]);
    if (b instanceof Struct) return `block\n${b.entries.map(([k, e]) => `${pad}  ${s(k as V)} = ${s(e, depth + 1)}`).join("\n")}\n${pad}  in ${s(v.args[1], depth + 1)}`;
  }
  if (f instanceof KernelPrim && f.name === "if") return `if ${s(v.args[0])}\n${pad}  then ${s(v.args[1], depth + 1)}\n${pad}  else ${s(v.args[2], depth + 1)}`;
  return `${s(v.fn)}(${v.args.map((a) => s(a)).join(", ")})`;
}
