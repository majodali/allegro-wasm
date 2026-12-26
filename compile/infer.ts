// What is found out about the functions compiled together, before any text is written:
//   - which parameters each surely needs;
//   - which arguments must then be handed over unevaluated;
//   - how each parameter, binding and result is held.

import { Func, partsOf, PRIMITIVES, type Binding, type Kind, type Node } from "./ir.js";

/**
 * What evaluating an expression surely needs: parameters by place, and bindings. "all" where it never
 * gives a value: what refuses is then taken to need everything, as what does not end does.
 */
export type Needs = ReadonlySet<number | Binding> | "all";
const NOTHING: Needs = new Set();
const union = (a: Needs, b: Needs): Needs => (a === "all" || b === "all" ? "all" : a.size === 0 ? b : b.size === 0 ? a : new Set([...a, ...b]));
const both = (a: Needs, b: Needs): Needs => (a === "all" ? b : b === "all" ? a : new Set([...a].filter((x) => b.has(x))));

export function needsOf(n: Node, memo: Map<Binding, Needs>): Needs {
  const all = (of: readonly Node[]): Needs => of.reduce<Needs>((a, x) => union(a, needsOf(x, memo)), NOTHING);
  switch (n.op) {
    case "word": case "text": case "truth": case "symbol": case "function": case "constant": case "structure": return NOTHING;
    case "param": return new Set([n.index]);
    case "refuse": return "all";
    case "bound": {
      let m = memo.get(n.binding);
      // It may be read again in its own value, by a function in that.
      if (m === undefined) memo.set(n.binding, new Set([n.binding]));
      if (m === undefined) memo.set(n.binding, (m = union(new Set([n.binding]), needsOf(n.binding.value, memo))));
      return m;
    }
    case "if": return union(needsOf(n.args[0], memo), both(needsOf(n.args[1], memo), needsOf(n.args[2], memo)));
    // What a claim guards is not started before the claim holds: it may not end where it does not.
    case "claim": case "after": return needsOf(n.args[0], memo);
    case "call": return all(n.args.filter((_, i) => n.callee.strict.has(i)));
    case "apply": return needsOf(n.args[0], memo);
    // The entry put in is evaluated when it is read, and what a field holds too.
    case "write": return needsOf(n.args[0], memo);
    case "carried": case "put": return all(n.args.slice(0, 2));
    case "let": return needsOf(n.body, memo);
    default: return all(n.args);
  }
}

/** From "all of them" down, until nothing changes. */
function findStrict(funcs: readonly Func[]): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of funcs) {
      const n = needsOf(f.body, new Map());
      if (n !== "all") for (const i of [...f.strict]) if (!n.has(i)) changed = f.strict.delete(i);
    }
  }
}

/** Every expression of a function, its bindings' among them, each once. */
function each(f: Func, visit: (n: Node) => void): void {
  const seen = new Set<Binding>();
  const walk = (n: Node): void => {
    visit(n);
    if (n.op === "bound" && !seen.has(n.binding)) {
      seen.add(n.binding);
      walk(n.binding.value);
    }
    partsOf(n).forEach(walk);
  };
  walk(f.body);
}

/** What an expression gives: a kind, 64 bits that may be either of two, or nothing yet known. */
type Gives = Kind | "word" | undefined;
const meet = (a: Gives, b: Gives): Gives =>
  a === undefined || a === b ? b : b === undefined ? a : a === "word" && b !== "bool" ? b : b === "word" && a !== "bool" ? a : "any";

export function givesOf(n: Node, f: Func, bound: (b: Binding) => Gives = (b) => b.kind, result: (f: Func) => Gives = (g) => g.result): Gives {
  switch (n.op) {
    case "word": case "text": return n.op;
    case "truth": case "same": return "bool";
    case "param": return f.params[n.index];
    case "bound": return bound(n.binding);
    case "prim": return PRIMITIVES[n.name][1];
    case "count": return "int";
    case "spelling": return "text";
    case "if": return meet(givesOf(n.args[1], f, bound, result), givesOf(n.args[2], f, bound, result));
    case "claim": case "after": return givesOf(n.args[1], f, bound, result);
    case "call": return result(n.callee);
    case "let": return givesOf(n.body, f, bound, result);
    case "refuse": return undefined;
    default: return "any";
  }
}

/** True where an expression's value may carry fields. A primitive's result carries none: no other rule is compiled. */
export function carriesOf(n: Node, f: Func): boolean {
  if (!f.fields) return false;
  switch (n.op) {
    case "write": case "carried": case "get": case "apply": case "spread": return true;
    case "param": return f.carries.has(n.index);
    case "bound": return n.binding.carries;
    case "call": return n.callee.resultCarries;
    case "constant": return n.func.resultCarries;
    case "if": return carriesOf(n.args[1], f) || carriesOf(n.args[2], f);
    case "claim": case "after": return carriesOf(n.args[1], f);
    case "let": return carriesOf(n.body, f);
    default: return false;
  }
}
/** From "nothing carries a field" up, until nothing changes. What is called from outside may be given anything. */
function findCarries(funcs: readonly Func[]): void {
  for (const f of funcs) if (f === funcs[0] || f.asValue) for (let i = 0; i < f.arity; i++) f.carries.add(i);
  for (let changed = true; changed; ) {
    changed = false;
    const hand = (to: Func, first: number, args: readonly Node[], from: Func): void => args.forEach((a, i) => {
      if (!to.carries.has(first + i) && carriesOf(a, from)) changed = to.carries.add(first + i) !== undefined;
    });
    for (const f of funcs) {
      each(f, (n) => {
        if (n.op === "call") hand(n.callee, 0, n.args, f);
        if (n.op === "function") hand(n.func, n.func.arity, n.args, f);
        if (n.op === "bound" && !n.binding.carries && carriesOf(n.binding.value, f)) changed = n.binding.carries = true;
      });
      if (!f.resultCarries && carriesOf(f.body, f)) changed = f.resultCarries = true;
    }
  }
}

/** What a value is used as: of a kind, or "whole", where what it carries may be seen again. */
type Use = Kind | "whole";
/** What each parameter is used as, through the bindings and the calls it is handed to. */
function demands(funcs: readonly Func[]): Map<Func, Set<Use>[]> {
  const of = new Map(funcs.map((f) => [f, f.params.map(() => new Set<Use>())] as const));
  const asked = new Map<Binding, Set<Use>>();
  const ask = (n: Node, kind: Use, f: Func): boolean => {
    if (n.op === "param") {
      const s = (of.get(f) as Set<Use>[])[n.index];
      return !s.has(kind) && s.add(kind) !== undefined;
    }
    if (n.op === "bound") {
      let s = asked.get(n.binding);
      if (s === undefined) asked.set(n.binding, (s = new Set()));
      if (s.has(kind)) return false;
      s.add(kind);
      ask(n.binding.value, kind, f);
      return true;
    }
    if (n.op === "if") return [n.args[1], n.args[2]].map((x) => ask(x, kind, f)).some((x) => x);
    if (n.op === "claim" || n.op === "after") return ask(n.args[1], kind, f);
    return n.op === "let" && ask(n.body, kind, f);
  };
  const handed: [arg: Node, from: Func, to: Set<Use>][] = [];
  for (const f of funcs) if (f.fields) {
    ask(f.body, "whole", f);
    each(f, (n) => {
      const kept = n.op === "structure" || n.op === "write" ? n.args : n.op === "put" ? [n.args[2]] : n.op === "carried" ? [n.args[0], n.args[2]] : n.op === "apply" ? n.args.slice(1) : [];
      for (const a of kept) ask(a, "whole", f);
    });
  }
  for (const f of funcs) each(f, (n) => {
    if (n.op === "prim") n.args.forEach((a, i) => ask(a, PRIMITIVES[n.name][0][i], f));
    if (n.op === "if" || n.op === "claim") ask(n.args[0], "bool", f);
    if (n.op === "key") ask(n.args[1], "int", f);
    // What is looked into may be of any kind, though where it is a number it is used as one.
    if (/^(get|count|kind|key|put|spelling|apply|spread|carried)$/.test(n.op)) ask(partsOf(n)[0], "any", f);
    if (n.op === "spread") ask(n.args[1], "any", f);
    // Two values of any kinds may be compared: that tells nothing of either.
    if (n.op === "call") n.args.forEach((a, i) => handed.push([a, f, (of.get(n.callee) as Set<Use>[])[i]]));
    if (n.op === "function") n.args.forEach((a, i) => handed.push([a, f, (of.get(n.func) as Set<Use>[])[n.func.arity + i]]));
  });
  for (let changed = true; changed; ) {
    changed = false;
    for (const [a, from, to] of handed) for (const kind of [...to]) if (ask(a, kind, from)) changed = true;
  }
  return of;
}

/**
 * True where an expression may be evaluated though nothing may need it: it is soon over and does not
 * refuse. An integer too large for a number only costs the other way of holding it.
 */
export function harmless(n: Node, f: Func): boolean {
  switch (n.op) {
    case "word": case "text": case "truth": case "symbol": case "function": case "structure": return true;
    case "constant": return n.func.body.op === "structure" || n.func.body.op === "function" || (n.func.body.op === "write" && harmless(n.func.body, n.func)) || (n.func.body.op === "constant" && n.func.body.func !== n.func && harmless(n.func.body, f));
    case "param": return !f.lazy.has(n.index);
    // A symbol carries no field: writing one on it is refused.
    case "write": {
      const x = n.args[0];
      const plain = x.op === "constant" ? x.func.body.op === "structure" : /^(word|text|truth|structure|function)$/.test(x.op) || ((x.op === "prim" || x.op === "param") && givesOf(x, f) !== "any");
      return plain && harmless(x, f);
    }
    case "bound": return harmless(n.binding.value, f);
    case "prim":
      return /^(int\.(add|sub|mul|neg|lt|gt|le|ge|float|text)|float\.(add|sub|mul|div|lt|gt|le|ge|eq)|length|join)$/.test(n.name) &&
        n.args.every((a, i) => fits(a, PRIMITIVES[n.name][0][i], f) && harmless(a, f));
    default: return false;
  }
}
/** True where an expression is surely of a kind as it stands. */
const fits = (n: Node, kind: Kind, f: Func): boolean => {
  const g = givesOf(n, f);
  return kind === "any" || g === kind || (g === "word" && (kind === "int" || kind === "float"));
};

export function infer(funcs: readonly Func[]): void {
  findStrict(funcs);
  if (funcs[0].fields) findCarries(funcs);
  const uses = demands(funcs);
  const sites: [callee: Func, args: readonly Node[], from: Func, first: number][] = [];
  const bindings = new Map<Binding, Func>();
  for (const f of funcs) {
    f.params.forEach((_, i) => {
      const all = (uses.get(f) as Set<Use>[])[i];
      const u = [...all].filter((x) => x !== "whole");
      // Held as one kind, a value carries nothing.
      f.params[i] = u.length === 1 && !(all.has("whole") && f.carries.has(i)) ? u[0] : "any";
      // Whoever calls it as a value does not know what it needs.
      if (f.asValue && i < f.arity && !f.strict.has(i)) f.lazy.add(i);
    });
    each(f, (n) => {
      if (n.op === "call") sites.push([n.callee, n.args, f, 0]);
      if (n.op === "function") sites.push([n.func, n.args, f, n.func.arity]);
      if (n.op === "bound") bindings.set(n.binding, f);
    });
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of funcs) for (const i of f.lazy) f.params[i] = "any";
    // What bindings and results give, from "nothing known" up.
    const [bound, result] = [new Map<Binding, Gives>(), new Map<Func, Gives>()];
    const at = [(b: Binding): Gives => bound.get(b), (f: Func): Gives => result.get(f)] as const;
    for (let more = true; more; ) {
      more = false;
      for (const [b, f] of bindings) {
        const g = meet(bound.get(b), givesOf(b.value, f, ...at));
        if (g !== bound.get(b)) [more] = [true, bound.set(b, g)];
      }
      for (const f of funcs) {
        const g = meet(result.get(f), givesOf(f.body, f, ...at));
        if (g !== result.get(f)) [more] = [true, result.set(f, g)];
      }
    }
    const kind = (g: Gives): Kind => (g === undefined || g === "word" ? "any" : g);
    for (const b of bindings.keys()) b.kind = kind(bound.get(b));
    for (const f of funcs) f.result = f.constant ? "any" : kind(result.get(f));
    for (const [callee, args, from, first] of sites) args.forEach((a, at) => {
      const i = first + at;
      const g = givesOf(a, from);
      if (callee.params[i] !== "any" && g !== undefined && g !== "any" && !fits(a, callee.params[i], from)) {
        callee.params[i] = "any";
        changed = true;
      }
      if (!callee.strict.has(i) && !callee.lazy.has(i) && !(fits(a, callee.params[i], from) && harmless(a, from))) {
        callee.lazy.add(i);
        changed = true;
      }
    });
  }
}
