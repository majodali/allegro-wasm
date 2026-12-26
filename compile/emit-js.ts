// From the form a function is compiled from (ir.ts) to JavaScript, on what runtime-js.ts gives.
//
// There are two ways to hold an integer, and a text for each:
//   "numbers"  a JavaScript number. Each operation checks that its answer is a whole number a
//              double holds exactly, and throws INEXACT where it is not;
//   "bigint"   a BigInt, wrapped to 64 bits after each operation: always right, and slower.
// What refuses throws REFUSE. Whoever runs the code takes both up (index.ts).

import { carriesOf, givesOf, harmless, needsOf, type Needs } from "./infer.js";
import { partsOf, PRIMITIVES, Unsupported, type Binding, type Func, type Kind, type Node } from "./ir.js";
import { runtimeNames, type Mode } from "./runtime-js.js";

const JS: Readonly<Record<string, string>> = { lt: "<", gt: ">", le: "<=", ge: ">=", eq: "===", add: "+", sub: "-", mul: "*", div: "/" };
const quoted = (bytes: string): string => `"${bytes.replace(/[^ !#-[\]-~]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`)}"`;

function prim(name: string, [a, b, c]: readonly string[], mode: Mode): string {
  const [of, op] = name.split(".");
  if (name === "length") return mode === "numbers" ? `(${a}.length * 8)` : `BigInt(${a}.length * 8)`;
  if (name === "slice") return `slice(${a}, ${b}, ${c})`;
  if (name === "join") return `join(${a}, ${b})`;
  if (name === "symbol") return `symbolOf(${a})`;
  if (name === "text.starts") return `starts(${a}, ${b}, ${c})`;
  if (name === "text.int") return mode === "numbers" ? `C(Number(intIn(${a})))` : `intIn(${a})`;
  if (name === "float.text") return `floatText(${a})`;
  // Each gives a count or a byte, as a number.
  const small = name === "text.byte" ? `byteAt(${a}, ${b})` : name === "text.span" ? `span(${a}, ${b}, ${c})` : name === "text.until" ? `until(${a}, ${b}, ${c})` : undefined;
  if (small !== undefined) return mode === "numbers" ? small : `BigInt(${small})`;
  if (name === "int.text") return `String(${a})`;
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

const floatOf = (bits: bigint): number => {
  const d = new DataView(new ArrayBuffer(8));
  d.setBigInt64(0, bits);
  return d.getFloat64(0);
};
const floatText = (x: number): string => (Object.is(x, -0) ? "(-0)" : `(${x})`);
function literal(bits: bigint, want: Kind, mode: Mode): string {
  const x = floatOf(bits);
  if (want === "float") {
    if (Number.isNaN(x) && bits !== 0x7ff8000000000000n) throw new Unsupported("it holds a pattern that is not a number, and not the plain one");
    return floatText(x);
  }
  if (want === "text") {
    let t = "";
    for (let i = 56n; i >= 0n; i -= 8n) t += String.fromCharCode(Number((bits >> i) & 255n));
    return quoted(t);
  }
  if (want === "bool") return "R()";
  const small = Number.isSafeInteger(Number(bits));
  // Of 64 bits nothing tells the kind of, those that make a float of an ordinary size are held as one.
  if (want === "any" && !small && Math.abs(x) > 1e-100 && Math.abs(x) < 1e100) return `new Float(${floatText(x)})`;
  return mode === "bigint" ? `(${bits}n)` : small ? `(${bits})` : "X()";
}

/** Code of one kind as code of another. */
function as(code: string, from: Kind, to: Kind): string {
  if (from === to) return code;
  if (to === "any") return from === "float" ? `new Float(${code})` : code;
  const x = from === "any" ? code : as(code, from, "any");
  return `${{ int: "toInt", float: "toFloat", bool: "toBool", text: "toText" }[to]}(${x})`;
}

/**
 * A number for each symbol: symbol i is the constant HOST.constants[i], and an entry with it as its key is
 * the property "$i" of a structure. All that is compiled on one runtime numbers them alike.
 */
export class Symbols {
  readonly all: object[] = [];
  private readonly at = new Map<object, number>();
  number(s: object): number {
    let i = this.at.get(s);
    if (i === undefined) this.at.set(s, (i = this.all.push(s) - 1));
    return i;
  }
  has(s: object): boolean {
    return this.at.has(s);
  }
}

/** What the functions share: a number for each symbol and for each shape of structure. */
class Shared {
  /** The claims counted, numbered as the symbols are. */
  readonly read = new Set<number>();
  readonly shapes = new Map<string, readonly number[]>();
  readonly used = new Set<number>();
  constructor(readonly symbols: Symbols, readonly claims: Symbols) {}
  symbol(s: object): number {
    const i = this.symbols.number(s);
    this.used.add(i);
    return i;
  }
  shape(keys: readonly object[]): string {
    const ids = keys.map((s) => this.symbol(s));
    const name = `S${ids.join("_")}`;
    this.shapes.set(name, ids);
    return name;
  }
  text(): string {
    return [
      ...[...this.used].map((i) => `const k${i} = constants[${i}];`),
      ...[...this.shapes].map(([name, ids]) => [
        `class ${name} extends Structure { constructor(${ids.map((i) => `a${i}`).join(", ")}) { super(); ${ids.map((i) => `this.$${i} = a${i};`).join(" ")} } }`,
        `${name}.prototype.names = [${ids.map((i) => `"$${i}"`).join(", ")}];`,
        `${name}.prototype.keys = [${ids.map((i) => `k${i}`).join(", ")}];`,
      ].join("\n")),
      ...[...this.read].map((i) => [
        `function get${i}(o) { let v = o.$${i}; if (v === undefined) R(); if (v instanceof Thunk) o.$${i} = v = force(v); return v; }`,
        `function seen${i}(o) { return o === undefined ? undefined : seen(o.$${i}); }`,
      ].join("\n")),
    ].join("\n");
  }
}

/** A function as a value: whoever calls it hands over values of any kind, or what evaluates them. */
function codeOf(f: Func, captured: readonly string[], now?: string): string {
  const { own, args } = entered(f);
  return `new Code((${own.join(", ")}) => ${as(`f${f.id}(${[...args, ...captured].join(", ")})`, f.result, "any")}, ${f.arity}${now === undefined ? "" : `, (${own.map((_, i) => `a${i}`).join(", ")}) => ${now}`})`;
}
/** The same for a function that is given its last parameters, so many, when it is made a value. */
function closedOver(f: Func, last: number, now?: string): string {
  const { own, args } = entered(f);
  const arity = f.arity - last;
  return `(${own.slice(arity).join(", ")}) => new Code((${own.slice(0, arity).join(", ")}) => ${as(`f${f.id}(${args.join(", ")})`, f.result, "any")}, ${arity}${now === undefined || last === 0 ? "" : `, (${own.slice(0, arity).map((_, i) => `a${i}`).join(", ")}) => { ${own.slice(arity).map((e, i) => `const a${arity + i} = seen(${e});`).join(" ")} return ${now}; }`})`;
}
function entered(f: Func): { readonly own: readonly string[]; readonly args: readonly string[] } {
  const own = Array.from({ length: f.arity }, (_, i) => `e${i}`);
  const args = own.map((e, i) => (f.lazy.has(i) ? e : as(f.params[i] !== "any" && f.carries.has(i) ? `U(F(${e}))` : `F(${e})`, "any", f.params[i])));
  return { own, args };
}

type Held = ReadonlySet<Binding>;
const NONE: Held = new Set();
/** Where a value goes: it is the function's, or it is put in a variable. */
type Sink = "return" | Binding;

function func(f: Func, mode: Mode, shared: Shared, nows: Map<Func, string>): string {
  const memo = new Map<Binding, Needs>();
  /** What counts a claim that holds, where claims are counted. */
  const counted = (site: object | undefined, put: (count: string) => string): string | undefined => (site === undefined ? undefined : put(`T(${shared.claims.number(site)})`));
  const reading = new Map<Binding, ReadonlySet<Binding>>();
  /** The bindings with a variable, those that may have a value already, and those with a function that evaluates them where first needed. */
  const variables = new Set<Binding>();
  const begun = new Set<Binding>();
  const later = new Map<Binding, string>();
  let [loops, closes] = [false, false];

  const giving = (n: Node): Kind | "word" | undefined => givesOf(n, f);

  /** Code of a value without the fields it may carry. */
  const content = (n: Node, code: string): string => (carriesOf(n, f) ? `U(${code})` : code);
  const bare = (n: Node, held: Held): string => content(n, expr(n, "any", held));

  /** An expression evaluated, as code of this kind. */
  const expr = (n: Node, want: Kind, held: Held): string => {
    const to = (code: string, from: Kind): string => as(from === "any" && want !== "any" ? content(n, code) : code, from, want);
    switch (n.op) {
      case "word": return literal(n.bits, want, mode);
      case "text": return to(quoted(n.bytes), "text");
      case "truth": return to(String(n.value), "bool");
      case "symbol": return to(`k${shared.symbol(n.symbol)}`, "any");
      case "function": return to(n.args.length === 0 ? `m${n.func.id}` : made(n.func, n.args.map((a, i) => handed(n.func, n.func.arity + i, a, held))), "any");
      case "constant": return to(`h${n.func.id}()`, "any");
      case "structure": {
        const args = n.args.map((a) => put(a, held)).join(", ");
        return to(n.keys === undefined ? `new List([${args}])` : `new ${shared.shape(n.keys)}(${args})`, "any");
      }
      case "param": return to(f.lazy.has(n.index) ? `(p${n.index} = F(p${n.index}))` : `p${n.index}`, f.params[n.index]);
      case "bound": {
        variables.add(n.binding);
        return to(held.has(n.binding) ? `v${n.binding.id}` : `${asked(n.binding)}()`, n.binding.kind);
      }
      case "prim": {
        const [takes, gives] = PRIMITIVES[n.name];
        return to(prim(n.name, n.args.map((a, i) => expr(a, takes[i], held)), mode), gives);
      }
      case "same": {
        const [a, b] = n.args;
        if (b.op === "symbol") return to(`sameSymbol(${expr(a, "any", held)}, ${expr(b, "any", held)})`, "bool");
        if (a.op === "symbol") return to(`sameSymbol(${expr(b, "any", held)}, ${expr(a, "any", held)})`, "bool");
        const [x, y] = [giving(a), giving(b)];
        const kind = x === "word" ? y : y === "word" ? x : x === y ? x : "any";
        // A text longer than eight bytes costs steps to compare.
        if (kind === "text" && !n.args.some((x) => x.op === "text" && x.bytes.length < 8)) return to(`sameText(${expr(a, kind, held)}, ${expr(b, kind, held)})`, "bool");
        if (kind === "int" || kind === "text" || kind === "bool") return to(`(${expr(a, kind, held)} === ${expr(b, kind, held)})`, "bool");
        // Equality is of bits: zero is not minus zero, and what is not a number is itself.
        if (kind === "float") return to(`Object.is(${expr(a, kind, held)}, ${expr(b, kind, held)})`, "bool");
        return to(`same(${bare(a, held)}, ${bare(b, held)})`, "bool");
      }
      case "get": {
        const [o, key] = n.args;
        if (key.op === "symbol") {
          const i = shared.symbol(key.symbol);
          shared.read.add(i);
          return to(`get${i}(${bare(o, held)})`, "any");
        }
        return to(`get(${bare(o, held)}, ${bare(key, held)})`, "any");
      }
      case "count": return to(mode === "numbers" ? `count(${bare(n.args[0], held)})` : `BigInt(count(${bare(n.args[0], held)}))`, "int");
      case "kind": return to(`kind(${bare(n.args[0], held)})`, "any");
      case "spelling": return to(`spelled(${bare(n.args[0], held)})`, "text");
      case "key": return to(`keyAt(${bare(n.args[0], held)}, ${expr(n.args[1], "int", held)})`, "any");
      case "put": return to(`added(${bare(n.args[0], held)}, ${bare(n.args[1], held)}, ${put(n.args[2], held)})`, "any");
      case "write": {
        const [x, e] = n.args;
        const plain = x.op === "structure" || x.op === "function" || /^(int|float|bool|text)$/.test(giving(x) ?? "");
        const [code, field] = [expr(x, "any", held), `k${shared.symbol(n.field)}`];
        return to(plain ? `new Carrying(${code}, ${field}, ${put(e, held)}, undefined)` : `carry(${code}, ${field}, ${put(e, held)})`, "any");
      }
      case "carried": return to(`((q = heldIn(${expr(n.args[0], "any", held)}, ${expr(n.args[1], "any", held)})) !== undefined ? q : ${expr(n.args[2], "any", held)})`, "any");
      case "if": return `(${expr(n.args[0], "bool", held)} ? ${expr(n.args[1], want, held)} : ${expr(n.args[2], want, held)})`;
      case "claim": return `(${expr(n.args[0], "bool", held)} ? ${counted(n.site, (t) => `(${t}, ${expr(n.args[1], want, held)})`) ?? expr(n.args[1], want, held)} : R())`;
      case "after": return `(${expr(n.args[0], "any", held)}, ${expr(n.args[1], want, held)})`;
      case "call": return to(`f${n.callee.id}(${n.args.map((a, i) => handed(n.callee, i, a, held)).join(", ")})`, n.callee.result);
      case "apply": return to(`code(${bare(n.args[0], held)}, ${n.args.length - 1})(${n.args.slice(1).map((a) => put(a, held)).join(", ")})`, "any");
      case "spread": return to(`spread(${bare(n.args[0], held)}, ${bare(n.args[1], held)})`, "any");
      case "let": return expr(n.body, want, held);
      case "refuse": return "R()";
    }
  };
  /** A function as a value. What it reads of this one is read when it is called. */
  const made = (g: Func, captured: readonly string[]): string => {
    closes = true;
    return codeOf(g, captured);
  };
  const handed = (callee: Func, i: number, a: Node, held: Held): string => (callee.lazy.has(i) ? put(a, held) : expr(a, callee.params[i], held));

  /** An expression nothing may need: its value where that is at hand, and otherwise what evaluates it. */
  const put = (n: Node, held: Held): string => {
    if (n.op === "param" && f.lazy.has(n.index)) return `p${n.index}`;
    if (n.op === "let") return put(n.body, held);
    if (harmless(n, f) || (n.op === "bound" && held.has(n.binding))) return expr(n, "any", held);
    const at = ready(n, held, { left: 24 });
    closes = true;
    const off = n.op === "bound" && n.binding.kind !== "float" ? `new Thunk(${(variables.add(n.binding), asked(n.binding))})` : `new Thunk(() => ${expr(n, "any", held)})`;
    return at === undefined ? off : `((q = ${at}) !== undefined ? q : ${off})`;
  };

  /** Code that gives a value of kind "any" where it is at hand, and undefined where it is not. It evaluates nothing that may run long or refuse. */
  const ready = (n: Node, held: Held, room: { left: number; /** For `now`: the parameters are what it is given. */ readonly given?: boolean }): string | undefined => {
    if (--room.left < 0) return undefined;
    /** The values of these, without the fields they carry. */
    const parts = (of: readonly Node[]): string[] | undefined => {
      const all = of.map((x) => {
        const code = ready(x, held, room);
        return code && content(x, code);
      });
      return all.every((x) => x !== undefined) ? (all as string[]) : undefined;
    };
    switch (n.op) {
      case "function": return n.args.length === 0 ? expr(n, "any", held) : undefined;
      case "word": case "text": case "truth": case "symbol": return expr(n, "any", held);
      case "constant": return `c${n.func.id}`;
      case "param":
        if (room.given) return f.params[n.index] !== "any" && f.carries.has(n.index) ? `U(a${n.index})` : `a${n.index}`;
        return f.lazy.has(n.index) ? `seen(p${n.index})` : expr(n, "any", held);
      case "bound": return held.has(n.binding) ? expr(n, "any", held) : ready(n.binding.value, held, room);
      case "let": return ready(n.body, held, room);
      case "get": {
        if (n.args[1].op !== "symbol") {
          const all = parts(n.args);
          return all && `itemSeen(${all.join(", ")})`;
        }
        const o = ready(n.args[0], held, room);
        const i = shared.symbol(n.args[1].symbol);
        shared.read.add(i);
        return o === undefined ? undefined : `seen${i}(${content(n.args[0], o)})`;
      }
      case "if": {
        const [c, a, b] = [parts([n.args[0]]), ready(n.args[1], held, room), ready(n.args[2], held, room)];
        return c === undefined || a === undefined || b === undefined ? undefined : `ifSeen(${c[0]}, ${a}, ${b})`;
      }
      case "write": {
        if (room.given) return undefined;
        const x = ready(n.args[0], held, room);
        return x === undefined ? undefined : `carrySeen(${x}, k${shared.symbol(n.field)}, ${put(n.args[1], held)})`;
      }
      case "carried": {
        if (n.args[1].op !== "symbol") return undefined;
        const [x, e] = [ready(n.args[0], held, room), ready(n.args[2], held, room)];
        return x === undefined || e === undefined ? undefined : `heldSeen(${x}, ${expr(n.args[1], "any", held)}, ${e})`;
      }
      case "apply": {
        // One that asked others in turn might go on for long.
        if (room.given) return undefined;
        const to = parts([n.args[0]]);
        return to && `nowOf(${to[0]}, ${n.args.length - 1})(${n.args.slice(1).map((a) => ready(a, held, room) ?? "undefined").join(", ")})`;
      }
      case "same": {
        const all = parts(n.args);
        return all && `sameSeen(${all.join(", ")})`;
      }
      case "prim": {
        if (n.name === "join") {
          const all = parts(n.args);
          return all && `joinSeen(${all.join(", ")})`;
        }
        const [of, op] = n.name.split(".");
        if (!/^(add|sub|mul|lt|gt|le|ge)$/.test(op ?? "")) return undefined;
        const all = parts(n.args);
        if (all === undefined) return undefined;
        const gives = PRIMITIVES[n.name][1];
        const e = `a ${JS[op]} b${of === "int" && op === "mul" && mode === "numbers" ? " + 0" : ""}`;
        return `${of}Seen(${all.join(", ")}, (a, b) => ${gives === "float" ? `new Float(${e})` : e})`;
      }
      default: return undefined;
    }
  };

  /** The name of the function that evaluates a binding where it is first needed. */
  const asked = (b: Binding): string => {
    if (!later.has(b)) {
      later.set(b, "");
      closes = true;
      begun.add(b);
      later.set(b, `    const b${b.id} = () => {\n      if (v${b.id} !== undefined) return v${b.id};\n${run(b.value, NONE, "      ", b)}      return v${b.id};\n    };\n`);
    }
    return `b${b.id}`;
  };
  /** The bindings a binding's value reads, and what those read. */
  const reads = (b: Binding): ReadonlySet<Binding> => {
    const known = reading.get(b);
    if (known !== undefined) return known;
    const out = new Set<Binding>();
    const walk = (n: Node): void => {
      if (n.op === "bound" && !out.has(n.binding)) {
        out.add(n.binding);
        walk(n.binding.value);
      }
      partsOf(n).forEach(walk);
    };
    walk(b.value);
    reading.set(b, out);
    return out;
  };

  /** Statements that evaluate an expression and put its value where it goes. */
  const run = (n: Node, before: Held, pad: string, sink: Sink): string => {
    // What it surely needs is evaluated first, each after what it reads.
    const needs = needsOf(n, memo);
    const held = new Set(before);
    const working = new Set<Binding>();
    let text = "";
    const work = (b: Binding): void => {
      if (held.has(b) || b === sink || working.has(b)) return;
      working.add(b);
      if (needs !== "all") for (const r of reads(b)) if (needs.has(r)) work(r);
      if (held.has(b)) return;
      variables.add(b);
      const known = begun.has(b);
      begun.add(b);
      text += known ? `${pad}if (v${b.id} === undefined) {\n${run(b.value, held, pad + "  ", b)}${pad}}\n` : run(b.value, held, pad, b);
      held.add(b);
    };
    if (needs !== "all") for (const b of needs) if (typeof b !== "number") work(b);
    return text + last(n, held, pad, sink);
  };
  const last = (n: Node, held: Held, pad: string, sink: Sink): string => {
    if (n.op === "let") return last(n.body, held, pad, sink);
    if (n.op === "if") return `${pad}if (${expr(n.args[0], "bool", held)}) {\n${run(n.args[1], held, pad + "  ", sink)}${pad}} else {\n${run(n.args[2], held, pad + "  ", sink)}${pad}}\n`;
    if (n.op === "claim") return `${pad}if (!${expr(n.args[0], "bool", held)}) R();\n${counted(n.site, (t) => `${pad}${t};\n`) ?? ""}${run(n.args[1], held, pad, sink)}`;
    if (n.op === "after") return `${pad}${expr(n.args[0], "any", held)};\n${run(n.args[1], held, pad, sink)}`;
    if (sink !== "return") return `${pad}v${sink.id} = ${expr(n, sink.kind, held)};\n`;
    if (n.op === "call" && n.callee === f) {
      // A call of itself as its value goes round: no room is taken for each turn.
      loops = true;
      const changed = n.args.flatMap((a, i) => (a.op === "param" && a.index === i ? [] : [i]));
      return `${changed.map((i) => `${pad}const t${i} = ${handed(f, i, n.args[i], held)};\n`).join("")}${changed.map((i) => `${pad}\0${i} = t${i};\n`).join("")}${pad}continue L;\n`;
    }
    return `${pad}return ${expr(n, f.result, held)};\n`;
  };

  const body = run(f.body, NONE, "    ", "return");
  const now = f.asValue && f.captures.length === 0 ? ready(f.body, NONE, { left: 24, given: true }) : undefined;
  if (now !== undefined) nows.set(f, now);
  // Where something evaluated later reads the parameters, each turn has its own.
  const own = loops && closes;
  const names = f.params.map((_, i) => i);
  return [
    `// ${f.name.replace(/[^\w. ()-]/g, "?")}`,
    `function f${f.id}(${names.map((i) => (own ? `a${i}` : `p${i}`)).join(", ")}) {`,
    // A step for each call and each turn. A constant is no call.
    `  ${loops ? "L: for (;;) " : ""}{${f.constant ? "" : " if (--FUEL.n < 0) FUEL.more();"}`,
    ...(own && names.length > 0 ? [`    let ${names.map((i) => `p${i} = a${i}`).join(", ")};`] : []),
    ...(variables.size > 0 ? [`    let ${[...variables].map((b) => `v${b.id}`).join(", ")};`] : []),
    [...later.values()].join("") + body.replaceAll("\0", own ? "a" : "p") + "  }",
    "}",
    ...(f.asked !== undefined ? [`let c${f.id};\nfunction h${f.id}() { return c${f.id} !== undefined ? c${f.id} : (c${f.id} = asked(${f.id})); }`]
      : f.each ? [`let c${f.id};\nfunction h${f.id}() { return f${f.id}(); }`]
      : f.constant ? [`let c${f.id};\nfunction h${f.id}() { return c${f.id} !== undefined ? c${f.id} : (c${f.id} = ${f.source !== undefined ? `from(f${f.id}(), sources[${f.id}])` : `f${f.id}()`}); }`]
      : []),
    ...(f.asValue && f.captures.length === 0 ? [`const m${f.id} = ${codeOf(f, [], now)};`] : []),
  ].join("\n");
}

export interface Emitted {
  /** The text of a function body that takes RT, the runtime (runtime-js.ts), and HOST. It gives the first of the functions, as it is called, as a value, and as what makes a value of it from its last parameters. */
  readonly text: string;
  /** HOST.constants: the symbols, numbered (Symbols). */
  readonly symbols: readonly object[];
  /** HOST.asked gives what the machine has for a constant, by the number of its function. */
  /** HOST.sources: for each function that is a constant, what the kernel evaluates to the same value. */
  readonly sources: readonly (object | undefined)[];
}
/** `symbols` and `claims`: how those already compiled on the same runtime number them. `last`: how many parameters `closed` takes. */
export function emitJs(funcs: readonly Func[], mode: Mode, symbols = new Symbols(), claims = new Symbols(), last = 0): Emitted {
  const shared = new Shared(symbols, claims);
  const nows = new Map<Func, string>();
  const text = funcs.map((f) => func(f, mode, shared, nows)).join("\n");
  const now = nows.get(funcs[0]);
  const head = `"use strict";\nconst { ${runtimeNames(mode).join(", ")} } = RT;\nconst { constants, sources, asked } = HOST;\nlet q;\n`;
  return { symbols: symbols.all, sources: funcs.map((f) => f.source), text: `${head}${shared.text()}\n${text}\nreturn { run: f0, value: ${codeOf(funcs[0], [], now)}, closed: ${closedOver(funcs[0], last, now)} };\n` };
}
