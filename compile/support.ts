// What the tests and the bench share: an Allegretto text loaded in a kernel, values to and
// from host ones, and `specialize` applied.

import { emitTimed } from "../next/corpus/speed/programs.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { load } from "../next/kernel/saved-program.js";
import { shipped } from "../next/prims/index.js";

export const STEPS = { steps: 50_000_000 };

/** What a text exports, by name, in this kernel. */
export function exported(k: Kernel, text: string): Map<string, Value> {
  const { program } = emitTimed(text);
  const byHash = new Map(shipped.map((p) => [p.hash, p] as const));
  const prims = new Map(program.needs.map((n) => [n.hash, k.primitiveFunction(byHash.get(n.hash)!)] as const));
  const m = k.current(k.evaluate(k.expression(load(k, program, prims), []), STEPS).value);
  return new Map(k.entriesOf(m).map(([key, v]) => [k.symbolName(key as Value), k.current(k.evaluate(v, STEPS).value)] as const));
}

/** An integer is a bigint, a float a number. */
export type Host = bigint | number | boolean;
export function value(k: Kernel, x: Host): Value {
  if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
  const b = new Uint8Array(8);
  const d = new DataView(b.buffer);
  if (typeof x === "bigint") d.setBigInt64(0, x);
  else if (Number.isNaN(x)) d.setBigInt64(0, 0x7ff8000000000000n);
  else d.setFloat64(0, x);
  return k.bits(b);
}
/** The bits of a value, to compare. */
export const shown = (k: Kernel, v: Value, refuted: boolean): string =>
  refuted ? "refuted" : k.kind(v) === "bits" ? `${k.bitsOf(v).bitLength}:${Buffer.from(k.bitsOf(v).bytes).toString("hex")}` : k.kind(v);

export function evaluated(k: Kernel, f: Value, args: readonly Host[]): string {
  const r = k.evaluate(k.expression(f, args.map((x) => value(k, x))), STEPS);
  if (!r.refuted && r.ended !== "complete") throw new Error(`an evaluation ${r.ended}`);
  return shown(k, k.current(r.value), r.refuted);
}

/** What `specialize` makes of a function, or undefined where it makes none within the steps. */
export function specialize(k: Kernel, f: Value, steps = 20_000n): Value | undefined {
  const r = k.evaluate(k.expression(k.kernelPrimitive("specialize"), [f, value(k, steps)]), STEPS);
  const v = k.current(r.value);
  return !r.refuted && r.ended === "complete" && k.kind(v) === "composed-function" ? v : undefined;
}
