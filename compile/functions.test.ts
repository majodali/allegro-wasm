// Functions handed over: a function of the program, or one the kernel made, given to compiled code as an
// argument or in a structure, called there, and given back. What is right is what both kernels answer.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernelOf } from "../next/kernel/create.js";
import type { Kernel, Value } from "../next/kernel/interface.js";
import { compile } from "./index.js";
import { exported, shown, specialize, STEPS, value, type Host } from "./support.js";

/** An argument: a value, a function the text exports, or what one of those gives. */
type Arg = { readonly host: Host } | { readonly fn: string } | { readonly made: string; readonly args: readonly Arg[] };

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
  const text = "export call(f, x) => f(x)\nexport byte(t) => text.byte(t, 0)\nexport hello(x) => \"hi\"\n";
  const { by, why } = calls(text, "call", [[fn("byte"), { host: "abc" }], [fn("hello"), n(1n)]]);
  assert.deepEqual([by[0], by[1]], ["machine", "numbers"]);
  assert.equal(why[0], "what it was handed is not compiled: the primitive text.byte is not compiled");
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
