// What the tests and the bench share: an Allegretto text loaded in a kernel, values to and
// from host ones, and `specialize` applied.

import assert from "node:assert/strict";
import { emitTimed } from "../next/corpus/speed/programs.js";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { load } from "../next/kernel/saved-program.js";
import { shipped } from "../next/prims/index.js";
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

/** What `specialize` makes of a function, or undefined where it makes none within the steps. */
export function specialize(k: Kernel, f: Value, steps = 20_000n): Value | undefined {
  const r = k.evaluate(k.expression(k.kernelPrimitive("specialize"), [f, value(k, steps)]), STEPS);
  const v = k.current(r.value);
  return !r.refuted && r.ended === "complete" && k.kind(v) === "composed-function" ? v : undefined;
}

/** A text in the kernels, and a function of it compiled. */
export function subject(text: string) {
  const [k, ref, calling] = [createKernelOf("machine"), createKernelOf("reference"), createKernelOf("compiled")];
  const [here, there, inside] = [exported(k, text), exported(ref, text), exported(calling, text)];
  const compiled = (name: string): Compiled => {
    const c = compile(k, here.get(name)!);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    return c;
  };
  /** Runs it all ways, and gives how the compiled one answered. */
  const same = (name: string, c: Compiled, args: readonly Host[], slow = true, f: Value = here.get(name)!): string => {
    const want = evaluated(k, f, args);
    const a = c.call(args.map((x) => value(k, x)), STEPS);
    const at = `${name}(${args.map((x) => (typeof x === "object" ? "{...}" : Object.is(x, -0) ? "-0" : String(x))).join(", ")}) by ${a.by}`;
    assert.equal(shown(k, a.value, a.refuted), want, `${at}, against the machine`);
    // What `specialize` made is this kernel's own; the function as written may refuse where that answers.
    if (f === here.get(name)) assert.equal(evaluated(calling, inside.get(name)!, args), want, `${at}: the machine calling compiled code against the machine`);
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
