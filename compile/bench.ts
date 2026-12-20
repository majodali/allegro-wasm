// The surveyed programs on the machine and compiled. Run it with nothing beside it.
//
//   npm run bench

import { createKernelOf } from "../next/kernel/create.js";
import { subjects } from "../survey/programs.js";
import { compile } from "./index.js";
import { evaluated, exported, shown, specialize, STEPS, value } from "./support.js";

const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const once = (f: () => void): number => {
  const t0 = performance.now();
  f();
  return performance.now() - t0;
};
/** The first run, and the median once the host has settled. */
const timed = (f: () => void, runs: number): { first: number; settled: number } => {
  const first = once(f);
  for (let i = 0; i < runs; i++) f();
  return { first, settled: median(Array.from({ length: runs }, () => once(f))) };
};

for (const s of subjects) for (const { name, timed: input } of s.functions) {
  if (input === undefined) continue;
  const k = createKernelOf("machine");
  const written = exported(k, s.text).get(name)!;
  const args = [value(k, input)];
  const want = evaluated(k, written, [input]);
  const machine = timed(() => k.evaluate(k.expression(written, args), STEPS), 3).settled;
  console.log(`${s.name} ${name}: machine ${machine.toFixed(1)} ms`);
  let special = written;
  const specializing = once(() => { special = specialize(k, written, 50_000n)!; });
  for (const [how, f] of [["as written", written], ["specialized", special]] as const) {
    let c = compile(k, f);
    const compiling = once(() => { c = compile(k, f); });
    if (!c.ok) throw new Error(c.reason);
    const { call } = c;
    const a = call(args, STEPS);
    if (shown(k, a.value, a.refuted) !== want) throw new Error("the answers differ");
    if (a.by === "machine") {
      console.log(`  ${how}: left to the machine, ${a.why}`);
      continue;
    }
    const t = timed(() => void call(args, STEPS), 30);
    console.log(`  ${how}, by ${a.by}: ${t.settled.toFixed(3)} ms, ${Math.round(machine / t.settled)}x (${how === "specialized" ? `specializing ${specializing.toFixed(1)} ms, ` : ""}compiling ${compiling.toFixed(1)} ms)`);
  }
}
