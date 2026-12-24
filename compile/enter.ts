// The kernel variant "compiled": the machine, with compiled code answering the calls it can.
//
// The machine asks here at each call of a composed function in a run (`Enter` in next/kernel/machine.ts). It
// does not ask where it evaluates ahead, where an observer listens, inside an `attempt`, or under a slice.
// What is not answered here the machine evaluates, as it would have. compile/MACHINE.md is the design.
//
// When a function is compiled and tried, and when it is left alone for a while, was measured: MACHINE.md, "When
// to compile and enter".

import type { Kernel } from "../next/kernel/interface.js";
import { machineWith, Needed, type Entering } from "../next/kernel/machine.js";
import { CellV, Expr, Fn, Lazy, NameRef, Param, Prim, Struct, Sym, type ScopeV, type V } from "../next/kernel/values.js";
import { ALONE, entry, INSTANCES, lend, TOO_DEEP } from "./index.js";

/** How often one call may stop for an argument that is not worked out. Each time it starts again. */
const TURNS = 200;
/** And it starts again only while what it did for nothing is no more than so many times what it did last, and this. */
const REPEATED = 8;
const REPEATED_ANYWAY = 200;
/** So many calls of a function that calls itself nowhere go by before it is compiled. */
const AFTER = 8;

/** What was asked of a kernel of this variant, and what came of it. */
export interface Entered {
  /** Calls the machine asked about. */
  asked: number;
  answered: number;
  /** Claims decided in the calls answered. */
  claims: number;
  /** How often a call stopped for an argument that was not worked out. */
  needed: number;
  /** Functions compiled, and the time that took. */
  compiled: number;
  ms: number;
  /** Why functions were not compiled. */
  readonly not: Record<string, number>;
  /** Why calls of compiled functions were left to the machine. */
  readonly left: Record<string, number>;
}
const kept = new WeakMap<Kernel, Entered>();
/** What came of the calls so far, for a kernel of this variant. */
export const enteredBy = (k: Kernel): Entered | undefined => kept.get(k);

/** What is known to reach no effect and no unfilled cell. What a value reaches does not change. */
const quiet = new WeakSet<object>();
/**
 * True where working a value out may perform an effect, or wait: an effect or an unfilled cell is reached from it.
 * Working it out for compiled code would end there, and what was done until then would be done again. Where this
 * misses one, the machine still performs nothing out of its order: that costs time and no more.
 */
function mayPerform(root: V): boolean {
  const met = new Set<object>();
  const toRead: [V, ScopeV | undefined][] = [[root, undefined]];
  const bound = (name: Sym, from: ScopeV | undefined): void => {
    for (let s = from; s !== undefined; s = s.parent) {
      const b = s.bindings.get(name);
      if (b === undefined) continue;
      if (quiet.has(b) || met.has(b)) return;
      met.add(b);
      toRead.push([b.value, s]);
      return;
    }
  };
  for (let next = toRead.pop(); next !== undefined; next = toRead.pop()) {
    const [v, scope] = next;
    // What is written in a scope is read there: only what stands on its own is known once and for all.
    if (scope === undefined || v instanceof Lazy) {
      if (quiet.has(v) || met.has(v)) continue;
      met.add(v);
    }
    if (v instanceof Lazy) toRead.push(v.done ? [v.value, undefined] : [v.written, v.scope]);
    else if (v instanceof CellV) {
      if (!v.filled) return true;
      toRead.push([v.value as V, undefined]);
    } else if (v instanceof Prim) {
      if (v.declaration.purity === "effectful") return true;
    } else if (v instanceof Param) {
      const given = scope?.params?.get(v);
      if (given !== undefined && given !== v) toRead.push([given, undefined]);
    } else if (v instanceof NameRef) bound(v.sym, v.scope);
    else if (v instanceof Sym) bound(v, scope);
    else if (v instanceof Expr) for (const x of [v.fn, ...v.args]) toRead.push([x, scope]);
    else if (v instanceof Fn) toRead.push([v.body, scope]);
    else if (v instanceof Struct) for (const [, e] of v.entries) toRead.push([e, scope]);
  }
  for (const x of met) quiet.add(x);
  return false;
}

/** Bindings gone through to the end, from which no name is reached again. */
const straight = new WeakSet<object>();
/** True where a function may come to be called again from inside: a name is reached from what it is bound to. */
function mayLoop(root: Fn): boolean {
  /** The bindings being gone through. */
  const open = new Set<object>();
  const met = new Set<object>();
  const toRead: (readonly [V, ScopeV | undefined] | { readonly over: object })[] = [[root, undefined]];
  for (let next = toRead.pop(); next !== undefined; next = toRead.pop()) {
    if ("over" in next) {
      open.delete(next.over);
      straight.add(next.over);
      continue;
    }
    const [v, scope] = next;
    if (v instanceof Lazy || (v instanceof Fn && scope === undefined)) {
      if (met.has(v)) continue;
      met.add(v);
    }
    const [name, from] = v instanceof NameRef ? [v.sym, v.scope] : v instanceof Sym ? [v, scope] : [undefined, undefined];
    if (v instanceof Lazy) toRead.push(v.done ? [v.value, undefined] : [v.written, v.scope]);
    else if (v instanceof CellV && v.filled) toRead.push([v.value as V, undefined]);
    else if (v instanceof Expr) for (const x of [v.fn, ...v.args]) toRead.push([x, scope]);
    else if (v instanceof Fn) toRead.push([v.body, scope]);
    else if (v instanceof Struct) for (const [, e] of v.entries) toRead.push([e, scope]);
    else if (name !== undefined) for (let s = from; s !== undefined; s = s.parent) {
      const b = s.bindings.get(name);
      if (b === undefined) continue;
      if (open.has(b)) return true;
      if (!straight.has(b)) {
        open.add(b);
        toRead.push({ over: b }, [(b.memo ?? b.value) as V, s]);
      }
      break;
    }
  }
  return false;
}

const count = (to: Record<string, number>, what: string): void => {
  to[what] = (to[what] ?? 0) + 1;
};

/** What is known of a function as written. */
interface Known {
  /** How many made from it were compiled, each by itself, and whether all others are as one. */
  compiled: number;
  shared: boolean;
  /** How many calls the machine evaluates before it is tried, or tried again. */
  waits: number;
  /** How many it was made to wait last, for a call that came to nothing; 0 once one is answered. */
  pause: number;
}
/** `after`: how many calls of a function that calls itself nowhere go by before it is compiled. */
export const enteringAfter = (after: number): Entering => (k, lent) => {
  let wasted = 0;
  const entered: Entered = { asked: 0, answered: 0, claims: 0, needed: 0, compiled: 0, ms: 0, not: {}, left: {} };
  kept.set(k, entered);
  lend(k, {
    ...lent,
    wasted: (steps) => {
      wasted += steps;
      lent.wasted(steps);
    },
    answered: (claims, rests, steps) => {
      for (const [, times] of claims) entered.claims += times;
      lent.answered(claims, rests, steps);
    },
  });
  const of = new WeakMap<Fn, Known>();
  const code = new WeakMap<Fn, ReturnType<typeof entry>>();
  /** The steps a call took for nothing so far, where it is to start again. By its arguments: calls of one function wait for one another. */
  const repeated = new WeakMap<readonly V[], number>();
  return (fn: Fn, written: Fn, given: readonly V[], turn: number): V | Needed | undefined => {
    let known = of.get(written);
    if (known === undefined) of.set(written, (known = { compiled: 0, shared: false, waits: after === 0 || mayLoop(fn) ? 0 : after, pause: 0 }));
    const it = known;
    if (turn === 0) entered.asked++;
    // One that is to start again is held to it too: in a deep recursion all calls are open before the first fails.
    if (it.waits > 0) {
      it.waits--;
      return undefined;
    }
    const failed = (most = Infinity): void => {
      it.pause = Math.max(1, Math.min(it.pause * 2, most));
      it.waits = it.pause;
    };
    let call = code.get(fn);
    if (call === undefined) {
      if (it.compiled >= INSTANCES) return undefined;
      const from = performance.now();
      const asOne = it.compiled < ALONE ? undefined : entry(k, fn, lent, false);
      code.set(fn, (call = asOne ?? (entry(k, fn, lent, true) as Exclude<typeof asOne, undefined>)));
      entered.ms += performance.now() - from;
      // All that are compiled as one count once.
      if (asOne === undefined || !it.shared) {
        if (asOne === undefined) it.compiled++;
        else it.shared = true;
        if (typeof call === "string") count(entered.not, call);
        else entered.compiled++;
      }
    }
    if (typeof call === "string") return undefined;
    const steps = lent.steps();
    if (steps <= 0) {
      count(entered.left, "no steps are left to it");
      return undefined;
    }
    wasted = 0;
    const r = call(given, steps);
    if ("spent" in r) return lent.spent();
    if ("value" in r) {
      it.pause = 0;
      entered.answered++;
      return r.value;
    }
    const all = (repeated.get(given) ?? 0) + wasted;
    if ("why" in r) count(entered.left, r.why);
    else if (turn >= TURNS || all > REPEATED_ANYWAY + REPEATED * wasted) count(entered.left, "it starts again too often");
    else if (mayPerform(r.needs)) count(entered.left, "an argument it needs may perform an effect or wait");
    else {
      entered.needed++;
      repeated.set(given, all);
      return new Needed(r.needs, () => {
        failed();
        count(entered.left, "an argument it needs came to an effect, a wait or a refutation");
      });
    }
    // Each call the machine goes on to make needs less of the stack, and a run costs far less than it does on the machine.
    failed("why" in r && r.why === TOO_DEEP ? Math.floor(wasted / 16) : Infinity);
    return undefined;
  };
};

/** `after`: as for `enteringAfter`. */
export const createCompiling = (after = AFTER): Kernel => machineWith(enteringAfter(after));
