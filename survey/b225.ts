// Allegro's backlog item B-225, reached by a small program: a value put off forgets how many
// undecided conditions it was written under, so a function's call to itself in it is opened
// without end. `survey/b225.patch` mends it, and is applied to the kernel here (`UPSTREAM.md`).
//
//   npx tsx survey/b225.ts

import { applied, specialized } from "./specialized.js";

const BYTE = "byte(t, at) => if at * 8 >= bits.length(t) then 0 - 1 else bits.int(bits.slice(t, at * 8, 8))\n";
const cases = {
  "needed at once": `${BYTE}run(t, at) => if byte(t, at) == 32 then 1 + run(t, at + 1) else 0\nexport f(t) => run(t, 0)\n`,
  "put off in an entry": `${BYTE}run(t, at) => if byte(t, at) == 32 then more(run(t, at + 1)) else {n: 0}\nmore(rest) => {n: rest.n + 1}\nexport f(t) => run(t, 0).n\n`,
};
for (const [name, text] of Object.entries(cases)) {
  const m = specialized({ name, text, functions: [] }, "f", [20_000]);
  const { made } = m;
  const same = made !== undefined && ["", " ", "   x", "x"].every((x) => applied(m.k, m.written, x).answer === applied(m.k, made, x).answer);
  console.log(`${name}: ${made === undefined ? "NOT MADE" : same ? "made, same answers" : "made, ANSWERS DIFFER"}, ${m.steps} steps`);
}
