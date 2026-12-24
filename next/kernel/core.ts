// What a kernel does that is no evaluation, shared by both variants:
// symbols, handles, reading values, plain data, a module's content and
// identity, marks, the key of a claim, building and describing, the
// tally of claims, and the rewriting of expressions: tying names to a
// scope, supplying values for names and putting arguments for parameters.
//
// Whose: the kernel stream (lane R). Taken out of next/kernel/kernel.ts on
// 2026-11-20 with no change (docs/plans/book-pass.md section 9). The
// reference kernel's evaluator is next/kernel/kernel.ts.

import type { Cell, ClaimRecord, Declaration, Entry, Kernel, KeyDescription, Kind, Location, Observed, Outcome, Place, Rest, Specializing, Value } from "./interface.js";
import { InterfaceError } from "./interface.js";
import { sha256Text } from "./hash.js";
import { walked, type Walk } from "./walk.js";
import { Bits, CellV, Decided, Expr, Fn, INSPECT, KERNEL_PRIMITIVES, KernelPrim, Key, Lazy, NameRef, Param, Prim, Quoted, Refuted, RULES, Struct, Sym, Writer } from "./values.js";
import type { Binding, Group, ScopeV, V } from "./values.js";

/** The state and the functions of one kernel that are no evaluation. */
export const createCore = () => {
  const symbols = new Map<string, Sym>();
  const kernelPrims = new Map(KERNEL_PRIMITIVES.map(([name, arity]) => [name, new KernelPrim(name, arity)] as const));
  /** Structures and functions known to need no further evaluation. */
  const settled = new WeakSet<object>();
  /** Structures that have been evaluated: complete in shape, each entry a value or an entry not yet needed. */
  const built = new WeakSet<object>();
  const moduleIds = new WeakMap<Fn, string>();
  /** What each parameter of a module function is declared to be. */
  const moduleDeclares = new WeakMap<Fn, readonly Declaration[]>();
  /** The modules a value is an instance of. */
  /** The modules made in this kernel, by identity: what an import is supplied from. */
  const modulesById = new Map<string, Fn>();
  /** The module a function was made in, for every function inside a module. */
  /** The pure primitive functions made in this kernel, by content hash. */
  const pureByHash = new Map<string, Prim>();
  const keys = new Map<string, Key>();

  const restKey = (r: Rest): string =>
    r.kind === "kernel" ? `kernel ${r.variant}${r.sampled === undefined ? "" : ` sampled ${r.sampled}`}` : r.kind === "primitive" ? `primitive ${r.hash}` : r.kind === "capability" ? `capability ${r.capability}.${r.part}` : r.kind === "assumption" ? `assumption ${r.by}` : r.kind === "limit" ? "limit" : `builder ${r.builder}`;

  const TRUE = new Bits(Uint8Array.of(1), 1);
  const FALSE = new Bits(Uint8Array.of(0), 1);

  // ---- Handles ------------------------------------------------------------

  const out = (v: V): Value => v as unknown as Value;
  const isV = (x: unknown): x is V =>
    x instanceof Bits || x instanceof Sym || x instanceof Param || x instanceof Struct || x instanceof Expr || x instanceof Fn ||
    x instanceof Prim || x instanceof KernelPrim || x instanceof CellV || x instanceof NameRef || x instanceof Quoted ||
    x instanceof Decided || x instanceof Refuted || x instanceof Key || x instanceof Lazy;
  const into = (x: Value | null | undefined, what: string): V => {
    if (!isV(x)) throw new InterfaceError(`${what} is not a value of this kernel`);
    return x;
  };

  /** Through a filled cell and an argument, to what is there now. */
  const through = (v: V): V => {
    for (;;) {
      if (v instanceof CellV && v.filled) v = v.value as V;
      else if (v instanceof Lazy) v = v.value;
      else return v;
    }
  };
  /** The value a handle stands for when it is read: through a filled cell, an argument, a quotation and an outcome. */
  const seen = (v: V): V => {
    for (;;) {
      v = through(v);
      if (v instanceof Quoted || v instanceof Decided) v = v.inner;
      else return v;
    }
  };

  // ---- Names --------------------------------------------------------------

  /** The binding of a name, looked for from a scope outward. */
  const bindingOf = (ref: NameRef): { binding: Binding; scope: ScopeV } | undefined => {
    for (let s: ScopeV | undefined = ref.scope; s !== undefined; s = s.parent) {
      const binding = s.bindings.get(ref.sym);
      if (binding !== undefined) return { binding, scope: s };
    }
    return undefined;
  };

  // ---- What is fully known ------------------------------------------------

  /** What one step of a walk answers: false or true where the value is settled at once, or the structure whose entries are still to be walked. */
  type Step = boolean | Struct;

  /**
   * Walks a value for `known` and `knownInFull`, which differ only in `step` (the rule for one
   * value) and `skip` (the entries that are not looked at). The walk keeps a stack of its own, not
   * `walked` of `next/kernel/walk.ts`: it runs at every call, so a generator for each part would cost
   * more than the plain frames, and the plan's section 10 and B-207 allow this. A structure nested
   * deeply costs memory and not the host's stack (B-210). A structure whose entries all held, none
   * of them skipped, is remembered as settled.
   */
  const entriesKnown = (v: V, step: (v: V) => Step, skip: (k: V | null) => boolean): boolean => {
    const first = step(v);
    if (typeof first === "boolean") return first;
    // A structure being read: the next entry to read, and whether one of its entries was skipped.
    const stack: { s: Struct; i: number; skipped: boolean }[] = [{ s: first, i: 0, skipped: false }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (top.i === top.s.entries.length) {
        if (!top.skipped) settled.add(top.s);
        stack.pop();
        continue;
      }
      const [k, e] = top.s.entries[top.i++]!;
      if (skip(k)) {
        top.skipped = true;
        continue;
      }
      const r = step(e);
      if (r === false) return false;
      if (r !== true) stack.push({ s: r, i: 0, skipped: false });
    }
    return true;
  };

  const knownStep = (v: V): Step => {
    for (;;) {
      if (v instanceof Bits || v instanceof Prim || v instanceof KernelPrim || v instanceof Quoted || v instanceof Refuted || v instanceof Fn || v instanceof Key) return true;
      if (v instanceof Decided) { v = v.inner; continue; }
      if (v instanceof Lazy) { if (!v.done) return false; v = v.value; continue; }
      if (v instanceof CellV) { if (!v.filled) return false; v = v.value as V; continue; }
      if (v instanceof Struct) {
        // An evaluated structure is known: its shape is complete, whatever its entries still need.
        return settled.has(v) || built.has(v) ? true : v;
      }
      return false; // a symbol, a name, a parameter, an expression
    }
  };

  /** True when nothing in the value waits: no unbound name, unfilled cell, parameter or unevaluated application. */
  const known = (v: V): boolean => entriesKnown(v, knownStep, () => false);

  /** True for an entry keyed by a key: one only code that holds the key can reach. */
  const hidden = (k: V | null): boolean => k !== null && seen(k) instanceof Key;

  const knownInFullStep = (v: V): Step => {
    for (;;) {
      if (v instanceof Decided) { v = v.inner; continue; }
      if (v instanceof Lazy) { if (!v.done) return false; v = v.value; continue; }
      if (v instanceof CellV) { if (!v.filled) return false; v = v.value as V; continue; }
      if (v instanceof Struct) {
        if (settled.has(v)) return true;
        return built.has(v) ? v : false;
      }
      return known(v);
    }
  };

  /**
   * True when nothing in the value waits and no entry is left unevaluated: what a primitive function needs.
   * An entry keyed by a key is not handed to a primitive function, so it is not needed.
   */
  const knownInFull = (v: V): boolean => entriesKnown(v, knownInFullStep, hidden);

  /** Plain data from the host or a primitive, made safe to hand on: its symbols are data, not names. */
  const asData = (v: V, what: string): V => {
    // A structure being copied: its entries, the copies made so far, the next to read, and the key it has in its parent.
    type Frame = { key: V | null; entries: ReadonlyArray<readonly [V | null, V]>; made: (readonly [V | null, V])[]; i: number };
    const leaf = (x: V): V => {
      if (x instanceof Bits || x instanceof Quoted || x instanceof Struct) return x;
      if (x instanceof Sym) return new Quoted(x);
      throw new InterfaceError(`${what} is not plain data: bits, symbols and structures of them`);
    };
    const first = leaf(v);
    if (!(first instanceof Struct)) return first;
    const stack: Frame[] = [{ key: null, entries: first.entries, made: [], i: 0 }];
    for (;;) {
      const top = stack[stack.length - 1]!;
      if (top.i === top.entries.length) {
        const s = new Struct(top.made);
        settled.add(s);
        stack.pop();
        const parent = stack[stack.length - 1];
        if (parent === undefined) return s;
        parent.made.push([top.key, s]);
        continue;
      }
      const [k, e] = top.entries[top.i++]!;
      const r = leaf(e);
      if (r instanceof Struct) stack.push({ key: k, entries: r.entries, made: [], i: 0 });
      else top.made.push([k, r]);
    }
  };

  // ---- Functions ----------------------------------------------------------

  /** Ties the free names of an expression to a scope. Returns the same object where nothing changed. */
  /** The names a block of bindings binds, where the value is one; otherwise undefined. */
  const blockNames = (v: V): Sym[] | undefined => {
    if (!(v instanceof Expr) || !(v.fn instanceof KernelPrim) || v.fn.name !== "block" || v.args.length !== 2) return undefined;
    const bindings = v.args[0];
    if (!(bindings instanceof Struct)) return undefined;
    return bindings.entries.flatMap(([k]) => (k !== null && seen(k) instanceof Sym ? [seen(k) as Sym] : []));
  };

  /** The names in a value that no block around them binds, in the order met. */
  const freeNames = (v: V, bound: ReadonlySet<Sym>, found: Sym[], visited: Map<V, ReadonlySet<Sym>[]>): Sym[] => walked(freeNamesWalk(v, bound, found, visited));
  const freeNamesWalk = function* (v: V, bound: ReadonlySet<Sym>, found: Sym[], visited: Map<V, ReadonlySet<Sym>[]>): Walk<Sym[]> {
    if (v instanceof Sym) {
      if (!bound.has(v) && !found.includes(v)) found.push(v);
      return found;
    }
    if (v instanceof NameRef) {
      if (bindingOf(v) === undefined && !bound.has(v.sym) && !found.includes(v.sym)) found.push(v.sym);
      return found;
    }
    if (!(v instanceof Expr || v instanceof Struct || v instanceof Fn || v instanceof Lazy)) return found;
    const seenWith = visited.get(v) ?? [];
    if (seenWith.includes(bound)) return found;
    visited.set(v, [...seenWith, bound]);
    if (v instanceof Lazy) {
      if (!v.done) yield freeNamesWalk(v.value, bound, found, visited);
      return found;
    }
    if (v instanceof Fn) {
      yield freeNamesWalk(v.body, bound, found, visited);
      return found;
    }
    if (v instanceof Struct) {
      if (!settled.has(v)) for (const [, e] of v.entries) yield freeNamesWalk(e, bound, found, visited);
      return found;
    }
    const names = blockNames(v);
    const inner = names === undefined ? bound : new Set([...bound, ...names]);
    yield freeNamesWalk(v.fn, bound, found, visited);
    for (const a of v.args) yield freeNamesWalk(a, inner, found, visited);
    return found;
  };

  // ---- Reading ------------------------------------------------------------

  const utf8 = new TextEncoder();
  const intern = (fqn: string): Sym => {
    let s = symbols.get(fqn);
    if (s === undefined) symbols.set(fqn, (s = new Sym(fqn)));
    return s;
  };
  const kindOf = (v: V): Kind => {
    const s = seen(v);
    if (s instanceof Bits) return "bits";
    if (s instanceof Sym || s instanceof NameRef) return "symbol";
    if (s instanceof Param) return "param";
    if (s instanceof Struct || s instanceof Refuted || s instanceof Key) return "structure";
    if (s instanceof Fn) return "composed-function";
    if (s instanceof Prim || s instanceof KernelPrim) return "primitive-function";
    return "expression"; // an expression, and an unfilled cell
  };
  const wrong = (call: string, v: V): never => {
    throw new InterfaceError(`${call}: the value is of kind ${kindOf(v)}`);
  };
  const bitsOf = (v: V) => {
    const s = seen(v);
    if (!(s instanceof Bits)) return wrong("bitsOf", v);
    // The length is known at once. Bytes that are laid out are handed over as they are.
    if (s.laidOut) return { bytes: s.bytes, bitLength: s.bitLength };
    // The bytes of a value made by joining are laid out when they are read.
    return {
      get bytes(): Uint8Array {
        return s.bytes;
      },
      bitLength: s.bitLength,
    };
  };
  const symbolName = (v: V): string => {
    const s = seen(v);
    return s instanceof Sym ? s.fqn : s instanceof NameRef ? s.sym.fqn : wrong("symbolName", v);
  };
  const entriesOf = (v: V, forPrimitive = false): readonly Entry[] => {
    const s = seen(v);
    if (s instanceof Refuted) return [];
    if (s instanceof Key) {
      const slot = Uint8Array.of(s.slot >>> 24, (s.slot >>> 16) & 255, (s.slot >>> 8) & 255, s.slot & 255);
      return [[null, out(new Bits(utf8.encode(s.module), s.module.length * 8))], [null, out(new Bits(slot, 32))]];
    }
    if (!(s instanceof Struct)) return wrong("entriesOf", v);
    // A primitive function's host code is not handed an entry keyed by a key.
    return s.entries.filter(([k]) => !forPrimitive || !hidden(k)).map(([k, e]) => [k === null ? null : out(k), out(e)] as const);
  };

  // ---- Content ------------------------------------------------------------

  const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  /**
   * The digest of a value's content, and how many enclosing functions its
   * free parameters reach past it (0: none). A parameter is named by its
   * place: how many functions out its owner is, and where in the owner's
   * list. So two functions that differ only in their parameters' names,
   * or in how their parts are shared, have the same content.
   */
  const contentOf = (v: V, binders: readonly Fn[], memo: Map<V, string>): Content => walked(contentWalk(v, aroundOf(binders), memo));
  interface Content { digest: string; free: number }
  /**
   * The functions around a part, the innermost first, each holding the one outside it. A walk
   * that goes into a function adds one link: a list copied at each function would cost, for
   * functions nested one in another, the square of their number.
   */
  interface Around { readonly fn: Fn; readonly outer: Around | undefined }
  const aroundOf = (binders: readonly Fn[]): Around | undefined => binders.reduce<Around | undefined>((outer, fn) => ({ fn, outer }), undefined);
  /** Which parameter of which function around a parameter is: how many functions out, and where in its list. */
  const placeAround = (p: Param, around: Around | undefined): { out: number; index: number } | undefined => {
    for (let a = around, out = 0; a !== undefined; a = a.outer, out++) {
      const index = a.fn.params.indexOf(p);
      if (index >= 0) return { out, index };
    }
    return undefined;
  };
  const contentWalk = function* (v: V, binders: Around | undefined, memo: Map<V, string>): Walk<Content> {
    const known = memo.get(v);
    if (known !== undefined) return { digest: known, free: 0 };
    let text: string;
    let free = 0;
    /** The digest of a part's content, once the part is walked; how far its free parameters reach is taken in. */
    const part = (c: Content, bs: Around | undefined = binders): string => {
      free = Math.max(free, bs === binders ? c.free : c.free - 1);
      return c.digest;
    };
    if (v instanceof Bits) text = `bits ${v.bitLength} ${hex(v.bytes)}`;
    else if (v instanceof Sym) text = `symbol ${v.fqn}`;
    else if (v instanceof KernelPrim) text = `kernel ${v.name}`;
    else if (v instanceof Key) text = `key ${v.module} ${v.slot}`;
    else if (v instanceof Quoted) text = `quote ${part((yield contentWalk(v.inner, binders, memo)) as Content)}`;
    else if (v instanceof Decided) return (yield contentWalk(v.inner, binders, memo)) as Content;
    else if (v instanceof Lazy) return (yield contentWalk(v.value, binders, memo)) as Content;
    else if (v instanceof Expr) {
      const fn = part((yield contentWalk(v.fn, binders, memo)) as Content);
      const args: string[] = [];
      for (const a of v.args) args.push(part((yield contentWalk(a, binders, memo)) as Content));
      text = `apply ${fn} ${args.join(" ")}`;
    } else if (v instanceof Struct) {
      const entries: string[] = [];
      for (const [k, e] of v.entries) {
        const key = k === null ? "-" : part((yield contentWalk(k, binders, memo)) as Content);
        entries.push(`${key}:${part((yield contentWalk(e, binders, memo)) as Content)}`);
      }
      text = `structure ${entries.join(" ")}`;
    } else if (v instanceof Fn) {
      const inner: Around = { fn: v, outer: binders };
      text = `function ${v.params.length} ${part((yield contentWalk(v.body, inner, memo)) as Content, inner)}`;
    } else if (v instanceof Param) {
      const place = placeAround(v, binders);
      if (place === undefined) throw new InterfaceError(`module: the parameter ${v.name} belongs to no function in it`);
      text = `param ${place.out} ${place.index}`;
      free = place.out + 1;
    } else if (v instanceof Prim) {
      if (v.declaration.purity !== "pure") throw new InterfaceError("module: an effectful primitive has no content; a capability reaches a module as an argument");
      text = `primitive ${v.declaration.hash}`;
    } else if (v instanceof CellV && v.filled) return (yield contentWalk(v.value as V, binders, memo)) as Content;
    else throw new InterfaceError(`module: the function is not closed: it holds a cell, a name tied to a scope, or a refutation [${(v as object).constructor.name} ${v instanceof NameRef ? v.sym.fqn : v instanceof Refuted ? v.reason : ""}]`);
    const digest = sha256Text(text);
    if (free <= 0) memo.set(v, digest);
    return { digest, free: Math.max(0, free) };
  };

  /** The functions that enclose a value inside another, outermost first, or undefined where it is not inside. */
  const enclosing = (target: V, v: V, binders: readonly Fn[], visited: Set<V>): readonly Fn[] | undefined => {
    const found = walked(enclosingWalk(target, v, aroundOf(binders), visited));
    if (found === undefined) return undefined;
    const fns: Fn[] = [];
    for (let a = found.around; a !== undefined; a = a.outer) fns.push(a.fn);
    return fns.reverse();
  };
  const enclosingWalk = function* (target: V, v: V, binders: Around | undefined, visited: Set<V>): Walk<{ around: Around | undefined } | undefined> {
    if (v === target) return { around: binders };
    if (visited.has(v)) return undefined;
    visited.add(v);
    const parts: V[] = v instanceof Expr ? [v.fn, ...v.args] : v instanceof Struct ? v.entries.map(([, e]) => e) : v instanceof Quoted ? [v.inner] : [];
    for (const p of parts) {
      const found = (yield enclosingWalk(target, p, binders, visited)) as { around: Around | undefined } | undefined;
      if (found !== undefined) return found;
    }
    return v instanceof Fn ? ((yield enclosingWalk(target, v.body, { fn: v, outer: binders }, visited)) as { around: Around | undefined } | undefined) : undefined;
  };

  /** Marks every part that has no mark yet with a module and the function it sits in. */
  const markAll = (v: V, module: string, within: Fn | undefined, visited: Set<V>): void => walked(markWalk(v, module, within, visited));
  const markWalk = function* (v: V, module: string, within: Fn | undefined, visited: Set<V>): Walk<void> {
    if (visited.has(v)) return;
    visited.add(v);
    if (v instanceof Fn) {
      if (v.owner === undefined) v.owner = { module, fn: within };
      yield markWalk(v.body, module, v, visited);
    } else if (v instanceof Expr) {
      if (v.owner === undefined) v.owner = { module, fn: within };
      yield markWalk(v.fn, module, within, visited);
      for (const a of v.args) yield markWalk(a, module, within, visited);
    } else if (v instanceof Struct) {
      if (v.owner === undefined && !settled.has(v)) v.owner = { module, fn: within };
      for (const [, e] of v.entries) yield markWalk(e, module, within, visited);
    }
  };

  /** A module's identity: its function's content and what each parameter after the key slots is declared to be. */
  const identityOf = (f: Fn, declares: readonly Declaration[] | undefined): string => {
    const declared = declares === undefined ? "undeclared" : declares.map((d) => `${d.role} ${JSON.stringify(d.name)} ${d.identity ?? "-"}`).join("|");
    return `sha256:${sha256Text(`module ${contentOf(f, [], new Map()).digest} ${declared}`)}`;
  };
  const declarationsFor = (f: Fn, keyCount: number | undefined, declares: readonly Declaration[] | undefined, what: string): void => {
    if (declares === undefined) return;
    if (keyCount !== undefined && declares.length !== f.params.length - keyCount) throw new InterfaceError(`${what}: there is not one declaration for each parameter after the key slots`);
    if (declares.length > f.params.length) throw new InterfaceError(`${what}: there are more declarations than parameters`);
    for (const d of declares) {
      if (!["capability", "input", "module"].includes(d.role) || typeof d.name !== "string") throw new InterfaceError(`${what}: a declaration is not {role, name}`);
      if (d.identity !== undefined && (d.role !== "module" || !/^sha256:[0-9a-f]{64}$/.test(d.identity))) throw new InterfaceError(`${what}: only a module is declared with an identity, as sha256: and 64 hex digits`);
    }
  };

  /**
   * Refuses a claim that has something unknown under it: a stored outcome is what any kernel
   * would compute only where the claim's value depends on nothing a call supplies.
   */
  const closedFor = (claim: Expr, within: Fn, declares: readonly Declaration[] | undefined): void => {
    const fixed = new Set<Param>();
    const keyCount = declares === undefined ? 0 : within.params.length - declares.length;
    within.params.forEach((p, i) => {
      if (declares !== undefined && (i < keyCount || declares[i - keyCount].role === "module")) fixed.add(p);
    });
    const walk = (v: V, own: ReadonlySet<Param>, visited: Set<V>): void => {
      if (v instanceof Param) {
        if (!own.has(v) && !fixed.has(v)) throw new InterfaceError(`restore: the claim depends on the parameter ${v.name}; only a claim with nothing unknown under it is restored`);
        return;
      }
      if (v instanceof CellV) throw new InterfaceError("restore: the claim depends on a cell; only a claim with nothing unknown under it is restored");
      if (visited.has(v)) return;
      visited.add(v);
      if (v instanceof Fn) walk(v.body, new Set([...own, ...v.params]), new Set());
      else if (v instanceof Expr) [v.fn, ...v.args].forEach((x) => walk(x, own, visited));
      else if (v instanceof Struct) v.entries.forEach(([, e]) => walk(e, own, visited));
      else if (v instanceof Lazy) walk(v.value, own, visited);
    };
    walk(claim, new Set(), new Set());
  };

  /** The key of a claim's outcome: its content, the identity of the module it sits in, and what it rests on. */
  const claimKey = (claim: V, within: V, restsOn: readonly Rest[], declares?: readonly Declaration[]): string => {
    if (!(claim instanceof Expr) || claim.fn !== kernelPrims.get("claim") || claim.args.length !== 1)
      throw new InterfaceError("not an application of the kernel's claim primitive");
    if (!(within instanceof Fn)) throw new InterfaceError("the claim's function is not a composed function");
    const binders = enclosing(claim, within, [], new Set());
    if (binders === undefined) throw new InterfaceError("the claim is not inside that function");
    const grounds = restsOn.filter((r) => r.kind !== "builder").map(restKey).sort();
    declarationsFor(within, undefined, declares, "claimKey");
    const memo = new Map<V, string>();
    return `sha256:${sha256Text(`outcome ${identityOf(within, declares)} ${contentOf(claim, binders, memo).digest} ${grounds.join("|")}`)}`;
  };

  // ---- Descriptions -------------------------------------------------------

  const text = (t: string): V => new Bits(utf8.encode(t), utf8.encode(t).length * 8);
  const number = (n: number): V => new Bits(Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255), 32);
  const numberOf = (b: Bits): number => b.bytes.reduce((n, byte) => (n * 256 + byte) % 0x100000000, 0);
  /** The bits of a value, one number each: the last `bitLength` bits of its bytes. */
  const bitList = (b: Bits): number[] => {
    const all: number[] = [];
    for (const byte of b.bytes) for (let i = 7; i >= 0; i--) all.push((byte >> i) & 1);
    return all.slice(all.length - b.bitLength);
  };
  /** A bits value from its bits, held in as few bytes as hold them. */
  /** True where a bits value is whole bytes, so it can be handled a byte at a time. */
  const whole = (b: Bits): boolean => b.whole;
  const packed = (bits: readonly number[]): V => {
    const bytes = new Uint8Array(Math.ceil(bits.length / 8));
    const pad = bytes.length * 8 - bits.length;
    bits.forEach((bit, i) => { if (bit) bytes[(i + pad) >> 3] |= 128 >> ((i + pad) & 7); });
    return new Bits(bytes, bits.length);
  };
  /** A count as the kernel answers one: 64 bits, most significant first. */
  const count64 = (n: number): V => {
    const bytes = new Uint8Array(8);
    for (let i = 7, rest = n; i >= 0 && rest > 0; i--, rest = Math.floor(rest / 256)) bytes[i] = rest % 256;
    return new Bits(bytes, 64);
  };
  /** A whole number read from bits, or undefined where the value is not bits or is too large to count with. */
  const countOf = (v: V): number | undefined => {
    const b = seen(v);
    if (!(b instanceof Bits)) return undefined;
    // Whole bytes are read a byte at a time: a count is read at every part taken and every entry read by its place.
    if (b.whole) {
      let n = 0;
      for (const byte of b.bytes) n = n * 256 + byte;
      return Number.isSafeInteger(n) ? n : undefined;
    }
    const n = bitList(b).reduce((acc, bit) => acc * 2 + bit, 0);
    return Number.isSafeInteger(n) ? n : undefined;
  };
  /** The bit of a value at a place, from 0: its bits are the last `bitLength` bits of its bytes. */
  const bitAt = (b: Bits, bytes: Uint8Array, place: number): number => {
    const i = bytes.length * 8 - b.bitLength + place;
    return (bytes[i >> 3] >> (7 - (i & 7))) & 1;
  };
  /** `n` bits of a value from a place, as a value of its own, with no list of its bits made. */
  const partOf = (b: Bits, from: number, n: number): V => {
    const [source, bytes] = [b.bytes, new Uint8Array(Math.ceil(n / 8))];
    const pad = bytes.length * 8 - n;
    for (let j = 0; j < n; j++) if (bitAt(b, source, from + j)) bytes[(j + pad) >> 3] |= 128 >> ((j + pad) & 7);
    return new Bits(bytes, n);
  };
  /** True where two values of one length have the same bits. */
  const sameBits = (a: Bits, b: Bits): boolean => {
    const [x, y] = [a.bytes, b.bytes];
    for (let j = 0; j < a.bitLength; j++) if (bitAt(a, x, j) !== bitAt(b, y, j)) return false;
    return true;
  };
  const textOf = (b: Bits): string => new TextDecoder().decode(b.bytes);
  /** A structure of plain data whose first entry is a symbol naming its form. */
  /**
   * The entries of each form of description, in the order they are written. Every
   * description is a structure keyed by symbols: `form` first, then these, then `at`
   * where the part has a place. A function's `parameters` are a count, which is what `describe`
   * writes, or a structure of texts with no keys, the name each parameter was written with, which
   * `build` also reads (2026-12-17). `keyed` is no part by itself: it writes one entry of a
   * `structure` whose key is a key or a parameter, since a description's keys are symbols.
   */
  const FORMS: Record<string, readonly string[]> = {
    bits: ["value"], symbol: ["value"], name: ["name"], param: ["function", "index"], apply: ["function", "arguments"],
    function: ["parameters", "body"], structure: ["entries"], kernel: ["name"], primitive: ["hash"],
    capability: ["capability", "part"], key: ["module", "slot"], opaque: ["mentions"], unknown: [], keyed: ["key", "value"],
  };
  const keyed = (entries: ReadonlyArray<readonly [string, V]>): Struct => {
    const s = new Struct(entries.map(([k, e]) => [intern(k), e] as const));
    settled.add(s);
    return s;
  };
  const data = (form: string, ...parts: V[]): V => keyed([["form", new Quoted(intern(form))], ...parts.map((p, i) => [FORMS[form][i], p] as const)]);
  /** A description with the place of the part it describes, where the part has one. */
  const placed = (d: V, from: V): V => {
    const at = from instanceof Expr || from instanceof Fn || from instanceof Struct ? from.at : undefined;
    return at === undefined ? d : keyed([...(d as Struct).entries.map(([k, e]) => [(k as Sym).fqn, e] as const), ["at", placeData(at)]]);
  };
  const locationData = (l: Location): V => keyed([["index", number(l.index)], ["line", number(l.line)], ["column", number(l.column)]]);
  /** A place as plain data: its source, and the two locations. */
  const placeData = (p: Place): V => keyed([["source", text(p.source)], ["start", locationData(p.start)], ["end", locationData(p.end)]]);
  /** The entry of a structure under a name, evaluated where it was evaluated when read. */
  const entryOf = (s: Struct, name: string): V | undefined => {
    const key = intern(name);
    const found = s.entries.find(([k]) => k !== null && seen(k) === key);
    return found === undefined ? undefined : through(found[1]);
  };
  /** A place read from plain data, or undefined where the data is not one. */
  const placeOfData = (v: V | undefined): Place | undefined => {
    const s = v === undefined ? undefined : seen(v);
    if (!(s instanceof Struct)) return undefined;
    const source = entryOf(s, "source");
    const sourceBits = source === undefined ? undefined : seen(source);
    const location = (name: string): Location | undefined => {
      const l = entryOf(s, name);
      const ls = l === undefined ? undefined : seen(l);
      if (!(ls instanceof Struct)) return undefined;
      const [index, line, column] = ["index", "line", "column"].map((n) => {
        const b = entryOf(ls, n);
        return b !== undefined && seen(b) instanceof Bits ? numberOf(seen(b) as Bits) : undefined;
      });
      return index === undefined || line === undefined || column === undefined ? undefined : { index, line, column };
    };
    const [start, end] = [location("start"), location("end")];
    return !(sourceBits instanceof Bits) || start === undefined || end === undefined ? undefined : { source: textOf(sourceBits), start, end };
  };
  /** A place a host gives, checked. */
  const placeIn = (at: Place | undefined, what: string): Place | undefined => {
    if (at === undefined) return undefined;
    const whole = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n >= 0;
    const ok = (l: Location | undefined): boolean => l !== undefined && whole(l.index) && whole(l.line) && whole(l.column);
    if (typeof at.source !== "string" || !ok(at.start) || !ok(at.end)) throw new InterfaceError(`${what}: the place is not {source, start, end} with a location at each end`);
    return { source: at.source, start: { ...at.start }, end: { ...at.end } };
  };
  /**
   * A failure a program can handle, in the one shape every failure has: a structure whose
   * first entry is keyed `failure` and holds a symbol naming what failed. An attempt answers
   * with one where what it attempted was refuted or reached its limit.
   */
  const failure = (name: string, reason?: V): V => {
    const entries: (readonly [V | null, V])[] = [[intern("failure"), new Quoted(intern(name))]];
    if (reason !== undefined) entries.push([intern("reason"), reason]);
    const s = new Struct(entries);
    settled.add(s);
    return s;
  };
  const list = (items: readonly V[]): V => {
    const s = new Struct(items.map((p) => [null, p] as const));
    settled.add(s);
    return s;
  };

  /** The value a description describes, or a refutation where it cannot be built. */
  const build = (d: V, binders: readonly Fn[]): V => {
    const malformed = (): V => new Refuted("not a description", d);
    const s = seen(d);
    if (!(s instanceof Struct)) return malformed();
    // The entries are read by their keys, and one that is not known is passed over. An entry
    // may be one that was evaluated when read: what it came to is what is read.
    const head = entryOf(s, "form");
    const form = head instanceof Quoted && head.inner instanceof Sym ? head.inner.fqn : "";
    const parts = (FORMS[form] ?? []).map((name) => entryOf(s, name));
    // A part with a place is built with it. A place that is not one is no description.
    const atData = entryOf(s, "at");
    const at = placeOfData(atData);
    if (atData !== undefined && at === undefined) return malformed();
    const sited = <T extends Expr | Fn | Struct>(made: T): T => {
      made.at = at;
      return made;
    };
    const bitsAt = (i: number): Bits | undefined => {
      const p = parts[i] === undefined ? undefined : seen(parts[i]);
      return p instanceof Bits ? p : undefined;
    };
    switch (form) {
      case "bits":
        return bitsAt(0) ?? malformed();
      case "symbol":
        return parts[0] instanceof Quoted ? parts[0] : malformed();
      case "name":
        return parts[0] instanceof Quoted && parts[0].inner instanceof Sym ? parts[0].inner : malformed();
      case "kernel": {
        const p = bitsAt(0) === undefined ? undefined : kernelPrims.get(textOf(bitsAt(0) as Bits));
        return p ?? malformed();
      }
      case "primitive": {
        const b = bitsAt(0);
        if (b === undefined) return malformed();
        return pureByHash.get(textOf(b)) ?? new Refuted(`a description names the primitive ${textOf(b)}, which this kernel lacks`, undefined);
      }
      case "param": {
        const [depth, index] = [bitsAt(0), bitsAt(1)];
        if (depth === undefined || index === undefined) return malformed();
        const owner = binders[binders.length - 1 - numberOf(depth)];
        return owner?.params[numberOf(index)] ?? malformed();
      }
      case "apply": {
        const args = parts[1] === undefined ? undefined : seen(parts[1]);
        if (parts[0] === undefined || !(args instanceof Struct)) return malformed();
        const fn = build(parts[0], binders);
        if (fn instanceof Refuted) return fn;
        const built: V[] = [];
        for (const [, a] of args.entries) {
          const r = build(a, binders);
          if (r instanceof Refuted) return r;
          built.push(r);
        }
        return sited(new Expr(fn, built));
      }
      case "structure": {
        const entries = parts[0] === undefined ? undefined : seen(parts[0]);
        if (!(entries instanceof Struct)) return malformed();
        const built: (readonly [V | null, V])[] = [];
        for (const [k, e] of entries.entries) {
          // An entry whose key is no symbol is written with no key, as {form: `keyed, key, value}:
          // its key is what the description `key` builds, a key or a parameter that stands for one.
          const written = seen(e);
          const head = written instanceof Struct ? entryOf(written, "form") : undefined;
          if (k === null && written instanceof Struct && head instanceof Quoted && head.inner instanceof Sym && head.inner.fqn === "keyed") {
            const [keyPart, valuePart] = [entryOf(written, "key"), entryOf(written, "value")];
            if (keyPart === undefined || valuePart === undefined) return malformed();
            const [key, value] = [build(keyPart, binders), build(valuePart, binders)];
            if (key instanceof Refuted) return key;
            if (value instanceof Refuted) return value;
            if (!(key instanceof Param || seen(key) instanceof Key)) return new Refuted("an entry's key in a description is a symbol, a key, or a parameter that stands for a key", keyPart);
            built.push([key, value]);
            continue;
          }
          const r = build(e, binders);
          if (r instanceof Refuted) return r;
          built.push([k, r]);
        }
        return sited(new Struct(built));
      }
      case "function": {
        // The parameters are a count, or a structure of the name each was written with: a text each, with no
        // key. A name is for reports only (`Kernel.open`, a trace): no evaluation reads it, and `describe`
        // gives the count whichever was built from. A parameter counted and not named is `p0`, `p1`.
        const written = parts[0] === undefined ? undefined : seen(parts[0]);
        const names: string[] = [];
        if (written instanceof Struct) {
          for (const [k, e] of written.entries) {
            const name = seen(e);
            if (k !== null || !(name instanceof Bits) || name.bitLength % 8 !== 0) return malformed();
            names.push(textOf(name));
          }
        } else if (written instanceof Bits) {
          if (numberOf(written) > 255) return malformed();
          for (let i = 0; i < numberOf(written); i++) names.push(`p${i}`);
        } else return malformed();
        if (parts[1] === undefined || names.length > 255) return malformed();
        const params = names.map((name) => new Param(name));
        // A stand-in with the same parameters is the innermost binder while the body is built.
        const body = build(parts[1], [...binders, new Fn(params, new Struct([]))]);
        return body instanceof Refuted ? body : sited(new Fn(params, body));
      }
      case "capability":
      case "key":
      case "opaque":
        return new Refuted("a description that holds the identity of an unforgeable value cannot be built: nothing makes authority from data", undefined);
      default:
        return malformed();
    }
  };

  /** A function with its free names tied to a scope, by function and scope. */
  const closed = new WeakMap<Fn, Map<ScopeV, Fn>>();
  /** Claims whose outcome was restored from a saved program, with what each rests on. */
  const restored = new WeakMap<Expr, readonly Rest[]>();
  /** What is left of a `then` that waits, with what its first part started. */
  const thenGroups = new WeakMap<Expr, Group>();
  /** A number for each assumption as written, so two assumptions of one module are told apart. */
  const assumptionNumbers = new WeakMap<object, number>();
  let assumptionCount = 0;
  /** The key within one kernel: it tells two assumptions of one module apart, which the stored key does not. */
  /** The key of a rest that is not an assumption at a place, kept: the same record is noted at every step that rests on it. */
  const keyOfRest = new WeakMap<Rest, string>();
  const localKey = (r: Rest): string => {
    if (r.kind !== "assumption" || r.at === undefined) {
      let key = keyOfRest.get(r);
      if (key === undefined) keyOfRest.set(r, (key = restKey(r)));
      return key;
    }
    let n = assumptionNumbers.get(r.at as object);
    if (n === undefined) assumptionNumbers.set(r.at as object, (n = ++assumptionCount));
    return `${restKey(r)} #${n}`;
  };

  /** A copy keeps the mark of what it was copied from: a part is its writer's wherever it goes. */
  /**
   * The function as written that a function was made from, by copying or by closing: two
   * that come from one are the same function to whoever asks which functions were called.
   */
  const writtenFrom = new WeakMap<Fn, Fn>();
  const writtenOf = (f: Fn): Fn => writtenFrom.get(f) ?? f;
  const keep = (from: V, to: V): V => {
    if (to !== from && from instanceof Fn && to instanceof Fn) writtenFrom.set(to, writtenOf(from));
    if (to !== from && (to instanceof Expr || to instanceof Struct || to instanceof Fn) && to.owner === undefined && (from instanceof Expr || from instanceof Struct || from instanceof Fn))
      to.owner = from.owner;
    // And what it carries: a copy of a value that carries fields carries them.
    if (to !== from && (to instanceof Struct || to instanceof Fn) && to.fields === undefined && (from instanceof Struct || from instanceof Fn) && from.fields !== undefined) to.fields = from.fields;
    // And the place it was written at: what a copy or an evaluation leaves of a part is still that part.
    if (to !== from && (to instanceof Expr || to instanceof Struct || to instanceof Fn) && to.at === undefined && (from instanceof Expr || from instanceof Struct || from instanceof Fn))
      to.at = from.at;
    // What a copy or an evaluation leaves of a claim is still that claim, as written.
    if (to !== from && to instanceof Expr && from instanceof Expr && to.site === undefined && (from.site !== undefined || from.fn === kernelPrims.get("claim") || from.fn === kernelPrims.get("assume")))
      to.site = from.site ?? from;
    // What is left of a sequence that waits keeps what its first part started.
    if (to !== from && to instanceof Expr && from instanceof Expr) {
      const group = thenGroups.get(from);
      if (group !== undefined && !thenGroups.has(to)) thenGroups.set(to, group);
    }
    return to;
  };

  // ---- The claims of a call ------------------------------------------------
  //
  // One tally for each claim as written, however often it was evaluated.

  interface Tally { decided: number; sampled: number; assumed: number; undecided: number; refuted: number; reasons: Set<string>; rests: Map<string, Rest> }
  /** The tallies of the call of `evaluate` or `advance` now running. */
  const tallies = new Map<Expr, Tally>();
  /** How many evaluations of each written claim wait now, and which residuals they are. */
  const waitingAt = new Map<Expr, number>();
  const waitingClaims = new WeakSet<Expr>();
  /** The refutations a claim has been counted for. */
  const counted = new WeakSet<Refuted>();
  const tallyOf = (site: Expr): Tally => {
    let t = tallies.get(site);
    if (t === undefined) tallies.set(site, (t = { decided: 0, sampled: 0, assumed: 0, undecided: 0, refuted: 0, reasons: new Set(), rests: new Map() }));
    return t;
  };
  // ---- What a host is told ---------------------------------------------------

  let observer: ((seen: Observed) => void | "pause") | undefined;
  /** How many things were told after the one the observer answered "pause" to; undefined where it has not asked. */
  let toldSince: number | undefined;
  /** What the kernel does when the observer asks for a pause. The reference kernel does nothing. */
  let pauseAsked: () => void = () => {};
  const pauseIs = (asked: () => void): void => {
    pauseAsked = asked;
  };
  const toldSinceAsked = (): number | undefined => toldSince;
  /** A call of the interface begins: a pause asked in the one before is not this one's. */
  const askForgotten = (): void => {
    toldSince = undefined;
  };
  /** Whether the evaluator is ahead of what is done. The evaluator says how to tell. */
  let aheadNow: () => boolean = () => false;
  const aheadIs = (reader: () => boolean): void => {
    aheadNow = reader;
  };
  /** The steps the evaluation has spent, as the kernel that counts them reads it. */
  let stepsNow: () => number = () => 0;
  const stepsAre = (reader: () => number): void => {
    stepsNow = reader;
  };
  /** True while a host listens: what is told is only put together then. */
  const observed = (): boolean => observer !== undefined;
  /** Tells the host that listens one thing the kernel did, with the part it is about and the part's place. */
  const tell = (part: V, what: { kind: "branch"; taken: "then" | "else" | "both" | "neither" } | { kind: "call"; function: Value; arguments: readonly Value[] } | { kind: "result"; function: Value; value: Value } | { kind: "bound"; name: string; value: Value } | { kind: "claim"; outcome: Outcome | "waiting" } | { kind: "effect"; capability: string; operation: string } | { kind: "refutation"; reason: string } | { kind: "specializing"; did: Specializing }): void => {
    if (observer === undefined) return;
    const at = part instanceof Expr || part instanceof Fn || part instanceof Struct ? part.at : undefined;
    if (toldSince !== undefined) toldSince++;
    const answer = observer({ part: out(part), ...(at === undefined ? {} : { at }), ahead: aheadNow(), steps: stepsNow(), ...what } as Observed);
    if (answer === "pause" && toldSince === undefined) {
      toldSince = 0;
      pauseAsked();
    }
  };

  /** What an earlier evaluation left of a claim is evaluated: it waits no more. */
  const waitsNoMore = (from: Expr, site: Expr): void => {
    if (!waitingClaims.has(from)) return;
    waitingClaims.delete(from);
    waitingAt.set(site, (waitingAt.get(site) ?? 1) - 1);
  };
  /** Records that compiled code decided a claim this often. `from` is as for `tallied`. */
  const decidedElsewhere = (from: Expr, times: number, rests: readonly Rest[]): void => {
    const site = from.site ?? from;
    waitsNoMore(from, site);
    const t = tallyOf(site);
    t.decided += times;
    for (const r of rests) t.rests.set(localKey(r), r);
  };
  /** Records how one evaluation of a claim came out. `from` is what was evaluated: the claim, or what an earlier evaluation left of it. */
  const tallied = (from: Expr, result: V, rests: readonly Rest[]): V => {
    const site = from.site ?? from;
    if (observer !== undefined) tell(site, { kind: "claim", outcome: result instanceof Refuted ? "refuted" : result instanceof Decided ? result.outcome : "waiting" });
    waitsNoMore(from, site);
    // A claim that only receives a refutation met before is not refuted over again: each
    // refutation is counted once, where it arose or at the first claim it reached.
    if (result instanceof Refuted && counted.has(result)) return result;
    const t = tallyOf(site);
    if (result instanceof Refuted) {
      counted.add(result);
      t.refuted++;
      t.reasons.add(result.reason);
    } else if (result instanceof Decided) {
      t[result.outcome]++;
      if (result.reason !== undefined) t.reasons.add(result.reason);
      for (const r of [...result.rests, ...rests]) t.rests.set(localKey(r), r);
    } else if (result instanceof Expr) {
      result.site = site;
      waitingClaims.add(result);
      waitingAt.set(site, (waitingAt.get(site) ?? 0) + 1);
    }
    return result;
  };
  const claimRecords = (): ClaimRecord[] =>
    [...tallies].map(([site, t]) => ({
      claim: out(site),
      ...(site.owner === undefined ? {} : { module: site.owner.module }),
      ...(site.at === undefined ? {} : { at: site.at }),
      decided: t.decided,
      sampled: t.sampled,
      assumed: t.assumed,
      undecided: t.undecided,
      refuted: t.refuted,
      waiting: waitingAt.get(site) ?? 0,
      reasons: [...t.reasons],
      restsOn: [...t.rests.values()],
    }));

  // ---- What is left, as a function's body ----------------------------------

  /**
   * What `asBody` is told of the blocks that were evaluated while what is left was worked
   * out. `of` gives, for a name read in the scope of such a block, what it is written out
   * as: `id` is the binding, the same for every reading of it, `name` the name it takes in
   * the block around the body, `value` what it is bound to. It gives nothing for a name of
   * the program. `refuted` gives, for a refutation left where a branch or a value always refutes, the
   * expression that came to it: a body holds that expression, and a run comes to the refutation itself.
   */
  interface Written {
    of(ref: NameRef): { id: object; name: Sym; value: V } | undefined;
    /** For a refutation that an expression of the body came to: that expression, as written. */
    refuted?(r: Refuted): V | undefined;
  }
  let sharedNames = 0;
  /**
   * What an evaluation left, made fit to be a function's body. What is left holds values
   * evaluated when needed, each one thing evaluated at most once. In a body such a value
   * must be worked out afresh at every call. So one that is used once is written where it
   * is used, and one used more than once is bound in a block around the body, which gives
   * every call a value of its own, still evaluated at most once.
   *
   * `around`, where given, says of such a value that it is no part of what the evaluation
   * made for the function: it is a value of the program around, worked out at most once
   * whoever needs it. It stays itself in the body. Written out, it would be worked out again
   * at every call.
   *
   * `apart`, where given, says of such a value that it is another body's to write: the body
   * around a function that is specialized where it is made. Evaluated or not, it stays itself
   * here, and what is in it is not walked: that body writes it, once, when it is written.
   */
  const asBody = (left: V, around: (v: Lazy) => boolean = () => false, written?: Written, apart?: (v: Lazy) => boolean): V => {
    const uses = new Map<Lazy, number>();
    // The names of blocks evaluated meanwhile that what is left reads, each once, by the
    // binding it reads: the name it is written out under, and what it is bound to.
    const out = new Map<object, { name: Sym; value: V }>();
    const names = new Map<Lazy, Sym>();
    // A part reached by many ways is walked twice and no more: the second walk makes every value
    // in it one that is used more than once, and a third would change nothing. Without this a
    // structure of functions that hold one another is walked once for every way through it.
    const walks = new Map<object, number>();
    const again = (v: object): boolean => {
      const n = walks.get(v) ?? 0;
      if (n >= 2) return false;
      walks.set(v, n + 1);
      return true;
    };
    // Whether what a value carries in one field holds an unknown: a parameter that is not of a function in it.
    // Asked of each field once. Nothing else of a field is asked: a field with no unknown is carried as it is.
    const fieldAsked = new Map<V, boolean>();
    const holdsUnknown = (root: V): boolean => {
      const before = fieldAsked.get(root);
      if (before !== undefined) return before;
      const seen = new Set<V>();
      const own = new Set<Param>();
      const stack: V[] = [root];
      let found = false;
      while (!found && stack.length > 0) {
        const v = stack.pop() as V;
        if (v instanceof Param) found = !own.has(v);
        else if (v instanceof Lazy || v instanceof Expr || v instanceof Struct || v instanceof Fn || v instanceof Decided) {
          if (seen.has(v) || ((v instanceof Struct || v instanceof Fn) && settled.has(v))) continue;
          seen.add(v);
          if (v instanceof Lazy) {
            // A value put off in a run reads a parameter in its scope: that is what the call was given, and no unknown.
            if (!v.done && v.scope.params !== undefined) for (const q of v.scope.params.keys()) own.add(q);
            stack.push(v.value);
          } else if (v instanceof Expr) stack.push(v.fn, ...v.args);
          else if (v instanceof Struct) for (const [, e] of v.entries) stack.push(e);
          else if (v instanceof Fn) {
            for (const q of v.params) own.add(q);
            stack.push(v.body);
          } else stack.push(v.inner);
          if ((v instanceof Struct || v instanceof Fn) && v.fields !== undefined) stack.push(...v.fields.values());
        }
      }
      fieldAsked.set(root, found);
      return found;
    };
    // How many functions written in what is left enclose the part being counted.
    let within = 0;
    const count = function* (v: V, inside: Set<V>): Walk<void> {
      if (v instanceof NameRef) {
        const w = written?.of(v);
        if (w === undefined || out.has(w.id)) return;
        out.set(w.id, w);
        // A value bound to the name is written once, under the name, wherever else it is used.
        if (w.value instanceof Lazy && !w.value.done) {
          names.set(w.value, w.name);
          yield count(w.value.value, inside);
        } else yield count(w.value, inside);
      } else if (v instanceof Lazy) {
        if (apart?.(v)) return;
        if (v.done) {
          if (again(v)) yield count(v.value, inside);
          return;
        }
        if (around(v)) return;
        // Used in the body of a function written in what is left, it is used at every call of that
        // function: it counts as used more than once, and is bound outside the function.
        const before = uses.get(v) ?? 0;
        // A number or a parameter is no work: it is written where it is used, in a function or not.
        const plain = v.value instanceof Bits || v.value instanceof Param;
        uses.set(v, plain ? 1 : before + (within > 0 ? 2 : 1));
        if (before === 0) {
          const was = within;
          within = 0;
          yield count(v.value, inside);
          within = was;
        }
      } else if (v instanceof Expr) {
        if (inside.has(v) || !again(v)) return;
        inside.add(v);
        yield count(v.fn, inside);
        for (const a of v.args) yield count(a, inside);
        inside.delete(v);
      } else if (v instanceof Struct) {
        if (!again(v)) return;
        if (!settled.has(v)) for (const [, e] of v.entries) yield count(e, inside);
        // What it carries is written with it where that holds an unknown.
        if (v.fields !== undefined) for (const x of v.fields.values()) if (holdsUnknown(x)) yield count(x, inside);
      } else if (v instanceof Bits) {
        if (v.fields !== undefined && again(v)) for (const x of v.fields.values()) if (holdsUnknown(x)) yield count(x, inside);
      } else if (v instanceof Fn) {
        if (inside.has(v) || !again(v)) return;
        inside.add(v);
        within++;
        yield count(v.body, inside);
        within--;
        if (v.fields !== undefined) for (const x of v.fields.values()) if (holdsUnknown(x)) yield count(x, inside);
        inside.delete(v);
      } else if (v instanceof Decided) yield count(v.inner, inside);
      else if (v instanceof Refuted) {
        const from = written?.refuted?.(v);
        if (from !== undefined && again(v)) yield count(from, inside);
      }
    };
    walked(count(left, new Set()));
    const bound: (readonly [V, V])[] = [];
    // A structure or a function is written once and is then that, wherever else it is reached.
    // One reached again from inside itself is asked whether anything in it is to be written: a
    // value left unevaluated, a name written out, a parameter that is not of a function in it.
    // With nothing to write it is itself there: a type is such a value, which holds a method that
    // holds the type. With something to write it is written under a name, bound in the block, and
    // the name is read there. It is asked only there: asked of every part, a value nested deep
    // is walked once for each level. (To give back the value itself there would
    // leave what is in it unwritten: until 2026-12-05 that was done, and a function made then
    // held a parameter of the specializing, and answered with an expression.)
    const writing = new Set<V>();
    const wrote = new Map<V, V>();
    const selfNames = new Map<V, Sym>();
    const whole = new Set<V>();
    const notWhole = new Set<V>();
    const nothingToWrite = (root: V): boolean => {
      if (whole.has(root)) return true;
      if (notWhole.has(root)) return false;
      const seen = new Set<V>();
      const own = new Set<Param>();
      const stack: V[] = [root];
      let ok = true;
      while (ok && stack.length > 0) {
        const v = stack.pop() as V;
        if (v instanceof Param) ok = own.has(v);
        else if (v instanceof Refuted) ok = written?.refuted?.(v) === undefined;
        else if (v instanceof NameRef) ok = written?.of(v) === undefined;
        else if (v instanceof Lazy) {
          if (seen.has(v) || apart?.(v)) continue;
          seen.add(v);
          if (v.done) stack.push(v.value);
          else if (!around(v)) ok = false;
        } else if (v instanceof Expr || v instanceof Struct || v instanceof Fn || v instanceof Decided) {
          if (seen.has(v) || whole.has(v)) continue;
          if (notWhole.has(v)) ok = false;
          seen.add(v);
          if (v instanceof Expr) stack.push(v.fn, ...v.args);
          else if (v instanceof Struct) for (const [, e] of v.entries) stack.push(e);
          else if (v instanceof Fn) {
            // A parameter is its function's own wherever it is met: parameters are not shared between functions.
            for (const q of v.params) own.add(q);
            stack.push(v.body);
          } else stack.push(v.inner);
          // And what it carries, where that holds an unknown: it is written with the value.
          if ((v instanceof Struct || v instanceof Fn) && v.fields !== undefined && [...v.fields.values()].some(holdsUnknown)) ok = false;
        } else if (v instanceof Bits && v.fields !== undefined && [...v.fields.values()].some(holdsUnknown)) ok = false;
      }
      if (ok) for (const v of seen) whole.add(v);
      else notWhole.add(root);
      return ok;
    };
    /** The name a value that holds itself is read by, from inside it. */
    const selfName = (v: V): Sym => {
      let name = selfNames.get(v);
      if (name === undefined) selfNames.set(v, (name = intern(`kernel.shared.${++sharedNames}`)));
      return name;
    };
    /** What a structure or a function was written as: under its name, where it was read from inside itself. */
    const writtenAs = (v: V, made: V): V => {
      const name = selfNames.get(v);
      if (name !== undefined) bound.push([name, made]);
      const as = name ?? made;
      wrote.set(v, as);
      return as;
    };
    const plain = function* (v: V): Walk<V> {
      // A value that carries a field whose value holds an unknown of the body. A call puts its arguments into what is written and not into what a
      // value carries, so the field would stay unknown at every call. It is written as the field's writer
      // applied: the value without that field, and the field's value as it is left. A run writes it then.
      if ((v instanceof Bits || v instanceof Struct || v instanceof Fn) && v.fields !== undefined) {
        const before = wrote.get(v);
        if (before !== undefined) return before;
        const open = [...v.fields].filter(([, x]) => holdsUnknown(x));
        if (open.length > 0) {
          let made = (yield plain(carrying(v, new Map([...v.fields].filter(([, x]) => !holdsUnknown(x)))))) as V;
          for (const [name, x] of open) made = new Expr((fields.get(name) as Field).writer, [made, (yield plain(x)) as V]);
          wrote.set(v, made);
          return made;
        }
      }
      if (v instanceof NameRef) return written?.of(v)?.name ?? v;
      if (v instanceof Refuted) {
        const from = written?.refuted?.(v);
        return from === undefined ? v : ((yield plain(from)) as V);
      }
      if (v instanceof Lazy) {
        if (apart?.(v)) return v;
        if (v.done) return (yield plain(v.value)) as V;
        if (around(v)) return v;
        let name = names.get(v);
        if (name !== undefined) return name;
        if ((uses.get(v) ?? 0) < 2) return (yield plain(v.value)) as V;
        names.set(v, (name = intern(`kernel.shared.${++sharedNames}`)));
        const value = (yield plain(v.value)) as V;
        bound.push([name, value]);
        return name;
      }
      if (v instanceof Expr) {
        if (restored.has(v)) return v;
        const fn = (yield plain(v.fn)) as V;
        const args: V[] = [];
        for (const a of v.args) args.push((yield plain(a)) as V);
        return fn === v.fn && args.every((a, i) => a === v.args[i]) ? v : keep(v, new Expr(fn, args));
      }
      if (v instanceof Struct) {
        if (settled.has(v)) return v;
        const before = wrote.get(v);
        if (before !== undefined) return before;
        if (writing.has(v)) return nothingToWrite(v) ? v : selfName(v);
        writing.add(v);
        const entries: (readonly [V | null, V])[] = [];
        for (const [k, e] of v.entries) entries.push([k, (yield plain(e)) as V]);
        writing.delete(v);
        const made = entries.every(([, e], i) => e === v.entries[i][1]) ? v : keep(v, new Struct(entries));
        return writtenAs(v, made);
      }
      if (v instanceof Fn) {
        const before = wrote.get(v);
        if (before !== undefined) return before;
        if (writing.has(v)) return nothingToWrite(v) ? v : selfName(v);
        writing.add(v);
        const body = (yield plain(v.body)) as V;
        writing.delete(v);
        const made = body === v.body ? v : keep(v, new Fn(v.params, body));
        return writtenAs(v, made);
      }
      return v;
    };
    const body = walked(plain(left));
    // Each name read is bound in the block, to what is left of what it was bound to.
    for (const w of out.values()) bound.push([w.name, walked(plain(w.value instanceof Lazy && !w.value.done ? w.value.value : w.value))]);
    return bound.length === 0 ? body : new Expr(kernelPrims.get("block") as V, [new Struct(bound), body]);
  };

  /** A value with each free name replaced by the value supplied for it. */
  const supply = (v: V, values: ReadonlyMap<Sym, V>, bound: ReadonlySet<Sym>): V => walked(supplyWalk(v, values, bound));
  const supplyWalk = function* (v: V, values: ReadonlyMap<Sym, V>, bound: ReadonlySet<Sym>): Walk<V> {
    if (v instanceof Sym) return keep(v, bound.has(v) ? v : (values.get(v) ?? v));
    if (v instanceof Fn) {
      const body = (yield supplyWalk(v.body, values, bound)) as V;
      return keep(v, body === v.body ? v : new Fn(v.params, body));
    }
    if (v instanceof Struct) {
      if (settled.has(v)) return v;
      const entries: (readonly [V | null, V])[] = [];
      for (const [k, e] of v.entries) entries.push([k, (yield supplyWalk(e, values, bound)) as V]);
      return keep(v, entries.some(([, e], i) => e !== v.entries[i][1]) ? new Struct(entries) : v);
    }
    if (!(v instanceof Expr)) return v;
    const names = blockNames(v);
    const inner = names === undefined ? bound : new Set([...bound, ...names]);
    const fn = (yield supplyWalk(v.fn, values, bound)) as V;
    const args: V[] = [];
    for (const a of v.args) args.push((yield supplyWalk(a, values, inner)) as V);
    return keep(v, fn !== v.fn || args.some((a, i) => a !== v.args[i]) ? new Expr(fn, args) : v);
  };

  /**
   * Ties the free names of an expression to a scope. It walks with a stack of its own, so an
   * expression nested deep in its own parts is tied without the host's stack.
   */
  const tie = (root: V, scope: ScopeV, rootMemo: Map<V, V>, rootSkip?: ReadonlySet<Sym>): V => {
    // What needs no walk is answered at once; `undefined` says the value is walked.
    const at = (v: V, memo: Map<V, V>, skip: ReadonlySet<Sym> | undefined): V | undefined => {
      const done = memo.get(v);
      if (done !== undefined) return done;
      if (v instanceof Expr) return restored.has(v) ? v : undefined;
      if ((v instanceof Struct || v instanceof Fn) && !settled.has(v)) return undefined;
      const r = v instanceof Sym && !skip?.has(v) ? new NameRef(scope, v) : v;
      memo.set(v, r);
      return r;
    };
    const first = at(root, rootMemo, rootSkip);
    if (first !== undefined) return first;
    interface Frame { v: Expr | Struct | Fn; memo: Map<V, V>; skip: ReadonlySet<Sym> | undefined; within: Map<V, V>; inner: ReadonlySet<Sym> | undefined; next: number; made: V[] }
    const frame = (v: Expr | Struct | Fn, memo: Map<V, V>, skip: ReadonlySet<Sym> | undefined): Frame => {
      // The names a block binds are its own: they are tied when the block is evaluated.
      const names = v instanceof Expr ? blockNames(v) : undefined;
      return { v, memo, skip, within: names === undefined ? memo : new Map<V, V>(), inner: names === undefined ? skip : new Set([...(skip ?? []), ...names]), next: 0, made: [] };
    };
    const stack: Frame[] = [frame(root as Expr | Struct | Fn, rootMemo, rootSkip)];
    for (;;) {
      const f = stack[stack.length - 1];
      const v = f.v;
      const n = v instanceof Expr ? v.args.length + 1 : v instanceof Fn ? 1 : v.entries.length;
      if (f.next < n) {
        const first = !(v instanceof Expr) || f.next === 0;
        const c = v instanceof Expr ? (f.next === 0 ? v.fn : v.args[f.next - 1]) : v instanceof Fn ? v.body : v.entries[f.next][1];
        const [memo, skip] = first ? [f.memo, f.skip] : [f.within, f.inner];
        const r = at(c, memo, skip);
        if (r === undefined) stack.push(frame(c as Expr | Struct | Fn, memo, skip));
        else {
          f.made.push(r);
          f.next++;
        }
        continue;
      }
      let r: V = v;
      if (v instanceof Expr) {
        if (f.made[0] !== v.fn || v.args.some((a, i) => a !== f.made[i + 1])) r = new Expr(f.made[0], f.made.slice(1));
      } else if (v instanceof Struct) {
        if (v.entries.some(([, e], i) => e !== f.made[i])) r = new Struct(v.entries.map(([k], i) => [k, f.made[i]] as const));
      } else {
        r = f.made[0] === v.body ? v : new Fn(v.params, f.made[0]);
        // A function written inside a block may use the block's names, which are tied when
        // the block is evaluated; until then it is not finished.
        if (f.skip === undefined || f.skip.size === 0) settled.add(r as Fn);
      }
      keep(v, r);
      f.memo.set(v, r);
      stack.pop();
      if (stack.length === 0) return r;
      const parent = stack[stack.length - 1];
      parent.made.push(r);
      parent.next++;
    }
  };

  /** A function value, evaluated in a scope: its free names now mean what they mean there. */
  /**
   * A function written in the body of a call, with that call's arguments put in: the body is evaluated as
   * written, its parameters looked up in the scope of the call, and a function made there outlives the call.
   * Made once for each call, and kept on the call's scope.
   */
  const capturedIn = (fn: Fn, scope: ScopeV): Fn => {
    const call = scope.call;
    if (call === undefined || call.params === undefined) return fn;
    spanned(fn);
    if (fn.least === Infinity) return fn;
    let r = call.fns?.get(fn);
    if (r === undefined) {
      r = substitute(fn, call.params, new Map()) as Fn;
      (call.fns ??= new Map()).set(fn, r);
    }
    return r;
  };
  const close = (given: Fn, scope: ScopeV): Fn => {
    const fn = capturedIn(given, scope);
    if (settled.has(fn)) return fn;
    let byScope = closed.get(fn);
    if (byScope === undefined) closed.set(fn, (byScope = new Map()));
    let r = byScope.get(scope);
    if (r === undefined) {
      r = tie(fn, scope, new Map()) as Fn;
      settled.add(r);
      byScope.set(scope, r);
    }
    return r;
  };

  /**
   * Works out the span of a value, once: the least and the greatest number of a parameter
   * beneath it. A part is spanned before what holds it, by a stack kept here.
   */
  const spanned = (root: Expr | Struct | Fn): void => {
    if (root.least !== -1) return;
    interface Frame { v: Expr | Struct | Fn; parts: readonly (V | null)[]; next: number; least: number; greatest: number }
    // The parts are read once, when the walk comes to the value.
    const frame = (v: Expr | Struct | Fn): Frame => ({ v, parts: v instanceof Expr ? [v.fn, ...v.args] : v instanceof Fn ? [v.body] : v.entries.flat(), next: 0, least: Infinity, greatest: 0 });
    const stack: Frame[] = [frame(root)];
    while (stack.length > 0) {
      const f = stack[stack.length - 1];
      if (f.next === f.parts.length) {
        f.v.least = f.least;
        f.v.greatest = f.greatest;
        stack.pop();
        continue;
      }
      const c = f.parts[f.next];
      if (c instanceof Param) {
        if (c.serial < f.least) f.least = c.serial;
        if (c.serial > f.greatest) f.greatest = c.serial;
      } else if (c instanceof Expr || c instanceof Struct || c instanceof Fn) {
        // A part not yet spanned is spanned first, and looked at again after.
        if (c.least === -1) {
          stack.push(frame(c));
          continue;
        }
        if (c.least < f.least) f.least = c.least;
        if (c.greatest > f.greatest) f.greatest = c.greatest;
      }
      f.next++;
    }
  };

  /**
   * Puts arguments in place of parameters. A part whose span lies wholly outside the numbers
   * of the parameters being replaced holds none of them, and is given back as it is without
   * being walked: the body of a function made by `specialize` holds known values and
   * specialized instances that name none of its own parameters, and walking them at every
   * call took more than the steps saved. A part whose span crosses those numbers is walked,
   * whether or not it holds one of them. The walk keeps a stack of its own.
   */
  const substitute = (root: V, env: Map<Param, V>, memo: Map<V, V>): V => {
    let [least, greatest] = [Infinity, 0];
    for (const p of env.keys()) {
      if (p.serial < least) least = p.serial;
      if (p.serial > greatest) greatest = p.serial;
    }
    // What needs no walk is answered at once; `undefined` says the value is walked.
    const at = (v: V): V | undefined => {
      if (v instanceof Param) return env.get(v) ?? v;
      if (!(v instanceof Expr || v instanceof Struct || v instanceof Fn)) return v;
      // A function's own parameters are its own: nothing is put in for them from outside it.
      if (v instanceof Fn && v.params.length > 0 && env.has(v.params[0])) return v;
      spanned(v);
      if (v.least > greatest || v.greatest < least) return v;
      if (v instanceof Expr ? restored.has(v) : v instanceof Struct && settled.has(v)) return v;
      return memo.get(v);
    };
    const first = at(root);
    if (first !== undefined) return first;
    const nodes: (Expr | Struct | Fn)[] = [root as Expr | Struct | Fn];
    const next: number[] = [0];
    const made: V[][] = [[]];
    for (;;) {
      const top = nodes.length - 1;
      const v = nodes[top];
      const i = next[top];
      const n = v instanceof Expr ? v.args.length + 1 : v instanceof Fn ? 1 : v.entries.length;
      if (i < n) {
        const c = v instanceof Expr ? (i === 0 ? v.fn : v.args[i - 1]) : v instanceof Fn ? v.body : v.entries[i][1];
        const r = at(c);
        if (r === undefined) {
          nodes.push(c as Expr | Struct | Fn);
          next.push(0);
          made.push([]);
        } else {
          made[top].push(r);
          next[top] = i + 1;
        }
        continue;
      }
      const parts = made[top];
      let r: V = v;
      if (v instanceof Expr) {
        if (parts[0] !== v.fn || v.args.some((a, j) => a !== parts[j + 1])) r = new Expr(parts[0], parts.slice(1));
      } else if (v instanceof Struct) {
        // A key slot written as an entry's key takes the module's key, as it does anywhere else.
        const entries = v.entries.map(([k], j) => [k instanceof Param ? (env.get(k) ?? k) : k, parts[j]] as const);
        if (entries.some(([k, e], j) => e !== v.entries[j][1] || k !== v.entries[j][0])) r = new Struct(entries);
      } else if (parts[0] !== v.body) {
        r = new Fn(v.params, parts[0]);
        if (settled.has(v)) settled.add(r as Fn);
      }
      keep(v, r);
      memo.set(v, r);
      nodes.pop();
      next.pop();
      made.pop();
      if (top === 0) return r;
      made[top - 1].push(r);
      next[top - 1]++;
    }
  };

  /**
   * True where a statement is itself a claim that waits: such a statement holds what is
   * written after it in its block. A claim inside a function the statement calls does not:
   * a statement that binds its value holds nothing, and a notation writes a claim of its own
   * for a statement whose value is dropped.
   */
  const heldByClaim = (r: V): boolean => r instanceof Expr && (r.site !== undefined || r.fn === kernelPrims.get("claim"));

  /** The kernel's primitives that compute on data and do nothing else. */
  const ONE_STEP = new Set(["join", "length", "slice", "same", "count", "kind", "key", "symbol", "spelling"]);
  /** True for a pure primitive function, or such a kernel primitive, applied to values already known. */
  const oneStep = (e: V, params?: Map<Param, V>): boolean =>
    e instanceof Expr &&
    ((e.fn instanceof Prim && e.fn.declaration.purity === "pure") || (e.fn instanceof KernelPrim && ONE_STEP.has(e.fn.name))) &&
    e.args.every((a) => {
      if (params !== undefined && a instanceof Param) a = params.get(a) ?? a;
      return !(a instanceof Expr || a instanceof NameRef || a instanceof Sym) && knownInFull(a);
    });

  /** True where two arguments carry the same information: the same thing, or the same known bits. */
  const sameInformation = (a: V, b: V): boolean => {
    const [x, y] = [seen(a), seen(b)];
    if (x === y) return true;
    // Two values of the same bits that carry different fields do not carry the same information.
    if (carriedBy(x) !== carriedBy(y)) return false;
    return x instanceof Bits && y instanceof Bits && x.bitLength === y.bitLength && bitList(x).every((bit, i) => bit === bitList(y)[i]);
  };

  const truthOf = (v: V): boolean | undefined => {
    const s = seen(v);
    if (!(s instanceof Bits) || s.bitLength !== 1) return undefined;
    return (s.bytes[0] & 1) === 1;
  };

  // ---- Metadata fields ---------------------------------------------------------
  //
  // Chunk K17 of docs/plans/book-pass.md; the design is
  // docs/records/book-pass/k17-metadata-fields-proposal.md, as ruled 2026-12-12. A value that
  // is bits, a structure or a function may carry fields. A field is registered by one owner,
  // with its rule, and registering gives the writer. The kernel asks a field's rule where a
  // primitive function is applied to something that carries the field, and nowhere else.

  /** A field as registered: who owns it, its rule, and its writer. */
  interface Field { readonly name: Sym; readonly owner: string; readonly rule: Fn; readonly writer: Writer }
  const fields = new Map<Sym, Field>();
  /** True once a field is registered: until then no value carries one, and nothing looks. */
  const fieldsExist = (): boolean => fields.size > 0;
  /** The steps a rule is given at each run: how "a rule always ends" is held. */
  const RULE_BUDGET = 10_000;
  /** The kernel's primitives that compute on data, at whose application a rule is asked; a pure primitive and a capability's operation are the others. */
  const RULED = new Set(["join", "length", "slice", "same", "count", "kind", "key", "symbol", "spelling"]);

  /** What a value carries: its fields, or undefined where it carries none or is of a kind that carries none. */
  const carriedBy = (v: V): ReadonlyMap<Sym, V> | undefined => {
    const s = seen(v);
    return s instanceof Bits || s instanceof Struct || s instanceof Fn ? s.fields : undefined;
  };
  /** A value of the same kind and the same content that carries exactly `carried`. The value given is not changed. */
  const carrying = (s: Bits | Struct | Fn, carried: ReadonlyMap<Sym, V> | undefined): V => {
    let r: Bits | Struct | Fn;
    if (s instanceof Bits) r = s.again();
    else if (s instanceof Struct) {
      r = new Struct(s.entries);
      if (settled.has(s)) settled.add(r);
      if (built.has(s)) built.add(r);
    } else {
      r = new Fn(s.params, s.body);
      if (settled.has(s)) settled.add(r);
      const identity = moduleIds.get(s);
      if (identity !== undefined) moduleIds.set(r, identity);
      const declares = moduleDeclares.get(s);
      if (declares !== undefined) moduleDeclares.set(r, declares);
    }
    keep(s, r);
    r.fields = carried !== undefined && carried.size > 0 ? carried : undefined;
    return r;
  };

  /**
   * Why a function cannot be a field's rule, or undefined where it can. A rule holds no
   * capability and no value not yet known, and no function it holds reaches itself. The walk
   * goes through the functions the rule's names are bound to. A name whose value is not yet
   * worked out is walked as it is written, so a call hidden there is not seen: the budget of
   * each run is what holds a rule to its end.
   */
  const unfitAsRule = (rule: Fn): string | undefined => {
    const open = new Set<Fn>();
    const done = new Set<V>();
    const walk = function* (v: V): Walk<string | undefined> {
      if (v instanceof Prim) return v.declaration.purity === "effectful" ? "it holds a capability" : undefined;
      if (v instanceof CellV) return v.filled ? ((yield walk(v.value as V)) as string | undefined) : "it holds a value that is not yet known";
      if (v instanceof Lazy || v instanceof Decided || v instanceof Quoted) return (yield walk(v instanceof Lazy ? v.value : v.inner)) as string | undefined;
      if (v instanceof NameRef) {
        const found = bindingOf(v);
        return found === undefined ? undefined : ((yield walk(boundValue(found))) as string | undefined);
      }
      if (v instanceof Fn) {
        if (open.has(v)) return "a function it holds calls itself";
        if (done.has(v)) return undefined;
        open.add(v);
        const why = (yield walk(v.body)) as string | undefined;
        open.delete(v);
        done.add(v);
        return why;
      }
      if (!(v instanceof Expr || v instanceof Struct) || done.has(v)) return undefined;
      done.add(v);
      for (const part of v instanceof Expr ? [v.fn, ...v.args] : v.entries.map(([, e]) => e)) {
        const why = (yield walk(part)) as string | undefined;
        if (why !== undefined) return why;
      }
      return undefined;
    };
    return walked(walk(rule));
  };

  /** `register(name, rule)`, its arguments evaluated: the writer of the field, or a refutation. `by` is the module whose code registers. */
  const registered = (by: string, nameGiven: V, ruleGiven: V): V => {
    const [name, rule] = [seen(nameGiven), seen(ruleGiven)];
    if (!(name instanceof Sym)) return new Refuted("a field is registered under a symbol", nameGiven);
    if (!(rule instanceof Fn)) return new Refuted("a field's rule is a composed function", ruleGiven);
    const had = fields.get(name);
    // A second instance of the module is the same owner, and registers nothing new.
    if (had !== undefined) return had.owner === by ? had.writer : new Refuted(`the field ${name.fqn} is registered by another module`, undefined);
    if (rule.params.length !== 1) return new Refuted("a field's rule takes one structure: what the function applied and each argument carry", ruleGiven);
    const why = unfitAsRule(rule);
    if (why !== undefined) return new Refuted(`the function cannot be the rule of the field ${name.fqn}: ${why}`, ruleGiven);
    const writer = new Writer(name);
    fields.set(name, { name, owner: by, rule, writer });
    RULES.set(name, rule);
    return writer;
  };

  /** A writer applied, its first argument evaluated and known: the value carrying the field with `x`. */
  const written = (writer: Writer, value: V, x: V): V => {
    const s = seen(value);
    if (!(s instanceof Bits || s instanceof Struct || s instanceof Fn)) return new Refuted(`a field is carried by bits, a structure or a function, and this is of kind ${kindOf(value)}`, value);
    const carried = new Map(s.fields ?? []);
    carried.set(writer.field, x);
    return carrying(s, carried);
  };

  /** One entry where something is carried, none where nothing is: how a rule is told, and how it answers. */
  const maybe = (x: V | undefined): Struct => {
    const s = new Struct(x === undefined ? [] : [[null, x]]);
    settled.add(s);
    built.add(s);
    return s;
  };

  /**
   * What a primitive function gave, with the fields its rules give it. `run` evaluates an
   * expression to its end. A rule is asked only for a field that the function or an argument
   * carries: so no rule can put its field on a value made from values that had none. What
   * the primitive gave carries exactly what the rules answer, and nothing else: a primitive
   * that hands back one of its arguments does not hand back that argument's fields with it.
   */
  const ruled = (fn: V, args: readonly V[], result: V, run: (e: V) => V): V => {
    const names: Sym[] = [];
    for (const v of [fn, ...args]) for (const name of carriedBy(v)?.keys() ?? []) if (!names.includes(name)) names.push(name);
    if (names.length === 0 || result instanceof Refuted || !known(result)) return result;
    const carried = new Map<Sym, V>();
    for (const name of names) {
      const field = fields.get(name) as Field;
      const on = keyed([["fn", maybe(carriedBy(fn)?.get(name))], ["args", list(args.map((a) => maybe(carriedBy(a)?.get(name))))]]);
      built.add(on);
      const answer = run(new Expr(kernelPrims.get("attempt") as V, [new Expr(field.rule, [on]), number(RULE_BUDGET)]));
      if (answer instanceof Refuted) return answer;
      const a = seen(answer);
      const wrong = (why: string): Refuted => new Refuted(`the rule of the field ${name.fqn} ${why}`, undefined);
      if (!known(answer) || !(a instanceof Struct)) return wrong("gave neither [] nor a structure of one entry");
      const first = a.entries[0];
      if (first !== undefined && first[0] !== null && seen(first[0]) === intern("failure")) {
        const what = seen(first[1]);
        return wrong(what instanceof Sym && what.fqn === "limit" ? `did not end in ${RULE_BUDGET} steps` : "was refuted");
      }
      if (a.entries.length > 1 || (first !== undefined && first[0] !== null)) return wrong("gave neither [] nor a structure of one entry");
      if (first !== undefined) carried.set(name, first[1]);
    }
    const s = seen(result);
    // A symbol and the other kinds carry no field yet: what a rule answers for one is not carried.
    if (!(s instanceof Bits || s instanceof Struct || s instanceof Fn)) return result;
    return carried.size === 0 && s.fields === undefined ? result : carrying(s, carried);
  };
  /** True where a rule may have to be asked at this application: a field is registered, the function is one rules are asked at, and something carries a field. */
  const asksRules = (fn: V, args: readonly V[]): boolean =>
    fields.size > 0 && (fn instanceof Prim || (fn instanceof KernelPrim && RULED.has(fn.name))) && (carriedBy(fn) !== undefined || args.some((a) => carriedBy(a) !== undefined));

  /**
   * The description of a value. `own` is the module whose functions may
   * be described; undefined describes every function. A function of
   * another module is described as opaque.
   */
  const describe = (v: V, binders: readonly Fn[], own: string | undefined): V => walked(describeWalk(v, aroundOf(binders), own));
  const describeWalk = function* (v: V, binders: Around | undefined, own: string | undefined): Walk<V> {
    if (v instanceof Bits) return data("bits", v);
    if (v instanceof Quoted) return v.inner instanceof Sym ? data("symbol", v) : ((yield describeWalk(v.inner, binders, own)) as V);
    if (v instanceof Sym) return data("name", new Quoted(v));
    if (v instanceof NameRef) {
      const found = bindingOf(v);
      if (found === undefined) return data("name", new Quoted(v.sym));
      const name = showing?.names.get(found.binding);
      return name !== undefined ? data("name", new Quoted(name)) : ((yield describeWalk(boundValue(found), binders, own)) as V);
    }
    if (v instanceof Decided) return (yield describeWalk(v.inner, binders, own)) as V;
    if (v instanceof Lazy) {
      const name = v.done ? undefined : showing?.shared.get(v);
      return name !== undefined ? data("name", new Quoted(name)) : ((yield describeWalk(v.value, binders, own)) as V);
    }
    if (v instanceof CellV) return v.filled ? ((yield describeWalk(v.value as V, binders, own)) as V) : data("unknown");
    if (v instanceof KernelPrim) return data("kernel", text(v.name));
    if (v instanceof Key) return data("key", text(v.module), number(v.slot));
    if (v instanceof Prim) {
      const d = v.declaration;
      return d.purity === "pure" ? data("primitive", text(d.hash)) : data("capability", text(d.capability), text(d.part));
    }
    if (v instanceof Param) {
      const place = placeAround(v, binders);
      return place === undefined ? data("unknown") : data("param", number(place.out), number(place.index));
    }
    // A part another module wrote is not shown: only which parameters of the described
    // function it mentions. Plain data is a value like bits, and is shown.
    if (own !== undefined && (v instanceof Expr || v instanceof Fn || (v instanceof Struct && !settled.has(v))) && v.owner?.module !== own) {
      const mentioned: V[] = [];
      const walk = function* (x: V, visited: Set<V>): Walk<void> {
        if (x instanceof Param) {
          if (!mentioned.includes(x) && placeAround(x, binders) !== undefined) mentioned.push(x);
          return;
        }
        if (visited.has(x)) return;
        visited.add(x);
        if (x instanceof Expr) for (const y of [x.fn, ...x.args]) yield walk(y, visited);
        else if (x instanceof Struct) for (const [, e] of x.entries) yield walk(e, visited);
        else if (x instanceof Fn) yield walk(x.body, visited);
        else if (x instanceof Lazy) yield walk(x.value, visited);
        else if (x instanceof Decided) yield walk(x.inner, visited);
      };
      yield walk(v, new Set());
      return data("opaque", list(mentioned.map((m) => walked(describeWalk(m, binders, own)))));
    }
    if (v instanceof Expr) {
      const fn = (yield describeWalk(v.fn, binders, own)) as V;
      const args: V[] = [];
      for (const a of v.args) args.push((yield describeWalk(a, binders, own)) as V);
      return placed(data("apply", fn, list(args)), v);
    }
    if (v instanceof Struct) {
      // An entry keyed by a key, or by a parameter that stands for one, is written with no key, as `keyed`: a description's own keys are symbols.
      const made: (readonly [V | null, V])[] = [];
      for (const [k, e] of v.entries) {
        const key = k === null ? null : seen(k);
        if (key instanceof Key || key instanceof Param) {
          const shownKey = (yield describeWalk(key, binders, own)) as V;
          made.push([null, data("keyed", shownKey, (yield describeWalk(e, binders, own)) as V)]);
          continue;
        }
        // A symbol that keys an entry keys the description's entry as it is, so that the structure built from the description has the same key.
        const kept = key === null || key instanceof Sym ? key : asData(k as V, "a structure's key");
        made.push([kept, (yield describeWalk(e, binders, own)) as V]);
      }
      const entries = new Struct(made);
      settled.add(entries);
      return placed(data("structure", entries), v);
    }
    if (v instanceof Fn) return placed(data("function", number(v.params.length), (yield describeWalk(v.body, { fn: v, outer: binders }, own)) as V), v);
    return data("unknown"); // a refutation
  };

  /** True where a part is another module's and is shown as opaque. */
  const closedTo = (v: V, own: string | undefined): boolean =>
    own !== undefined && (v instanceof Expr || v instanceof Fn || (v instanceof Struct && !settled.has(v))) && v.owner?.module !== own;

  /** What a name of a block stands for now: its value where that is known, else what is still to be evaluated. */
  const boundValue = (found: { binding: Binding; scope: ScopeV }): V => {
    if (found.binding.memo !== undefined) return found.binding.memo;
    const value = found.binding.value;
    return value instanceof Fn ? close(value, found.scope) : value;
  };

  /** The names a description in the making writes: for a block's binding, and for an argument used more than once. */
  let showing: { names: Map<Binding, Sym>; shared: Map<Lazy, Sym> } | undefined;

  /**
   * The description of a function, as a program that means the same.
   *
   * Inside the kernel two things are held that plain data does not show.
   * A function made in a block reads the block's names, and an argument
   * used more than once is evaluated once. A description says both as a
   * block around the function: each binding the function reads, and each
   * shared argument still waiting, is a binding of that block. Sharing a
   * node means nothing in a description; a binding is what says "once".
   *
   * A binding is named as it was written, unless that name is taken in
   * what is shown: then the kernel picks another.
   *
   * The block is around the whole function. That is right while no
   * binding mentions a parameter of a function inside the description,
   * which holds for every value this kernel makes: a function's body is
   * not evaluated until it is called. Specialization will need a block
   * inside a function.
   */
  const describeWhole = (f: Fn, own: string | undefined): V => {
    const bindings = new Map<Binding, { found: { binding: Binding; scope: ScopeV }; sym: Sym }>();
    const uses = new Map<Lazy, number>();
    const written = new Set<Sym>();
    const order: (Binding | Lazy)[] = [];
    // The walk follows what `describe` shows, part for part: a part shown twice counts twice.
    const walk = function* (v: V): Walk<void> {
      if (v instanceof Sym) written.add(v);
      else if (v instanceof Quoted) { if (!(v.inner instanceof Sym)) yield walk(v.inner); }
      else if (v instanceof Decided) yield walk(v.inner);
      else if (v instanceof CellV) { if (v.filled) yield walk(v.value as V); }
      else if (v instanceof NameRef) {
        const found = bindingOf(v);
        if (found === undefined) { written.add(v.sym); return; }
        if (bindings.has(found.binding)) return;
        const value = boundValue(found);
        // A value that is plain is written where it is used.
        if (!(value instanceof Fn || value instanceof Expr || value instanceof Lazy || value instanceof NameRef || (value instanceof Struct && !settled.has(value)))) return;
        bindings.set(found.binding, { found, sym: v.sym });
        order.push(found.binding);
        yield walk(value);
      } else if (v instanceof Lazy) {
        if (v.done) { yield walk(v.value); return; }
        const n = uses.get(v) ?? 0;
        uses.set(v, n + 1);
        if (n === 0) yield walk(v.value);
        else if (n === 1) order.push(v);
      } else if (closedTo(v, own)) return;
      else if (v instanceof Expr) for (const x of [v.fn, ...v.args]) yield walk(x);
      else if (v instanceof Struct) for (const [, e] of v.entries) yield walk(e);
      else if (v instanceof Fn) yield walk(v.body);
    };
    walked(walk(f));
    if (order.length === 0) return describe(f, [], own);
    const names = new Map<Binding, Sym>();
    const shared = new Map<Lazy, Sym>();
    const fresh = (wanted: string): Sym => {
      for (let n = 1; ; n++) {
        const sym = intern(n === 1 ? wanted : `${wanted}_${n}`);
        if (!written.has(sym)) { written.add(sym); return sym; }
      }
    };
    for (const item of order) {
      if (item instanceof Lazy) shared.set(item, fresh("shared"));
      else names.set(item, fresh((bindings.get(item) as { sym: Sym }).sym.fqn));
    }
    const before = showing;
    showing = { names, shared };
    try {
      const entries = new Struct(order.map((item) => {
        const value = item instanceof Lazy ? item.value : boundValue((bindings.get(item) as { found: { binding: Binding; scope: ScopeV } }).found);
        const name = item instanceof Lazy ? shared.get(item) : names.get(item);
        return [name as Sym, describe(value, [], own)] as const;
      }));
      settled.add(entries);
      return data("apply", data("kernel", text("block")), list([data("structure", entries), describe(f, [], own)]));
    } finally {
      showing = before;
    }
  };


  /** The assumptions a configuration does not accept: by module, and one by one. */
  const withdrawnModules = new Set<string>();
  const withdrawnSites = new WeakSet<Expr>();

  /**
   * The part of the interface that evaluates nothing: constructing values, reading them,
   * making a module, and the calls about keys, claims and outcomes. Both variants offer it
   * as it is. What is left to a variant is evaluation: `scope`, `fill`, `waiting`,
   * `evaluate`, `advance` and `current`.
   */
  const shared: Omit<Kernel, "interfaceVersion" | "variant" | "fill" | "waiting" | "kept" | "evaluate" | "check" | "advance" | "current"> = {

    bits: (bytes, bitLength) => {
      const n = bitLength ?? bytes.length * 8;
      if (!Number.isInteger(n) || n < 0 || n > bytes.length * 8) throw new InterfaceError("bits: the length does not fit the bytes");
      return out(new Bits(bytes, n));
    },
    symbol: (fqn) => out(intern(fqn)),
    symbolData: (fqn) => out(new Quoted(intern(fqn))),
    param: (name) => out(new Param(name)),
    structure: (entries, at) => {
      const made = new Struct(entries.map(([k, e]) => [k === null ? null : into(k, "a key"), into(e, "an entry")] as const));
      made.at = placeIn(at, "structure");
      return out(made);
    },
    expression: (fn, args, at) => {
      const made = new Expr(into(fn, "the function"), args.map((a) => into(a, "an argument")));
      made.at = placeIn(at, "expression");
      return out(made);
    },
    observe: (o) => {
      if (o !== undefined && typeof o !== "function") throw new InterfaceError("observe: the observer is not a function");
      observer = o;
    },
    open: () => ({ calls: [] }),
    placeOf: (value) => {
      const v = through(into(value, "the value"));
      return v instanceof Expr || v instanceof Fn || v instanceof Struct ? v.at : undefined;
    },
    composedFunction: (params, body, at) => {
      const ps = params.map((p) => {
        const v = into(p, "a parameter");
        if (!(v instanceof Param)) throw new InterfaceError("composedFunction: a parameter is not of kind param");
        return v;
      });
      if (new Set(ps).size !== ps.length) throw new InterfaceError("composedFunction: a parameter is listed twice");
      const made = new Fn(ps, into(body, "the body"));
      made.at = placeIn(at, "composedFunction");
      return out(made);
    },
    primitiveFunction: (declaration) => {
      const p = new Prim(declaration);
      if (declaration.purity === "pure") pureByHash.set(declaration.hash, p);
      return out(p);
    },
    kernelPrimitive: (name) => {
      const p = kernelPrims.get(name);
      if (p === undefined) throw new InterfaceError(`kernelPrimitive: the kernel has no primitive named "${name}"`);
      return out(p);
    },
    kernelPrimitiveNames: () => [...kernelPrims.keys()],
    cell: () => out(new CellV(undefined)) as Cell,
    filled: (cell) => {
      const c = into(cell, "the cell");
      if (c instanceof CellV) return c.filled;
      if (c instanceof NameRef) return bindingOf(c) !== undefined;
      throw new InterfaceError("filled: not a cell");
    },

    kind: (v) => kindOf(into(v, "the value")),
    bitsOf: (v) => bitsOf(into(v, "the value")),
    symbolName: (v) => symbolName(into(v, "the value")),
    paramName: (v) => {
      const s = seen(into(v, "the value"));
      return s instanceof Param ? s.name : wrong("paramName", s);
    },
    entriesOf: (v) => entriesOf(into(v, "the value")),
    expressionOf: (v) => {
      const s = seen(into(v, "the value"));
      return s instanceof Expr ? { fn: out(s.fn), args: s.args.map(out) } : wrong("expressionOf", s);
    },
    composedFunctionOf: (v) => {
      const s = seen(into(v, "the value"));
      return s instanceof Fn ? { params: s.params.map(out), body: out(s.body) } : wrong("composedFunctionOf", s);
    },
    primitiveFunctionOf: (v) => {
      const s = seen(into(v, "the value"));
      if (s instanceof KernelPrim) return { purity: "pure", hash: `kernel:${s.name}`, name: s.name, arity: s.arity };
      if (!(s instanceof Prim)) return wrong("primitiveFunctionOf", s);
      const { run: _run, ...rest } = s.declaration;
      return rest;
    },
    fieldsOf: (v) => {
      const value = into(v, "the value");
      // An extension's fields, in the order they were written, and then the kernel's own, under the kernel's names.
      const names = [...(carriedBy(value)?.keys() ?? [])];
      if (shared.outcomeOf(v) !== undefined) names.push(intern("kernel.outcome"));
      if (seen(value) instanceof Key) names.push(intern("kernel.key"));
      return names.map((n) => out(new Quoted(n)));
    },
    field: (v, field) => {
      const value = into(v, "the value");
      const name = seen(into(field, "the field"));
      if (!(name instanceof Sym)) throw new InterfaceError("field: a field is named by a symbol");
      if (name.fqn === "kernel.outcome") {
        const outcome = shared.outcomeOf(v);
        return outcome === undefined ? undefined : out(new Quoted(intern(outcome)));
      }
      if (name.fqn === "kernel.key") return seen(value) instanceof Key ? out(TRUE) : undefined;
      const x = carriedBy(value)?.get(name);
      return x === undefined ? undefined : out(x);
    },
    outcomeOf: (v): Outcome | undefined => {
      let s = into(v, "the value");
      for (;;) {
        if (s instanceof Refuted) return "refuted";
        if (s instanceof Decided) return s.outcome;
        const t = through(s);
        if (t !== s) s = t;
        else if (s instanceof Quoted) s = s.inner;
        else break;
      }
      return s instanceof Expr && s.fn === kernelPrims.get("claim") ? "undecided" : undefined;
    },
    originOf: (v) => {
      into(v, "the value");
      return undefined;
    },

    module: (fn, count, declares) => {
      const given = into(fn, "the function");
      if (!(given instanceof Fn)) throw new InterfaceError("module: not a composed function");
      // A module is made of the function as written. A function that `specialize` made comes tied to the
      // scope it was made in, and names nothing there: as written, it is closed.
      const f = writtenOf(given);
      if (!Number.isInteger(count) || count < 0 || count > f.params.length) throw new InterfaceError("module: the number of key slots does not fit the function's parameters");
      const free = freeNames(f, new Set(), [], new Map());
      if (free.length > 0) throw new InterfaceError(`module: the function has the free name(s) ${free.map((n) => n.fqn).join(", ")}; a module names only what its blocks bind and what it is handed`);
      declarationsFor(f, count, declares, "module");
      const identity = identityOf(f, declares);
      const env = new Map<Param, V>();
      for (let slot = 0; slot < count; slot++) {
        const name = `${identity} ${slot}`;
        let key = keys.get(name);
        if (key === undefined) keys.set(name, (key = new Key(identity, slot)));
        env.set(f.params[slot], key);
      }
      const made = new Fn(f.params.slice(count), substitute(f.body, env, new Map()));
      moduleIds.set(made, identity);
      if (!modulesById.has(identity)) modulesById.set(identity, made);
      if (declares !== undefined) moduleDeclares.set(made, declares);
      // Every part of the module's text is the module's, written in the function it sits in.
      markAll(made, identity, undefined, new Set());
      return out(made);
    },
    moduleOf: (value) => {
      const v = into(value, "the value");
      return v instanceof Fn ? moduleIds.get(v) : undefined;
    },
    withdraw: (what) => {
      if (typeof what === "string") {
        if (!/^sha256:[0-9a-f]{64}$/.test(what)) throw new InterfaceError("withdraw: a module is named by its identity, as sha256: and 64 hex digits");
        withdrawnModules.add(what);
        return;
      }
      const e = into(what, "the assumption");
      if (!(e instanceof Expr) || e.fn !== kernelPrims.get("assume")) throw new InterfaceError("withdraw: not an application of the kernel's assume primitive");
      withdrawnSites.add(e.site ?? e);
    },
    inspectionRight: () => {
      let key = keys.get(INSPECT);
      if (key === undefined) keys.set(INSPECT, (key = new Key(INSPECT, 0)));
      return out(key);
    },
    isKey: (value) => seen(into(value, "the value")) instanceof Key,
    keyOf: (value): KeyDescription => {
      const s = seen(into(value, "the value"));
      if (!(s instanceof Key)) throw new InterfaceError("keyOf: the value is not a key");
      return { module: s.module, slot: s.slot };
    },
    restsOn: (value) => {
      const v = through(into(value, "the value"));
      return v instanceof Decided ? v.rests : [];
    },
    reasonOf: (value) => {
      const v = through(into(value, "the value"));
      return v instanceof Refuted ? v.reason : v instanceof Decided ? v.reason : undefined;
    },
    claimKey: (claim, within, restsOn, declares) => claimKey(into(claim, "the claim"), into(within, "the function"), restsOn, declares),
    restore: (claim, within, builder, restsOn, key, declares) => {
      const c = into(claim, "the claim");
      if (builder === "") throw new InterfaceError("restore: an outcome is restored under a builder's name");
      if (restsOn.some((r) => r.kind === "limit"))
        throw new InterfaceError("restore: an outcome that rests on a limit is never stored");
      if (restsOn.some((r) => r.kind === "capability"))
        throw new InterfaceError("restore: an outcome that rests on a capability's answer is never stored");
      const w = into(within, "the function");
      if (claimKey(c, w, restsOn, declares) !== key)
        throw new InterfaceError("restore: the key does not match this claim, in this function, resting on these things");
      closedFor(c as Expr, w as Fn, declares);
      const all = new Map<string, Rest>();
      for (const r of [{ kind: "builder", builder } as const, ...restsOn]) all.set(restKey(r), r);
      restored.set(c as Expr, [...all.values()]);
    },
    isCell: (value) => {
      const v = into(value, "the value");
      return v instanceof CellV || v instanceof NameRef;
    },
  };

  return {
    symbols, kernelPrims, settled, built, moduleIds, moduleDeclares, modulesById, pureByHash, keys,
    restKey, TRUE, FALSE, out, isV, into, through, seen, bindingOf, known, hidden, knownInFull,
    asData, blockNames, freeNames, utf8, intern, kindOf, wrong, bitsOf, symbolName, entriesOf, hex,
    contentOf, enclosing, markAll, identityOf, declarationsFor, closedFor, claimKey, text, number,
    numberOf, bitList, partOf, sameBits, whole, packed, count64, countOf, textOf, data, failure, list, build, closed,
    restored, thenGroups, localKey, keep, writtenOf, asBody, tell, observed, pauseIs, toldSinceAsked, askForgotten, aheadIs, stepsAre, tallies, waitingAt, waitingClaims, counted, tallyOf,
    tallied, decidedElsewhere, claimRecords, supply, tie, close, capturedIn, substitute, heldByClaim, oneStep, sameInformation,
    truthOf, describe, closedTo, boundValue, describeWhole, withdrawnModules, withdrawnSites,
    fieldsExist, carriedBy, carrying, registered, written, ruled, asksRules,
    shared,
  };
};

export type Core = ReturnType<typeof createCore>;
