// The compiler of functions over integers, floats and truths. What is right is what the kernel
// answers: each case is run on the machine, on the reference kernel and compiled.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createKernelOf } from "../next/kernel/create.js";
import { compile, type Compiled } from "./index.js";
import { evaluated, exported, shown, specialize, STEPS, value, type Host } from "./support.js";

const MIN = -(2n ** 63n), MAX = 2n ** 63n - 1n, SAFE = 2n ** 53n - 1n;

/** A text in both kernels, and a function of it compiled. */
function subject(text: string) {
  const [k, ref] = [createKernelOf("machine"), createKernelOf("reference")];
  const [here, there] = [exported(k, text), exported(ref, text)];
  const compiled = (name: string): Compiled => {
    const c = compile(k, here.get(name)!);
    assert.ok(c.ok, c.ok ? "" : `${name}: ${c.reason}`);
    return c;
  };
  /** Runs it all ways, and gives how the compiled one answered. */
  const same = (name: string, c: Compiled, args: readonly Host[]): string => {
    const want = evaluated(k, here.get(name)!, args);
    const a = c.call(args.map((x) => value(k, x)), STEPS);
    const at = `${name}(${args.map((x) => (Object.is(x, -0) ? "-0" : String(x))).join(", ")}) by ${a.by}`;
    assert.equal(shown(k, a.value, a.refuted), want, `${at}, against the machine`);
    assert.equal(evaluated(ref, there.get(name)!, args), want, `${at}: the reference against the machine`);
    return a.by;
  };
  return { k, here, compiled, same };
}
const reason = (text: string): string => {
  const k = createKernelOf("machine");
  const c = compile(k, exported(k, text).get("f")!);
  return c.ok ? "compiled" : c.reason;
};

test("every integer operation answers as the kernel does at the edges of what each way holds", () => {
  const two = { add: "a + b", sub: "a - b", mul: "a * b", div: "a / b", mod: "a % b", lt: "a < b", gt: "a > b", le: "a <= b", ge: "a >= b", eq: "a == b" };
  const s = subject([...Object.entries(two).map(([n, e]) => `export ${n}(a, b) => ${e}`), "export neg(a) => int.neg(a)", "export toFloat(a) => int.float(a)", ""].join("\n")
    .replace("a == b", "(a + 0) == b"));
  const edges = [0n, 1n, -1n, 2n, 3n, -7n, 10n, 3037000500n, SAFE, -SAFE, SAFE + 1n, SAFE + 2n, MAX, MIN, MIN + 1n, 4503599627370497n];
  const by = new Set<string>();
  for (const name of Object.keys(two)) {
    const c = s.compiled(name);
    for (const a of edges) for (const b of edges) by.add(s.same(name, c, [a, b]));
  }
  for (const name of ["neg", "toFloat"]) for (const a of edges) by.add(s.same(name, s.compiled(name), [a]));
  assert.deepEqual([...by].sort(), ["bigint", "machine", "numbers"]);
});

test("no integer is minus zero: one made a float is plain zero", () => {
  const s = subject("export mul(a, b) => int.float(a * b)\nexport div(a, b) => int.float(a / b)\nexport mod(a, b) => int.float(a % b)\nexport neg(a) => int.float(int.neg(a))\nexport whole(x) => int.float(float.int(x))\n");
  for (const name of ["mul", "div", "mod"]) for (const [a, b] of [[0n, -1n], [-1n, 0n], [0n, 5n], [-4n, 2n], [-1n, 3n], [1n, -3n]]) s.same(name, s.compiled(name), [a, b]);
  s.same("neg", s.compiled("neg"), [0n]);
  for (const x of [-0, -0.5, 0.5]) s.same("whole", s.compiled("whole"), [x]);
});

test("every float operation answers as the kernel does, zeros and what is not a number among them", () => {
  const two = { add: "float.add(a, b)", sub: "float.sub(a, b)", mul: "float.mul(a, b)", div: "float.div(a, b)", lt: "float.lt(a, b)", gt: "float.gt(a, b)", le: "float.le(a, b)", ge: "float.ge(a, b)", eq: "float.eq(a, b)", bits: "float.add(a, 0.0) == b" };
  const s = subject([...Object.entries(two).map(([n, e]) => `export ${n}(a, b) => ${e}`), "export neg(a) => float.neg(a)", "export toInt(a) => float.int(a)", ""].join("\n"));
  const edges = [0, -0, 1, -1, 0.1, 1.5, -2.5, 1e300, 5e-324, Infinity, -Infinity, NaN, 2 ** 53, 2 ** 62, 2 ** 63, -(2 ** 63), -0.5];
  for (const name of Object.keys(two)) {
    const c = s.compiled(name);
    for (const a of edges) for (const b of edges) s.same(name, c, [a, b]);
  }
  for (const name of ["neg", "toInt"]) for (const a of edges) s.same(name, s.compiled(name), [a]);
});

test("a loop runs on numbers, goes over to BigInt where a total leaves them, and takes no room for a turn", () => {
  const s = subject("sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nexport total(n) => sum(1, n, 0)\nfact(n, acc) => if n < 2 then acc else fact(n - 1, acc * n)\nexport factorial(n) => fact(n, 1)\n");
  for (const f of [s.here.get("total")!, specialize(s.k, s.here.get("total")!)!]) {
    const c = compile(s.k, f);
    assert.ok(c.ok);
    // The reference kernel evaluates on the host's stack, and ends some hundreds of turns in.
    for (const n of [-1n, 0n, 1n, 2n, 100n]) assert.equal(s.same("total", c, [n]), "numbers");
    const a = c.call([value(s.k, 1_000_000n)]);
    assert.equal(a.by, "numbers");
    assert.equal(shown(s.k, a.value, a.refuted), shown(s.k, value(s.k, 500000500000n), false));
  }
  const f = s.compiled("factorial");
  assert.equal(s.same("factorial", f, [18n]), "numbers");
  assert.equal(s.same("factorial", f, [25n]), "bigint");
  assert.equal(s.same("factorial", f, [70n]), "bigint");
});

test("what is not needed is not evaluated, or does no harm", () => {
  const s = subject([
    "second(a, b) => b",
    "export unused(x) => second(1 / x, x + 1)",
    "forever(n) => forever(n + 1)",
    "export branch(x) =>\n  never = forever(x)\n  far = 100 / x\n  if x == 0 then 7 else if x == 1 then far + far else if x == 2 then never else far",
    "export turns(n) => turn(n, 0)",
    "turn(n, acc) =>\n  square = n * n\n  if n <= 0 then acc else if n % 2 == 0 then turn(n - 1, acc + square + square) else turn(n - 1, if n % 3 == 0 then acc else acc + square)",
    "",
  ].join("\n"));
  for (const x of [0n, 1n, 5n, MAX]) s.same("unused", s.compiled("unused"), [x]);
  for (const x of [0n, 1n, 3n, -4n]) s.same("branch", s.compiled("branch"), [x]);
  for (const x of [0n, 1n, 2n, 9n, 50n]) s.same("turns", s.compiled("turns"), [x]);
});

test("a recursion too deep for the host's stack is answered by the machine", () => {
  const s = subject("down(n) => if n <= 0 then 0 else 1 + down(n - 1)\nexport depth(n) => down(n)\n");
  const c = s.compiled("depth");
  assert.equal(s.same("depth", c, [100n]), "numbers");
  const a = c.call([value(s.k, 60_000n)], STEPS);
  assert.equal(a.by, "machine");
  assert.equal(shown(s.k, a.value, a.refuted), shown(s.k, value(s.k, 60_000n), false));
});

test("an argument of another kind, or too many of them, is the machine's to answer", () => {
  const s = subject("export f(x) => x + 1\nexport g(c) => if c then 1 else 2\n");
  assert.equal(s.same("f", s.compiled("f"), [true]), "machine");
  assert.equal(s.same("f", s.compiled("f"), [1n, 2n]), "machine");
  assert.equal(s.same("g", s.compiled("g"), [3n]), "machine");
  assert.equal(s.same("g", s.compiled("g"), [true]), "numbers");
});

test("what is out of scope is refused with the reason", () => {
  assert.equal(reason('export f(x) => x ++ "a"\n'), "the kernel's join is not compiled");
  assert.equal(reason("export f(x) => {a: x}\n"), "it holds a structure");
  assert.equal(reason("export f(x) => int.text(x)\n"), "the primitive int.text is not compiled");
  assert.equal(reason("export f(g) => g(1)\n"), "it calls a function worked out at a run");
  assert.equal(reason("export f(x) => float.add(int.float(x + 1), x)\n"), "one value is used both as int and as float");
  assert.equal(reason("export f(x) =>\n  y = y + x\n  y\n"), "a binding reads itself");
  assert.equal(reason("loop(n) => if n == 0 then 0 else loop(n - 1)\npick(c, a) => if c == 0 then 0 else a\nexport f(x) => pick(x, loop(x))\n"), "an argument of pick that may not be needed calls a function");
});

// ---- Programs made at random --------------------------------------------------

/** A generator of numbers below n, the same each run. */
const chance = (seed: number) => (n: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
type T = "int" | "float" | "bool";
interface Scope { readonly vars: readonly (readonly [string, T])[]; readonly calls: readonly { readonly name: string; readonly takes: readonly T[]; readonly gives: T }[] }

function program(below: (n: number) => number): string {
  const pick = <X>(xs: readonly X[]): X => xs[below(xs.length)];
  const INTS = ["0", "1", "2", "3", "(-1)", "7", "10", "94906267", "9007199254740991", "9223372036854775807", "(-9223372036854775808)"];
  const FLOATS = ["0.0", "1.0", "0.5", "(-2.5)", "1000000.25", "0.1"];
  const expr = (t: T, depth: number, s: Scope): string => {
    const vars = s.vars.filter(([, u]) => u === t);
    if (depth <= 0 || below(6) === 0) {
      if (vars.length > 0 && below(4) > 0) return pick(vars)[0];
      return t === "int" ? pick(INTS) : t === "float" ? pick(FLOATS) : pick(["true", "false"]);
    }
    const e = (u: T): string => expr(u, depth - 1, s);
    const calls = s.calls.filter((c) => c.gives === t);
    if (calls.length > 0 && below(4) === 0) {
      const c = pick(calls);
      return `${c.name}(${c.takes.map(e).join(", ")})`;
    }
    if (below(4) === 0) return `(if ${e("bool")} then ${e(t)} else ${e(t)})`;
    if (t === "int") return below(12) === 0 ? `float.int(${e("float")})` : below(10) === 0 ? `int.neg(${e("int")})` : `(${e("int")} ${pick(["+", "-", "*", "+", "-", "*", "/", "%"])} ${e("int")})`;
    if (t === "float") return below(5) === 0 ? `int.float(${e("int")})` : below(8) === 0 ? `float.neg(${e("float")})` : `float.${pick(["add", "sub", "mul", "div"])}(${e("float")}, ${e("float")})`;
    return below(3) === 0 ? `float.${pick(["lt", "gt", "le", "ge", "eq"])}(${e("float")}, ${e("float")})` : below(5) === 0 ? `(${e("bool")} && ${e("bool")})` : `(${e("int")} ${pick(["<", ">", "<=", ">=", "==", "!="])} ${e("int")})`;
  };
  const body = (t: T, depth: number, s: Scope): string => {
    const vars = [...s.vars];
    const lines: string[] = [];
    for (let i = below(4); i > 0; i--) {
      const [name, u] = [`v${vars.length}`, pick(["int", "int", "float", "bool"] as const)];
      lines.push(`  ${name} = ${expr(u, 2, { ...s, vars })}`);
      vars.push([name, u]);
    }
    const last = expr(t, depth, { ...s, vars });
    return lines.length === 0 ? ` ${last}` : `\n${lines.join("\n")}\n  ${last}`;
  };
  const vars = [["a", "int"], ["b", "int"], ["x", "float"]] as const;
  const turn = { vars: [["n", "int"], ...vars] as const, calls: [] };
  const helper = `helper(a, b, x) =>${body("int", 3, { vars, calls: [] })}`;
  const calls: Scope["calls"] = [{ name: "helper", takes: ["int", "int", "float"], gives: "int" }];
  // A loop, its bindings evaluated at each turn, and a recursion that goes on after its call.
  const l = { ...turn, calls };
  const loop = `loop(n, a, b, x) =>\n  w0 = ${expr("int", 2, l)}\n  w1 = ${expr("bool", 2, l)}\n  if n <= 0 then ${expr("int", 2, l)} else if w1 then loop(n - 1, w0, ${expr("int", 2, turn)}, ${expr("float", 2, turn)}) else loop(n - 1, ${expr("int", 2, turn)}, w0, x)`;
  const rec = `rec(n, a) => if n <= 0 then a else ${expr("int", 1, { vars: turn.vars.slice(0, 2), calls })} ${pick(["+", "-", "*"])} rec(n - 1, ${expr("int", 2, { vars: turn.vars.slice(0, 2), calls: [] })})`;
  const gives = pick(["int", "int", "float", "bool"] as const);
  const top: Scope = { vars, calls: [...calls, { name: "started", takes: ["int", "int", "float"], gives: "int" }, { name: "recurred", takes: ["int"], gives: "int" }] };
  return [helper, loop, rec, `started(a, b, x) => loop(${below(7)}, a, b, x)`, `recurred(a) => rec(${below(7)}, a)`, `export f(a, b, x) =>${body(gives, 4, top)}`, ""].join("\n");
}

test("programs made at random answer as on both kernels, compiled as written and specialized", () => {
  const below = chance(20261219);
  const inputs: Host[][] = [[0n, 1n, 0.5], [3n, -7n, -0], [12n, 5n, 1e10], [SAFE, 2n, NaN], [MIN, -1n, Infinity], [94906267n, 94906267n, -1.5]];
  const by: Record<string, number> = { numbers: 0, bigint: 0, machine: 0 };
  const why: Record<string, number> = {};
  let compiled = 0;
  for (let i = 0; i < 400; i++) {
    const text = program(below);
    try {
      const s = subject(text);
      const written = s.here.get("f")!;
      for (const f of [written, specialize(s.k, written)]) {
        if (f === undefined) {
          why["not specialized"] = (why["not specialized"] ?? 0) + 1;
          continue;
        }
        const c = compile(s.k, f);
        if (!c.ok) {
          why[c.reason] = (why[c.reason] ?? 0) + 1;
          continue;
        }
        compiled++;
        for (const args of inputs) by[s.same("f", c, args)]++;
      }
    } catch (e) {
      throw new Error(`program ${i}:\n${text}\n${(e as Error).message}`, { cause: e });
    }
  }
  console.log(`compiled ${compiled} of 800; answers ${JSON.stringify(by)}; not compiled ${JSON.stringify(why)}`);
  assert.ok(compiled >= 300, `only ${compiled} were compiled`);
  for (const [way, n] of Object.entries(by)) assert.ok(n >= 50, `only ${n} answered by ${way}`);
});
