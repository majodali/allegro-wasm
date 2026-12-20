// A function of a program surveyed, as written and as `specialize` makes it, and a call of either.

import { emitTimed } from "../next/corpus/speed/programs.js";
import { createKernel } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { load } from "../next/kernel/saved-program.js";
import { shipped } from "../next/prims/index.js";
import type { Subject } from "./programs.js";

/** The steps `specialize` may take. What fits takes under a hundred; the parser did not fit 200,000, at which one try took 23 s. */
const BUDGETS = [50_000];
const STEPS = { steps: 2_000_000_000 };

export interface Made { readonly k: Kernel; readonly written: Value; readonly made: Value | undefined; readonly why: string; readonly budget: number; readonly steps: number; readonly ms: number; readonly counts: unknown }

export function specialized(subject: Subject, name: string, budgets: readonly number[] = BUDGETS): Made {
  const k = createKernel();
  const { program } = emitTimed(subject.text);
  const byHash = new Map(shipped.map((p) => [p.hash, p] as const));
  const prims = new Map(program.needs.map((n) => [n.hash, k.primitiveFunction(byHash.get(n.hash)!)] as const));
  const m = k.current(k.evaluate(k.expression(load(k, program, prims), []), STEPS).value);
  const entry = k.entriesOf(m).find(([key]) => key !== null && k.symbolName(key) === name);
  if (entry === undefined) throw new Error(`${subject.name} yields no ${name}`);
  const written = k.current(k.evaluate(entry[1], STEPS).value);
  let last: Made | undefined;
  for (const budget of budgets) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(budget));
    const t0 = performance.now();
    const r = k.evaluate(k.expression(k.kernelPrimitive("specialize"), [written, k.bits(b)]), STEPS);
    const ms = performance.now() - t0;
    const value = k.current(r.value);
    const ok = !r.refuted && r.ended === "complete" && k.kind(value) === "composed-function";
    const why = ok ? (value === written ? "given back as written" : "made") : r.refuted ? `refuted: ${k.reasonOf(r.value)}` : `${r.ended}, ${k.kind(value)}`;
    last = { k, written, made: ok && value !== written ? value : undefined, why, budget, steps: r.steps, ms, counts: r.specializing };
    if (last.made !== undefined) return last;
  }
  return last as Made;
}

/** An argument as the kernel takes it. */
const given = (k: Kernel, x: bigint | string): Value => {
  if (typeof x === "string") return k.bits(new TextEncoder().encode(x));
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, x);
  return k.bits(b);
};
export function applied(k: Kernel, f: Value, x: bigint | string): { answer: string; steps: number; ms: number } {
  const call = k.expression(f, [given(k, x)]);
  const t0 = performance.now();
  const r = k.evaluate(call, STEPS);
  const value = k.current(r.value);
  const answer = r.refuted ? `refuted: ${k.reasonOf(r.value)}` : r.ended !== "complete" ? `ended ${r.ended}` : k.kind(value) === "bits" ? `${k.bitsOf(value).bitLength}:${[...k.bitsOf(value).bytes].join(",")}` : `not bits: ${k.kind(value)}`;
  return { answer, steps: r.steps, ms: performance.now() - t0 };
}
