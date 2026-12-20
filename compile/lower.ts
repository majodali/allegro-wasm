// From a function of the kernel to the form it is compiled from (ir.ts). What is outside the
// scope is refused with the reason, and the function stays on the machine.
//
// The scope now: pure functions over integers, floats, truths, texts, symbols, structures and
// functions that read nothing of the function around them. It reads the kernel's own classes, as the survey does.

import type { Kernel, Value } from "../next/kernel/interface.js";
import { Bits, CellV, Decided, Expr, Fn, KernelPrim, Lazy, NameRef, Param, Prim, Quoted, Refuted, Struct, Sym, type V } from "../next/kernel/values.js";
import { shipped } from "../next/prims/index.js";
import { infer } from "./infer.js";
import { Binding, Func, partsOf, PRIMITIVES, Unsupported, type Node } from "./ir.js";

/** A primitive is known by the hash of its content: one that only has the name of a shipped one is not it. */
const NAMES = new Map(shipped.map((p) => [p.hash, p.name] as const));
/** A function larger than this is not compiled. */
const LARGEST = 20_000;

/** Bytes as a text of characters from 0 to 255. */
export const bytesText = (bytes: Uint8Array): string => {
  let t = "";
  for (let i = 0; i < bytes.length; i += 4096) t += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return t;
};

type Scope = NameRef["scope"];
type Named = Binding | { readonly fn: Fn; readonly env: Env | undefined } | { readonly tied: V; readonly env: Env };
/** The names in scope: those of a block written in the function, or those of a scope of the program around it. */
type Env = { readonly names: Map<Sym, Named>; readonly outer: Env | undefined } | { readonly scope: Scope };

const value = (v: V): V => {
  for (;;) {
    if (v instanceof Lazy) v = v.value;
    else if (v instanceof CellV && v.filled) v = v.value as V;
    else if (v instanceof Decided) throw new Unsupported("a value carries the outcome of a claim");
    else return v;
  }
};

/** The functions compiled together: the first is the one asked for. */
export function lower(k: Kernel, root: Fn): readonly Func[] {
  const funcs: Func[] = [];
  const made = new Map<Fn, Func>();
  const pending: (() => void)[] = [];
  let [bindings, nodes, depth] = [0, 0, 0];

  const funcOf = (fn: Fn, env: Env | undefined, name: string): Func => {
    let f = made.get(fn);
    if (f !== undefined) return f;
    if (k.moduleOf(fn as unknown as Value) !== undefined) throw new Unsupported("it calls a module");
    f = new Func(funcs.length, name, fn.params.length, false);
    made.set(fn, f);
    funcs.push(f);
    const it = f;
    pending.push(() => {
      it.body = node(fn.body, env, it, fn);
    });
    return f;
  };
  /** A value of the program around the function, or a structure that reads nothing: one for all that use it. */
  const [names, structures] = [new Map<V, Node>(), new Map<V, Node>()];
  const constantOf = (constants: Map<V, Node>, v: V, name: string, body: (f: Func) => Node): Node => {
    let n = constants.get(v);
    if (n === undefined) {
      const f = new Func(funcs.length, name, 0, true);
      funcs.push(f);
      constants.set(v, (n = { op: "constant", func: f }));
      pending.push(() => { f.body = body(f); });
    }
    return n;
  };
  const closed = (n: Node): boolean => n.op !== "param" && n.op !== "bound" && n.op !== "let" && partsOf(n).every(closed);
  const asValue = (func: Func): Node => {
    func.asValue = true;
    return { op: "function", func };
  };

  const named = (s: Sym, env: Env | undefined): Named => {
    for (let e = env; e !== undefined; ) {
      if ("scope" in e) return tied(e.scope, s);
      const n = e.names.get(s);
      if (n !== undefined) return n;
      e = e.outer;
    }
    throw new Unsupported(`the name ${s.fqn} is bound nowhere in it`);
  };
  /** What a name of the program is bound to. The names in that are looked up from where it is bound. */
  const tied = (from: Scope, name: Sym): Named => {
    for (let s: Scope | undefined = from; s !== undefined; s = s.parent) {
      const b = s.bindings.get(name);
      if (b === undefined) continue;
      const [to, env] = [value(b.value), { scope: s }];
      return to instanceof Fn ? { fn: to, env } : { tied: to, env };
    }
    throw new Unsupported(`the name ${name.fqn} is bound nowhere`);
  };
  /** The function a callee surely is; undefined where that is worked out at a run. */
  const calleeOf = (v: V, env: Env | undefined): Func | undefined => {
    const f = value(v);
    if (f instanceof Fn) return funcOf(f, env, "unnamed");
    if (f instanceof NameRef || f instanceof Sym) {
      const n = f instanceof Sym ? named(f, env) : tied(f.scope, f.sym);
      if ("fn" in n) return funcOf(n.fn, n.env, f instanceof Sym ? f.fqn : f.sym.fqn);
    }
    return undefined;
  };

  /** `fn` is the function the text is in, undefined in a constant. */
  const node = (v0: V, env: Env | undefined, f: Func, fn: Fn | undefined): Node => {
    if (++nodes > LARGEST) throw new Unsupported("it is too large");
    if (++depth > 1_000) throw new Unsupported("it is nested too deep");
    try {
      return nodeOf(value(v0), env, f, fn);
    } finally {
      depth--;
    }
  };
  const nodeOf = (v: V, env: Env | undefined, f: Func, fn: Fn | undefined): Node => {
    if (v instanceof Bits) {
      if (v.fields !== undefined) throw new Unsupported("a value carries fields");
      if (v.bitLength === 1) return { op: "truth", value: (v.bytes[0] & 1) === 1 };
      if (v.bitLength === 64) return { op: "word", bits: new DataView(v.bytes.buffer, v.bytes.byteOffset, 8).getBigInt64(0) };
      if (!v.whole) throw new Unsupported("it holds bits that are no whole bytes");
      return { op: "text", bytes: bytesText(v.bytes) };
    }
    if (v instanceof Param) {
      const index = fn === undefined ? -1 : fn.params.indexOf(v);
      if (index < 0) throw new Unsupported("a function in it reads a parameter of the function around it");
      return { op: "param", index };
    }
    if (v instanceof Refuted) return { op: "refuse" };
    if (v instanceof NameRef || v instanceof Sym) {
      const [n, name] = v instanceof Sym ? [named(v, env), v.fqn] : [tied(v.scope, v.sym), v.sym.fqn];
      if ("fn" in n) return asValue(funcOf(n.fn, n.env, name));
      if ("tied" in n) return constantOf(names, n.tied, name, (f) => node(n.tied, n.env, f, undefined));
      if (n.owner !== f) throw new Unsupported("a function in it reads a name of the function around it");
      return { op: "bound", binding: worked(n) };
    }
    if (v instanceof Quoted) return { op: "symbol", symbol: v.inner };
    if (v instanceof Fn) return asValue(funcOf(v, env, "unnamed"));
    if (v instanceof Struct) {
      if (v.fields !== undefined) throw new Unsupported("a value carries fields");
      const keys = v.entries.map(([key]) => (key === null ? null : value(key)));
      const keyed = keys.length > 0 && keys[0] !== null;
      if (keys.some((key) => (key === null) === keyed)) throw new Unsupported("a structure has entries with a key and without");
      if (keyed && (new Set(keys).size !== keys.length || !keys.every((key) => key instanceof Sym))) throw new Unsupported("a structure's keys are not symbols, each once");
      const s: Node = { op: "structure", keys: keyed ? (keys as Sym[]) : undefined, args: v.entries.map(([, e]) => node(e, env, f, fn)) };
      return closed(s) ? constantOf(structures, v, "a structure", () => s) : s;
    }
    if (!(v instanceof Expr)) throw new Unsupported("it handles a primitive, a key or a cell as a value");

    const head = value(v.fn);
    const part = (x: V): Node => node(x, env, f, fn);
    if (head instanceof Prim) {
      const d = head.declaration;
      const name = d.purity === "pure" ? NAMES.get(d.hash) : undefined;
      if (d.purity !== "pure") throw new Unsupported(`it performs an effect: ${d.capability}.${d.part}`);
      if (name === undefined || PRIMITIVES[name] === undefined) throw new Unsupported(`the primitive ${d.name} is not compiled`);
      return v.args.length === d.arity ? { op: "prim", name, args: v.args.map(part) } : { op: "refuse" };
    }
    if (head instanceof KernelPrim) {
      const op = head.name;
      if (v.args.length !== head.arity || op === "refuse") return { op: "refuse" };
      if (op === "if") return { op, args: [part(v.args[0]), part(v.args[1]), part(v.args[2])] };
      if (op === "put") return { op, args: [part(v.args[0]), part(v.args[1]), part(v.args[2])] };
      if (op === "same" || op === "get" || op === "key") return { op, args: [part(v.args[0]), part(v.args[1])] };
      if (op === "count" || op === "kind" || op === "spelling") return { op, args: [part(v.args[0])] };
      if (op === "length" || op === "slice" || op === "join") return { op: "prim", name: op, args: v.args.map(part) };
      if (op === "also") {
        const first = value(v.args[0]);
        const claims = first instanceof Expr && value(first.fn) instanceof KernelPrim && (value(first.fn) as KernelPrim).name === "claim" && first.args.length === 1;
        return claims ? { op: "claim", args: [part(first.args[0]), part(v.args[1])] } : { op: "after", args: [part(first), part(v.args[1])] };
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
            unworked.set(b, () => node(e, inner, f, fn));
          }
        }
        return { op: "let", body: node(v.args[1], inner, f, fn) };
      }
      throw new Unsupported(`the kernel's ${op} is not compiled`);
    }
    const callee = calleeOf(head, env);
    if (callee === undefined) return { op: "apply", args: [part(head), ...v.args.map(part)] };
    return callee.arity === v.args.length ? { op: "call", callee, args: v.args.map(part) } : { op: "refuse" };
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

  funcOf(root, undefined, "root");
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) next();
  infer(funcs);
  return funcs;
}
