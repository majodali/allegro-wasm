// Compiles a function of the kernel to JavaScript, and calls it.
//
// The function is run on JavaScript numbers first; where an integer leaves what they hold
// exactly, again on BigInt; and where it refuses, or the host's stack runs out, on the
// machine, whose answer then stands. Running it again is right because it is pure.
//
// Not yet: compiled code counts no steps, so no budget ends it. A function that does not end
// on the machine does not end here.

import type { Kernel, Limits, Value } from "../next/kernel/interface.js";
import { Fn, Lazy, type V } from "../next/kernel/values.js";
import { emitJs, type Mode } from "./emit-js.js";
import { Unsupported, type Kind } from "./ir.js";
import { lower } from "./lower.js";

export interface Answer {
  readonly value: Value;
  readonly refuted: boolean;
  /** How the evaluation ended. Compiled code always ends "complete". */
  readonly ended: "complete" | "limit" | "paused";
  readonly by: Mode | "machine";
  /** Where the machine answered: why. */
  readonly why?: string;
}
export interface Compiled {
  readonly ok: true;
  readonly params: readonly Kind[];
  readonly result: Kind;
  source(mode: Mode): string;
  /** Calls it with values already worked out. The limits are the machine's, where the call goes back to it. */
  call(args: readonly Value[], limits?: Limits): Answer;
}
export interface NotCompiled { readonly ok: false; readonly reason: string }

type Held = number | bigint | boolean;
const INEXACT = { name: "inexact" };
const REFUSE = { name: "refuse" };
const PLAIN_NAN = 0x7ff8000000000000n;

export function compile(k: Kernel, f: Value): Compiled | NotCompiled {
  let root = f as unknown as V;
  while (root instanceof Lazy) root = root.value;
  if (!(root instanceof Fn)) return { ok: false, reason: "it is not a composed function" };
  let funcs: ReturnType<typeof lower>;
  const source = (mode: Mode): string => emitJs(funcs, mode);
  let numbers: (...args: Held[]) => Held;
  const made = (mode: Mode) => new Function("INEXACT", "REFUSE", source(mode))(INEXACT, REFUSE) as (...args: Held[]) => Held;
  try {
    funcs = lower(k, root);
    numbers = made("numbers");
  } catch (e) {
    if (e instanceof Unsupported) return { ok: false, reason: e.message };
    throw e;
  }
  let exact: typeof numbers | undefined;
  const params = funcs[0].params.map((r) => r.kind);
  const result = funcs[0].result.kind;

  /** An argument as compiled code holds it, an integer as a BigInt; undefined where it is not what the function takes. */
  const taken = (v: Value, kind: Kind): Held | undefined => {
    if (k.kind(v) !== "bits" || k.fieldsOf(v).length > 0) return undefined;
    const { bitLength, bytes } = k.bitsOf(v);
    if (kind === "bool") return bitLength === 1 ? (bytes[0] & 1) === 1 : undefined;
    if (bitLength !== 64) return undefined;
    const d = new DataView(bytes.buffer, bytes.byteOffset, 8);
    if (kind === "int") return d.getBigInt64(0);
    const x = d.getFloat64(0);
    return Number.isNaN(x) && d.getBigInt64(0) !== PLAIN_NAN ? undefined : x;
  };
  const given = (x: Held): Value => {
    if (typeof x === "boolean") return k.bits(Uint8Array.of(x ? 1 : 0), 1);
    const bytes = new Uint8Array(8);
    const d = new DataView(bytes.buffer);
    if (result === "int") d.setBigInt64(0, BigInt(x));
    else if (Number.isNaN(x)) d.setBigInt64(0, PLAIN_NAN);
    else d.setFloat64(0, x as number);
    return k.bits(bytes);
  };

  const call = (args: readonly Value[], limits?: Limits): Answer => {
    const machine = (why: string): Answer => {
      const r = k.evaluate(k.expression(f, [...args]), limits);
      return { value: k.current(r.value), refuted: r.refuted, ended: r.ended, by: "machine", why };
    };
    if (args.length !== params.length) return machine("the number of arguments");
    const held: Held[] = [];
    let small = true;
    for (let i = 0; i < args.length; i++) {
      const x = taken(args[i], params[i]);
      if (x === undefined) return machine("an argument is not of the kind the function takes");
      if (typeof x === "bigint" && !Number.isSafeInteger(Number(x))) small = false;
      held.push(x);
    }
    try {
      if (small) {
        try {
          return { value: given(numbers(...held.map((x) => (typeof x === "bigint" ? Number(x) : x)))), refuted: false, ended: "complete", by: "numbers" };
        } catch (e) {
          if (e !== INEXACT) throw e;
        }
      }
      exact ??= made("bigint");
      return { value: given(exact(...held)), refuted: false, ended: "complete", by: "bigint" };
    } catch (e) {
      if (e === REFUSE) return machine("it refuses");
      // The host's stack ran out: the machine keeps a stack of its own.
      if (e instanceof RangeError) return machine("the host's stack ran out");
      throw e;
    }
  };
  return { ok: true, params, result, source, call };
}
