// The machine calling compiled code (enter.ts): whole programs do what they do on the machine alone.
// The corpus is run so in corpus.test.ts, and every function the other tests compare is too (support.ts).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { programFiles, readUnder, runProgram } from "../next/corpus/allegretto.js";
import { emitTimed, flatInput, read, ROOT, SPEED_DIR, withInput, withSizes } from "../next/corpus/speed/programs.js";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Observed, Value } from "../next/kernel/interface.js";
import { machineWith, Needed } from "../next/kernel/machine.js";
import { Lazy, Struct, type V } from "../next/kernel/values.js";
import { launch } from "../next/launch/launcher.js";
import { output } from "../next/launch/output.js";
import { shipped } from "../next/prims/index.js";
import { createCompiling, enteredBy } from "./enter.js";
import { compile } from "./index.js";
import { claimsDiffer, exported, shown, STEPS, value } from "./support.js";

/** Every function is compiled at its first call here, so that the hand-over is tried in as many places as may be. */
const kernelOf = (variant: string): Kernel => (variant === "compiled" ? createCompiling(0) : createKernelOf(variant));

async function ran(text: string, variant: string, budget?: number) {
  let k: Kernel | undefined;
  const { lines, end, ...rest } = await launch({
    createKernel: () => (k = kernelOf(variant)),
    program: emitTimed(text).program,
    configuration: { ceiling: ["output"], ...(budget === undefined ? {} : { steps: budget }) },
    target: { capabilities: [output], primitives: shipped },
  });
  const { steps, ...how } = end as typeof end & { steps?: number };
  return { did: { lines, how }, steps: steps ?? 0, entered: enteredBy(k!), claims: rest.result!.claims };
}
/** Runs a program on the machine alone and calling compiled code. It must do the same, in no more steps, and so also with a budget of as many as the machine took. */
async function same(text: string) {
  const [alone, calling] = [await ran(text, "machine"), await ran(text, "compiled")];
  assert.deepEqual(calling.did, alone.did);
  assert.deepEqual(claimsDiffer(alone.claims, calling.claims), []);
  assert.ok(calling.steps <= alone.steps, `${calling.steps} steps, and ${alone.steps} on the machine alone`);
  assert.deepEqual((await ran(text, "compiled", alone.steps)).did, alone.did);
  return { ...calling.entered!, entered: calling.entered!, claims: alone.claims, lines: alone.did.lines, end: alone.did.how, share: calling.steps / alone.steps };
}
const program = (text: string): string => `capability output\n${text}\n`;

test("the speed programs are answered by compiled code, and no work is done twice", async () => {
  const typed = read(`${SPEED_DIR}/typed.alg`);
  const loop = await same(program("sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\noutput.write(int.text(sum(1, 20000, 0)))"));
  assert.ok(loop.share < 0.21);
  const parser = await same(withInput(read(`${SPEED_DIR}/parser.alg`), flatInput(8)));
  assert.ok(parser.share < 0.25);
  const halving = await same(withSizes(typed, { squares: 1, letters: 1, halving: 1024 }));
  assert.ok(halving.share < 0.35);
  assert.deepEqual(Object.keys(halving.left), ["an argument it needs may perform an effect or wait"]);
  // Too deep for the host's stack: the machine makes the first calls, and compiled code answers one of those after.
  const squares = await same(withSizes(typed, { squares: 2048, letters: 1, halving: 1 }));
  assert.ok(squares.left["the host's stack ran out"] <= 40 && squares.share < 0.5, `${squares.share}`);
});

test("what nothing reads is not worked out", async () => {
  const entry = await same(program("spin(n) => spin(n + 1)\nbox(n) => {a: n, b: spin(n)}\noutput.write(int.text(box(1).a))"));
  assert.deepEqual([entry.lines, entry.left["its answer has an entry put off"]], [["1"], 1]);
  const argument = await same(program("spin(n) => spin(n + 1)\nfirst(a, b) => a + 1\noutput.write(int.text(first(1, spin(1))))"));
  assert.deepEqual([argument.lines, argument.answered], [["2"], 1]);
  const refuted = await same(program("box(n) => {a: n, b: n / 0}\nfirst(a, b) => a\noutput.write(int.text(first(box(7).a, 1 / 0)))"));
  assert.deepEqual(refuted.lines, ["7"]);
  const stream = await same(program("from(n) => {head: n, tail: from(n + 1)}\nat(s, i) => if i == 0 then s.head else at(s.tail, i - 1)\noutput.write(int.text(at(from(1), 30)))"));
  assert.deepEqual(stream.lines, ["31"]);
  // What was handed over and not read goes back as it was, still put off.
  const back = await same(program("spin(n) => spin(n + 1)\npair(a, b) => {a: a, b: b}\noutput.write(int.text(pair(3, spin(1)).a))"));
  assert.deepEqual([back.lines, back.left["its answer has an entry put off"]], [["3"], undefined]);
});

test("a refutation is told as the machine tells it", async () => {
  for (const text of [
    "f(n) => 10 / n\noutput.write(int.text(f(5)))\noutput.write(int.text(f(0)))",
    "small(n) =>\n  claim(n < 10)\n  n\noutput.write(int.text(small(3)))\noutput.write(int.text(small(30)))",
    "half(n) => n / 2\noutput.write(int.text(half(1 / 0)))",
  ]) {
    const { end, answered } = await same(program(text));
    assert.equal(end.kind, "refuted", text);
    if (!text.includes("half")) assert.ok(answered >= 1, text);
  }
});

const POS = "pos(n) =>\n  claim(n > 0)\n  n\n";
const SAY = "say(n) => output.write(int.text(n))\n";
const CHECKED = "checked =\n  claim(2 > 1)\n  5\n";
// `same` compares every claim, and what it rests on, with the machine's. The number is of those compiled code decided.
for (const [what, text, decided] of [
  ["in a loop", "pos(i, n) =>\n  claim(i <= n)\n  if i == n then i else pos(i + 1, n)\nsay(pos(1, 500))", 500],
  ["in a call that starts again for an argument", `${POS}f(a, b) => pos(a) + b.x\ng(n) => {x: n + 1}\nsay(f(3, g(4)))\nsay(f(3 + 1, g(5)))`, 2],
  ["in a call that starts again on whole integers", `${POS}f(a) => pos(a) * 9007199254740993 - 1\nsay(f(3))\nsay(f(5))`, 2],
  ["in a call that compiled code gives up", `${POS}f(a, b) => pos(a) / b\nsay(f(3, 1))\nsay(f(3, 0))`, 2],
  ["in an answer with an entry that nothing reads", `${POS}f(n) => {a: pos(n), b: pos(n + 1)}\nsay(f(3).a)`, 1],
  ["in a function handed over", `${POS}twice(f, x) => f(f(x))\nsay(twice(pos, 3))\nsay(twice(x => pos(x) - 1, 9))`, 4],
  ["in a value of the program, which the machine reads too", `${CHECKED}f(n) => n + checked\ng(n) => n * checked\nsay(f(1))\nsay(f(2))\nsay(g(3))\nsay(checked)`, 0],
  ["in a value of the program that is not read", `${CHECKED}f(n) => if n > 0 then n else checked\nsay(f(1))`, 0],
  ["in a value of the program read by a function handed over", `${CHECKED}add(n) => n + checked\ntwice(f, x) => f(f(x))\nsay(twice(add, 3))\nsay(twice(add, 4))`, 0],
  ["in an entry of a value of the program", `${POS}T = {a: pos(3), b: pos(0 - 1)}\nf(n) => T.a + T.a + n\nsay(f(1))\nsay(f(2))\nsay(T.a)`, 1],
  ["in a value written in a function, at each call", `${POS}f(n) => {a: pos(3), b: 2}.a + n\nsay(f(1))\nsay(f(2))`, 2],
  ["in a name read twice", "f(n) =>\n  a =\n    claim(n > 0)\n    n * 2\n  if n > 5 then a + a else 1\nsay(f(3))\nsay(f(8))", 1],
  ["in what a function made at a run reads", `${POS}mk(n) =>\n  a = pos(n)\n  (y => a + y)\nuse2(f) => f(1) + f(2)\nsay(use2(mk(3)))\ng = mk(6)\nsay(g(1))\nsay(use2(g))\nsay(g(2))`, 2],
  ["of the machine, on what an answer rests on", "f(n) => n + 1\ng(n) => n * 3 / 2\nclaim(f(g(2)) == 4)\nclaim(f({a: g(4)}.a) == 7)\nx = f(4)\nclaim(x == 5)\nsay(x)", 0],
  ["of the machine, on what a value of the program read before rests on", "six =\n  claim(2 * 3 > 1)\n  6\nf(n) => n + six\nsay(f(1))\nclaim(f(2) == 8)", 0],
  ["in a value of the program that calls a function handed over", `${POS}twice(f, x) => f(f(x))\nx = twice(pos, 3)\nf(n) => n + x\nsay(f(1))\nsay(f(2))\nsay(x)`, 2],
  ["in a name inside a value of the program", "ten =\n  a =\n    claim(2 > 1)\n    5\n  a + a\nf(n) => n + ten\nsay(f(1))\nsay(f(2))\nsay(ten)", 0],
  ["in a value of the program, by a function that is called on the way and also handed over", `${POS}over(n) => pos(n) + 1\nskips(f, n) => over(n) * 2\nx = skips(over, 3)\nf(n) => n + x\nsay(f(1))\nsay(f(2))\nsay(x)`, 1],
  ["in an argument that a function made at a run holds", `${POS}mk(a) => (y => a + y)\ng = mk(pos(3))\nsay(g(1))\nsay(g(2))`, 1],
  ["where specializing left it to wait", "f(m, n) =>\n  claim(n > m)\n  n\ng = specialize(n => f(3, n), 1000)\nsay(g(7))\nsay(g(8))", 2],
  ["on what its arguments rest on", "g(n) => n * 3 / 2\nf(n) =>\n  claim(n > 0)\n  n + 1\nx = g(4)\nsay(f(x))\nsay(f(g(6)))", 2],
] as const) test(`a claim is counted as the machine counts it, ${what}`, async () => {
  const s = await same(program(SAY + text));
  assert.ok(s.answered >= 1);
  assert.equal(s.entered.claims, decided);
});

test("a claim is no weaker for what its call may rest on, and no stronger for what it does", async () => {
  const read = "f(n) => if n > 5 then n + x else n\ng(n) =>\n  claim(n + x > 0)\n  n\nsay(x)\nclaim(f(2) == 2)\nclaim(f(8) > 8)\nclaim(f(3) == 3)\nsay(g(1))";
  const words = async (x: string): Promise<number[][]> => (await same(program(`${SAY}${x}\n${read}`))).claims.map((c) => [c.decided, c.sampled, c.assumed]);
  const sampled = await words("x = if sample(n => n == n, [0, 1]) then 7 else 8");
  assert.ok(sampled.some(([, n]) => n > 0) && sampled.some(([n]) => n > 0));
  const assumed = await words("x =\n  assume(1 == 1)\n  7");
  assert.ok(assumed.some(([, , n]) => n > 0) && assumed.some(([n]) => n > 0));
  await words("spin(n) => spin(n + 1)\nx = count(attempt(spin(1), 1000))");
});

test("a claim rests on the capability a value came from, handed over or read by the function", async () => {
  const text = `capability output\ncapability timer\nn <- timer.wait(1)\n${POS}reads(x) =>\n  claim(n > 0)\n  x\n${SAY}say(pos(n))\nsay(reads(5))\nsay(reads(6))\n// expect: 1\n// expect: 5\n// expect: 6\n// end: completed\n`;
  let k: Kernel | undefined;
  const run = (variant: string) => runProgram(text, "timed", readUnder(ROOT), () => (k = kernelOf(variant)));
  const [alone, calling] = [await run("machine"), await run("compiled")];
  assert.deepEqual([alone.problems, calling.problems], [[], []]);
  assert.deepEqual(claimsDiffer(alone.result!.claims, calling.result!.claims), []);
  assert.ok(enteredBy(k!)!.claims >= 2);
  assert.ok(alone.result!.claims.filter((c) => c.restsOn.some((r) => r.kind === "capability" && r.capability === "timer")).length >= 2);
});

test("a call that rests on a sample leaves the calls after it to compiled code, but for the next", async () => {
  const calls = [9, 2, 3, 4].map((n) => `claim(f(${n}, {v: x}) > 0)`).join("\n");
  const s = await same(program(`x = if sample(n => n == n, [0, 1]) then 7 else 8\nf(n, a) => if n > 5 then n + a.v else n\n${SAY}say(x)\n${calls}`));
  assert.deepEqual([s.left["it may rest on an assumption, a sample or a limit"], s.answered], [1, 4]);
});

test("a program that does not end is ended by its budget", async () => {
  const SPIN = "spin(n) => spin(n + 1)\n";
  for (const [text, budget] of [
    [`${SPIN}say(spin(1))`, 3_000_000],
    // Of numbers no longer exact, in turns, on the host's stack, and through functions handed over and made at a run.
    [`${SPIN}say(spin(9007199254740990))`, 100_000],
    ["a(n) => if n < 0 then 0 else b(n + 1)\nb(n) => a(n + 1)\nsay(a(1))", 100_000],
    ["deep(n) => 1 + deep(n + 1)\nsay(deep(1))", 200_000],
    ["go(f, n) => go(f, f(n))\nsay(go(x => x + 1, 1))", 100_000],
    ["self(f, n) => f(f, n)\nsay(self((g, n) => g(g, n + 1), 1))", 100_000],
    // What is put off, and what an argument is worked out for.
    [`${SPIN}f(n) =>\n  a = spin(n)\n  if n > 0 then a else 1\nsay(f(1))`, 100_000],
    [`${SPIN}f(a, b) => a + b\nsay(f(1, spin(1)))`, 100_000],
    // A text doubled at each turn, and a longer one compared at each.
    ["grow(t) => if bits.length(t) < 0 then t else grow(t ++ t)\noutput.write(grow(\"ab\"))", 1_000_000],
    ["long(t, n) => if n == 0 then t else long(t ++ t, n - 1)\neq(a, b, n) => if a == b then eq(a, b, n + 1) else n\nsay(eq(long(\"ab\", 18) ++ \"c\", long(\"ab\", 18) ++ \"c\", 0))", 1_000_000],
  ] as const) {
    const from = performance.now();
    const { did, steps } = await ran(program(`${SAY}output.write("first")\n${text}`), "compiled", budget);
    assert.deepEqual([did.lines, did.how.kind, steps], [["first"], "limit", budget], text);
    assert.ok(performance.now() - from < 10_000, text);
  }
});

test("whatever the budget, a program ends as on the machine or gets further", async () => {
  const text = program(`${SAY}${POS}sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + pos(i))\nbox(n) => {a: sum(1, n, 0), b: sum(1, n, 1)}\nsay(sum(1, 9, 0))\nsay(box(5).a)\nsay(sum(1, 20, 0))`);
  const whole = (await ran(text, "machine")).did.lines;
  let further = 0;
  for (let budget = 1; budget < 1200; budget += 13) {
    const [alone, calling] = [await ran(text, "machine", budget), await ran(text, "compiled", budget)];
    assert.ok(calling.steps <= budget && calling.did.lines.length >= alone.did.lines.length, `${budget}`);
    assert.deepEqual(calling.did.lines, whole.slice(0, calling.did.lines.length));
    if (alone.did.how.kind === "completed") assert.deepEqual(calling.did, alone.did);
    if (calling.did.lines.length > alone.did.lines.length) further++;
  }
  assert.ok(further > 10, `${further}`);
});

test("a budget of just the steps a call takes is enough", () => {
  const ends = (steps?: number) => {
    const k = kernelOf("compiled");
    const f = exported(k, "export f(i, n) => if i == n then i else f(i + 1, n)\n").get("f")!;
    const r = k.evaluate(k.expression(f, [value(k, 1n), value(k, 1_000n)]), steps === undefined ? {} : { steps });
    assert.equal(enteredBy(k)!.answered, r.ended === "complete" ? 1 : 0);
    return [r.ended, r.steps];
  };
  assert.deepEqual([ends(), ends(1_000), ends(999)], [["complete", 1_000], ["complete", 1_000], ["limit", 999]]);
});

test("long texts and lists that are copied cost steps, and no more than on the machine", () => {
  const took = (text: string, n: bigint): number => {
    const [alone, calling] = ["machine", "compiled"].map((variant) => {
      const k = kernelOf(variant);
      const r = k.evaluate(k.expression(exported(k, text).get("f")!, [value(k, n)]), STEPS);
      if (variant === "compiled") assert.equal(enteredBy(k)!.answered, 1, text);
      return { steps: r.steps, said: shown(k, k.current(r.value), r.refuted) };
    });
    assert.equal(calling.said, alone.said);
    assert.ok(calling.steps <= alone.steps, `${calling.steps} steps, and ${alone.steps} on the machine alone: ${text}`);
    return calling.steps;
  };
  // Doubled 16 times, and read: a step for each 64 bytes joined.
  assert.ok(took("long(t, n) => if n == 0 then t else long(t ++ t, n - 1)\nexport f(n) => text.byte(long(\"ab\", n), 70000)\n", 16n) > 1_500);
  // The same in a structure, where a join of short texts is not put off, and one of these is.
  assert.ok(took("long(r, n) => if n == 0 then r.t else long({t: r.t ++ r.t}, n - 1)\nexport f(n) => text.byte(long({t: \"ab\"}, n), 70000)\n", 16n) > 1_500);
  // Grown by a character 3,000 times: next to nothing but the turns.
  assert.ok(took("grow(t, n) => if n == 0 then t else grow(t ++ \"x\", n - 1)\nexport f(n) => text.byte(grow(\"\", n), 7)\n", 3_000n) < 3_200);
  // Two lists made from one of 6,400 entries: the second is a copy.
  const list = (made: string): number => took(`fill(l, n) => if n == 0 then l else fill(put(l, {}, n), n - 1)\nexport f(n) =>\n  l = fill([], n)\n  a = put(l, {}, 1)\n  b = put(l, {}, 2)\n  ${made}\n`, 6_400n);
  assert.equal(list("count(a) + count(b)") - list("count(a) + count(a)"), 100);
});

test("steps that came to nothing are forgotten when the next evaluation begins", () => {
  const k = kernelOf("compiled");
  const m = exported(k, "sum(i, n) => if i == n then i else sum(i + 1, n)\nspin(n) => spin(n + 1)\nexport lost(n) => if sum(1, n) > 0 then {a: n, b: spin(n)} else {}\nexport f(n) => sum(1, n)\n");
  const call = (name: string) => k.evaluate(k.expression(m.get(name)!, [value(k, 1_000n)]), { steps: 1_500 });
  call("lost");
  call("lost");
  assert.equal(enteredBy(k)!.answered, 2);
  assert.equal(call("f").ended, "complete");
});

test("work that comes to nothing is not charged, and is no more than the budget", async () => {
  // Each call goes round a hundred times, and then gives an entry put off, which is the machine's.
  const text = program(`${SAY}sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nbox(n) => if sum(1, 100, 0) > 0 then {a: n, b: spin(n)} else {a: 0, b: 0}\nspin(n) => spin(n + 1)\nsay(box(1).a)\nsay(box(2).a)\nsay(box(3).a)`);
  const free = await ran(text, "compiled");
  assert.ok((await ran(text, "machine")).steps > free.steps);
  assert.equal(free.entered!.left["no steps are left to it"], undefined);
  // With what it took as its budget it still ends, and compiled code is asked no more once as much was for nothing.
  const [tight, alone] = [await ran(text, "compiled", free.steps), await ran(text, "machine")];
  assert.deepEqual(tight.did, alone.did);
  // Each is started again for an entry that is not worked out yet: all it did before is done again.
  const again = program(`${SAY}sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nlast(s, i, x) => if i == 0 then s.head + x else last(s.tail, i - 1, x + sum(1, 50, 0))\nfrom(n) => {head: n, tail: from(n + 1)}\nsay(last(from(1), 60, 0))`);
  const [some, none] = [await ran(again, "compiled", (await ran(again, "machine")).steps), await ran(again, "machine")];
  assert.deepEqual(some.did, none.did);
  assert.ok(some.entered!.left["no steps are left to it"] > 0);
});

test("what waits goes on under what is left of its budget", () => {
  const did = (variant: string) => {
    const k = kernelOf(variant);
    const f = exported(k, "sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nexport f(c, n) => sum(1, n, 0) + sum(1, c, 0)\n").get("f")!;
    const c = k.cell();
    const r = k.evaluate(k.expression(f, [c, value(k, 100n)]), { steps: 2_000 });
    const a = k.fill(c, value(k, 1_000_000_000n));
    return { ended: [r.ended, a.ended, a.limited?.length], steps: r.steps + a.steps, answered: enteredBy(k)?.answered };
  };
  const [alone, calling] = [did("machine"), did("compiled")];
  assert.deepEqual([calling.ended, calling.steps], [alone.ended, 2_000]);
  assert.deepEqual([alone.ended, calling.answered], [["complete", "complete", 1], 1]);
});

test("a host that calls compiled code may give it a budget", () => {
  const k = kernelOf("machine");
  const f = compile(k, exported(k, "export f(i, n) => if i == n then i else f(i + 1, n)\n").get("f")!);
  assert.ok(f.ok);
  const args = [value(k, 1n), value(k, 1_000n)];
  assert.deepEqual([f.call(args, { steps: 1_000 }).ended, f.call(args, { steps: 999 }).ended], ["complete", "limit"]);
  const endless = f.call([value(k, 1n), value(k, 0n)], { steps: 5_000_000 });
  assert.deepEqual([endless.ended, endless.refuted, k.kind(endless.value), endless.by], ["limit", false, "expression", "numbers"]);
});

test("a claim rests on what a kept structure's entries rest on, whichever call read them first", async () => {
  // Only the machine multiplies here: what is compiled would list the primitive for its own sake.
  const made = `nine = id(attempted(2) * 9)\nattempted(n) => count(attempt([1, n], 1000)) - 1\nid(x) => x\n`;
  for (const [what, text, least = 3] of [
    ["an entry", "T = {a: nine, b: 1}\nf(t) => t.a + 1\nsay(f(T))\nclaim(f(T) == 10)\nsay(f(T))"],
    ["an entry deep in it", "T = {a: {b: {c: nine}}}\nf(t) => t.a.b.c + 1\ng(t) => t.b.c + 2\nsay(g(T.a))\nclaim(f(T) == 10)\nclaim(f(T) == 10)\nclaim(g(T.a) == 11)"],
    ["an entry of one given back", "wrap(t, n) => {in: t, n: n}\nT = {a: nine}\nf(w) => w.in.a + w.n\nW = wrap(T, 1)\nsay(f(W))\nclaim(f(W) == 10)\nclaim(f(wrap(T, 2)) == 11)"],
    ["one made there from another", "read(t) => {v: t.a + 0, l: [t.a + 1]}\nT = {a: nine}\nf(r) => r.v + get(r.l, 0)\nR = read(T)\nsay(f(R))\nclaim(f(R) == 19)"],
    ["a function in it", "T = {f: x => x / 2, n: 4}\nf(t) => t.f(t.n)\nsay(f(T))\nclaim(f(T) == 2)\nclaim(f({f: T.f, n: 8}) == 4)"],
    ["a sampled entry beside another", "T = {a: if sample(n => n == n, [0, 1]) then 7 else 8, b: 2}\nf(t, n) => if n > 5 then t.a else t.b\nsay(T.a)\nclaim(f(T, 1) == 2)\nclaim(f(T, 9) == 7)\nclaim(f(T, 2) == 2)\nclaim(f(T, 3) == 2)", 4],
    // The first call reads the inner one on its own, and then it is read in the outer one, before the entry is.
    ["an entry read after its structure was met in another", "T = {a: {b: nine, z: 1}}\ng(t) => t.z + 0\nf(t, n) => if n > 5 then t.a.b + n else t.a.z + n\nsay(g(T.a))\nsay(f(T, 1))\nclaim(f(T, 6) == 15)\nclaim(f(T, 7) == 16)"],
    ["a function read before that", "T = {a: {f: x => x / 2, z: 1}}\ng(t) => t.f(8)\nf(t) => t.a.f(4) + t.a.z\nsay(g(T.a))\nclaim(f(T) == 3)\nclaim(f(T) == 3)"],
    ["an entry only a later call reads", "T = {a: nine, b: 1}\nf(t, n) => if n > 5 then t.a else t.b\nsay(f(T, 1))\nclaim(f(T, 1) == 1)\nclaim(f(T, 9) == 9)"],
    ["an entry of a constant, that only a later call reads", "T = mk(1)\nmk(n) =>\n  claim(n > 0)\n  {a: n * 9, b: 1, c: spin(n)}\nspin(n) => spin(n + 1)\nf(n) => if n > 5 then T.a + n else T.b + n\nsay(f(1))\nclaim(f(1) == 2)\nclaim(f(6) == 15)"],
    ["a function in one made there", "T = {f: x => x / 2, g: x => x / 4}\npick(t, n) =>\n  r = {in: {f: if n > 0 then t.f else t.g}}\n  if r.in.f(8) > 0 then r else r\nf(r) => r.in.f(4)\nR = pick(T, 1)\nsay(f(R))\nclaim(f(R) == 2)\nclaim(f(pick(T, 0)) == 1)"],
  ] as [string, string, number?][]) {
    const s = await same(program(SAY + made + text));
    assert.ok(s.answered >= least, `${what}: ${s.answered}`);
    assert.ok(s.claims.every((c) => c.decided + c.sampled > 0), what);
  }
});

test("a structure kept for one way of holding integers is not given to the other", async () => {
  const s = await same(program(`${SAY}T = {a: 3000000000, l: [3]}\nf(t, n) => (t.a * n) / 1000 + get(t.l, 0)\nsay(f(T, 2))\nsay(f(T, 3000000001))\nsay(f(T, 2))\nsay(f(T, 3000000002))`));
  assert.ok(s.answered >= 4);
});

test("an argument with many entries is copied once, and not at each call", async () => {
  const from = performance.now();
  const lines = 1_500;
  const { did, entered } = await ran(program(`${SAY}fill(l, n) => if n == 0 then l else fill(put(l, {}, n), n - 1)\nL = fill([], 60000)\nat(l, i) => get(l, i) + 0\ngo(i) =>\n  say(at(L, i))\n  if i == 0 then 0 else go(i - 1)\ngo(${lines - 1})`), "compiled");
  assert.deepEqual([did.how.kind, did.lines.length, did.lines.at(-1)], ["completed", lines, "60000"]);
  assert.ok(entered!.answered >= lines);
  assert.ok(performance.now() - from < 5_000);
});

test("when a function is compiled, tried, and left alone for a while", async () => {
  const kernel = async (text: string, after?: number) => {
    let k: Kernel | undefined;
    const { lines, end } = await launch({
      createKernel: () => (k = createCompiling(after)),
      program: emitTimed(program(SAY + text)).program,
      configuration: { ceiling: ["output"] },
      target: { capabilities: [output], primitives: shipped },
    });
    assert.equal(end.kind, "completed", text);
    return { ...enteredBy(k!)!, lines };
  };
  // One that calls itself nowhere, at its ninth call. One that does, itself or through another, at its first.
  const calls = (n: number): string => Array.from({ length: n }, (_, i) => `claim(f(${i}) >= 0)`).join("\n");
  const once = "f(n) => n * 2\n";
  assert.deepEqual([(await kernel(once + calls(8))).compiled, (await kernel(once + calls(10))).answered], [0, 2]);
  assert.equal((await kernel(`f(n) => if n < 1 then 0 else f(n - 1)\n${calls(1)}`)).answered, 1);
  assert.equal((await kernel(`f(n) => if n < 1 then 0 else g(n - 1)\ng(n) => f(n - 1)\n${calls(1)}`)).answered, 1);
  // It calls one that does.
  assert.equal((await kernel(`f(n) => g(n) + 1\ng(n) => if n < 1 then 0 else g(n - 1)\n${calls(1)}`)).answered, 1);
  // Calls that come to nothing are tried ever less often. An answer ends that.
  const box = "f(n) => if n >= 0 then {a: n, b: spin(n)} else {a: n, b: 0}\nspin(n) => spin(n + 1)\n";
  const never = await kernel(`${box}${Array.from({ length: 64 }, (_, i) => `claim(f(${i}).a >= 0)`).join("\n")}`);
  assert.deepEqual([never.left["its answer has an entry put off"], never.answered], [6, 0]);
  const some = await kernel(`${box}${Array.from({ length: 12 }, (_, i) => `claim(f(${i === 5 ? -1 : i}).a > 0 - 9)`).join("\n")}`);
  // At 0, 2 and 5, which is answered, and then at 6, 8 and 11.
  assert.deepEqual([some.left["its answer has an entry put off"], some.answered], [5, 1]);
  // Recursion too deep for the host's stack is entered where what is left of it fits.
  const deep = await kernel("sum(n) => if n == 0 then 0 else n + sum(n - 1)\nsay(sum(30000))");
  assert.deepEqual([deep.lines, deep.answered >= 1, deep.asked < 29_000], [["450015000"], true, true]);
  // All of these are open at once when the first comes to nothing: the others are not started again.
  const open = await kernel("pair(a, b) => if b.n >= 0 then {l: [spin(a)], n: b.n + 1} else b\nspin(n) => spin(n + 1)\ngo(i) => if i == 0 then {n: 0} else pair(i, go(i - 1))\nsay(go(500).n)", 0);
  assert.ok((open.left["its answer has an entry put off"] ?? 0) < 30, JSON.stringify(open.left));
});

test("effects keep the order the machine gives them", async () => {
  const order = await same(program("say(t) =>\n  output.write(t)\n  t\nboth(a, b) => b ++ a\nlate(a, b) => if bits.length(b) > 0 then a ++ b else a\noutput.write(both(say(\"one\"), say(\"two\")))\noutput.write(late(say(\"three\"), say(\"four\")))"));
  assert.equal(order.lines.length, 6);
  assert.ok(order.left["an argument it needs may perform an effect or wait"] >= 2);
});

test("the machine performs nothing out of its order, whatever it is asked to work out", async () => {
  // It is asked for everything put off in the arguments, the last first, and then evaluates the call itself.
  let [needed, givenUp] = [0, 0];
  const asking = (): Kernel => machineWith(() => (_fn, _written, given, turn) => {
    const off = (v: V): Lazy[] => (v instanceof Lazy ? (v.done ? off(v.value) : v.busy ? [] : [v]) : v instanceof Struct ? v.entries.flatMap(([, e]) => (e instanceof Lazy && !e.done && !e.busy ? [e] : [])) : []);
    const last = turn > 20 ? undefined : given.flatMap(off).at(-1);
    if (last === undefined) return undefined;
    needed++;
    return new Needed(last, () => void givenUp++);
  });
  const order = await launch({
    createKernel: asking,
    program: emitTimed(program("say(t) =>\n  output.write(t)\n  t\nboth(a, b) => a ++ b\noutput.write(both(say(\"one\"), say(\"two\")))")).program,
    configuration: { ceiling: ["output"] },
    target: { capabilities: [output], primitives: shipped },
  });
  assert.deepEqual(order.lines, ["one", "two", "onetwo"]);
  // An argument waits for an input: what the function does before it needs that is done at once.
  const waits = "capability output\ninput n\nshow(a) =>\n  output.write(\"first\")\n  output.write(int.text(a))\nshow(n + 1)\n// expect: first\n// later: n = 4\n// expect: 5\n// end: completed\n";
  for (const createKernel of [() => kernelOf("machine"), () => kernelOf("compiled"), asking]) assert.deepEqual((await runProgram(waits, "waits", readUnder(ROOT), createKernel)).problems, []);
  // An argument nothing needs may be endless, or its refutation be told: only programs that wait or write are run.
  const wrong: string[] = [];
  for (const file of programFiles(ROOT).filter((f) => /wait|effects|timer|order|phases/.test(f))) {
    const run = await runProgram(fs.readFileSync(`${ROOT}/${file}`, "utf8"), file, readUnder(ROOT), asking);
    if (run.problems.length > 0) wrong.push(`${file}: ${run.problems[0]}`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(needed >= 20 && givenUp >= 10, `${needed}, ${givenUp} given up`);
});

const integer = (k: Kernel, v: Value): number => Number(new DataView(k.bitsOf(k.current(v)).bytes.slice().buffer).getBigInt64(0));
test("an attempt's budget is the machine's to count, and only that", () => {
  const sum = "spin(n) => spin(n + 1)\nsum(n) => if n == 0 then 0 else n + sum(n - 1)\n";
  const did = (variant: string, text: string) => {
    const k = kernelOf(variant);
    const r = k.evaluate(k.expression(exported(k, sum + text).get("f")!, [value(k, 9n)]), STEPS);
    return { said: shown(k, k.current(r.value), r.refuted), answered: enteredBy(k)?.answered };
  };
  const text = "export f(n) => [attempt(spin(n), 1000), attempt(sum(n), 5), attempt(sum(n), 1000)]\n";
  const [alone, calling] = [did("machine", text), did("compiled", text)];
  assert.equal(calling.said, alone.said);
  // Two that ended at their limit, and one that did not. None is answered by compiled code.
  assert.deepEqual([alone.said.split("`limit").length, calling.answered], [3, 0]);
  // After an attempt, it answers again.
  assert.equal(did("compiled", "export f(n) => count(attempt(spin(n), 1000)) + sum(n)\n").answered, 1);

  // An attempt that waits is left, and is still one when it goes on.
  const k = kernelOf("compiled");
  const c = k.cell();
  const f = exported(k, `${sum}export f(c, n) => count(attempt(if c == 1 then spin(n) else {}, 1000)) + sum(n)\n`).get("f")!;
  const r = k.evaluate(k.expression(f, [c, value(k, 9n)]), STEPS);
  assert.equal(enteredBy(k)!.answered, 1);
  k.fill(c, value(k, 1n));
  assert.equal(k.advance().ended, "complete");
  assert.ok(integer(k, r.value) > 45);
  assert.equal(enteredBy(k)!.answered, 1);
});

test("a host that listens is told every call, and a slice still pauses", () => {
  const told = (variant: string): string[] => {
    const k = kernelOf(variant);
    const f = exported(k, "sum(n) => if n == 0 then 0 else n + sum(n - 1)\nexport f(n) => sum(n)\n").get("f")!;
    const seen: string[] = [];
    k.observe((x: Observed) => void seen.push(`${x.kind} ${x.steps}`));
    k.evaluate(k.expression(f, [value(k, 10n)]), STEPS);
    return seen;
  };
  assert.deepEqual(told("compiled"), told("machine"));
  assert.ok(told("machine").length > 20);
  const k = kernelOf("compiled");
  const spin = exported(k, "export spin(n) => spin(n + 1)\n").get("spin")!;
  assert.equal(k.evaluate(k.expression(spin, [value(k, 1n)]), { slice: 500 }).ended, "paused");
});

/** Each turn makes a function, and hands it over or calls it. It prints at each, so the machine makes the turns. */
const turns = (body: string, n = 12): string => program(`${SAY}twice(f, x) => f(f(x))\nnine = id(attempted(2) * 9)\nattempted(n) => count(attempt([1, n], 1000)) - 1\nid(x) => x\ngo(i) =>\n${body.split("\n").map((l) => `  ${l}`).join("\n")}\n  if i == 0 then 0 else go(i - 1)\ngo(${n})`);
const ANEW = "what it was handed is not compiled: it is made anew at each call";

test("a function made anew at each turn is compiled by itself once, and then as one with those after it", async () => {
  const go = (turn: string) => same(program(`twice(f, x) => f(f(x))\ngo(i, acc) => if i == 0 then say(acc) else go(i - 1, ${turn})\nsay(n) => output.write(int.text(n))\ngo(300, 0)`));
  const called = await go("((x) => x + i)(acc)");
  assert.deepEqual([called.lines, called.compiled <= 5, called.answered >= 299], [["45150"], true, true]);
  const handed = await go("twice((x) => x + i, acc)");
  assert.deepEqual([handed.lines, handed.compiled <= 5, handed.answered >= 299, handed.left[ANEW]], [["90300"], true, true, undefined]);
});

test("what is made in a body reads its own values, whatever they are and whichever were made before it", async () => {
  // `asked`: how many turns, of 13, are surely answered.
  for (const [what, body, least = 12] of [
    ["a parameter", "say(twice((x) => x * i + 1, 3))"],
    ["two, one of them twice", "f(a, b) => (x) => x * a + b * a\nsay(twice(f(i, i * 2), 3))"],
    ["a function", "h(g) => (x) => g(x) + 1\nsay(twice(h((x) => x * i), 3))"],
    ["a structure", "h(t) => (x) => x * t.a + get(t.l, 1)\nsay(twice(h({a: i, l: [0, i + 1]}), 3))"],
    ["a name of the block", "k = i * i + 1\nsay(twice((x) => x + k, 3))"],
    ["a function of the block, that calls itself", "add(n, acc) => if n == 0 then acc else add(n - 1, acc + i)\nsay(add(5, 0))\nsay(twice((x) => add(3, x), 1))"],
    ["two of the block that call each other", "a(n) => if n < 1 then i else b(n - 1) + 1\nb(n) => if n < 1 then 0 - i else a(n - 1) + 2\nsay(a(7))\nsay(b(8))"],
    ["a name hidden inside it", "k = i + 1\nh(x) =>\n  m = x + k\n  g(k) => k * m\n  g(x) + k\nsay(twice(h, 2))"],
    ["one made in one made there", "h(a) => (x) => twice((y) => y * a + i, x)\nsay(twice(h(i + 1), 1))"],
    ["integers above 2^53", "h(n) => (x) => x + n * n\nsay(twice(h(if i % 2 == 0 then i else 3000000000 + i), 1))"],
    ["what is not of one kind", "h(v) => (x) => if i % 2 == 0 then x + v else bits.length(v) + x\nsay(twice(h(if i % 2 == 0 then i else \"abc\"), 1))"],
    ["what is never read may not end", "spin(n) => spin(n + 1)\nh(v) => (x) => if x < 0 then v else x + i\nsay(twice(h(spin(1)), 1))"],
    ["what it made is a structure of its own", "h(a) => (x) => {n: x.n + a, w: {i: a}}\nf(g) => twice(g, {n: 1}).n\nsay(f(h(i)))"],
  ] as [string, string, number?][]) {
    const s = await same(turns(body));
    assert.equal(s.end.kind, "completed", what);
    assert.ok(s.answered >= least, `${what}: ${s.answered} ${JSON.stringify(s.left)}`);
    assert.equal(s.left[ANEW], undefined, what);
    // Only what makes the function, whose answer is one made there.
    assert.ok((s.left["it refuses, or was given what compiled code does not take"] ?? 0) <= 4, what);
  }
  // One of them refutes: the machine says which, and why.
  const refuted = await same(turns("say(twice((x) => x / (i - 4) + 1, 90))"));
  assert.equal(refuted.lines.length, 8);
});

test("a claim rests on what the function handed to it has of its own, whichever call read it first", async () => {
  // The first turn makes the one that is compiled by itself. It has neither: claims are told by place, for all turns.
  const own = await same(turns("h(v) => (x) => if x > 5 then v + x else x\nf = h(if i % 3 == 1 then nine else i)\nsay(twice(f, 1))\nclaim(twice(f, 2) == 2)\nclaim(twice(f, 9) > 0)\nclaim(twice(f, 8) > 0)\nclaim(twice(f, 2) == 2)"));
  assert.ok(own.answered >= 30);
  const fn = await same(turns("h(g) => (x) => if x > 5 then g(x) else x\nf = h(if i % 2 == 1 then (x) => x / 2 else (x) => x + 1)\nsay(twice(f, 2))\nclaim(twice(f, 2) == 2)\nclaim(twice(f, 9) > 0)"));
  assert.ok(fn.answered >= 20);
  const held = await same(turns("h(v) => (x) => v.a + x\nT = {f: h({a: nine + i}), b: 1}\nuse_it(t, x) => if x > 5 then t.f(x) else t.b\nclaim(use_it(T, 1) == 1)\nclaim(use_it(T, 9) > 0)\nclaim(use_it(T, 9) > 0)"));
  assert.ok(held.answered >= 30);
  // One that rests on a sample leaves those after it to compiled code.
  const sampled = await same(turns("h(v) => (x) => if x > 5 then v + x else x\nf = h(if i == 9 then (if sample(n => n == n, [0, 1]) then 7 else 8) else i)\nclaim(twice(f, 9) > 0)"));
  assert.ok(sampled.answered >= 10);
});

test("a claim written in a function made in a body is counted once for all that are made of it", async () => {
  const s = await same(turns("f(x) =>\n  claim(x > 0 - i)\n  x + i\nsay(twice(f, 3))\nsay(twice((x) => id(f(x)), 4))", 30));
  assert.equal(s.claims.find((c) => c.decided === 124)?.refuted, 0);
  assert.ok(s.claims.length === 4 && s.answered >= 60 && s.left[ANEW] === undefined, JSON.stringify(s.left));
});

test("the functions made with a primitive are compiled as one, whichever it is", async () => {
  const few = await same(turns("h(p) => (x) => p(x, i)\nsay(twice(h(int.add), 3))", 8));
  assert.ok(few.answered >= 8);
  const many = await same(turns("h(p) => (x) => p(x, i)\nsay(twice(h(if i % 2 == 0 then int.add else int.sub), 3))", 40));
  assert.ok(many.left[ANEW] === undefined && many.answered >= 40 && many.compiled < 12, `${many.compiled} ${JSON.stringify(many.left)}`);
  // Called by the machine itself.
  const called = await same(turns("h(p) => (x) => p(x, i)\nf = h(int.add)\nsay(f(3))", 40));
  assert.ok(called.answered >= 4 && called.compiled < 12, `${called.compiled}`);
});

test("a primitive handed over is called in compiled code, and an effect or an order of effects is not", async () => {
  const fold = await same(program(`fold(f, i, acc) => if i == 0 then acc else fold(f, i - 1, f(acc, i))\n${SAY}say(fold(int.add, 100, 0))\nsay(fold(int.mul, 15, 1))\nsay(fold(int.sub, 9, 100))`));
  assert.deepEqual(fold.lines, ["5050", "1307674368000", "55"]);
  assert.ok(fold.answered >= 3 && fold.share < 0.5, `${fold.answered} ${fold.share}`);
  // One that performs an effect may be handed over where nothing needs it. Where it is needed the call is the machine's.
  const held = await same(program(`pick(c, f, x) => if c then x else f(x)\n${SAY}say(pick(true, output.write, 3))\npick(false, output.write, "called")`));
  assert.deepEqual(held.lines, ["3", "called"]);
  assert.ok(held.answered >= 1);
  assert.deepEqual([Object.keys(held.left), held.not], [["an argument it needs may perform an effect or wait"], { "it performs an effect: output.write": 1 }]);
});

test("what a function handed over gives does not pile up in a long loop where it takes little work", async () => {
  const fold = "fold(f, i, acc) => if i == 0 then acc else fold(f, i - 1, f(acc, i))\n";
  const over = "over(f, l, i, acc) => if i == count(l) then acc else over(f, l, i + 1, f(acc, l[i]))\nlist(i, l) => if i == 0 then l else list(i - 1, put(l, [], i))\n";
  for (const [text, lines] of [
    [`${fold}${SAY}say(fold(int.add, 20000, 0))`, ["200010000"]],
    [`${fold}${SAY}say(fold((a, b) => if b > 5 then a + 1 else a - b, 20000, 7))`, ["19987"]],
    [`${fold}${SAY}go(k) => fold((a, b) => a + b * k, 20000, 0)\nsay(go(3))\nsay(go(4))\nsay(go(5))`, ["600030000", "800040000", "1000050000"]],
    [`${over}${SAY}say(over(int.add, list(20000, []), 0, 0))`, ["200010000"]],
  ] as const) {
    const s = await same(program(text));
    assert.deepEqual([s.lines, s.answered >= 1, s.share < 0.35], [lines, true, true], `${text}: ${s.share} ${JSON.stringify(s.left)}`);
  }
});

test("calls that wait for a call inside them are no failures", async () => {
  // Each turn needs what the turn before gives, so that all are open at once.
  const { answered, lines } = await same(program("add(x, i) => x + i\ngo(i, acc) => if i == 0 then say(acc) else go(i - 1, add(acc, i))\nsay(n) => output.write(int.text(n))\ngo(300, 0)"));
  assert.deepEqual([lines, answered >= 299], [["45150"], true]);
});

test("a call that needs very many arguments worked out goes to the machine", async () => {
  const s = await same(program("from(n) => {head: n, tail: from(n + 1)}\nat(s, i) => if i == 0 then s.head else at(s.tail, i - 1)\noutput.write(int.text(at(from(1), 500)))"));
  // It starts again 173 times in all. With nothing but the limit for one call, it would be 503.
  assert.deepEqual([s.lines, s.left["it starts again too often"] >= 1, s.needed < 300], [["501"], true, true]);
});

test("an effect that an argument reaches is seen before the argument is worked out", async () => {
  const s = await same(program("say(t) =>\n  output.write(t)\n  t\ninner(b) => b ++ b\nouter(a) => inner(a ++ \"!\")\noutput.write(outer(say(\"one\")))"));
  assert.deepEqual([s.lines, s.needed], [["one", "one!one!"], 0]);
});

test("a cell filled later is waited for, and read once it is filled", () => {
  const k = kernelOf("compiled");
  const f = exported(k, "inner(a, b) => a * 2 + b\nexport f(c, b) => inner(c + 1, b)\n").get("f")!;
  const c = k.cell();
  const r = k.evaluate(k.expression(f, [c, value(k, 1n)]), STEPS);
  assert.equal(k.kind(r.value), "expression");
  assert.equal(enteredBy(k)!.needed, 0);
  k.fill(c, value(k, 20n));
  assert.equal(k.advance().ended, "complete");
  assert.equal(integer(k, r.value), 43);
});

test("what comes back is used as the machine's own", async () => {
  // A value of the program goes back as its name, a function as itself, a structure made there with what it carries.
  const s = await same(program([
    "T = {n: 3, spin: 1 / 0}", "inc(x) => x + 1", "named(x) => T", "code(x) => inc", "both(x) => {t: T, f: inc, l: [x, T.n]}",
    "say(n) => output.write(int.text(n))",
    "say(named(1).n)", "say(code(1)(4))", "say(both(1).t.n + both(2).f(6) + get(both(9).l, 0))",
    "say((if named(0) .n == 3 then code(0) else inc)(10))".replace(") .n", ").n"),
    "say(count(named(5)))",
    // The same after it has asked for an argument.
    "say((if chosen(inc(inc(1))).n == 3 then 1 else 0))", "chosen(x) => if x > 0 then T else T",
  ].join("\n")));
  assert.deepEqual(s.lines, ["3", "5", "19", "11", "2", "1"]);
  assert.ok(s.answered >= 6, `${s.answered}`);
});
