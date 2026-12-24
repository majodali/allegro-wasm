// The kernel variant "compiled": the machine, with compiled code answering the calls it can.
//
// The machine asks here at each call of a composed function in a run (`Enter` in next/kernel/machine.ts). It
// does not ask where it evaluates ahead, where an observer listens, inside an `attempt`, or under a slice.
// What is not answered here the machine evaluates, as it would have. compile/MACHINE.md is the design.
//
// Every function is compiled when it is first called. When compiling pays is still to be measured.

import type { Kernel } from "../next/kernel/interface.js";
import { machineWith, Needed, type Entering } from "../next/kernel/machine.js";
import { CellV, Expr, Fn, Lazy, NameRef, Param, Prim, Struct, Sym, type ScopeV, type V } from "../next/kernel/values.js";
import { entry, INSTANCES, lend } from "./index.js";

/** How often one call may stop for an argument that is not worked out. Each time it starts again. */
const TURNS = 200;
/** So many calls of a function may come to nothing, and more only while more than that are answered. */
const FAILURES = 3;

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

const count = (to: Record<string, number>, what: string): void => {
  to[what] = (to[what] ?? 0) + 1;
};

export const entering: Entering = (k, lent) => {
  const entered: Entered = { asked: 0, answered: 0, claims: 0, needed: 0, compiled: 0, ms: 0, not: {}, left: {} };
  kept.set(k, entered);
  lend(k, {
    ...lent,
    answered: (claims, rests, steps) => {
      for (const [, times] of claims) entered.claims += times;
      lent.answered(claims, rests, steps);
    },
  });
  const of = new WeakMap<Fn, { instances: number; answered: number; failed: number }>();
  const code = new WeakMap<Fn, ReturnType<typeof entry>>();
  return (fn: Fn, written: Fn, given: readonly V[], turn: number): V | Needed | undefined => {
    let known = of.get(written);
    if (known === undefined) of.set(written, (known = { instances: 0, answered: 0, failed: 0 }));
    if (turn === 0) entered.asked++;
    if (known.failed >= FAILURES && known.failed > known.answered) return undefined;
    let call = code.get(fn);
    if (call === undefined) {
      if (known.instances >= INSTANCES) return undefined;
      known.instances++;
      const from = performance.now();
      code.set(fn, (call = entry(k, fn, lent)));
      entered.ms += performance.now() - from;
      if (typeof call === "string") count(entered.not, call);
      else entered.compiled++;
    }
    if (typeof call === "string") return undefined;
    const steps = lent.steps();
    if (steps <= 0) {
      count(entered.left, "no steps are left to it");
      return undefined;
    }
    const r = call(given, steps);
    if ("spent" in r) return lent.spent();
    if ("value" in r) {
      known.answered++;
      entered.answered++;
      return r.value;
    }
    if ("why" in r) count(entered.left, r.why);
    else if (turn >= TURNS) count(entered.left, "it needs too many arguments worked out");
    else if (mayPerform(r.needs)) count(entered.left, "an argument it needs may perform an effect or wait");
    else {
      entered.needed++;
      return new Needed(r.needs, () => {
        known.failed++;
        count(entered.left, "an argument it needs came to an effect, a wait or a refutation");
      });
    }
    known.failed++;
    return undefined;
  };
};

export const createCompiling = (): Kernel => machineWith(entering);
