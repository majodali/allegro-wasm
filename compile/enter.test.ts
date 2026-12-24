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
import { enteredBy } from "./enter.js";
import { claimsDiffer, exported, shown, STEPS, value } from "./support.js";

async function ran(text: string, variant: string) {
  let k: Kernel | undefined;
  const { lines, end, ...rest } = await launch({
    createKernel: () => (k = createKernelOf(variant)),
    program: emitTimed(text).program,
    configuration: { ceiling: ["output"] },
    target: { capabilities: [output], primitives: shipped },
  });
  const { steps, ...how } = end as typeof end & { steps?: number };
  return { did: { lines, how }, steps: steps ?? 0, entered: enteredBy(k!), claims: rest.result!.claims };
}
/** Runs a program on the machine alone and calling compiled code. It must do the same, in no more steps. */
async function same(text: string) {
  const [alone, calling] = [await ran(text, "machine"), await ran(text, "compiled")];
  assert.deepEqual(calling.did, alone.did);
  assert.deepEqual(claimsDiffer(alone.claims, calling.claims), []);
  assert.ok(calling.steps <= alone.steps, `${calling.steps} steps, and ${alone.steps} on the machine alone`);
  return { ...calling.entered!, entered: calling.entered!, claims: alone.claims, lines: alone.did.lines, end: alone.did.how, share: calling.steps / alone.steps };
}
const program = (text: string): string => `capability output\n${text}\n`;

test("the speed programs are answered by compiled code, and no work is done twice", async () => {
  const typed = read(`${SPEED_DIR}/typed.alg`);
  const loop = await same(program("sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\noutput.write(int.text(sum(1, 20000, 0)))"));
  assert.ok(loop.share < 0.01);
  const parser = await same(withInput(read(`${SPEED_DIR}/parser.alg`), flatInput(8)));
  assert.ok(parser.share < 0.01);
  const halving = await same(withSizes(typed, { squares: 1, letters: 1, halving: 1024 }));
  assert.ok(halving.share < 0.02);
  assert.deepEqual(Object.keys(halving.left).sort(), ["an argument it needs may perform an effect or wait", "its answer has an entry put off"]);
  // Too deep for the host's stack: compiled code answers parts of it. It is tried a few times, and no more.
  const squares = await same(withSizes(typed, { squares: 2048, letters: 1, halving: 1 }));
  assert.ok(squares.left["the host's stack ran out"] <= 3);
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
  const run = (variant: string) => runProgram(text, "timed", readUnder(ROOT), () => (k = createKernelOf(variant)));
  const [alone, calling] = [await run("machine"), await run("compiled")];
  assert.deepEqual([alone.problems, calling.problems], [[], []]);
  assert.deepEqual(claimsDiffer(alone.result!.claims, calling.result!.claims), []);
  assert.ok(enteredBy(k!)!.claims >= 2);
  assert.ok(alone.result!.claims.filter((c) => c.restsOn.some((r) => r.kind === "capability" && r.capability === "timer")).length >= 2);
});

test("a call that rests on a sample leaves the calls after it to compiled code", async () => {
  const calls = [9, 2, 3, 4].map((n) => `claim(f(${n}, {v: x}) > 0)`).join("\n");
  const s = await same(program(`x = if sample(n => n == n, [0, 1]) then 7 else 8\nf(n, a) => if n > 5 then n + a.v else n\n${SAY}say(x)\n${calls}`));
  assert.deepEqual([s.left["it may rest on an assumption, a sample or a limit"], s.answered], [1, 5]);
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
  for (const createKernel of [() => createKernelOf("machine"), () => createKernelOf("compiled"), asking]) assert.deepEqual((await runProgram(waits, "waits", readUnder(ROOT), createKernel)).problems, []);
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
    const k = createKernelOf(variant);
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
  const k = createKernelOf("compiled");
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
    const k = createKernelOf(variant);
    const f = exported(k, "sum(n) => if n == 0 then 0 else n + sum(n - 1)\nexport f(n) => sum(n)\n").get("f")!;
    const seen: string[] = [];
    k.observe((x: Observed) => void seen.push(`${x.kind} ${x.steps}`));
    k.evaluate(k.expression(f, [value(k, 10n)]), STEPS);
    return seen;
  };
  assert.deepEqual(told("compiled"), told("machine"));
  assert.ok(told("machine").length > 20);
  const k = createKernelOf("compiled");
  const spin = exported(k, "export spin(n) => spin(n + 1)\n").get("spin")!;
  assert.equal(k.evaluate(k.expression(spin, [value(k, 1n)]), { slice: 500 }).ended, "paused");
});

test("a function made anew at each turn is compiled a few times, and no more", async () => {
  const go = (turn: string) => same(program(`twice(f, x) => f(f(x))\ngo(i, acc) => if i == 0 then say(acc) else go(i - 1, ${turn})\nsay(n) => output.write(int.text(n))\ngo(300, 0)`));
  const called = await go("((x) => x + i)(acc)");
  assert.deepEqual([called.lines, called.compiled <= 8], [["45150"], true]);
  const handed = await go("twice((x) => x + i, acc)");
  assert.deepEqual([handed.lines, handed.left["what it was handed is not compiled: it is made anew at each call"] >= 3], [["90300"], true]);
  assert.ok(handed.answered < 100);
});

test("calls that wait for a call inside them are no failures", async () => {
  // Each turn needs what the turn before gives, so that all are open at once.
  const { answered, lines } = await same(program("add(x, i) => x + i\ngo(i, acc) => if i == 0 then say(acc) else go(i - 1, add(acc, i))\nsay(n) => output.write(int.text(n))\ngo(300, 0)"));
  assert.deepEqual([lines, answered >= 299], [["45150"], true]);
});

test("a call that needs very many arguments worked out goes to the machine", async () => {
  const s = await same(program("from(n) => {head: n, tail: from(n + 1)}\nat(s, i) => if i == 0 then s.head else at(s.tail, i - 1)\noutput.write(int.text(at(from(1), 500)))"));
  assert.deepEqual([s.lines, s.left["it needs too many arguments worked out"] >= 1], [["501"], true]);
});

test("an effect that an argument reaches is seen before the argument is worked out", async () => {
  const s = await same(program("say(t) =>\n  output.write(t)\n  t\ninner(b) => b ++ b\nouter(a) => inner(a ++ \"!\")\noutput.write(outer(say(\"one\")))"));
  assert.deepEqual([s.lines, s.needed], [["one", "one!one!"], 0]);
});

test("a cell filled later is waited for, and read once it is filled", () => {
  const k = createKernelOf("compiled");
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
