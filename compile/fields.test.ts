// The compiler of functions that write and read metadata fields, and of those handed values that
// carry some. What is right is what the kernel answers, as in numbers.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { createCompiling } from "./enter.js";
import { compile } from "./index.js";
import { chance, exported, shown, specialize, STEPS } from "./support.js";

/** Two fields no primitive hands on, as the standard language has, and one that follows the first argument. */
const FIELDS = [
  "nothing(on) => []",
  "of_first(on) => if count(on.args) == 0 then [] else on.args[0]",
  "write = register(`type, nothing)",
  "raise = register(`error, nothing)",
  "follow = register(`unit, of_first)",
  "Int = {name: \"Int\", same: (a, b) => a == b}",
  "Text = {name: \"Text\", same: (a, b) => a == b}",
  "export ready() => [write(0, Int), raise(0, 1), follow(0, 2)]",
  // Arguments, by number: some carry a field, one carries two, and some carry none.
  "export given(i) => if i == 0 then write(7, Int) else if i == 1 then write(\"seven\", Text) else if i == 2 then 7 else if i == 3 then raise(write(7, Int), \"lost\")",
  "  else if i == 4 then write([write(1, Int), 2, write(3, Text)], Text) else if i == 5 then write({x: write(1, Int), y: 2}, Int) else if i == 6 then write(true, Int)",
  "  else if i == 7 then write(1.5, Int) else if i == 8 then `name else if i == 9 then [write(4, Int), 5] else if i == 10 then write(9007199254740990, Int)",
  "  else if i == 11 then write(7, refuse(\"held\")) else if i == 12 then follow(7, 1) else if i == 13 then [] else if i == 14 then write(write(7, Int), Text) else [(x) => x, write(2, Int)]",
].join("\n");
/** One more, the last, holds a function: only what does not read that is compiled for it. */
const GIVEN = 15;

/** A text after the fields, in the kernels, with the fields registered. */
function program(text: string) {
  const [k, ref, calling] = [createKernelOf("machine"), createKernelOf("reference"), createCompiling(0)];
  const [here, there, inside] = [k, ref, calling].map((x) => {
    const m = exported(x, `${FIELDS}\n${text}\n`);
    // A field is known once it is registered, which its writer's first use does.
    shown(x, x.evaluate(x.expression(m.get("ready")!, []), STEPS).value, false);
    return m;
  });
  const number = (k: Kernel, n: number): Value => k.bits(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, n));
  const result = (k: Kernel, f: Value, args: readonly Value[]): string => {
    const r = k.evaluate(k.expression(f, [...args]), STEPS);
    return shown(k, k.current(r.value), r.refuted);
  };
  /** An argument with its entries worked out, as compiled code takes it. What its fields hold is still put off. */
  const given = (k: Kernel, m: Map<string, Value>, i: number): Value => {
    const v = k.current(k.evaluate(k.expression(m.get("given")!, [number(k, i)]), STEPS).value);
    if (k.kind(v) === "structure") for (const [, e] of k.entriesOf(v)) k.evaluate(e, STEPS);
    return v;
  };
  /** Calls it with the arguments of these numbers: how each was answered. */
  const tried = (name: string, tries: readonly (readonly number[])[], f: Value = here.get(name)!): string[] => {
    const compiled = () => {
      const c = compile(k, f);
      assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
      return c;
    };
    const before = compiled();
    const wants = tries.map((t) => result(k, f, t.map((i) => given(k, here, i))));
    // Once it has run, what its names are bound to is worked out, and may be compiled another way.
    const after = compiled();
    return tries.map((t, at) => {
      const args = t.map((i) => given(k, here, i));
      const want = wants[at];
      const a = before.call(args, STEPS);
      for (const x of [a, after.call(args, STEPS)]) assert.equal(shown(k, x.value, x.refuted), want, `${name}(${t.join(", ")}) by ${x.by}`);
      // `specialize` may lose a refutation (survey/refusal.ts), so what it makes is compared with the machine's own answer for it.
      if (f === here.get(name)) assert.equal(result(calling, inside.get(name)!, t.map((i) => given(calling, inside, i))), want, `${name}(${t.join(", ")}): the machine calling compiled code against the machine`);
      if (f === here.get(name)) assert.equal(result(ref, there.get(name)!, t.map((i) => given(ref, there, i))), want, `${name}(${t.join(", ")}): the reference against the machine`);
      // An answer is given with its entries worked out: one that holds what is refuted is the machine's.
      return want.includes("refuted") ? "refuted" : a.by;
    });
  };
  return { k, here, tried };
}
const all = Array.from({ length: GIVEN }, (_, i) => [i]);
const pairs = all.flatMap(([a]) => all.map(([b]) => [a, b]));
/** What carries a field with another rule stays on the machine, and nothing else does. */
const compiledBut = (by: readonly string[], tries: readonly (readonly number[])[], but: readonly number[] = [12]): void =>
  by.forEach((b, i) => assert.ok(b !== "machine" || tries[i].some((x) => but.includes(x)), `${tries[i]} by the machine`));

test("a field is written, read and written again", () => {
  const p = program([
    "export put_on(v) => write(v, Int)",
    "export two(v) => raise(write(v, Text), 3)",
    "export over(v) => write(raise(write(v, 1), 2), 4)",
    "export type_of(v) => carried(v, `type, \"none\")",
    "export name_of(v) => carried(v, `type, Int).name",
    "export error_of(v) => carried(v, `error, carried(v, `type, []))",
    "export of_name(v, n) => carried(v, n, 1)",
    "export unread(v) => carried(write(v, refuse(\"not read\")), `error, 5)",
    "export read_it(v) => carried(write(v, refuse(\"read\")), `type, 5)",
    "export no_other(v) => carried(write(v, 1), `type, refuse(\"not needed\"))",
  ].join("\n"));
  for (const name of ["put_on", "two", "over", "type_of", "name_of", "error_of", "unread", "read_it", "no_other"]) compiledBut(p.tried(name, all), all, name === "type_of" || name === "error_of" ? [11, 12] : [12]);
  p.tried("of_name", pairs);
});

test("a primitive hands no field on, and what is handed back or looked into keeps its own", () => {
  const p = program([
    "export plus(a, b) => a + b",
    "export joined(a, b) => a ++ b",
    "export eq(a, b) => a == b",
    "export itself(a) => a",
    "export larger(a, b) => if a > b then a else b",
    "export chosen(a, b) => if a then a else b",
    "export first(a) => a[0]",
    "export x_of(a) => a.x",
    "export sizes(a) => [count(a), kind(a)]",
    "export added(a, b) => put(a, [], b)",
    "export keyed(a, b) => put(a, `x, b)",
    "export holds(a, b) => {l: [a, b], o: {a: a}}",
    "export empty_join(a) => a ++ \"\"",
    "export times(a) => float.mul(a, 2.0)",
  ].join("\n"));
  for (const name of ["plus", "joined", "eq", "larger", "chosen", "added", "keyed", "holds"]) compiledBut(p.tried(name, pairs), pairs, name === "keyed" ? [4, 9, 12] : name === "joined" ? [6, 12] : name === "added" ? [5, 12] : [12]);
  for (const name of ["itself", "first", "x_of", "sizes", "empty_join", "times"]) compiledBut(p.tried(name, all), all, name === "empty_join" ? [6, 12] : [12]);
});

test("a value handed on through calls, loops, names and functions keeps what it carries", () => {
  const p = program([
    "pass(v, n) => if n == 0 then v else pass(v, n - 1)",
    "export far(v) => pass(v, 5)",
    "half(v, n) => if n == 0 then v + 1 else half(v, n - 1)",
    "export near(v) => half(v, 5)",
    "export named(v) =>",
    "  w = v",
    "  u = w + 1",
    "  {w: w, u: u}",
    "export inner(v) =>",
    "  get_it(n) => if n == 0 then v else get_it(n - 1)",
    "  get_it(3)",
    "export made(v) =>",
    "  f = (a) => if a == 0 then v else a",
    "  [f(0), f(1), f(v)]",
    "sum(xs, i, acc) => if i == count(xs) then acc else sum(xs, i + 1, write(acc + xs[i], Int))",
    "export total(xs) => sum(xs, 0, write(0, Int))",
    "keep(xs, i, best) => if i == count(xs) then best else keep(xs, i + 1, if xs[i] > best then xs[i] else best)",
    "export most(xs) => keep(xs, 0, 0)",
    "type_of(v) => carried(v, `type, [])",
    "add(a, b) => if type_of(a).name == \"Int\" then write(a + b, type_of(a)) else refuse(\"no sign\")",
    "export typed_sum(a, b) => add(add(a, b), write(1, Int))",
    "export constant(v) => if v == 7 then write([1, 2], Int) else write(7, Int)",
    "export wide(a) => write(a + 9007199254740990, Int)",
  ].join("\n"));
  for (const name of ["far", "near", "named", "inner", "made", "total", "most", "constant", "wide"]) compiledBut(p.tried(name, all), all);
  p.tried("typed_sum", pairs);
});

test("what carries a field is told apart wherever it comes from", () => {
  const p = program([
    "k = write(5, Int)",
    "marked = write((a) => a, Int)",
    "larger(a, b) => if a > b then a else b",
    // Each uses its argument as a number and hands it on too.
    "export put_in(v) => put([v + 1], [], v)",
    "export to_one(v) => {n: v + 1, r: (if v > 3 then (x) => x else (x) => [x])(v)}",
    "export by_one(v) => (if v > 3 then (x) => if x > 1 then x else 0 else (x) => x)(v)",
    "export held_by(v) => [(a) => if v > a then v else a][0](1)",
    // What a function worked out at a run, a constant or a branch gives is used as a number.
    "export of_one(v) => (if v > 3 then (x) => write(x, Int) else (x) => x)(v) + 1",
    "export into_one(v) => (if v > 3 then (x) => x + 1 else (x) => x + 2)(v)",
    "export of_k(v) => [k + v, larger(k, v), larger(v, k)]",
    "export of_branch(v) => (if v == 8 then 1 else v) + 1",
    "export of_choice(v) => larger(if v == 7 then v else 1, 3)",
    "export of_other(v) => larger(if v == 5 then 4 else v, 3)",
    // A function carries a field too, also one that a function made before holds.
    "maker(g) => (a) => [carried(g, `type, {name: 1}).name, g(a), carried([g][0], `type, {name: 1}).name]",
    "export holder = maker(marked)",
    "export of_marked(v) => [carried(marked, `type, 1).name, marked(v), kind(marked)]",
  ].join("\n"));
  for (const name of ["put_in", "to_one", "by_one", "held_by", "of_one", "into_one", "of_k", "of_branch", "of_choice", "of_other", "of_marked", "holder"]) compiledBut(p.tried(name, all), all);
});

test("what a field holds, or is given instead, is not evaluated unless it is read", () => {
  const p = program([
    "export unread(v) =>",
    "  e = 1 / 0",
    "  carried(write(v, e), `error, 5)",
    "export not_needed(v) =>",
    "  e = 1 / 0",
    "  carried(write(v, 1), `type, e)",
    "one_of(a, b, n) => if n == 0 then a else b",
    // A symbol carries no field, and writing one on it is refused: only where it is done.
    "export passed_over(v) => one_of(1, write(v, 1), 0)",
    "export second(v) => [write(v, 1), 2][1]",
    "export more(a) => put(a, [], write(1, 1))",
  ].join("\n"));
  for (const name of ["unread", "not_needed"]) compiledBut(p.tried(name, all), all);
  for (const name of ["passed_over", "second"]) assert.ok(p.tried(name, all).every((b, i) => b === "numbers" || i === 12), name);
  // An entry that is not read goes back as it was given, a function too.
  assert.deepEqual(p.tried("more", [[GIVEN]]), ["numbers"]);
});

test("a name not yet looked up is the one it is written as, and an answer is worked out", () => {
  const p = program([
    "Late = {name: \"Late\"}",
    "export late(v) => carried(v, `error, Late)",
    "export hidden(v) =>",
    "  Int = {name: \"Mine\"}",
    "  write(v, Int)",
    "export name_of(v) => carried(v, `type, Int).name",
  ].join("\n"));
  const [seven, steps] = [p.k.bits(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 7)), STEPS];
  const answered = (name: string, arg: Value) => {
    const c = compile(p.k, p.here.get(name)!);
    assert.ok(c.ok);
    return c.call([arg], steps);
  };
  // The kernel has not met Late before.
  const late = answered("late", seven);
  assert.equal(late.by, "numbers");
  assert.equal(p.k.kind(late.value), "structure");
  assert.equal(shown(p.k, late.value, late.refuted), `{name: 32:${Buffer.from("Late").toString("hex")}}`);
  // Int is bound twice, and only the outer one is worked out yet.
  p.k.evaluate(p.k.expression(p.here.get("name_of")!, [seven]), steps);
  const mine = p.k.current(p.k.evaluate(p.k.expression(p.here.get("hidden")!, [seven]), steps).value);
  const name = answered("name_of", mine);
  assert.equal(shown(p.k, name.value, name.refuted), `32:${Buffer.from("Mine").toString("hex")}`);
});

test("functions made in a body, one after another, write and read fields as on both kernels", () => {
  const text = [
    "writer(a) => (x) => write(x, a)",
    "reader(a) => (x) => carried(x, `type, a)",
    "adder(a) => (x) => x + a",
    "export run(f, x) => f(x)",
    "export runs(f, g, x) => g(f(x))",
    // What asks is not compiled for fields, until what it is handed writes one.
    "export kind_of(f, x) => kind(f(x))",
  ].join("\n");
  const told = [createKernelOf("machine"), createKernelOf("reference"), createCompiling(0)].map((k) => {
    const m = exported(k, `${FIELDS}\n${text}\nexport writer_of(a) => writer(a)\nexport reader_of(a) => reader(a)\nexport adder_of(a) => adder(a)\n`);
    shown(k, k.evaluate(k.expression(m.get("ready")!, []), STEPS).value, false);
    const of = (name: string, ...args: Value[]): Value => k.expression(m.get(name)!, args);
    const n = (i: number): Value => k.bits(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, i));
    const is = (v: Value): string => {
      const r = k.evaluate(v, STEPS);
      return shown(k, k.current(r.value), r.refuted);
    };
    // Each is made by the machine, and handed over. The first of each is compiled by itself, and the others as one.
    return [1, 2, 3, 4, 5].flatMap((i) => [
      is(of("run", of("adder_of", n(i)), n(7))),
      is(of("run", of("writer_of", n(i)), n(7))),
      is(of("kind_of", of("writer_of", n(i)), of("given", n(13)))),
      is(of("runs", of("writer_of", n(i)), of("reader_of", n(9)), n(7))),
      is(of("runs", of("adder_of", of("given", n(i))), of("reader_of", of("given", n(i + 1))), n(7))),
      is(of("runs", of("writer_of", of("given", n(i))), of("adder_of", n(i)), n(7))),
    ]);
  });
  assert.deepEqual(told[2], told[0]);
  assert.deepEqual(told[1], told[0]);
});

test("a field with a rule that may hand it on is the machine's", () => {
  const p = program("export f(v) => follow(v, 1) + 1");
  const c = compile(p.k, p.here.get("f")!);
  assert.equal(c.ok ? "compiled" : c.reason, "a field has a rule that may hand it on");
});

test("programs over fields made at random answer as on both kernels, compiled as written and specialized", () => {
  const below = chance(20_261_220);
  const pick = <T>(of: readonly T[]): T => of[below(of.length)];
  const expr = (deep: number, names: readonly string[]): string => {
    if (deep === 0) return pick([...names, ...names, "1", "\"ab\"", "true", "Int", "[]", "`n"]);
    const e = (): string => expr(deep - 1, names);
    return pick<() => string>([
      () => `write(${e()}, ${e()})`, () => `write(${e()}, Int)`, () => `raise(${e()}, ${e()})`,
      () => `carried(${e()}, \`type, ${e()})`, () => `carried(${e()}, \`error, ${e()})`,
      () => `(${e()} + ${e()})`, () => `(${e()} ++ ${e()})`, () => `(${e()} == ${e()})`, () => `(if ${e()} == ${e()} then ${e()} else ${e()})`,
      () => `[${e()}, ${e()}][0]`, () => `{x: ${e()}}.x`, () => `[${e()}, ${e()}]`, () => `put([${e()}], [], ${e()})`,
      () => `kind(${e()})`, () => `h(${e()}, ${e()})`, () => `apply((p, q) => h(p, q), [${e()}, ${e()}])`, () => `apply((z) => ${expr(deep - 1, [...names, "z"])}, put([], [], ${e()}))`, () => `symbol(${e()})`, () => `text.starts(${e()}, ${e()}, ${e()})`, () => `((z) => ${expr(deep - 1, [...names, "z"])})(${e()})`, e,
    ])();
  };
  const by: Record<string, number> = {};
  for (let i = 0; i < 60; i++) {
    const text = Array.from({ length: 10 }, (_, j) => [
      `h${j}(a, b) => ${expr(2, ["a", "b"]).replaceAll("h(", "g(")}`,
      `export f${j}(a, b) =>\n  c = ${expr(2, ["a", "b"]).replaceAll("h(", `h${j}(`)}\n  ${expr(3, ["a", "b", "c"]).replaceAll("h(", `h${j}(`)}`,
    ].join("\n")).join("\n");
    const p = program(`g(a, b) => if a == 7 then a else b\n${text}`);
    const tries = Array.from({ length: 6 }, () => [below(GIVEN), below(GIVEN)]);
    for (let j = 0; j < 10; j++) {
      const f = p.here.get(`f${j}`)!;
      const special = specialize(p.k, f);
      for (const [g, way] of [[f, "as written"], [special, "specialized"]] as const) {
        if (g === undefined) continue;
        const c = compile(p.k, g);
        if (!c.ok) {
          by[`${way}: ${c.reason}`] = (by[`${way}: ${c.reason}`] ?? 0) + 1;
          continue;
        }
        try {
          for (const b of p.tried(`f${j}`, tries, g)) by[b] = (by[b] ?? 0) + 1;
        } catch (e) {
          throw new Error(`${(e as Error).message}\n${way}\n${text.split("\n").filter((l, at, ls) => l.includes(`h${j}(a`) || l.includes(`f${j}(a`) || /^export f/.test(ls[at - 1] ?? "") && ls[at - 1].includes(`f${j}(`) || ls[at - 2]?.includes(`f${j}(`)).join("\n")}`);
        }
      }
    }
  }
  console.log(JSON.stringify(by));
  assert.ok(by.numbers > 1_000, JSON.stringify(by));
});
