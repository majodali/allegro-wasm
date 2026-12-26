// The surveyed programs on the machine and compiled, and whole programs on the machine alone and calling
// compiled code. Run it with nothing beside it.
//
//   npm run bench

import { emitTimed, flatInput, read, runNew, SPEED_DIR, withInput, withSizes } from "../next/corpus/speed/programs.js";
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

/** Whole programs, from the kernel's making to the last line, compiling included: the median of five runs after one. */
const typed = read(`${SPEED_DIR}/typed.alg`);
const programs = {
  "loop, 100,000 turns": "capability output\nsum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\noutput.write(int.text(sum(1, 100000, 0)))\n",
  "parser, 64 terms": withInput(read(`${SPEED_DIR}/parser.alg`), flatInput(64)),
  "typed halving, 8,192": withSizes(typed, { squares: 1, letters: 1, halving: 8192 }),
  "typed squares, 2,048": withSizes(typed, { squares: 2048, letters: 1, halving: 1 }),
  "typed letters, 2,048": withSizes(typed, { squares: 1, letters: 2048, halving: 1 }),
  "a sum 30,000 calls deep": "capability output\nsum(n) => if n == 0 then 0 else n + sum(n - 1)\noutput.write(int.text(sum(30000)))\n",
  "3,000 terms of an endless stream": "capability output\nfrom(n) => {head: n, tail: from(n + 1)}\nat(s, i) => if i == 0 then s.head else at(s.tail, i - 1)\noutput.write(int.text(at(from(1), 3000)))\n",
  "four short lines": "capability output\nf(x) => x * 3 + 1\ng(i, n) => if i > n then 0 else 1 + g(i + 1, n)\noutput.write(int.text(f(1)))\noutput.write(int.text(g(1, 10)))\n",
  "300 functions made, each called 200 times": "capability output\nsum(f, i, acc) => if i == 0 then acc else sum(f, i - 1, acc + f(i))\ngo(i) =>\n  output.write(int.text(sum((x) => x * i + 1, 200, 0)))\n  if i == 0 then 0 else go(i - 1)\ngo(299)\n",
  "300 functions made that call themselves 200 times": "capability output\ngo(i) =>\n  add(n, acc) => if n == 0 then acc else add(n - 1, acc + i)\n  output.write(int.text(add(200, 0)))\n  if i == 0 then 0 else go(i - 1)\ngo(299)\n",
  "3,000 functions made and handed over": "capability output\ntwice(f, x) => f(f(x))\ngo(i, acc) => if i == 0 then say(acc) else go(i - 1, twice((x) => x + i, acc))\nsay(n) => output.write(int.text(n))\ngo(3000, 0)\n",
  "a primitive handed over, 100,000 turns": "capability output\nfold(f, i, acc) => if i == 0 then acc else fold(f, i - 1, f(acc, i))\noutput.write(int.text(fold(int.add, 100000, 0)))\n",
  "a function handed over, 100,000 turns": "capability output\nfold(f, i, acc) => if i == 0 then acc else fold(f, i - 1, f(acc, i))\noutput.write(int.text(fold((a, b) => a + b, 100000, 0)))\n",
};
console.log("whole programs: machine, calling compiled code");
for (const [name, text] of Object.entries(programs)) {
  const { program } = emitTimed(text);
  const said: string[] = [];
  const ms: number[] = [];
  for (const variant of ["machine", "compiled"]) {
    const runs: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await runNew(program, () => createKernelOf(variant));
      if (i > 0) runs.push(r.ms);
      said.push(r.lines.join("\n"));
    }
    ms.push(median(runs));
  }
  if (new Set(said).size !== 1) throw new Error(`${name}: the lines differ`);
  console.log(`  ${name}: ${ms[0].toFixed(1)} ms, ${ms[1].toFixed(1)} ms`);
}
