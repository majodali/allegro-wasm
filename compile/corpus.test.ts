// The compiler on Allegro's corpus: the Allegretto programs of next/corpus/allegretto.
//
// Each program is run as the corpus states, with every call it makes recorded, and each
// function called is compiled and called again with what it was given. And a program that only
// writes lines is compiled whole, with `output.write` a function that gives its text back:
// it must give the lines the program states.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { programFiles, readPins, readUnder, runProgram } from "../next/corpus/allegretto.js";
import { ROOT } from "../next/corpus/speed/programs.js";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { createCompiling, enteredBy } from "./enter.js";
import { compile, HANDED } from "./index.js";
import { claimsDiffer, exported, shown, specialize, stepsOf, STEPS } from "./support.js";

/** `m4.sh` runs each program apart, and adds up the answers itself: CORPUS_PROGRAM is the end of a program's path. */
const ONLY = process.env.CORPUS_PROGRAM;
const FILES = programFiles(ROOT).filter((file) => ONLY === undefined || file.endsWith(ONLY));
const LEAST = ONLY === undefined ? 1_000 : 1;
const text = (file: string): string => fs.readFileSync(`${ROOT}/${file}`, "utf8");
const short = (file: string): string => file.replace("next/corpus/allegretto/", "");
const count = (to: Record<string, number>, what: string): void => {
  to[what] = (to[what] ?? 0) + 1;
};

/** What it answers, as text, or why that is not known in full. */
function answer(k: Kernel, f: Value, args: readonly Value[]): string {
  const r = k.evaluate(k.expression(f, [...args]), STEPS);
  if (!r.refuted && r.ended !== "complete") return "unfinished";
  return shown(k, k.current(r.value), r.refuted);
}

/** False where an argument carries the outcome of a claim, or waits: such a call is the machine's. */
function plain(k: Kernel, x: Value): boolean {
  try {
    return k.outcomeOf(x) === undefined && !/expression|param/.test(shown(k, x, false));
  } catch {
    return false;
  }
}

/** More calls of one function than these show nothing new. */
const CALLS = 20;

for (const variant of ["machine", "reference"] as const) test(`every call the corpus makes is answered as by the ${variant} kernel`, async () => {
  const [by, reasons, handed, why]: Record<string, number>[] = [{}, {}, {}, {}];
  let functions = 0;
  for (const file of FILES) {
    const calls: { k: Kernel; f: Value; args: readonly Value[] }[] = [];
    const run = await runProgram(text(file), file, readUnder(ROOT), () => {
      const k = createKernelOf(variant);
      k.observe((seen) => {
        if (seen.kind === "call") calls.push({ k, f: seen.function, args: seen.arguments });
      });
      return k;
    });
    assert.deepEqual(run.problems, [], file);
    for (const k of new Set(calls.map((c) => c.k))) k.observe(undefined);
    const of = new Map<Value, typeof calls>();
    for (const c of calls) of.set(c.f, [...(of.get(c.f) ?? []), c]);
    for (const [f, all] of of) {
      const { k } = all[0];
      functions++;
      const written = compile(k, f);
      if (!written.ok) {
        count(reasons, written.reason);
        continue;
      }
      const special = specialize(k, f);
      const versions = [[f, written], ...(special === undefined ? [] : [[special, compile(k, special)]])] as const;
      for (const { args: given } of all.slice(0, CALLS)) {
        // An argument may not have been needed, and so not evaluated. Compiled code takes evaluated ones.
        const args = given.map((a) => k.current(k.evaluate(a, { steps: 100_000 }).value));
        for (const [g, c] of versions) {
          if (!(c as typeof written).ok) continue;
          const want = answer(k, g as Value, args);
          const a = (c as typeof written).call(args, STEPS);
          assert.equal(shown(k, a.value, a.refuted), want, `${file}, a function at line ${k.placeOf(f)?.start.line}, by ${a.by}`);
          count(by, a.by);
          if (a.by !== "machine" || /refuted|function/.test(want) || !args.every((x) => plain(k, x))) continue;
          if (a.why?.startsWith(HANDED)) {
            count(handed, a.why.slice(HANDED.length));
            continue;
          }
          count(why, `${short(file)}:${k.placeOf(f)?.start.line}: ${a.why}`);
        }
      }
    }
  }
  console.log(JSON.stringify({ programs: FILES.length, functions, by, "not compiled": reasons, "handed what is not compiled": handed, "left to the machine for no reason known": why }, null, 1));
  assert.deepEqual(why, {});
  assert.ok(by.numbers >= LEAST, `only ${by.numbers} answered by compiled code`);
});

for (const [when, create, least] of [["", () => createKernelOf("compiled"), 25], [", each function entered at its first call", () => createCompiling(0), 120]] as const) test(`every program of the corpus does what it states, run by the compiled kernel${when}`, async () => {
  const [not, left]: Record<string, number>[] = [{}, {}];
  let [asked, answered, claims] = [0, 0, 0];
  const other: string[] = [];
  for (const file of FILES) {
    const kernels: Kernel[] = [];
    const [took, limits]: { steps: number }[][] = [[], []];
    const run = await runProgram(text(file), file, readUnder(ROOT), () => {
      const k = create();
      kernels.push(k);
      took.push(stepsOf(k));
      return k;
    });
    assert.deepEqual(run.problems, [], file);
    const alone = await runProgram(text(file), file, readUnder(ROOT), () => {
      const k = createKernelOf("machine");
      limits.push(stepsOf(k));
      return k;
    });
    took.forEach(({ steps }, i) => steps > limits[i].steps && other.push(`${file}: ${steps} steps, and ${limits[i].steps} on the machine alone`));
    for (const of of [(r: typeof run) => r.result?.claims, (r: typeof run) => r.result?.broader?.claims] as const) {
      claims += of(alone)?.length ?? 0;
      other.push(...claimsDiffer(of(alone) ?? [], of(run) ?? []).map((x) => `${file}: ${x}`));
    }
    for (const k of kernels) {
      const e = enteredBy(k)!;
      asked += e.asked;
      answered += e.answered;
      for (const [why, n] of Object.entries(e.not)) not[why] = (not[why] ?? 0) + n;
      for (const [why, n] of Object.entries(e.left)) left[why] = (left[why] ?? 0) + n;
    }
  }
  console.log(JSON.stringify({ programs: FILES.length, asked, answered, claims, "not compiled": not, "left to the machine": left }, null, 1));
  assert.deepEqual(other, []);
  // These programs call each function once or twice, and most of them write.
  if (ONLY === undefined) assert.ok(answered >= least, `only ${answered} answered by compiled code`);
});

/** A program that only writes lines, as one that gives them: each statement at its top is bound, and `f` gives them all. */
function lines(program: string): string | undefined {
  if (/^(capability (?!output$)|input |import |key )|^\s*\/\/ (phases|later|test|language):|\bsync\b/m.test(program)) return undefined;
  const names: string[] = [];
  const out = program.split("\n").filter((l) => !/^\s*\/\//.test(l)).map((l) => {
    if (l === "capability output") return "output = {write: t => t}";
    if (/^(show\(|output\.write\(|".*\|>)/.test(l) && !/^show\(\w*\) =>/.test(l)) {
      names.push(`line${names.length}`);
      return `${names.at(-1)} = ${l}`;
    }
    return l;
  });
  return `${out.join("\n")}\nexport whole() => [${names.join(", ")}]\n`;
}

test("a program of the corpus compiled whole gives the lines it states", () => {
  const [by, left]: Record<string, number>[] = [{}, {}];
  for (const file of FILES) {
    const pins = readPins(text(file));
    const program = pins.end === "completed" ? lines(text(file)) : undefined;
    if (program === undefined) continue;
    const k = createKernelOf("machine");
    let f: Value;
    try {
      f = exported(k, program).get("whole")!;
    } catch (e) {
      count(left, `${short(file)}: ${(e as Error).message.slice(0, 120)}`);
      continue;
    }
    // Compiled and called before the machine runs it: what that has worked out would be read, and not compiled.
    const c = compile(k, f);
    const a = c.ok ? c.call([], STEPS) : undefined;
    const want = `{${pins.lines.map((l) => `${Buffer.byteLength(l) * 8}:${Buffer.from(l).toString("hex")}`).join(", ")}}`;
    if (answer(k, f, []) !== want) {
      count(left, `${short(file)}: the machine gives other lines`);
      continue;
    }
    if (!c.ok) {
      count(left, `${short(file)}: ${c.reason}`);
      continue;
    }
    assert.ok(a !== undefined);
    assert.equal(shown(k, a.value, a.refuted), want, file);
    count(by, a.by);
  }
  console.log(JSON.stringify({ by, "left out": left }, null, 1));
  assert.ok(by.numbers + by.bigint >= 33 && by.machine === undefined, `answered by ${JSON.stringify(by)}`);
  // The first and the last write from inside a function handed over, or under a condition. The others hold what is not compiled.
  assert.deepEqual(Object.keys(left).map((x) => x.split(":")[0]), ["m3/effects.alg", "m3/namespaces.alg", "m3/specialize.alg", "m3/streams.alg"]);
});
