// Functions handed over: a function of the program, or one the kernel made, given to compiled code as an
// argument or in a structure, called there, and given back. What is right is what both kernels answer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { createCompiling } from "./enter.js";
import { compile } from "./index.js";
import { chance, exported, shown, specialize, STEPS, value, type Host } from "./support.js";

/** An argument: a value, a function the text exports, or what one of those gives. */
type Arg = { readonly host: Host } | { readonly kernel: string } | { readonly fn: string } | { readonly made: string; readonly args: readonly Arg[] };

const answered = (k: Kernel, f: Value, args: readonly Value[]): string => {
  const r = k.evaluate(k.expression(f, [...args]), STEPS);
  if (!r.refuted && r.ended !== "complete") throw new Error(`an evaluation ${r.ended}`);
  return shown(k, k.current(r.value), r.refuted);
};

/** Calls the function with each list of arguments, compiled as written and specialized, against both kernels. Gives how each was answered. */
function calls(text: string, name: string, tries: readonly (readonly Arg[])[]): { by: string[]; why: string[] } {
  const kernels = (["machine", "reference"] as const).map((variant) => {
    const k = createKernelOf(variant);
    const here = exported(k, text);
    // Fields are registered before anything that writes them is compiled.
    if (here.has("ready")) k.evaluate(k.expression(here.get("ready")!, []), STEPS);
    const arg = (a: Arg): Value => {
      if ("host" in a) return value(k, a.host);
      if ("kernel" in a) return k.kernelPrimitive(a.kernel);
      if ("fn" in a) return here.get(a.fn)!;
      return k.current(k.evaluate(k.expression(here.get(a.made)!, a.args.map(arg)), STEPS).value);
    };
    return { k, here, arg };
  });
  const [{ k, here, arg }, ref] = kernels;
  const written = here.get(name)!;
  const special = specialize(k, written);
  assert.ok(special !== undefined, `${name} is not specialized`);
  const [by, why]: string[][] = [[], []];
  for (const f of [written, special]) {
    const c = compile(k, f);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    for (const t of tries) {
      const args = t.map(arg);
      const want = answered(k, f, args);
      const a = c.call(args, STEPS);
      const at = `${name}(${JSON.stringify(t, (_, x) => (typeof x === "bigint" ? String(x) : x))}) by ${a.by}`;
      assert.equal(shown(k, a.value, a.refuted), want, at);
      if (f === written) assert.equal(answered(ref.k, ref.here.get(name)!, t.map(ref.arg)), want, `${at}: the reference against the machine`);
      by.push(a.by);
      why.push(a.why ?? "");
    }
  }
  return { by, why };
}
const n = (x: bigint): Arg => ({ host: x });
const fn = (name: string): Arg => ({ fn: name });
const made = (name: string, ...args: Arg[]): Arg => ({ made: name, args });

const TEXT = [
  "export twice(f, x) => f(f(x))",
  "export inc(x) => x + 1",
  "export square(x) => x * x",
  "export adder(n) => x => x + n",
  "export compose(f, g) => x => f(g(x))",
  "export sum(f, n) => if n == 0 then 0 else f(n) + sum(f, n - 1)",
  "export each(f, n) => if n == 0 then 0 else (y => f(y) + 1)(n) + each(f, n - 1)",
  "export first(a, b) => a",
  "export onFirst(f, x) => f(x, x / 0)",
  "export plus(a, b) => a + b",
  "spin(x) => spin(x + 1)",
  "export onSpin(f, x) => f(x, spin(x))",
  "export typed(n) => {step: x => x * n, name: \"times\"}",
  "export useStep(t, x) => t.step(x) - 1",
  "export back(f) => f",
  "export pick(c, f, g) => if c == 0 then f else g",
  "export kept(f) => {f: f, n: 1}",
  "",
].join("\n");

test("a function handed over is compiled, and called as it is", () => {
  for (const [name, tries] of [
    ["twice", [[fn("inc"), n(4n)], [fn("square"), n(3n)], [made("adder", n(5n)), n(4n)], [made("compose", fn("inc"), fn("square")), n(6n)]]],
    ["sum", [[fn("inc"), n(100n)], [made("adder", n(-3n)), n(50n)], [fn("square"), n(0n)]]],
    ["each", [[fn("square"), n(20n)], [made("adder", n(2n)), n(5n)]]],
    ["useStep", [[made("typed", n(3n)), n(7n)], [made("typed", n(-1n)), n(0n)]]],
  ] as const) {
    const { by } = calls(TEXT, name, tries as readonly (readonly Arg[])[]);
    assert.deepEqual([...new Set(by)], ["numbers"], name);
  }
});

test("a function handed over goes back as the same function", () => {
  for (const [name, tries] of [
    ["back", [[fn("inc")], [made("adder", n(1n))]]],
    ["pick", [[n(0n), fn("inc"), fn("square")], [n(1n), made("adder", n(2n)), fn("inc")]]],
    ["kept", [[made("compose", fn("inc"), fn("inc"))]]],
  ] as const) {
    const { by } = calls(TEXT, name, tries as readonly (readonly Arg[])[]);
    assert.deepEqual([...new Set(by)], ["numbers"], name);
  }
  // The very function, not one that does the same.
  const k = createKernelOf("machine");
  const here = exported(k, TEXT);
  const c = compile(k, here.get("back")!);
  assert.ok(c.ok);
  assert.equal(c.call([here.get("inc")!], STEPS).value, here.get("inc"));
});

test("what a function handed over is not given where it does not need it is not evaluated", () => {
  const { by } = calls(TEXT, "onFirst", [[fn("first"), n(5n)], [fn("plus"), n(5n)]]);
  // The second needs what refuses: compiled code refuses too, and the machine answers.
  assert.deepEqual(by, ["numbers", "machine", "numbers", "machine"]);
  // What would never end, were it evaluated.
  assert.deepEqual(calls(TEXT, "onSpin", [[fn("first"), n(5n)]]).by, ["numbers", "numbers"]);
});

test("where a function handed over leaves the numbers, or is called with too few arguments, the answer is still right", () => {
  const { by } = calls(TEXT, "twice", [[fn("square"), n(3_000_000_000n)], [fn("square"), n(2n ** 40n)], [fn("first"), n(1n)], [fn("twice"), n(1n)]]);
  assert.deepEqual(by.slice(0, 4), ["bigint", "bigint", "machine", "machine"]);
});

test("a function handed over that is not compiled leaves the call to the machine", () => {
  const text = "export call(f, x) => f(x)\nexport whole(t) => bits.int(t)\nexport hello(x) => \"hi\"\n";
  const { by, why } = calls(text, "call", [[fn("whole"), { host: "abc" }], [fn("hello"), n(1n)]]);
  assert.deepEqual([by[0], by[1]], ["machine", "numbers"]);
  assert.equal(why[0], "what it was handed is not compiled: the primitive bits.int is not compiled");
});

test("a function handed over that writes a field is compiled for fields, and so is what it is handed to", () => {
  const text = [
    "nothing(on) => []",
    "write = register(`type, nothing)",
    "export ready() => write(0, \"mark\")",
    "export call(f, x) => f(x)",
    "export twice(f, x) => f(f(x))",
    "export marked(x) => write(x, \"mark\")",
    "export markOf(f, x) => carried(f(x), `type, \"none\")",
    "export markedFn() => write(x => x + 1, \"a function\")",
    "export fnMark(f, x) => [carried(f, `type, \"none\"), f(x)]",
    "export callIt(f, x) => f(x)",
    "",
  ].join("\n");
  // `ready` takes no argument, and is refuted: that is the machine's.
  for (const name of ["call", "twice", "markOf"]) assert.deepEqual(calls(text, name, [[fn("marked"), n(3n)], [fn("ready"), n(3n)]]).by, ["numbers", "machine", "numbers", "machine"], name);
  for (const name of ["fnMark", "callIt"]) assert.deepEqual(calls(text, name, [[made("markedFn"), n(3n)], [fn("marked"), n(1n)]]).by, ["numbers", "numbers", "numbers", "numbers"], name);
});

test("a function is applied to a list, written out or worked out", () => {
  const text = [
    "forever(n) => forever(n + 1)",
    "range(n) => if n == 0 then [] else put(range(n - 1), [], n)",
    "table = {two: (a, b) => a * 10 + b, one: a => a + 1, zero: () => 9, first: (a, b) => a}",
    "export two(a, b) => a - b",
    "export zero() => 9",
    "export written(f, x) => apply(f, [x, 1])",
    "export worked(f, n) => apply(f, range(n))",
    "export entry(k, n) => apply(get(table, k), range(n))",
    // An entry is evaluated only where the function needs it.
    "export unread(n) => [apply((a, b) => a, [n, forever(n)]), apply(table.first, put([n], [], forever(n)))]",
    "export needed(n) => apply(table.two, put([n], [], 1 / n))",
    // An entry with a key is no argument.
    "export keyed(n) => [apply(() => n, {a: 1}), apply(table.zero, put({a: 1}, `b, n))]",
    "export keyed_too(n) => apply(a => a, {a: n})",
    "export given(f, l) => apply(f, l)",
    // Each is used as something else too, where it is not applied.
    "export either(c, x, l) => if c then x + 1 else apply(x, l)",
    "export listed(c, f, l) => if c then l + 1 else apply(f, l)",
    // A list and a longer one made from it, that may hold the same items.
    "export shared(n) =>\n  l = range(n)\n  m = put(l, [], 5)\n  [apply(table.two, m), apply(table.one, l)]",
    "export loop(n, acc) => if n == 0 then acc else apply(loop, [n - 1, acc + n])",
    "export prim(a, b) => apply(int.add, [a, b])",
    "export branch(c) => apply(if c then (a, b) => a else (a, b) => b, [1, 2])",
    "",
  ].join("\n");
  const sym = (symbol: string): Arg => ({ host: { symbol } });
  const list = (...host: Host[]): Arg => ({ host });
  const all = (name: string, tries: readonly (readonly Arg[])[]): string[] => calls(text, name, tries).by;
  assert.deepEqual(all("written", [[fn("two"), n(5n)], [n(1n), n(5n)]]), ["numbers", "machine", "numbers", "machine"]);
  assert.deepEqual(all("worked", [[fn("two"), n(2n)], [fn("two"), n(1n)], [fn("two"), n(3n)]]), ["numbers", "machine", "machine", "numbers", "machine", "machine"]);
  for (const k of ["two", "one", "zero", "first", "gone"]) all("entry", [0n, 1n, 2n, 3n].map((x) => [sym(k), n(x)]));
  for (const name of ["needed", "keyed", "shared"]) all(name, [[n(1n)], [n(0n)], [n(2n)]]);
  // Were the entry of the longer list handed over too, that would be one argument too many.
  assert.deepEqual([...new Set(all("shared", [[n(1n)]]))], ["numbers"]);
  all("given", [[fn("two"), list(7n, 3n)], [fn("two"), n(3n)], [n(3n), list(7n, 3n)], [fn("two"), { host: { entries: { a: 1n, b: 2n } } }], [fn("two"), list()], [fn("two"), list("x", 3n)], [fn("zero"), list()], [fn("zero"), n(3n)], [fn("zero"), sym("s")]]);
  const [yes, no]: Arg[] = [{ host: true }, { host: false }];
  for (const [name, tries] of [["either", [[yes, n(1n), n(1n)], [no, fn("two"), list(7n, 3n)]]], ["listed", [[yes, n(1n), n(1n)], [no, fn("two"), list(7n, 3n)]]]] as const)
    assert.deepEqual([...new Set(all(name, tries))], ["numbers"], name);
  assert.deepEqual(new Set([...all("prim", [[n(1n), n(2n)]]), ...all("branch", [[yes], [no]])]), new Set(["numbers"]));
  const k = createKernelOf("machine");
  const here = exported(k, text);
  // `specialize` makes no function of the first, which holds a call that does not end, nor of the last, which is always
  // refuted. The second is a loop, and takes no room for a turn.
  for (const [name, args, by] of [["unread", [3n], "numbers"], ["loop", [100_000n, 0n], "numbers"], ["keyed_too", [3n], "machine"]] as const) {
    const [f, given] = [here.get(name)!, args.map((x) => value(k, x))];
    const c = compile(k, f);
    assert.ok(c.ok, c.ok ? "" : c.reason);
    const a = c.call(given, STEPS);
    assert.deepEqual([a.by, shown(k, a.value, a.refuted)], [by, answered(k, f, given)], name);
  }
});

test("what is applied, and what it is given, keep the fields they carry", () => {
  const text = [
    "nothing(on) => []",
    "write = register(`type, nothing)",
    "export ready() => write(0, \"mark\")",
    "export marked(x) => write(x, \"mark\")",
    "export one(l) => apply(x => [x, carried(x, `type, \"none\")], l)",
    "export both(x) => one(write([write(x, \"in\")], \"out\"))",
    "export gives(f, l) => carried(apply(f, l), `type, \"none\")",
    "export used(f, l) => apply(f, l) + 1",
    "export carrier(x) => apply(write((a, b) => [a, b], \"f\"), put([write(x, 1)], [], x))",
    "",
  ].join("\n");
  const numbers = (name: string, tries: readonly (readonly Arg[])[]): void => assert.deepEqual([...new Set(calls(text, name, tries).by)], ["numbers"], name);
  numbers("both", [[n(3n)], [{ host: "abc" }]]);
  numbers("one", [[{ host: [1n] }]]);
  for (const name of ["gives", "used"]) numbers(name, [[fn("marked"), { host: [4n] }]]);
  numbers("carrier", [[n(3n)]]);
});

test("types that hold methods that read them, and each other, are compiled once each, also when worked out before", () => {
  const text = [
    "typed(v, t) => {value: v, type: t}",
    "other(t, u, b) => if b.type.name == t.name then b.value else b.value * u.scale",
    "same(t, u) => (a, b) => typed(if a.value == other(t, u, b) then t.scale else u.scale, t)",
    "adds(t, u) => (a, b) => typed(a.value * t.scale + other(t, u, b), u)",
    "listed(l, i, out) => if i == count(l) then out else listed(l, i + 1, put(out, [], l[i]))",
    "One = {name: \"One\", scale: 3, members: listed([same(One, Two), adds(One, Two), a => typed(a.value, Three)], 0, [])}",
    "Two = {name: \"Two\", scale: 5, members: listed([same(Two, Three), adds(Two, Three), a => typed(a.value, One)], 0, [])}",
    "Three = {name: \"Three\", scale: 7, members: listed([same(Three, One), adds(Three, One), a => typed(a.value, Two)], 0, [])}",
    "call(i, a, b) => a.type.members[i](a, b)",
    "export f(x, y) => call(0, call(1, call(1, typed(x, One), typed(y, Two)), typed(y, One)), typed(x, Three)).value * 1000 + call(1, typed(x, Three), typed(y, One)).value",
    "export ready() => f(1, 2)",
    "",
  ].join("\n");
  // `calls` has the machine work `ready` out first, and with it the three types.
  assert.deepEqual([...new Set(calls(text, "f", [[n(3n), n(2n)], [n(0n), n(0n)], [n(7n), n(-4n)]]).by)], ["numbers"]);
});

test("a function made in two places reads what is around it in each, also through a value that holds itself", () => {
  const text = [
    "make(n) =>",
    "  t = {n: n, up: x => x + t.n, near: x => t.up(x) * t.n}",
    "  t",
    "kept(n) =>",
    "  up(x) => if x > n then n else up(x + n)",
    "  {up: up, both: (x, m) => (y => up(y) * n + m)(x)}",
    "Two = make(2)",
    "Five = kept(5)",
    "export f(x, a, b) => (make(a).near(x) * 1000 + make(b).near(x)) * 1000 + Two.near(x)",
    "export g(x, a) => (h => h(x) * 1000 + h(a))(y => (z => z * a + y)(x))",
    "export h(x, a, b) => (kept(a).both(x, b) * 1000 + kept(b).both(x, a)) * 1000 + Five.both(x, a)",
    "export through(x) =>",
    "  deep(y) => y + x",
    "  mid(y) => deep(y) * 2",
    "  {a: mid(1), b: 2}.a",
    "export ready() => f(1, 2, 3) + h(1, 2, 3)",
    "",
  ].join("\n");
  const numbers = (name: string, tries: readonly (readonly Arg[])[]): void => assert.deepEqual([...new Set(calls(text, name, tries).by)], ["numbers"], name);
  for (const name of ["f", "h"]) numbers(name, [[n(3n), n(2n), n(5n)], [n(1n), n(7n), n(4n)]]);
  numbers("g", [[n(3n), n(2n)], [n(-1n), n(9n)]]);
  numbers("through", [[n(3n)], [n(8n)]]);
});

const PRIMITIVE_TEXT = [
  "nothing(on) => []",
  "mark = register(`type, nothing)",
  "export ready() => mark(0, 1)",
  "export call(f, x) => f(x)",
  "export call2(f, x, y) => f(x, y)",
  "export call3(f, x, y, z) => f(x, y, z)",
  "export all(f, l) => apply(f, l)",
  "export fold(f, l, i, acc) => if i == count(l) then acc else fold(f, l, i + 1, f(acc, l[i]))",
  "ops = {plus: int.add, less: int.lt, size: count, pick: int.mul}",
  "export written(x, y) => if ops.less(x, y) then ops.plus(x, y) else ops.pick(x, y)",
  "export chosen(c, x, y) => (if c then int.add else int.mul)(x, y)",
  "export local(x) =>",
  "  g = if x > 0 then int.neg else int.text",
  "  fold2(f, n) => if n == 0 then x else f(fold2(f, n - 1), n)",
  "  [g(x), fold2(int.sub, 4)]",
  "export kinds(x) => [kind(int.add), kind(count), kind(x)]",
  "export back(c) => if c then int.add else get",
  "export inside(x) => {n: x, f: int.add, g: [count, x]}",
  "export give(f) => {f: f}",
  "export putIt(f) => put([1], [], f)",
  "export marks(f, x) => carried(f(mark(x, 5)), `type, 0)",
  "export holds(f) => carried(mark(f, 5), `type, 0)",
  "export own(c, x) => if c then x else carried(mark(int.add, x), `type, 0)",
  "export plain(f) => carried(f, `type, 7)",
  "export writes(f, x) => carried(f(x, 5), `type, 0)",
  "export writer() => mark",
  "export equal(f, g) => f == g",
  "export safe(f, x) => f(true, x, 1 / 0)",
  "",
].join("\n");
/** What the text makes of these: a primitive reaches a function from the text only. */
const prim = (name: string): Arg => ({ fn: name });
const PRIMS = [["add", "int.add"], ["neg", "int.neg"], ["text", "int.text"], ["half", "float.div"], ["size", "count"], ["get2", "get"], ["apply2", "apply"], ["kind1", "kind"], ["also2", "also"], ["toInt", "bits.int"]].map(([name, is]) => `export ${name} = ${is}\n`).join("");
const primitives = (name: string, tries: readonly (readonly Arg[])[]) => calls(PRIMITIVE_TEXT + PRIMS, name, tries);

test("a primitive is a value: handed over, chosen, held in a structure, and applied to a list", () => {
  const list: Arg = { host: [1n, 2n, 3n] };
  for (const [name, tries] of [
    ["call", [[prim("neg"), n(3n)], [prim("text"), n(3n)], [prim("size"), list], [prim("kind1"), list], [prim("kind1"), prim("add")]]],
    ["call2", [[prim("add"), n(3n), n(4n)], [{ kernel: "join" }, { host: "a" }, { host: "b" }], [prim("get2"), list, n(1n)], [{ kernel: "same" }, n(3n), n(3n)], [prim("also2"), n(1n), n(2n)], [prim("half"), { host: 3 }, { host: 0.5 }], [prim("apply2"), prim("add"), { host: [3n, 4n] }]]],
    ["call3", [[{ kernel: "if" }, { host: true }, n(1n), n(2n)], [{ kernel: "if" }, { host: false }, n(1n), n(2n)]]],
    ["all", [[prim("add"), { host: [5n, 6n] }], [prim("neg"), { host: [5n] }]]],
    ["fold", [[prim("add"), list, n(0n), n(0n)], [prim("get2"), { host: [0n, 1n] }, n(0n), { host: [[7n, 8n]] }]]],
    ["written", [[n(2n), n(3n)], [n(3n), n(3n)], [n(4n), n(3n)]]],
    ["chosen", [[{ host: true }, n(3n), n(4n)], [{ host: false }, n(3n), n(4n)]]],
    ["local", [[n(3n)], [n(-3n)]]],
    ["kinds", [[n(3n)], [prim("add")]]],
    // What it is not given where it does not need it is not evaluated.
    ["safe", [[{ kernel: "if" }, n(4n)]]],
  ] as const) assert.deepEqual([...new Set(primitives(name, tries as readonly (readonly Arg[])[]).by)], ["numbers"], name);
  assert.ok(primitives("call2", [[prim("add"), n(2n ** 60n), n(1n)]]).by.every((x) => x === "bigint"));
});

test("a primitive goes back as itself", () => {
  for (const [name, tries] of [["back", [[{ host: true }], [{ host: false }]]], ["inside", [[n(1n)]]], ["give", [[prim("add")], [{ kernel: "if" }], [{ kernel: "claim" }]]], ["putIt", [[prim("neg")]]]] as const) {
    assert.deepEqual([...new Set(primitives(name, tries as readonly (readonly Arg[])[]).by)], ["numbers"], name);
  }
  const k = createKernelOf("machine");
  const here = exported(k, PRIMITIVE_TEXT + PRIMS);
  k.evaluate(k.expression(here.get("ready")!, []), STEPS);
  const c = compile(k, here.get("back")!);
  assert.ok(c.ok);
  const a = c.call([value(k, true)], STEPS);
  assert.deepEqual([a.by, k.current(a.value) === k.current(here.get("add")!)], ["numbers", true]);
});

test("a primitive carries no field, hands none on, and may be what writes one", () => {
  assert.deepEqual([...new Set(primitives("marks", [[prim("neg"), n(3n)], [prim("text"), n(3n)]]).by)], ["numbers"]);
  assert.deepEqual([...new Set(primitives("plain", [[prim("neg")]]).by)], ["numbers"]);
  assert.deepEqual([...new Set(primitives("writes", [[{ made: "writer", args: [] }, n(3n)]]).by)], ["numbers"]);
  // The machine refutes a field written on one. Specializing may lose that (survey/refusal.ts), so the first is asked: as written.
  assert.equal(primitives("holds", [[prim("neg")]]).by[0], "machine");
  assert.equal(primitives("own", [[{ host: false }, n(3n)]]).by[0], "machine");
});

test("a primitive the machine refuses, or that is not compiled, leaves the call to it", () => {
  const { by, why } = primitives("call", [[prim("add"), n(1n)], [{ kernel: "refuse" }, n(1n)], [prim("neg"), { host: true }], [{ kernel: "claim" }, { host: true }], [prim("toInt"), { host: "abc" }]]);
  assert.deepEqual([...new Set(by)], ["machine"]);
  assert.deepEqual([...new Set(why)].filter((x) => x.includes("not compiled")), ["what it was handed is not compiled: it uses the outcome of a claim as a value", "what it was handed is not compiled: the primitive bits.int is not compiled"]);
  assert.deepEqual([...new Set(primitives("equal", [[prim("add"), prim("add")]]).by)], ["machine"]);
});

test("small functions and primitives handed over, made at random, answer as on both kernels", () => {
  const some = chance(26);
  const pick = <T>(l: readonly T[]): T => l[some(l.length)];
  const prims = ["int.add", "int.sub", "int.mul", "int.div", "int.mod", "get", "count", "kind", "int.neg", "int.lt", "int.text"];
  /** An expression over these names. Many refuse, and only some of those are needed. */
  const expr = (names: readonly string[], deep: number): string => {
    const e = (): string => expr(names, deep - 1);
    if (deep === 0 || some(5) === 0) return pick([...names, ...names, "0", "1", "2", "9007199254740991", "[4, 1, 2]", "1 / 0", "true", "\"text of 8\""]);
    return pick([
      () => `(${e()} ${pick(["+", "-", "*"])} ${e()})`, () => `(if ${e()} ${pick(["<", "==", ">"])} ${e()} then ${e()} else ${e()})`, () => `get(${e()}, ${e()})`,
      () => `get([${e()}, ${e()}], ${e()})`, () => `(x => ${expr([...names, "x"], deep - 1)})(${e()})`, () => `${pick(["f", "g"])}(${e()}, ${e()})`,
    ])();
  };
  let numbers = 0;
  for (let i = 0; i < 150; i++) {
    const body = (names: readonly string[]): string => expr(names, 2).replace(/\b[fg]\(/g, "h(");
    const over = (): string => (some(3) === 0 ? pick(prims) : `(a, b) => ${body(["a", "b", "n"])}`);
    const text = [
      "h(a, b) => a",
      "use2(f, g, x, y) => if x > 3 then f(x, g(y, x)) else g(f(y, 1 / 0), x)",
      "fold(f, i, acc) => if i == 0 then acc else fold(f, i - 1, f(acc, i))",
      `over(f, g, n, m) => ${expr(["n", "m"], 3)}`,
      `export t(n, m) => use2(${over()}, ${over()}, n, m)`,
      `export u(n, m) => fold(${over()}, m, n)`,
      `export v(n, m) => over(${over()}, ${over()}, n, m)`,
      "",
    ].join("\n");
    for (const name of ["t", "u", "v"]) {
      const k = createKernelOf("machine");
      const ref = createKernelOf("reference");
      const calling = createCompiling(0);
      const [here, there, inside] = [exported(k, text), exported(ref, text), exported(calling, text)];
      const c = compile(k, here.get(name)!);
      for (const args of [[5n, 3n], [2n, 4n]]) {
        const given = (to: Kernel): Value[] => args.map((x) => value(to, x));
        const want = answered(k, here.get(name)!, given(k));
        assert.equal(answered(ref, there.get(name)!, given(ref)), want, text);
        assert.equal(answered(calling, inside.get(name)!, given(calling)), want, text);
        if (!c.ok) continue;
        const a = c.call(given(k), STEPS);
        assert.equal(shown(k, a.value, a.refuted), want, `${name}(${args}) by ${a.by} in\n${text}`);
        if (a.by !== "machine") numbers++;
      }
    }
  }
  assert.ok(numbers > 200, `${numbers} answered by compiled code`);
});

test("what is worked out early because it is at hand refuses where the machine refuses", () => {
  const text = [
    "nothing(on) => []",
    "mark = register(`type, nothing)",
    "export ready() => mark(0, 1)",
    "carries(x, m) => if x > 0 then carried(m, `type, 0) else x",
    "needs(x, m) => if x > 0 then m else x",
    "export marks(p, x) => carries(x, mark(p, x))",
    "export few(f, x) => needs(x, f(x))",
    "export item(l, at, x) => needs(x, l[at])",
    "export given(f, l, at, x) => needs(x, f(l, at))",
    "export itself(f, x) => needs(x, f(f))",
    "export calls(g) => g(g)",
    "export first(a, b) => a",
    "export one(a) => a",
    "export neg = int.neg",
    "export at(l, i) => l[i]",
    "",
  ].join("\n");
  // This one would never end.
  assert.deepEqual([...new Set(calls(text, "itself", [[fn("calls"), n(0n)], [fn("one"), n(0n)]]).by)], ["numbers"]);
  // One that is not needed stands in no function's way, and then the answer is compiled code's.
  for (const [name, bad, good] of [
    ["marks", [fn("neg")], [n(4n)]],
    ["few", [fn("first")], [fn("one")]],
    ...[{ host: "1" }, { host: true }, n(-1n), n(3n), { host: { symbol: "a" } }].flatMap((at: Arg) => [
      ["item", [{ host: [7n, 8n, 9n] }, at], [{ host: [7n, 8n, 9n] }, n(1n)]],
      ["given", [fn("at"), { host: [7n, 8n, 9n] }, at], [fn("at"), { host: [7n, 8n, 9n] }, n(1n)]],
    ] as [string, Arg[], Arg[]][]),
  ] as [string, Arg[], Arg[]][]) {
    const by = (args: Arg[], x: bigint): string => calls(text, name, [[...args, n(x)]]).by[0];
    assert.deepEqual([by(bad, 1n), by(bad, 0n), by(good, 1n), by(good, 0n)], ["machine", "numbers", "numbers", "numbers"], name);
  }
});
