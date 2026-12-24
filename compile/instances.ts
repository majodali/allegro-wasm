// A function made in the body of a call is a new one at each call: the machine puts what the call was given in
// place of its parameters, and ties its names to the call's scope. Here one is told apart into the function as
// written, which is compiled once, and what this one has in those places, which it is handed.

import { Expr, Fn, NameRef, Param, Struct, Sym, type ScopeV, type V } from "../next/kernel/values.js";

type Bound = ScopeV["bindings"] extends Map<Sym, infer B> ? B : never;
/** What one instance has where the instances of a function differ. */
interface Parts {
  /** By the parameter of the call around it, or the name bound in that call: what stands for it. */
  readonly own: ReadonlyMap<Param | Sym, V>;
  /** The names bound in the program, which are the same for all. */
  readonly program: ReadonlyMap<Sym, Bound>;
}
/** What all instances of a function are compiled as: one function that takes what they differ in after its own parameters. */
export interface Shape {
  readonly fn: Fn;
  readonly keys: readonly (Param | Sym)[];
  readonly program: ReadonlyMap<Sym, Bound>;
}

/** What an instance has of its own; undefined where it differs from what was written in any other way. */
function partsOf(written: Fn, instance: Fn): Parts | undefined {
  const [own, program, met] = [new Map<Param | Sym, V>(), new Map<Sym, Bound>(), new Map<V, V>()];
  const toRead: [V, V][] = [[written.body, instance.body]];
  if (written.params !== instance.params) return undefined;
  for (let next = toRead.pop(); next !== undefined; next = toRead.pop()) {
    const [w, i] = next;
    if (w === i || met.get(w) === i) continue;
    met.set(w, i);
    if (w instanceof Param) {
      if (!own.has(w)) own.set(w, i);
    } else if (w instanceof Sym) {
      if (!(i instanceof NameRef) || i.sym !== w) return undefined;
      let s: ScopeV | undefined = i.scope;
      while (s !== undefined && !s.bindings.has(w)) s = s.parent;
      if (s === undefined) return undefined;
      const binding = s.bindings.get(w) as Bound;
      const before = own.get(w);
      if (s.call === undefined) program.set(w, binding);
      else if (before === undefined) own.set(w, i);
      else if ((before as NameRef).scope !== i.scope) return undefined;
      if (own.has(w) && program.has(w)) return undefined;
    } else if (w instanceof Expr && i instanceof Expr) {
      if (w.args.length !== i.args.length) return undefined;
      toRead.push([w.fn, i.fn]);
      w.args.forEach((a, n) => toRead.push([a, i.args[n]]));
    } else if (w instanceof Struct && i instanceof Struct) {
      if (w.entries.length !== i.entries.length || w.fields !== undefined || i.fields !== undefined) return undefined;
      for (let n = 0; n < w.entries.length; n++) {
        if (w.entries[n][0] !== i.entries[n][0]) return undefined;
        toRead.push([w.entries[n][1], i.entries[n][1]]);
      }
    } else if (w instanceof Fn && i instanceof Fn) {
      if (w.params !== i.params || w.fields !== undefined || i.fields !== undefined) return undefined;
      toRead.push([w.body, i.body]);
    } else return undefined;
  }
  return { own, program };
}

/** The function all instances are compiled as, from one of them: with a parameter wherever it has something of its own. */
function shapeOf(written: Fn, instance: Fn, { own, program }: Parts): Shape {
  const keys = [...own.keys()];
  const params = new Map(keys.map((key) => [key, key instanceof Param ? key : new Param(key.fqn)] as const));
  const made = new Map<V, V>();
  const at = (w: V, i: V): V => {
    if (w === i) return i;
    if (w instanceof Param || w instanceof Sym) return params.get(w) ?? i;
    let r = made.get(i);
    if (r !== undefined) return r;
    if (w instanceof Expr) {
      r = new Expr(at(w.fn, (i as Expr).fn), w.args.map((a, n) => at(a, (i as Expr).args[n])));
      // The claim as written, by which the machine counts it in all of them.
      r.site = (i as Expr).site;
    }
    else if (w instanceof Struct) r = new Struct(w.entries.map(([key, e], n) => [key, at(e, (i as Struct).entries[n][1])] as const));
    else r = new Fn((w as Fn).params, at((w as Fn).body, (i as Fn).body));
    made.set(i, r);
    return r;
  };
  return { fn: new Fn([...written.params, ...params.values()], at(written.body, instance.body)), keys, program };
}

/**
 * The shape of the instances of a function as written, and what this one has of its own, by `keys`. `known` is the shape
 * made before. Undefined where this one does not fit it, or fits none.
 */
export function apart(written: Fn, instance: Fn, known: Shape | undefined): { readonly shape: Shape; readonly own: readonly V[] } | undefined {
  const parts = partsOf(written, instance);
  if (parts === undefined) return undefined;
  const shape = known ?? shapeOf(written, instance, parts);
  if (shape.keys.length !== parts.own.size || !shape.keys.every((key) => parts.own.has(key))) return undefined;
  if (shape.program.size !== parts.program.size || ![...shape.program].every(([name, b]) => parts.program.get(name) === b)) return undefined;
  return { shape, own: shape.keys.map((key) => parts.own.get(key) as V) };
}
