// The compiler of functions over texts, symbols, structures and functions as values. What is
// right is what the kernel answers, as in numbers.test.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import { flatInput, nestedInput } from "../next/corpus/speed/programs.js";
import { createKernelOf } from "../next/kernel/create.js";
import type { Value } from "../next/kernel/interface.js";
import { subjects } from "../survey/programs.js";
import { compile } from "./index.js";
import { chance, evaluated, exported, reason, shown, specialize, STEPS, subject, value, type Host } from "./support.js";

/** Runs a function both as written and specialized, on each of these. Gives how each was answered, the written one first. */
function both(text: string, name: string, tries: readonly (readonly Host[])[], steps = 20_000n, slow: (args: readonly Host[]) => boolean = () => true): string[][] {
  const s = subject(text);
  const written = s.here.get(name)!;
  const special = specialize(s.k, written, steps);
  assert.ok(special !== undefined, `${name} is not specialized`);
  return [written, special].map((f) => {
    const c = compile(s.k, f);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    return tries.map((args) => s.same(name, c, args, slow(args)));
  });
}

for (const s of subjects) for (const f of s.functions) test(`the surveyed ${s.name} ${f.name} is compiled, and answers as the kernel does`, () => {
  const more: Host[] = s.name === "parser" ? [" ", "(", ")", "1 +", "(1 + 2", "007", "9 / 0", nestedInput(6), "12345678", "é"] : [-1n, 3n, 33n];
  const by = both(s.text, f.name, [...f.tries, ...more].map((x) => [x]), 50_000n, ([x]) => (typeof x === "string" ? x.length < 10 : (x as bigint) <= 10n)).flat();
  assert.ok(by.filter((b) => b === "numbers").length >= by.length - 4, JSON.stringify(by));
});

test("64 bits are the same whether held as an integer, a float or a text of eight bytes", () => {
  const text = [
    "pick(c) => if c == 0 then {v: \"ABCDEFGH\"} else if c == 1 then {v: 4702394921427289928} else if c == 2 then {v: 1.5} else {v: 4609434218613702656}",
    "export same2(c, d) => pick(c).v == pick(d).v",
    "export plus(c) => pick(c).v + 1",
    "export join2(c) => pick(c).v ++ \"!\"",
    "export long(c) => bits.length(pick(c).v)",
    "export part(c) => bits.slice(pick(c).v, 8, 16)",
    "export times(c) => float.mul(pick(c).v, 2.0)",
    "export take(t, n) => if bits.length(t) == 64 then t == n else false",
    "",
  ].join("\n");
  const four = [0n, 1n, 2n, 3n];
  both(text, "same2", four.flatMap((a) => four.map((b) => [a, b])));
  for (const name of ["plus", "join2", "long", "part", "times"]) both(text, name, four.map((a) => [a]));
  both(text, "take", [["ABCDEFGH", 4702394921427289928n], ["ABCDEFGH", 1n], ["abc", 1n], [5n, 5n]]);
});

test("a value compared with a number may be a text", () => {
  const by = both("export f(t) => if t == 16 then 1 else if t == \"a\" then 2 else if t == true then 3 else 4\n", "f", [[16n], ["a"], [true], ["b"], [1n]]);
  assert.deepEqual([...new Set(by.flat())], ["numbers"]);
});

test("parts of a text, and what is outside it", () => {
  const text = "export part(t, a, n) => bits.slice(t, a, n)\nexport head(t) => if bits.length(t) > 0 then bits.slice(t, 0, 8) else t\nexport twice(t) => t ++ t\n";
  const tries: Host[][] = [];
  for (const a of [0n, 8n, 16n, 4n, -8n, 24n, 2n ** 60n]) for (const n of [0n, 8n, 16n, 24n, 1n, 64n, -8n]) tries.push(["abc", a, n]);
  both(text, "part", tries);
  for (const name of ["head", "twice"]) both(text, name, [[""], ["a"], ["é"], ["12345678"], [7n]]);
});

test("an entry is evaluated when it is read, and once", () => {
  const text = [
    "forever(n) => forever(n + 1)",
    "export quiet(x) =>\n  s = {a: x, b: 1 / x, c: forever(x), d: [x, 2 / x]}\n  if x == 0 then s.a else if x == 1 then s.b + get(s.d, 1) else count(s.d) + count(s)",
    // Each entry reads the one before it twice: evaluated each time it is read, the last would never end.
    "chain(n, l) => if n == 0 then l else chain(n - 1, {v: l.v + l.v})",
    "export once(x) => chain(50, {v: x}).v",
    "",
  ].join("\n");
  both(text, "quiet", [[0n], [1n], [5n]]);
  const s = subject(text);
  assert.equal(s.same("once", s.compiled("once"), [3n]), "numbers");
});

test("what a claim guards is refuted where the claim does not hold", () => {
  const text = "forever(n) => forever(n + 1)\nguarded(n) =>\n  claim(n > 0)\n  if n == 1 then 1 else forever(n)\nexport f(n) => if n > 1 then 0 else guarded(n)\nup(n) => if n > 0 then n else up(n)\nready(n) =>\n  claim(n > 0)\n  v = up(n)\n  v + 1\nexport h(n) => ready(n) + 1\nexport g(n) =>\n  claim(n)\n  5\n";
  // `specialize` does not finish f, which holds a call that does not end.
  const s = subject(text);
  for (const x of [0n, 1n, -3n, 2n]) s.same("f", s.compiled("f"), [x]);
  for (const x of [0n, 1n, -3n]) s.same("h", s.compiled("h"), [x]);
  both(text, "g", [[true], [false], [1n]]);
});

test("structures, symbols and functions are read as the kernel reads them", () => {
  const text = [
    "r(x) => {name: `red, size: x, sub: [x, \"two\", `three]}",
    "export entry(x, k) => get(r(x), k)",
    "export deep(x, i) => get(r(x).sub, i)",
    "export kinds(x) => [kind(x), kind(r(x)), kind(r), kind(`s)]",
    "export whole(x) => {r: r(x), list: [], half: float.div(int.float(x), 2.0)}",
    "export back(s) => {n: count(s), s: s}",
    "export named(a, b) => a == b",
    "export beyond(i) => kind(get([1, 2], i))",
    "inc(y) => y + 1",
    "table = {inc: inc, twice: (y) => y * 2, two: (a, b) => a}",
    "export called(k, x) => get(table, k)(x)",
    "fold(l, acc, f) => if l.kind == `nil then acc else fold(l.tail, f(acc, l.head), f)",
    "build(n) => if n == 0 then {kind: `nil} else {kind: `cons, head: n, tail: build(n - 1)}",
    "export folded(n) => fold(build(n), 0, (a, b) => a * 3 + b)",
    "",
  ].join("\n");
  const [red, size, none, sub] = ["red", "size", "none", "sub"].map((symbol) => ({ symbol }));
  both(text, "entry", [[1n, size], [1n, sub], [1n, none], [1n, 0n], [1n, 2n], [1n, 3n], [1n, -1n], [1n, "a"]]);
  both(text, "deep", [[1n, 0n], [1n, 1n], [1n, 2n], [1n, 3n], [1n, red]]);
  both(text, "kinds", [[1n], ["abc"], [true], [red], [[1n]]]);
  both(text, "whole", [[1n], [7n]]);
  both(text, "back", [[[]], [[1n, "x", red]], [{ entries: { a: 1n, red: [true, 0.5] } }], [5n]]);
  both(text, "named", [[red, red], [red, size], [red, 1n], [[1n], [1n]], [1n, 1n], ["a", "a"], [true, true], [true, 1n]]);
  both(text, "beyond", [[0n], [1n], [2n], [-1n]]);
  both(text, "called", [[{ symbol: "inc" }, 4n], [{ symbol: "twice" }, 4n], [{ symbol: "two" }, 4n], [none, 4n]]);
  both(text, "folded", [[0n], [1n], [12n], [60n]]);
});

test("entries are put in, and keys read, as the kernel does", () => {
  const text = [
    "forever(n) => forever(n + 1)",
    "range(n) => if n == 0 then [] else put(range(n - 1), [], n)",
    "export two(n) =>\n  r = range(n)\n  a = put(r, [], \"a\")\n  b = put(r, [], \"b\")\n  [r, a, b, count(r), count(a), put(a, [], n), b]",
    "export past(n) =>\n  r = range(n)\n  a = put(r, [], 7)\n  if count(a) > n then get(r, n) else 0",
    "export over(s, k, x) =>\n  t = put(s, k, x)\n  [s, t, count(t), put(t, k, 5)]",
    "export unread(s, x) => count(put(put(s, `a, forever(x)), `b, 1 / x))",
    "export held(s, x) =>\n  v = forever(x)\n  count(put(s, `a, v))",
    "export read(s, x) => put({a: 1, b: 2, c: 3}, `b, x / 0)[s]",
    "export at(s, i) => key(s, i)",
    "export name(s) => spelling(s)",
    "export named(s, i) => spelling(key(s, i)) ++ \"!\"",
    "export caught(s) => handle(s, `gone, f => [f, is_failure(f)])",
    "",
  ].join("\n");
  const [a, b, ünused] = ["a", "b", "ünused"].map((symbol) => ({ symbol }));
  const ab: Host = { entries: { a: 1n, b: "x" } };
  both(text, "two", [[0n], [1n], [5n]]);
  both(text, "past", [[0n], [3n]]);
  both(text, "over", [ab, [], [1n], 3n, { entries: { b: true } }].flatMap((s) => [a, b, ünused, [], [1n], 1n].map((k) => [s, k, 9n] as Host[])));
  both(text, "unread", [[ab, 0n], [[], 0n], [[1n], 0n], ["no", 0n]]);
  both(text, "held", [[ab, 0n], [[], 0n], ["no", 0n]]);
  both(text, "read", [[a, 1n], [b, 1n], [1n, 1n], [2n, 1n], [3n, 1n]]);
  for (const name of ["at", "named"]) both(text, name, [ab, [], [5n, 6n], 3n, { entries: { ünused: 1n } }].flatMap((s) => [0n, 1n, 2n, -1n, "x"].map((i) => [s, i] as Host[])));
  both(text, "name", [[a], [ünused], ["a"], [ab]]);
  both(text, "caught", [[1n], [[]], [ab], [{ entries: { failure: { symbol: "gone" }, n: 1n } }], [{ entries: { failure: a } }], [{ entries: { n: 1n, failure: { symbol: "gone" } } }]]);
  // A list made by adding to its end takes no copy for each.
  const s = subject("grow(n, l) => if n == 0 then l else grow(n - 1, put(l, [], n))\nexport f(n) => count(grow(n, []))\n");
  const answer = s.compiled("f").call([value(s.k, 300_000n)], STEPS);
  assert.equal(answer.by, "numbers", answer.why);
  assert.equal(shown(s.k, answer.value, answer.refuted), shown(s.k, value(s.k, 300_000n), false));
});

test("a symbol is made from a text, and a text looked for at a place, as the kernel does", () => {
  const text = [
    "export named(t) => symbol(t)",
    "export read(t) => get({ab: 1, a: 2}, symbol(t))",
    "export is_ab(t) => symbol(t ++ \"b\") == `ab",
    "export there_and_back(t) => spelling(symbol(t))",
    "export part(t, n) => spelling(symbol(bits.slice(t, 0, n)))",
    "export put_in(t) =>\n  s = put({ab: 1}, symbol(t), 2)\n  [s, count(s), get(s, symbol(t)), key(s, 0)]",
    "export unread(t) => count([symbol(t)])",
    "export starts(t, at, u) => text.starts(t, at, u)",
    "export chosen(t, at) => if text.starts(t, at, \"b\") then \"yes\" else \"no\"",
    "",
  ].join("\n");
  // The last begin with a mark that UTF-8 leaves out; one of them is nothing else.
  const texts: Host[] = ["ab", "a", "é", "", "12345678", 7n, true, { symbol: "ab" }, [], "\ufeffab", "\ufeff"];
  for (const name of ["named", "read", "is_ab", "there_and_back", "put_in", "unread"]) both(text, name, texts.map((t) => [t]));
  // Half of a letter is no UTF-8.
  both(text, "part", [["é", 8n], ["é", 16n], ["aé", 16n], ["ab", 4n]]);
  const places = [0n, 1n, 2n, 3n, 4n, 8n, -1n, 2n ** 60n];
  both(text, "starts", places.flatMap((at) => ["", "b", "bc", "abc", "abcd", "x"].map((u) => ["abc", at, u])));
  both(text, "starts", [["é!", 2n, "!"], ["é!", 1n, "!"], ["", 0n, ""], ["", 0n, "a"], ["", 1n, ""], ["ABCDEFGH", 0n, 4702394921427289928n], [7n, 7n, "\u0007"], [true, 0n, ""], ["a", "a", "a"], ["a", 0n, [1n]]]);
  both(text, "chosen", places.map((at) => ["abc", at]));
  const s = subject(text);
  for (const [name, args] of [["named", ["new"]], ["read", ["ab"]], ["put_in", ["zz"]], ["starts", ["abc", 1n, "b"]], ["starts", ["abc", 3n, ""]]] as const) assert.equal(s.same(name, s.compiled(name), args), "numbers", name);
});

test("a text is read from a place, and numbers read and written, as the kernel does", () => {
  const text = [
    "export byte(t, at) => text.byte(t, at)",
    "export span(t, at, r) => text.span(t, at, r)",
    "export until(t, at, u) => text.until(t, at, u)",
    "export whole(t) => text.int(t)",
    "export more(t) => text.int(t) + 1",
    "export written(x) => float.text(x)",
    "export divided(a, b) => float.text(float.div(a, b)) ++ \"!\"",
    // Each on BigInt, as the last product does not fit a number.
    "export large(t, n) => [text.byte(t, 1), text.span(t, 0, \"az\"), text.until(t, 0, \"9\"), text.int(int.text(n)), n * n + text.byte(t, 0) + text.span(t, 0, \"az\") + text.until(t, 0, \"9\")]",
    "word(t, at, n) => if text.byte(t, at) == -1 then n else word(t, at + text.until(t, at, \" \") + text.span(t, at + text.until(t, at, \" \"), \"  \"), n + 1)",
    "export words(t) => word(t, 0, 0)",
    "",
  ].join("\n");
  const places: Host[] = [0n, 1n, 2n, 3n, 4n, -1n, 2n ** 60n, "a"];
  const odd: Host[] = [7n, true, { symbol: "s" }, []];
  both(text, "byte", [...places.map((at) => ["aé", at]), ["", 0n], ["ABCDEFGH", 7n], ...odd.map((t) => [t, 0n])]);
  both(text, "span", places.flatMap((at) => ["az", "az09", "09az", "aa", "za", "", "a", "azb", 7n].map((r) => ["ab1", at, r] as Host[])));
  both(text, "span", [["éé!", 0n, "\u0080é"], ["", 0n, "az"], ["az", 0n, "az"], ["`{", 0n, "az"], ...odd.map((t) => [t, 0n, "az"])]);
  both(text, "until", places.flatMap((at) => ["a", "b", "ab", "bab", "x", "", "ababa"].map((u) => ["abab", at, u] as Host[])));
  both(text, "until", [["", 0n, "a"], ["é!", 0n, "!"], ...odd.map((t) => [t, 0n, "a"]), ["abc", 0n, true]]);
  const digits = ["0", "-0", "7", "-7", "007", "", "-", "+1", " 1", "1 ", "1\n", "1.0", "1e3", "0x1", "\ufeff1", "١", "12345678", "9007199254740991", "9007199254740992", "9007199254740993", "-9007199254740993", "9223372036854775807", "9223372036854775808", "-9223372036854775808", "-9223372036854775809", "1".repeat(40)];
  for (const name of ["whole", "more"]) both(text, name, [...digits, ...odd].map((t) => [t]));
  const floats = [0, -0, 1, -1.5, 0.1, 1e21, 1e20, 1e-7, 123456789.125, 5e-324, 1.7976931348623157e308, Infinity, -Infinity, NaN];
  both(text, "written", [...floats, "ab", true].map((x) => [x]));
  both(text, "divided", [[1, 3], [1, 0], [-1, 0], [0, 0], [0, -5], [6, 2]]);
  both(text, "words", [["one two  three"], [""], ["é"], [" a"]]);
  const s = subject(text);
  for (const [name, args, by] of [
    ["byte", ["ab", 2n], "numbers"], ["span", ["ab", 2n, "az"], "numbers"], ["until", ["ab", 2n, "a"], "numbers"], ["whole", ["-12"], "numbers"], ["whole", ["9007199254740993"], "bigint"],
    ["written", [NaN], "numbers"], ["written", [-0], "numbers"], ["large", ["ab9", 2n ** 40n], "bigint"], ["words", ["a b"], "numbers"],
  ] as const) assert.equal(s.same(name, s.compiled(name), args), by, name);
});

test("a thing put off in a loop reads the turn it was written in", () => {
  const text = "slow(n) => if n == 0 then 1 else slow(n - 1)\ncollect(n, l) =>\n  sq = n * slow(n)\n  if n == 0 then l else collect(n - 1, {head: sq + n, tail: l})\nexport f(n) => collect(n, {end: n})\nkeep(n, a, b) => if n == 0 then a else keep(n - 1, b, slow(n) + n)\nexport g(n) => keep(n, 0, 0)\n";
  both(text, "f", [[0n], [1n], [6n]]);
  both(text, "g", [[0n], [1n], [2n], [7n]]);
});

test("what is put off does not pile up where its parts are at hand", () => {
  const s = subject("step(n, r) => if n == 0 then r else step(n - 1, {sum: r.sum + n, text: r.text})\nexport f(n) => step(n, {sum: 0, text: \"t\"}).sum\n");
  const a = s.compiled("f").call([value(s.k, 200_000n)], STEPS);
  assert.equal(a.by, "numbers", a.why);
});

test("a function reads the ones around it, as the kernel does", () => {
  const text = [
    "forever(n) => forever(n + 1)",
    "map(l, f, i, out) => if i == count(l) then out else map(l, f, i + 1, put(out, [], f(get(l, i))))",
    "call(f, x) => f(x)",
    "export param(x) => map([1, 2, 3], y => y * x, 0, [])",
    "export bound(x) =>\n  n = x * x\n  t = \"t\" ++ int.text(x)\n  [call(y => y + n, 1), call(y => t ++ y, \"!\")]",
    "export inner(n) =>\n  go(i, acc) => if i == 0 then acc else go(i - 1, acc + n)\n  go(n, 0)",
    "export ring(n) =>\n  even(i) => if i == 0 then \"even\" ++ int.text(n) else odd(i - 1)\n  odd(i) => if i == 0 then \"odd\" else even(i - 1)\n  even(n)",
    "export deep(a, b) => call(x => call(y => call(z => [a, b, x, y, z], 3), 2), 1)",
    "export hides(x) => call(x => x + 1, 10) + call(y => call(x => x * y, 3), x)",
    // What a function reads of those around it is not evaluated before it is called, nor where it does not read it.
    "export unread(x) =>\n  v = forever(x)\n  w = 1 / x\n  f(y) => if y == 0 then w else if y == 1 then v else y\n  {f5: f(5), g: count([y => v]), h: call(y => if y then w else 0, x != 0)}",
    "adders(n, out) => if n == 0 then out else adders(n - 1, put(out, [], y => y + n))",
    "export turns(n) => map(adders(n, []), f => f(100), 0, [])",
    "export itself(n) =>\n  v = {n: n, next: (k) => if k == 0 then v.n else v.next(k - 1)}\n  v.next(3)",
    "export never(x) =>\n  v = forever(x)\n  call(y => if y == 0 then x else v, 0)",
    "export back(n) =>\n  f(y) => if y == 0 then n else v\n  v = f(0)\n  f(1)",
    "export each_other(n) =>\n  a = {n: n, f: () => b.n}\n  b = {n: a.n + 1, g: () => a.n}\n  [a.f(), b.g()]",
    "export two(a) =>\n  one = { f: y => y + a }\n  other = { f: y => y * a }\n  one.f(5) - other.f(5)",
    "choose(b, n) => if b then y => y + n else y => y - n",
    "export chosen(b, n) => choose(b, n)(10)",
    "export made(x) => [y => y + x]",
    "export kinds(x) =>\n  f(y) => if y then x else 0\n  g() => if kind(x) == `bits then x + 1 else 7\n  [f(false), g()]",
    "",
  ].join("\n");
  const few = [[0n], [1n], [3n], [2n ** 40n]];
  for (const name of ["param", "bound", "hides", "two"]) both(text, name, few);
  for (const name of ["inner", "ring", "turns", "itself", "each_other", "back"]) both(text, name, [[0n], [1n], [7n]]);
  both(text, "deep", [[1n, "b"], [[], { symbol: "s" }]]);
  both(text, "chosen", [[true, 1n], [false, 1n], [1n, 1n]]);
  both(text, "kinds", [[1n], ["abc"], [{ symbol: "s" }], [[1n]]]);
  const s = subject(text);
  for (const x of [0n, 2n]) for (const name of ["unread", "never"]) s.same(name, s.compiled(name), [x]);
  // An answer that holds a function is the machine's.
  assert.equal(s.same("made", s.compiled("made"), [1n]), "machine");
  // Each is answered by compiled code, and a loop inside takes no room for a turn.
  for (const [name, args] of [["param", [3n]], ["bound", [3n]], ["ring", [7n]], ["turns", [7n]], ["itself", [1n]], ["each_other", [1n]], ["hides", [2n]], ["chosen", [true, 1n]], ["kinds", [[1n]]], ["inner", [200_000n]]] as const)
    assert.equal(s.same(name, s.compiled(name), args as readonly Host[], name !== "inner"), "numbers", name);
});

test("a function made by a call before holds what that call was given", () => {
  const text = [
    "slow(n) => if n == 0 then 0 else 1 + slow(n - 1)",
    "adder(n) => y => y + n",
    "other(e) =>\n  g(y) =>\n    n = 100\n    e + n + y\n  g",
    "made(n) => other(n * 2)",
    "nest(p, f) => if p == 0 then f else nest(p - 1, y => f(y) * 2 + p)",
    "keeps(n) =>\n  m = n * n\n  go(i, acc) => if i == 0 then acc else go(i - 1, acc + m)\n  y => go(y, n)",
    "whole(r) => k => get(r, k)",
    "apart(f, g) => y => f(y) - g(y)",
    "export plain = adder(3)",
    "export late = adder(slow(20))",
    "export hidden = made(5)",
    "export nested = nest(3, y => y)",
    "export kept = keeps(4)",
    "export entries = whole({a: slow(3), b: [1, slow(2)], c: adder(1)(2)})",
    "export differ = apart(adder(10), adder(slow(4)))",
    // The second reads a value put off in an earlier call of the same function: y was 5 there.
    "w(k) => y => if kind(k) == `function then taking(k, y * 2) else later(y * 2)",
    "later(v) =>\n  n = v + 1\n  z => n + v + z",
    "taking(k, v) => if v == 0 then 0 else k(1) + v",
    "export again = w(w(0)(5))",
    "export never = (w => y => if y == 0 then w else y)(1 / 0)",
    "",
  ].join("\n");
  const s = subject(text);
  // Called once, it holds the other function worked out, and what that one was given still put off.
  evaluated(s.k, s.here.get("again")!, [0n]);
  for (const name of ["plain", "late", "hidden", "nested", "kept", "differ", "again"]) for (const x of [0n, 1n, 7n])
    assert.equal(s.same(name, s.compiled(name), [x]), "numbers", name);
  // The reference kernel holds what is put off in another way.
  const ref = createKernelOf("reference");
  for (const [name, f] of exported(ref, text)) if (ref.kind(f) === "composed-function" && name !== "never" && name !== "entries") {
    const c = compile(ref, f);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    const a = c.call([value(ref, 7n)], STEPS);
    assert.equal(shown(ref, a.value, a.refuted), evaluated(ref, f, [7n]), name);
  }
  for (const symbol of ["a", "b", "c", "d"]) s.same("entries", s.compiled("entries"), [{ symbol }]);
  for (const x of [0n, 1n]) s.same("never", s.compiled("never"), [x]);
});

test("one function that stands in two places reads what is around each", () => {
  const k = createKernelOf("machine");
  const [x, y, n] = [k.param("x"), k.param("y"), k.symbol("n")];
  const inner = k.composedFunction([y], k.expression(k.kernelPrimitive("join"), [y, n]));
  const block = (v: Value): Value => k.expression(k.kernelPrimitive("block"), [k.structure([[n, v]]), k.expression(inner, [value(k, "a")])]);
  const f = k.composedFunction([x], k.structure([[null, block(x)], [null, block(value(k, "two"))]]));
  const c = compile(k, f);
  assert.ok(c.ok, c.ok ? "" : c.reason);
  const a = c.call([value(k, "one")], STEPS);
  assert.equal(a.by, "numbers");
  assert.equal(shown(k, a.value, a.refuted), shown(k, value(k, ["aone", "atwo"]), false));
  assert.equal(evaluated(k, f, ["one"]), shown(k, a.value, a.refuted));
});

// ---- Programs made at random --------------------------------------------------

type T = "int" | "text" | "bool" | "sym" | "list" | "rec";
type Vars = readonly (readonly [string, T])[];
function program(below: (n: number) => number): string {
  const pick = <X>(xs: readonly X[]): X => xs[below(xs.length)];
  const ATOMS: Record<T, readonly string[]> = {
    int: ["0", "1", "2", "3", "(-1)", "8", "16", "9007199254740991"], text: ['""', '"a"', '"bc"', '"12345678"', '"é"'], bool: ["true", "false"],
    sym: ["`red", "`blue", "`cons"], list: ["nil", "build(3)"], rec: ['{n: 4, t: "z", s: `red, op: inc}'],
  };
  const expr = (t: T, depth: number, vars: Vars): string => {
    const mine = vars.filter(([, u]) => u === t);
    if (depth <= 0 || below(7) === 0) return mine.length > 0 && below(5) > 0 ? pick(mine)[0] : pick(ATOMS[t]);
    const e = (u: T): string => expr(u, depth - 1, vars);
    if (below(5) === 0) return `(if ${e("bool")} then ${e(t)} else ${e(t)})`;
    // A function's body, that may read what is around it.
    const inside = (): string => expr("int", depth - 1, [...vars, ["y", "int"]]);
    const any = (): string => e(pick(["int", "text", "bool", "sym", "list", "rec"] as const));
    switch (t) {
      case "int": return pick([
        () => `(${e("int")} ${pick(["+", "-", "*", "/", "%"])} ${e("int")})`, () => `(${e("int")} ${pick(["+", "-"])} ${e("int")})`, () => `count([${any()}, ${any()}])`, () => `bits.length(${e("text")})`,
        () => `get(${e("rec")}, \`n)`, () => `sum(${e("list")}, ${e("int")})`, () => `get([${e("int")}, ${e("int")}], ${pick(["0", "1", "1", e("int")])})`,
        () => `get(${e("rec")}, \`op)(${e("int")})`, () => `get(${e("list")}, \`head)`, () => `size(${e("rec")}, ${e("int")})`, () => `text.byte(${e("text")}, ${pick(["0", "1", e("int")])})`, () => `text.span(${e("text")}, 0, ${pick(["\"az\"", "\"az09\"", e("text")])})`, () => `text.until(${e("text")}, 0, ${e("text")})`, () => `text.int(${pick([e("text"), `int.text(${e("int")})`])})`, () => `((y) => ${inside()})(${e("int")})`, () => `count(put([${any()}], [], ${any()}))`, () => `apply((y) => ${inside()}, ${pick([`[${e("int")}]`, `put([], [], ${e("int")})`])})`, () => `apply(get(${e("rec")}, \`op), ${pick([`[${e("int")}]`, `put([], [], ${e("int")})`])})`, () => `get(put([${e("int")}], [], ${e("int")}), 1)`,
      ])();
      case "text": return pick([() => `(${e("text")} ++ ${e("text")})`, () => `int.text(${e("int")})`, () => `get(${e("rec")}, \`t)`, () => `bits.slice(${e("text")}, 0, ${pick(["0", "8", "8", "16"])})`, () => `spell(${e("list")})`, () => `spelling(${e("sym")})`])();
      case "bool": return pick([
        () => `(${e("int")} ${pick(["==", "<", ">", "!="])} ${e("int")})`, () => `(${e("text")} == ${e("text")})`, () => `(${e("sym")} == ${e("sym")})`, () => `(get(${e("list")}, \`kind) == \`nil)`, () => `(${e("bool")} && ${e("bool")})`, () => `(${e("text")} == ${e("int")})`, () => `is_failure(${any()})`, () => `text.starts(${e("text")}, ${pick(["0", "1", e("int")])}, ${e("text")})`,
      ])();
      case "sym": return pick([() => `get(${e("rec")}, \`s)`, () => `kind(${any()})`, () => `key(${e("rec")}, ${pick(["0", "1", "2", e("int")])})`, () => pick(ATOMS.sym), () => `symbol(${e("text")})`])();
      case "list": return pick([() => `cons(${e("int")}, ${e("list")})`, () => `map(${e("list")}, ${pick(["inc", "(y) => y * 2", `(y) => ${inside()}`, `(y) => ${inside()}`])})`, () => `get(${e("list")}, \`tail)`, () => `build(${below(6)})`])();
      case "rec": return below(3) === 0 ? `put(${e("rec")}, ${pick(["`n", "`more"])}, ${e("int")})` : `{n: ${e("int")}, t: ${e("text")}, s: ${e("sym")}, op: ${pick(["inc", "(y) => y - 3", "(y) => size({n: y, t: \"q\"}, y)", `(y) => ${inside()}`])}}`;
    }
  };
  const body = (t: T, depth: number, given: Vars): string => {
    const vars = [...given];
    const lines: string[] = [];
    for (let i = below(4); i > 0; i--) {
      const [name, u] = [`v${vars.length}`, pick(["int", "text", "bool", "sym", "list", "rec"] as const)];
      lines.push(`  ${name} = ${expr(u, 2, vars)}`);
      vars.push([name, u]);
    }
    // A function of the block, which calls itself and may read the block's names.
    const local = below(3) === 0 ? `fn${given.length}` : undefined;
    if (local !== undefined) lines.push(`  ${local}(i, y) => if i <= 0 then y else ${local}(i - 1, ${expr("int", 1, [...vars, ["y", "int"]])})`);
    if (below(4) === 0) lines.push(`  claim(${pick(["true", "1 < 2", expr("bool", 1, vars)])})`);
    const end = local !== undefined && t === "int" ? `(${expr(t, depth, vars)} + ${local}(3, 1))` : local !== undefined ? `(if ${local}(2, 0) > 5 then ${expr(t, depth, vars)} else ${expr(t, depth, vars)})` : expr(t, depth, vars);
    return lines.length === 0 ? ` ${end}` : `\n${lines.join("\n")}\n  ${end}`;
  };
  return [
    "nil = {kind: `nil}", "cons(h, t) => {kind: `cons, head: h, tail: t}", "inc(y) => y + 1",
    "build(n) => if n <= 0 then nil else cons(n, build(n - 1))",
    "sum(l, acc) => if l.kind == `nil then acc else sum(l.tail, acc + l.head)",
    "map(l, f) => if l.kind == `nil then nil else cons(f(l.head), map(l.tail, f))",
    "spell(l) => if l.kind == `nil then \"\" else int.text(l.head) ++ spell(l.tail)",
    `size(r, n) =>${body("int", 2, [["r", "rec"], ["n", "int"]]).replace(/size\(/g, "noSize(")}`, "noSize(r, n) => n + r.n",
    `turn(i, a, l, r) =>\n  w = ${expr("int", 2, [["i", "int"], ["a", "int"], ["l", "list"], ["r", "rec"]])}\n  if i <= 0 then ${pick(["a", "w", "a + sum(l, 0)"])} else turn(i - 1, ${expr("int", 2, [["i", "int"], ["a", "int"], ["w", "int"], ["r", "rec"]])}, ${expr("list", 2, [["i", "int"], ["l", "list"], ["w", "int"]])}, ${pick(["r", "{n: w, t: r.t, s: r.s, op: r.op}"])})`,
    `export f(a, t, l, r) =>${body(pick(["int", "text", "bool", "sym", "list", "rec"] as const), 4, [["a", "int"], ["t", "text"], ["l", "list"], ["r", "rec"]]).replace(/v0\b/g, "v0")}`,
    `export g(a, t, l, r) => [turn(${below(6)}, a, l, r), f(a + 1, t, l, r)]`, "",
  ].join("\n");
}

test("programs over data made at random answer as on both kernels, compiled as written and specialized", () => {
  const below = chance(7_112_026);
  const nil: Host = { entries: { kind: { symbol: "nil" } } };
  const cons = (head: Host, tail: Host): Host => ({ entries: { kind: { symbol: "cons" }, head, tail } });
  const rec = (n: Host, t: Host, s: string): Host => ({ entries: { n, t, s: { symbol: s } } });
  const inputs: Host[][] = [
    [0n, "", nil, rec(1n, "r", "red")], [2n, "abc", cons(5n, cons(-1n, nil)), rec(0n, "", "blue")],
    [2n ** 53n - 1n, "12345678", cons(2n ** 62n, nil), rec(-9n, "é", "cons")], [-5n, "a", cons("no", nil), rec("odd", 3n, "red")],
  ];
  const by: Record<string, number> = { numbers: 0, bigint: 0, machine: 0 };
  const why: Record<string, number> = {};
  let [compiled, asked, otherwise, needless] = [0, 0, 0, 0];
  for (let i = 0; i < 300; i++) {
    const text = program(below);
    try {
      const s = subject(text);
      for (const name of ["f", "g"]) {
        const written = s.here.get(name)!;
        for (const f of [written, specialize(s.k, written, 3_000n)]) {
          asked++;
          const c = f === undefined ? ({ ok: false, reason: "not specialized" } as const) : compile(s.k, f);
          if (!c.ok) {
            why[c.reason] = (why[c.reason] ?? 0) + 1;
            continue;
          }
          compiled++;
          // Compiled code answers as the function it is made from. `specialize` itself may answer where the text refuses.
          for (const args of inputs) {
            const [way, answer] = [s.same(name, c, args, f === written, f), evaluated(s.k, f!, args)];
            by[way]++;
            // An answer that holds a function is the machine's.
            if (way === "machine" && !/refuted|function/.test(answer)) needless++;
            if (answer !== evaluated(s.k, written, args)) otherwise++;
          }
        }
      }
    } catch (e) {
      throw new Error(`program ${i}:\n${text}\n${(e as Error).message}`, { cause: e });
    }
  }
  console.log(`compiled ${compiled} of ${asked}; answers ${JSON.stringify(by)}; not compiled ${JSON.stringify(why)}; left to the machine though it answers ${needless}; specialized answers unlike the text ${otherwise}`);
  assert.ok(needless < 20, `${needless} were left to the machine for no reason known`);
  assert.ok(compiled >= asked * 0.8, `only ${compiled} were compiled`);
  for (const [way, n] of Object.entries(by)) assert.ok(n >= 50, `only ${n} answered by ${way}`);
});
