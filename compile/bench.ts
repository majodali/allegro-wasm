// The plain loop on the machine and compiled. Run it with nothing beside it.
//
//   npm run bench

import { createKernelOf } from "../next/kernel/create.js";
import { compile } from "./index.js";
import { exported, shown, specialize, STEPS, value } from "./support.js";

const median = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const timed = (f: () => void, runs: number): number => {
  for (let i = 0; i < runs; i++) f();
  return median(Array.from({ length: runs }, () => {
    const t0 = performance.now();
    f();
    return performance.now() - t0;
  }));
};

const k = createKernelOf("machine");
const total = exported(k, "sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nexport total(n, from) => sum(1, n, from)\n").get("total")!;
const t0 = performance.now();
const special = specialize(k, total)!;
const t1 = performance.now();
const c = compile(k, special);
const t2 = performance.now();
if (!c.ok) throw new Error(c.reason);
console.log(`specializing ${(t1 - t0).toFixed(2)} ms, compiling ${(t2 - t1).toFixed(2)} ms, the first time each is done`);
// The second total starts beyond what a number holds exactly, so the loop runs on BigInt.
for (const [way, from] of [["numbers", 0n], ["bigint", 2n ** 60n]] as const) {
  const args = [value(k, 100_000n), value(k, from)];
  let [a, b] = ["", ""];
  const machine = timed(() => {
    const r = k.evaluate(k.expression(total, args), STEPS);
    a = shown(k, k.current(r.value), r.refuted);
  }, 5);
  const ours = timed(() => {
    const r = c.call(args);
    if (r.by !== way) throw new Error(`answered by ${r.by}`);
    b = shown(k, r.value, r.refuted);
  }, 100);
  if (a !== b) throw new Error("the answers differ");
  console.log(`loop of 100,000 by ${way}: machine ${machine.toFixed(1)} ms, compiled ${ours.toFixed(3)} ms, ${Math.round(machine / ours)}x`);
}
console.log(c.source("numbers"));
