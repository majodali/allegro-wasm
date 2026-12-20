// The form a function is compiled from: what is left of it, with every name resolved, every
// callee known and every value given a representation. It says nothing of JavaScript, so
// another emitter may read it.

/** How a value is held in compiled code. An integer is a signed 64-bit one; a float is binary64. */
export type Kind = "int" | "float" | "bool";

/** Why a function is not compiled. It stays on the machine. */
export class Unsupported extends Error {}

/** A representation being worked out. Two that must be the same are joined. */
export class Rep {
  private to: Rep | undefined;
  private is: Kind | undefined;
  /** True where it is known to be 64 bits and not yet which of the two. */
  private word = false;
  static of(kind: Kind): Rep {
    const r = new Rep();
    r.is = kind;
    return r;
  }
  static ofWord(): Rep {
    const r = new Rep();
    r.word = true;
    return r;
  }
  private end(): Rep {
    let r: Rep = this;
    while (r.to !== undefined) r = r.to;
    return r;
  }
  join(other: Rep): void {
    const [a, b] = [this.end(), other.end()];
    if (a === b) return;
    const kind = a.is ?? b.is;
    if (a.is !== undefined && b.is !== undefined && a.is !== b.is) throw new Unsupported(`one value is used both as ${a.is} and as ${b.is}`);
    if ((a.word || b.word) && kind === "bool") throw new Unsupported("one value is used both as 64 bits and as a truth");
    a.to = b;
    b.is = kind;
    b.word ||= a.word;
  }
  /** The kind. One nothing fixes is held as an integer: what is handed in is checked to be 64 bits. */
  get kind(): Kind {
    return this.end().is ?? "int";
  }
}

export type Node = { readonly rep: Rep } & (
  | { readonly op: "bits"; readonly bits: bigint }
  | { readonly op: "truth"; readonly value: boolean }
  | { readonly op: "param"; readonly index: number }
  | { readonly op: "bound"; readonly binding: Binding }
  | { readonly op: "prim"; readonly name: string; readonly args: readonly Node[] }
  | { readonly op: "same"; readonly args: readonly [Node, Node] }
  | { readonly op: "if"; readonly args: readonly [Node, Node, Node] }
  | { readonly op: "call"; readonly callee: Func; readonly args: readonly Node[] }
  | { readonly op: "let"; readonly body: Node }
  /** What is refuted whatever it is given. */
  | { readonly op: "refuse" }
);

/** A name of a block bound to a value. It is evaluated when first needed, at most once. */
export class Binding {
  value: Node | undefined;
  readonly rep = new Rep();
  constructor(readonly id: number, readonly name: string, readonly owner: Func) {}
}

export class Func {
  body!: Node;
  readonly result = new Rep();
  readonly params: readonly Rep[];
  /** The parameters it surely needs, by place. */
  strict: Set<number>;
  constructor(readonly id: number, readonly name: string, arity: number) {
    this.params = Array.from({ length: arity }, () => new Rep());
    this.strict = new Set(this.params.keys());
  }
}

export const partsOf = (n: Node): readonly Node[] => ("args" in n ? n.args : n.op === "let" ? [n.body] : []);

/** What evaluating an expression surely needs: parameters by place, and bindings. "all" where it never gives a value. */
export type Needs = ReadonlySet<number | Binding> | "all";
const NOTHING: Needs = new Set();
const union = (a: Needs, b: Needs): Needs => (a === "all" || b === "all" ? "all" : a.size === 0 ? b : b.size === 0 ? a : new Set([...a, ...b]));
const both = (a: Needs, b: Needs): Needs => (a === "all" ? b : b === "all" ? a : new Set([...a].filter((x) => b.has(x))));

export function needsOf(n: Node, memo: Map<Binding, Needs> = new Map()): Needs {
  const all = (of: readonly Node[]): Needs => of.reduce<Needs>((a, x) => union(a, needsOf(x, memo)), NOTHING);
  switch (n.op) {
    case "bits": case "truth": return NOTHING;
    case "param": return new Set([n.index]);
    case "refuse": return "all";
    case "bound": {
      let m = memo.get(n.binding);
      if (m === undefined) memo.set(n.binding, (m = union(new Set([n.binding]), needsOf(n.binding.value as Node, memo))));
      return m;
    }
    case "if": return union(needsOf(n.args[0], memo), both(needsOf(n.args[1], memo), needsOf(n.args[2], memo)));
    case "call": return all(n.args.filter((_, i) => n.callee.strict.has(i)));
    case "let": return needsOf(n.body, memo);
    default: return all(n.args);
  }
}

/** Finds which parameters each function surely needs: from "all of them" down, until nothing changes. */
export function findStrict(funcs: readonly Func[]): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (const f of funcs) {
      const n = needsOf(f.body);
      if (n === "all") continue;
      for (const i of [...f.strict]) if (!n.has(i)) {
        f.strict.delete(i);
        changed = true;
      }
    }
  }
}

/** True where evaluating this may call a function: it may then run long, or not end. */
export const calls = (n: Node): boolean => n.op === "call" || (n.op === "bound" ? calls(n.binding.value as Node) : partsOf(n).some(calls));
