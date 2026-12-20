// From the form a function is compiled from (ir.ts) to JavaScript.
//
// There are two ways to hold an integer, and a text for each:
//   "numbers"  a JavaScript number. Each operation checks that its answer is a whole number a
//              double holds exactly, and throws INEXACT where it is not;
//   "bigint"   a BigInt, wrapped to 64 bits after each operation: always right, and slower.
// What refuses throws REFUSE. Whoever runs the code takes both up (index.ts).

import { needsOf, partsOf, Unsupported, type Binding, type Func, type Node } from "./ir.js";

export type Mode = "numbers" | "bigint";

const HELPERS: Readonly<Record<Mode, string>> = {
  numbers: `function X() { throw INEXACT; }
function R() { throw REFUSE; }
function C(t) { return t <= 9007199254740991 && t >= -9007199254740991 ? t : X(); }
function D(a, b) { return b === 0 ? R() : (a - a % b) / b + 0; }
function M(a, b) { return b === 0 ? R() : a % b + 0; }
function I(x) { return x - x === 0 ? C(Math.trunc(x) + 0) : R(); }
function N(x) { return x === x ? -x : R(); }`,
  bigint: `function R() { throw REFUSE; }
function W(t) { return BigInt.asIntN(64, t); }
function D(a, b) { return b === 0n ? R() : W(a / b); }
function M(a, b) { return b === 0n ? R() : a % b; }
function I(x) {
  if (x - x !== 0) return R();
  const n = BigInt(Math.trunc(x));
  return n === W(n) ? n : R();
}
function N(x) { return x === x ? -x : R(); }`,
};

const JS: Readonly<Record<string, string>> = { lt: "<", gt: ">", le: "<=", ge: ">=", eq: "===", add: "+", sub: "-", mul: "*", div: "/" };

function prim(name: string, a: string, b: string, mode: Mode): string {
  const [of, op] = name.split(".");
  if (op === "lt" || op === "gt" || op === "le" || op === "ge" || op === "eq") return `(${a} ${JS[op]} ${b})`;
  if (name === "int.float") return mode === "numbers" ? a : `Number(${a})`;
  if (name === "float.int") return `I(${a})`;
  // The sign of what is not a number is a bit the kernel keeps and JavaScript does not show: N refuses it.
  if (name === "float.neg") return `N(${a})`;
  if (of === "float") return `(${a} ${JS[op]} ${b})`;
  if (op === "div") return `D(${a}, ${b})`;
  if (op === "mod") return `M(${a}, ${b})`;
  if (op === "neg") return mode === "numbers" ? `(0 - ${a})` : `W(-${a})`;
  // A product of numbers may be minus zero, which no integer is.
  if (mode === "numbers") return op === "mul" ? `C(${a} * ${b} + 0)` : `C(${a} ${JS[op]} ${b})`;
  return `W(${a} ${JS[op]} ${b})`;
}

function literal(bits: bigint, kind: string, mode: Mode): string {
  if (kind === "float") {
    const d = new DataView(new ArrayBuffer(8));
    d.setBigInt64(0, bits);
    const x = d.getFloat64(0);
    if (Number.isNaN(x) && bits !== 0x7ff8000000000000n) throw new Unsupported("it holds a pattern that is not a number, and not the plain one");
    return Object.is(x, -0) ? "(-0)" : `(${x})`;
  }
  if (mode === "bigint") return `(${bits}n)`;
  return Number.isSafeInteger(Number(bits)) ? `(${bits})` : "X()";
}

function func(f: Func, mode: Mode): string {
  /** The bindings of the function: each has a variable, and one evaluated where it is first needed a flag beside it. */
  const variables = new Set<Binding>();
  const flagged = new Set<Binding>();
  let loops = false;
  type Held = ReadonlySet<Binding>;

  const expr = (n: Node, held: Held): string => {
    switch (n.op) {
      case "bits": return literal(n.bits, n.rep.kind, mode);
      case "truth": return String(n.value);
      case "param": return `p${n.index}`;
      case "refuse": return "R()";
      case "prim": return prim(n.name, expr(n.args[0], held), n.args.length > 1 ? expr(n.args[1], held) : "", mode);
      case "same": {
        const [a, b] = [expr(n.args[0], held), expr(n.args[1], held)];
        // Equality is of bits: zero is not minus zero, and what is not a number is itself.
        return n.args[0].rep.kind === "float" ? `Object.is(${a}, ${b})` : `(${a} === ${b})`;
      }
      case "if": return `(${expr(n.args[0], held)} ? ${expr(n.args[1], held)} : ${expr(n.args[2], held)})`;
      case "call": return `f${n.callee.id}(${n.args.map((a) => expr(a, held)).join(", ")})`;
      case "let": return expr(n.body, held);
      case "bound": {
        const b = n.binding;
        variables.add(b);
        if (held.has(b)) return `v${b.id}`;
        flagged.add(b);
        return `(s${b.id} ? v${b.id} : (v${b.id} = ${expr(b.value as Node, held)}, s${b.id} = true, v${b.id}))`;
      }
    }
  };

  /** The bindings an expression reads, those of the bindings it reads among them. */
  const reads = (n: Node, out: Set<Binding>): Set<Binding> => {
    if (n.op === "bound" && !out.has(n.binding)) {
      out.add(n.binding);
      reads(n.binding.value as Node, out);
    }
    for (const p of partsOf(n)) reads(p, out);
    return out;
  };

  /** An expression whose value is the function's. */
  const tail = (n: Node, held: Held, pad: string): string => {
    if (n.op === "let") {
      // What the body surely needs is worked out first, each after what it reads: no flag is kept for it.
      const needs = needsOf(n.body);
      const now = new Set(held);
      let text = "";
      const work = (b: Binding): void => {
        if (now.has(b) || flagged.has(b)) return;
        for (const r of reads(b.value as Node, new Set())) if (needs !== "all" && needs.has(r)) work(r);
        if (now.has(b) || flagged.has(b)) return;
        const made = expr(b.value as Node, now);
        variables.add(b);
        now.add(b);
        text += `${pad}v${b.id} = ${made};\n`;
      };
      if (needs !== "all") for (const b of needs) if (typeof b !== "number") work(b);
      return text + tail(n.body, now, pad);
    }
    if (n.op === "if") return `${pad}if (${expr(n.args[0], held)}) {\n${tail(n.args[1], held, pad + "  ")}${pad}} else {\n${tail(n.args[2], held, pad + "  ")}${pad}}\n`;
    if (n.op === "call" && n.callee === f) {
      // A call of itself as its value goes round: no room is taken for each turn.
      loops = true;
      const changed = n.args.flatMap((a, i) => (a.op === "param" && a.index === i ? [] : [i]));
      return `${changed.map((i) => `${pad}const t${i} = ${expr(n.args[i], held)};\n`).join("")}${changed.map((i) => `${pad}p${i} = t${i};\n`).join("")}${pad}continue L;\n`;
    }
    return `${pad}return ${expr(n, held)};\n`;
  };

  const body = tail(f.body, new Set(), "    ");
  const flags = [...flagged].map((b) => `s${b.id}`);
  const names = [...[...variables].map((b) => `v${b.id}`), ...flags];
  return [
    `// ${f.name.replace(/[^\w. ()-]/g, "?")}`,
    `function f${f.id}(${f.params.map((_, i) => `p${i}`).join(", ")}) {`,
    ...(names.length > 0 ? [`  let ${names.join(", ")};`] : []),
    loops ? "  L: for (;;) {" : "  {",
    // Each turn evaluates its bindings anew.
    ...(flags.length > 0 ? [`    ${flags.map((s) => `${s} = `).join("")}false;`] : []),
    body + "  }",
    "}",
  ].join("\n");
}

/** The text of a function body that takes INEXACT and REFUSE and gives the first of these functions. */
export function emitJs(funcs: readonly Func[], mode: Mode): string {
  return `"use strict";\n${HELPERS[mode]}\n${funcs.map((f) => func(f, mode)).join("\n")}\nreturn f0;\n`;
}
