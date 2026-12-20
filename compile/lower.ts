// From a function of the kernel to the form it is compiled from (ir.ts). What is outside the
// scope is refused with the reason, and the function stays on the machine.
//
// The scope now: pure functions over integers, floats and truths, which call functions the
// text names. It reads the kernel's own classes, as the survey does.

import type { Kernel, Value } from "../next/kernel/interface.js";
import { Bits, CellV, Decided, Expr, Fn, KernelPrim, Lazy, NameRef, Param, Prim, Quoted, Refuted, Struct, Sym, type V } from "../next/kernel/values.js";
import { shipped } from "../next/prims/index.js";
import { Binding, calls, findStrict, Func, Rep, Unsupported, type Kind, type Node } from "./ir.js";

/** The primitives compiled: what each takes and gives. */
const PRIMITIVES: Readonly<Record<string, readonly [takes: readonly Kind[], gives: Kind]>> = {
  ...Object.fromEntries(["add", "sub", "mul", "div", "mod"].map((o) => [`int.${o}`, [["int", "int"], "int"]])),
  ...Object.fromEntries(["lt", "gt", "le", "ge"].map((o) => [`int.${o}`, [["int", "int"], "bool"]])),
  ...Object.fromEntries(["add", "sub", "mul", "div"].map((o) => [`float.${o}`, [["float", "float"], "float"]])),
  ...Object.fromEntries(["lt", "gt", "le", "ge", "eq"].map((o) => [`float.${o}`, [["float", "float"], "bool"]])),
  "int.neg": [["int"], "int"],
  "float.neg": [["float"], "float"],
  "int.float": [["int"], "float"],
  "float.int": [["float"], "int"],
};
/** A primitive is known by the hash of its content: one that only has the name of a shipped one is not it. */
const NAMES = new Map(shipped.map((p) => [p.hash, p.name] as const));
/** A function larger than this is not compiled. */
const LARGEST = 20_000;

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
    f = new Func(funcs.length, name, fn.params.length);
    made.set(fn, f);
    funcs.push(f);
    const it = f;
    pending.push(() => {
      it.body = node(fn.body, env, it, fn);
      it.result.join(it.body.rep);
    });
    return f;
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
  const calleeOf = (v: V, env: Env | undefined): Func => {
    const f = value(v);
    if (f instanceof Fn) return funcOf(f, env, "unnamed");
    if (f instanceof NameRef || f instanceof Sym) {
      const n = f instanceof Sym ? named(f, env) : tied(f.scope, f.sym);
      if ("fn" in n) return funcOf(n.fn, n.env, f instanceof Sym ? f.fqn : f.sym.fqn);
    }
    throw new Unsupported("it calls a function worked out at a run");
  };

  const node = (v0: V, env: Env | undefined, f: Func, fn: Fn): Node => {
    if (++nodes > LARGEST) throw new Unsupported("it is too large");
    if (++depth > 1_000) throw new Unsupported("it is nested too deep");
    try {
      return nodeOf(value(v0), env, f, fn);
    } finally {
      depth--;
    }
  };
  const nodeOf = (v: V, env: Env | undefined, f: Func, fn: Fn): Node => {
    if (v instanceof Bits) {
      if (v.fields !== undefined) throw new Unsupported("a value carries fields");
      if (v.bitLength === 1) return { op: "truth", value: (v.bytes[0] & 1) === 1, rep: Rep.of("bool") };
      if (v.bitLength !== 64) throw new Unsupported("it holds a text");
      return { op: "bits", bits: new DataView(v.bytes.buffer, v.bytes.byteOffset, 8).getBigInt64(0), rep: Rep.ofWord() };
    }
    if (v instanceof Param) {
      const index = fn.params.indexOf(v);
      if (index < 0) throw new Unsupported("a function in it reads a parameter of the function around it");
      return { op: "param", index, rep: f.params[index] };
    }
    if (v instanceof Refuted) return { op: "refuse", rep: new Rep() };
    if (v instanceof NameRef || v instanceof Sym) {
      const n = v instanceof Sym ? named(v, env) : tied(v.scope, v.sym);
      if ("fn" in n) throw new Unsupported("it handles a function as a value");
      if ("tied" in n) return node(n.tied, n.env, f, fn);
      if (n.owner !== f) throw new Unsupported("a function in it reads a name of the function around it");
      return { op: "bound", binding: worked(n), rep: n.rep };
    }
    if (v instanceof Quoted) throw new Unsupported("it holds a symbol");
    if (v instanceof Struct) throw new Unsupported("it holds a structure");
    if (!(v instanceof Expr)) throw new Unsupported("it handles a function, a key or a cell as a value");

    const head = value(v.fn);
    const part = (x: V): Node => node(x, env, f, fn);
    const typed = (x: V, kind: Kind): Node => {
      const n = part(x);
      n.rep.join(Rep.of(kind));
      return n;
    };
    if (head instanceof Prim) {
      const d = head.declaration;
      const name = d.purity === "pure" ? NAMES.get(d.hash) : undefined;
      if (d.purity !== "pure") throw new Unsupported(`it performs an effect: ${d.capability}.${d.part}`);
      const known = name === undefined ? undefined : PRIMITIVES[name];
      if (name === undefined || known === undefined) throw new Unsupported(`the primitive ${d.name} is not compiled`);
      const [takes, gives] = known;
      if (v.args.length !== takes.length) return { op: "refuse", rep: new Rep() };
      return { op: "prim", name, args: v.args.map((a, i) => typed(a, takes[i])), rep: Rep.of(gives) };
    }
    if (head instanceof KernelPrim) {
      if (v.args.length !== head.arity || head.name === "refuse") return { op: "refuse", rep: new Rep() };
      if (head.name === "if") {
        const [c, a, b] = [typed(v.args[0], "bool"), part(v.args[1]), part(v.args[2])];
        a.rep.join(b.rep);
        return { op: "if", args: [c, a, b], rep: a.rep };
      }
      if (head.name === "same") {
        const [a, b] = [part(v.args[0]), part(v.args[1])];
        a.rep.join(b.rep);
        return { op: "same", args: [a, b], rep: Rep.of("bool") };
      }
      if (head.name === "block") {
        const given = value(v.args[0]);
        if (!(given instanceof Struct)) throw new Unsupported("a block's bindings are worked out at a run");
        const names = new Map<Sym, Named>();
        const inner: Env = { names, outer: env };
        for (const [key, e0] of given.entries) {
          const name = key === null ? undefined : value(key);
          if (!(name instanceof Sym) || names.has(name)) return { op: "refuse", rep: new Rep() };
          const e = value(e0);
          if (e instanceof Fn) names.set(name, { fn: e, env: inner });
          else {
            const b = new Binding(bindings++, name.fqn, f);
            names.set(name, b);
            unworked.set(b, () => node(e, inner, f, fn));
          }
        }
        const body = node(v.args[1], inner, f, fn);
        return { op: "let", body, rep: body.rep };
      }
      throw new Unsupported(`the kernel's ${head.name} is not compiled`);
    }
    const callee = calleeOf(head, env);
    if (callee.params.length !== v.args.length) return { op: "refuse", rep: new Rep() };
    const args = v.args.map((a, i) => {
      const n = part(a);
      n.rep.join(callee.params[i]);
      return n;
    });
    return { op: "call", callee, args, rep: callee.result };
  };
  /** A binding is lowered when something reads it: one nothing reads stands in no function's way. */
  const unworked = new Map<Binding, () => Node>();
  const worked = (b: Binding): Binding => {
    const work = unworked.get(b);
    if (work !== undefined) {
      unworked.delete(b);
      const n = work();
      n.rep.join(b.rep);
      b.value = n;
    } else if (b.value === undefined) throw new Unsupported("a binding reads itself");
    return b;
  };

  funcOf(root, undefined, "root");
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) next();
  findStrict(funcs);

  // An argument is evaluated before the call. One that may not be needed must then surely end; where it
  // refuses, the whole call goes back to the machine, which refuses only where it is needed.
  const seen = new Set<Binding>();
  const check = (n: Node): void => {
    if (n.op === "call") n.args.forEach((a, i) => {
      if (!n.callee.strict.has(i) && calls(a)) throw new Unsupported(`an argument of ${n.callee.name} that may not be needed calls a function`);
    });
    if (n.op === "bound" && !seen.has(n.binding)) {
      seen.add(n.binding);
      check(n.binding.value as Node);
    }
    if ("args" in n) n.args.forEach(check);
    else if (n.op === "let") check(n.body);
  };
  for (const f of funcs) check(f.body);
  return funcs;
}
