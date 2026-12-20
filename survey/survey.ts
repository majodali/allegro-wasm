// Step 1 of the plan: what `specialize` leaves of the programs to be made fast, whether it
// answers as the function written does, and what stands in the way of compiling it.
//
//   npm run survey               the inventory; the functions made go to survey/made/
//   npm run survey -- --time     the times instead; run it with nothing beside it

import * as fs from "node:fs";
import * as path from "node:path";
import type { Value } from "../next/kernel/interface.js";
import type { Fn, V } from "../next/kernel/values.js";
import { inventory, plain, show } from "./inventory.js";
import { subjects } from "./programs.js";
import { applied, specialized } from "./specialized.js";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[xs.length >> 1];

const time = process.argv.includes("--time");
let wrong = 0;
for (const subject of subjects)
  for (const f of subject.functions) {
    const m = specialized(subject, f.name);
    const head = `${subject.name}.${f.name}`;
    if (m.made === undefined) {
      // A finding of the survey, not a failure of it. What is there to compile is then the function as written.
      console.log(`== ${head}: NOT MADE (${m.why}) within ${m.budget} steps, after ${m.ms.toFixed(0)} ms. As written:`);
      if (!time) console.log(JSON.stringify(inventory(plain(m.written as unknown as V) as Fn), null, 1));
      continue;
    }
    if (time) {
      if (f.timed === undefined) continue;
      const run = (g: Value): { ms: number; steps: number; answer: string } => {
        const first = applied(m.k, g, f.timed!);
        return { ms: median(Array.from({ length: 5 }, () => applied(m.k, g, f.timed!).ms)), steps: first.steps, answer: first.answer };
      };
      const [w, s] = [run(m.written), run(m.made)];
      const good = w.answer === s.answer && /^[0-9]+:/.test(w.answer);
      if (!good) wrong++;
      console.log(`${head}: written ${w.ms.toFixed(1)} ms, ${w.steps} steps; made ${s.ms.toFixed(1)} ms, ${s.steps} steps; ${(w.ms / s.ms).toFixed(2)}x; specializing ${m.ms.toFixed(0)} ms, ${m.steps} steps; ${good ? "same answer" : "ANSWERS DIFFER " + w.answer.slice(0, 60) + " / " + s.answer.slice(0, 60)}`);
      continue;
    }
    const fn = plain(m.made as unknown as V) as Fn;
    const tries = f.tries.map((x) => ({ x, w: applied(m.k, m.written, x), s: applied(m.k, m.made!, x) }));
    const bad = tries.filter((t) => t.w.answer !== t.s.answer || !/^[0-9]+:/.test(t.w.answer));
    wrong += bad.length;
    const text = show(fn, 0);
    fs.mkdirSync(path.join(HERE, "made"), { recursive: true });
    fs.writeFileSync(path.join(HERE, "made", `${head}.txt`), text + "\n");
    console.log(`== ${head}: made within ${m.budget} (${m.steps} steps, ${m.ms.toFixed(0)} ms), ${text.split("\n").length} lines; ${bad.length === 0 ? `answers as written on ${tries.length} inputs` : "ANSWERS DIFFER OR FAIL: " + JSON.stringify(bad.map((b) => [String(b.x), b.w.answer.slice(0, 80), b.s.answer.slice(0, 80)]))}`);
    console.log(JSON.stringify({ counts: m.counts, ...inventory(fn) }, null, 1));
  }
if (wrong > 0) process.exitCode = 1;
