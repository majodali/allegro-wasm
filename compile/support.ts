// What the tests and the bench share: an Allegretto text loaded in a kernel, values to and
// from host ones, and `specialize` applied.

import assert from "node:assert/strict";
import { emitTimed } from "../next/corpus/speed/programs.js";
import { createKernelOf } from "../next/kernel/create.js";
import type { ClaimRecord, Kernel, Rest, Value } from "../next/kernel/interface.js";
import { load } from "../next/kernel/saved-program.js";
import type { ClaimResult } from "../next/launch/launcher.js";
import { shipped } from "../next/prims/index.js";
import { createCompiling } from "./enter.js";
import { compile, type Compiled } from "./index.js";

export const STEPS = { steps: 50_000_000 };

/** What a text exports, by name, in this kernel. */
export function exported(k: Kernel, text: string): Map<string, Value> {
  const { program } = emitTimed(text);
  const byHash = new Map(shipped.map((p) => [p.hash, p] as const));
  const prims = new Map(program.needs.map((n) => [n.hash, k.primitiveFunction(byHash.get(n.hash)!)] as const));
  const m = k.current(k.evaluate(k.expression(load(k, program, prims), []), STEPS).value);
  return new Map(k.entriesOf(m).map(([key, v]) => [k.symbolName(key as Value), k.current(k.evaluate(v, STEPS).value)] as const));
}

/** An integer is a bigint, a float a number, a text a string. A list has no keys. */
export type Host = bigint | number | boolean | string | { readonly symbol: string } | readonly Host[] | { readonly entries: Readonly<Record<string, Host>> };
export function value(k: Kernel, x: Host): Value {
  if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
  if (typeof x === "string") return k.bits(new TextEncoder().encode(x));
  if (typeof x === "object") {
    if ("symbol" in x) return k.symbolData(x.symbol);
    if ("entries" in x && !Array.isArray(x)) return k.structure(Object.entries(x.entries as Record<string, Host>).map(([key, e]) => [k.symbol(key), value(k, e)] as const));
    return k.structure((x as readonly Host[]).map((e) => [null, value(k, e)] as const));
  }
  const b = new Uint8Array(8);
  const d = new DataView(b.buffer);
  if (typeof x === "bigint") d.setBigInt64(0, x);
  else if (Number.isNaN(x)) d.setBigInt64(0, 0x7ff8000000000000n);
  else d.setFloat64(0, x);
  return k.bits(b);
}
/** A value as text, to compare: its bits, the entries of a structure, each evaluated, and the fields it carries. What fields carry in turn is shown two deep: a type may be its own. */
export function shown(k: Kernel, v: Value, refuted: boolean, deep = 2): string {
  if (refuted) return "refuted";
  const kind = k.kind(v);
  const part = (e: Value, deep: number): string => {
    const r = k.evaluate(e, STEPS);
    if (!r.refuted && r.ended !== "complete") throw new Error(`an entry ${r.ended}`);
    return shown(k, k.current(r.value), r.refuted, deep);
  };
  const names = kind === "bits" || kind === "structure" || kind === "composed-function" ? k.fieldsOf(v).filter((n) => !k.symbolName(n).startsWith("kernel.")) : [];
  // In the order of their names: `specialize` may change the order they were written in, which no program sees.
  const carried = names.sort((a, b) => (k.symbolName(a) < k.symbolName(b) ? -1 : 1)).map((n) => `@${k.symbolName(n)}${deep === 0 ? "" : ` ${part(k.field(v, n)!, deep - 1)}`}`).join("");
  if (kind === "bits") return `${k.bitsOf(v).bitLength}:${Buffer.from(k.bitsOf(v).bytes).toString("hex")}${carried}`;
  if (kind === "symbol") return `\`${k.symbolName(v)}`;
  if (kind !== "structure") return kind + carried;
  return `{${k.entriesOf(v).map(([key, e]) => `${key === null ? "" : `${k.symbolName(key)}: `}${part(e, deep)}`).join(", ")}}${carried}`;
}

export function evaluated(k: Kernel, f: Value, args: readonly Host[]): string {
  const r = k.evaluate(k.expression(f, args.map((x) => value(k, x))), STEPS);
  if (!r.refuted && r.ended !== "complete") throw new Error(`an evaluation ${r.ended}`);
  return shown(k, k.current(r.value), r.refuted);
}

/**
 * The claims of a run, to compare: each by where it is written, how often it came out each way, and why.
 * What it rests on is compared apart: compiled code names what a claim may rest on, and so perhaps more.
 */
type Claims = readonly (ClaimRecord | ClaimResult)[];
function claimed(claims: Claims) {
  const of = new Map<string, { counts: number[]; reasons: Set<string>; rests: Set<string> }>();
  for (const c of claims) {
    const at = `${c.at?.source}:${c.at?.start.line}:${c.at?.start.column}`;
    let to = of.get(at);
    if (to === undefined) of.set(at, (to = { counts: [0, 0, 0, 0, 0, 0], reasons: new Set(), rests: new Set() }));
    const { counts, reasons, rests } = to;
    [c.decided, c.sampled, c.assumed, c.undecided, c.refuted].forEach((n, i) => (counts[i] += n));
    // How many wait is a level, and the last one told holds.
    counts[5] = c.waiting;
    c.reasons.forEach((r) => reasons.add(r));
    // The kernel's variant is another one, and it numbers what it holds in its own way.
    for (const r of c.restsOn as readonly Rest[]) rests.add(r.kind === "kernel" ? `kernel ${r.sampled}` : r.kind === "primitive" ? `primitive ${r.name}` : r.kind === "assumption" ? `assumption ${r.by}` : r.kind === "capability" ? `capability ${r.capability}.${r.part}` : r.kind);
  }
  return of;
}
/** How the claims of a run that calls compiled code differ from the machine's: nothing where they do not. */
export function claimsDiffer(alone: Claims, calling: Claims): string[] {
  const [want, got] = [claimed(alone), claimed(calling)];
  const wrong: string[] = [];
  const told = (c: { counts: number[]; reasons: Set<string> } | undefined): string => (c === undefined ? "nothing" : `${c.counts.join(",")} ${[...c.reasons].sort().join("; ")}`);
  for (const at of new Set([...want.keys(), ...got.keys()])) {
    const [a, b] = [want.get(at), got.get(at)];
    if (told(a) !== told(b)) wrong.push(`the claim at ${at}: ${told(b)}, and ${told(a)} on the machine alone`);
    const missing = [...(a?.rests ?? [])].filter((r) => !b?.rests.has(r));
    if (missing.length > 0) wrong.push(`the claim at ${at} does not rest on ${missing.join(", ")}`);
    const weaker = [...(b?.rests ?? [])].filter((r) => /^(limit|assumption|kernel \d)/.test(r) && !a?.rests.has(r));
    if (weaker.length > 0) wrong.push(`the claim at ${at} rests on ${weaker.join(", ")}, and not on the machine alone`);
  }
  return wrong;
}
/** Counts the steps of all this kernel evaluates from now on. */
export function stepsOf(k: Kernel): { steps: number } {
  const sum = { steps: 0 };
  const to = k as { evaluate: Kernel["evaluate"]; advance: Kernel["advance"]; fill: Kernel["fill"] };
  const { evaluate, advance, fill } = to;
  to.evaluate = (...given) => {
    const r = evaluate.apply(k, given);
    sum.steps += r.steps;
    return r;
  };
  to.advance = (...given) => {
    const r = advance.apply(k, given);
    sum.steps += r.steps;
    return r;
  };
  to.fill = (...given) => {
    const r = fill.apply(k, given);
    sum.steps += r.steps;
    return r;
  };
  return sum;
}
/** Runs something, and gives the claims of all this kernel evaluates in it, and the steps. How many wait is left out: `specialize`, run before in the same kernel, leaves some that do. */
export function claimsOf<T>(k: Kernel, what: () => T): { is: T; claims: Claims; steps: number } {
  let steps = 0;
  const claims: ClaimRecord[] = [];
  const to = k as { evaluate: Kernel["evaluate"] };
  const evaluate = to.evaluate;
  to.evaluate = (...given) => {
    const r = evaluate.apply(k, given);
    steps += r.steps;
    claims.push(...r.claims.map((c) => ({ ...c, waiting: 0 })));
    return r;
  };
  try {
    return { is: what(), claims, steps };
  } finally {
    to.evaluate = evaluate;
  }
}

/** What `specialize` makes of a function, or undefined where it makes none within the steps. */
export function specialize(k: Kernel, f: Value, steps = 20_000n): Value | undefined {
  const r = k.evaluate(k.expression(k.kernelPrimitive("specialize"), [f, value(k, steps)]), STEPS);
  const v = k.current(r.value);
  return !r.refuted && r.ended === "complete" && k.kind(v) === "composed-function" ? v : undefined;
}

/** A text in the kernels, and a function of it compiled. */
export function subject(text: string) {
  const [k, ref, calling] = [createKernelOf("machine"), createKernelOf("reference"), createCompiling(0)];
  const [here, there, inside] = [exported(k, text), exported(ref, text), exported(calling, text)];
  const compiled = (name: string): Compiled => {
    const c = compile(k, here.get(name)!);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    return c;
  };
  /** Runs it all ways, and gives how the compiled one answered. */
  const same = (name: string, c: Compiled, args: readonly Host[], slow = true, f: Value = here.get(name)!): string => {
    const { is: want, claims, steps } = claimsOf(k, () => evaluated(k, f, args));
    const a = c.call(args.map((x) => value(k, x)), STEPS);
    const at = `${name}(${args.map((x) => (typeof x === "object" ? "{...}" : Object.is(x, -0) ? "-0" : String(x))).join(", ")}) by ${a.by}`;
    assert.equal(shown(k, a.value, a.refuted), want, `${at}, against the machine`);
    // What `specialize` made is this kernel's own; the function as written may refuse where that answers.
    if (f === here.get(name)) {
      const called = claimsOf(calling, () => evaluated(calling, inside.get(name)!, args));
      assert.equal(called.is, want, `${at}: the machine calling compiled code against the machine`);
      assert.deepEqual(claimsDiffer(claims, called.claims), [], at);
      // Where it is refuted, an argument may have been worked out that the machine, met by the refutation first, leaves.
      if (!want.includes("refuted")) assert.ok(called.steps <= steps, `${at}: ${called.steps} steps, and ${steps} on the machine alone`);
    }
    // The reference kernel evaluates on the host's stack, and is slow: it is left out of the larger cases.
    if (slow) assert.equal(evaluated(ref, there.get(name)!, args), want, `${at}: the reference against the machine`);
    return a.by;
  };
  return { k, here, compiled, same };
}
/** Why the function f of a text is not compiled. */
export const reason = (text: string): string => {
  const k = createKernelOf("machine");
  const c = compile(k, exported(k, text).get("f")!);
  return c.ok ? "compiled" : c.reason;
};

/** A generator of numbers below n, the same each run. */
export const chance = (seed: number) => (n: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
