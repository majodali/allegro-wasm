// The kernel's interface.
//
// One of the three contracts between the two streams of the rebuild
// (docs/plans/rebuild.md §8 rule 2): a change to this file is a pull
// request of its own, merged by the maintainer.
//
// What it realises, from docs/plans/book-pass-inventory.md:
//   "The kernel is passive"
//   "What the kernel's interface offers"
//   "No interface call writes a bare claim outcome"
//   "Limits are step budgets"
//   "Seven representation kinds", "A missing value is a cell that is filled once",
//   "Host code reaches a program only as primitive functions",
//   "A late answer or its failure fills a cell as plain data"
//
// Who calls it: host code only. A launcher, a test, an embedding
// application, the loader of a saved program. Allegro code never sees
// this interface; what Allegro code may do is the kernel's primitives,
// which are Part II's and are not stated here.
//
// One interface, `Kernel`, version 3. Until 2026-11-20 it was stated in
// two versions, `Kernel` and `Kernel2`. Version 2 is the two made one,
// with four older forms removed: the names `Kernel2` and
// `CreateKernel2`; `scope()` and the scope argument of `evaluate`;
// `fill` that only records unless told otherwise; and `steps` given to
// `advance`. On 2026-12-02 the call `check` was removed, as ruled on
// 2026-11-29: a check is `evaluate` with `speculative`, and whoever asks
// goes over what the result lists as untouched.
// Version 3, of 2026-12-03, adds one kernel primitive, `apply`, and
// changes no call here: docs/records/book-pass/kernel-apply.md.
//
// The kernel is passive. Creating one does nothing but create it. It
// reads no file, no text, no environment and no clock. Every effect a
// program has reaches the outside through a primitive function that the
// host supplied.

/** The version of this interface. A kernel states the one it implements. */
export const INTERFACE_VERSION = 3;

// Brands. Each is a type-level marker with no run-time existence: it
// keeps the handle types apart for the compiler, so a plain value cannot
// be passed where a cell is wanted. A kernel implements the handles as
// it likes; no property of these names exists on them.
declare const valueBrand: unique symbol;
declare const cellBrand: unique symbol;

/**
 * A value in a kernel. Opaque to the host: it is read only through the
 * kernel that made it, and belongs to that kernel alone.
 */
export interface Value {
  readonly [valueBrand]: true;
}

/**
 * A cell: a place for a value that is missing and will be filled once.
 * A cell is usable wherever a value is: as an argument, as a structure's
 * entry, as what a symbol is bound to. Evaluation that meets an unfilled
 * cell leaves a residual and is evaluated again when the cell is filled.
 */
export interface Cell extends Value {
  readonly [cellBrand]: true;
}

/** The seven representation kinds. A kind says how a value is represented; it is not a type. */
export type Kind =
  | "bits"
  | "symbol"
  | "param"
  | "expression"
  | "composed-function"
  | "primitive-function"
  | "structure";

/** One entry of a structure. An array is a structure whose entries all have a null key. */
export type Entry = readonly [key: Value | null, value: Value];

/**
 * What a primitive function is given when it runs. It can construct and
 * read plain data and can make a cell for an answer that takes time.
 * It cannot evaluate, bind, reach a scope or read or write metadata: a
 * primitive function takes data and returns data.
 */
export interface PrimitiveContext {
  bits(bytes: Uint8Array, bitLength?: number): Value;
  symbol(fqn: string): Value;
  structure(entries: readonly Entry[]): Value;
  kind(value: Value): Kind;
  bitsOf(value: Value): { readonly bytes: Uint8Array; readonly bitLength: number };
  symbolName(value: Value): string;
  entriesOf(value: Value): readonly Entry[];
  /** A cell the host fills later, through `Kernel.fill`. */
  cell(): Cell;
}

/**
 * The declaration of a primitive function: a function whose body is
 * host code. It is pure or effectful; its purity is declared here and
 * assumed by the kernel.
 */
export type PrimitiveDeclaration =
  | {
      /** Performs no effect. The same arguments always give the same answer. Needs no grant. */
      readonly purity: "pure";
      /** The content hash by which saved programs name it, as `sha256:<hex>`. */
      readonly hash: string;
      /** For reports. Not an identity. */
      readonly name: string;
      readonly arity: number;
      readonly run: (args: readonly Value[], context: PrimitiveContext) => Value;
    }
  | {
      /** Performs an effect. It is one part of a capability, and is granted by being handed over. */
      readonly purity: "effectful";
      /** The capability it is a part of, and which part, by the names of the capability's definition. */
      readonly capability: string;
      readonly part: string;
      readonly arity: number;
      /** May return a cell for an answer that takes time. */
      readonly run: (args: readonly Value[], context: PrimitiveContext) => Value;
    };

/**
 * A limit on one evaluation: a budget of steps. A step is a bounded amount
 * of work: the kernel charges its primitives on bits by the bits they
 * handle, and a structure handed to a primitive function by its entries,
 * so a budget bounds memory as well as time, up to a constant. A limit by
 * the clock is the launcher's business. An evaluation that ends at its
 * limit cannot be continued by this kernel: evaluating the expression
 * again starts again, and performs again any effect already performed.
 *
 * A count of steps is given in two ways (ruled on 2026-11-20).
 *
 * A budget, `steps`, bounds the whole work of an evaluation and is never
 * filled up again. The budget given to `evaluate` is the evaluation's:
 * the work `advance` and `fill` later do for that evaluation is counted
 * against what is left of it. When it is spent the evaluation is over, at
 * its limit: what it had paused or waiting is dropped, and an answer that
 * arrives for it later is ignored.
 *
 * A launcher gives its budget once, to `evaluate`. `advance` and `fill`
 * take a slice and no budget.
 *
 * A slice, `slice`, bounds one call. When it is spent nothing is over:
 * the call returns "paused", the task that was running is the first to go
 * on, and the next call of `advance` goes on with it. A slice never
 * changes what happens, only when. The kernel pauses at the first point
 * it can after the slice is spent, so a call may count a few steps more
 * than its slice. The reference kernel has no slices and ignores this
 * field.
 */
/** What bounds one call of `advance` or `fill`: a slice, and nothing else. */
export interface Slice {
  /** The call returns after about this many steps, and what it was doing is paused. */
  readonly slice?: number;
}

export interface Limits {
  /** A budget: the evaluation ends, with everything unfinished undecided, after this many steps. */
  readonly steps?: number;
  /** A slice: the call returns after about this many steps, and what it was doing is paused. */
  readonly slice?: number;
  /**
   * Evaluate ahead of what is done. Nothing is performed, and where a
   * condition cannot be decided both branches are evaluated: the two go
   * together, since a run that took both branches would perform both.
   * What is left is what the expression means, as far as it could be
   * worked out. Nothing of it stays in the kernel: nothing waits for it
   * afterwards and nothing is paused, so `slice` is not read. It should
   * have a budget, since a call a run would make is opened, and a
   * program that runs for ever goes on until the steps are spent. The
   * result lists what the evaluation did not go into (`untouched`), so
   * that whoever asked can evaluate what it chooses of it.
   */
  readonly speculative?: boolean;
  /**
   * Evaluate in the scope of a pause: the number of an open call, as
   * `Kernel.open` lists them, 0 the innermost. The names of the
   * expression are then read where the paused evaluation is within that
   * call, and a symbol spelled as one of the call's parameters is what
   * the parameter was given. Read only with `speculative`, and only at a
   * pause: anywhere else the call is refused. A value the paused run
   * has not evaluated, and that the expression needs, is evaluated for
   * the expression and not kept, so the run goes on in the steps it
   * would have taken. The reference kernel never pauses, and refuses it.
   * Since 2026-12-11 (docs/records/book-pass/told-to-an-observer.md,
   * sections 12.4 and 14).
   */
  readonly within?: number;
}

/**
 * One thing a speculative evaluation met and did not go into.
 *
 *   "function"  a function, called or not: a call evaluates its body with
 *               what the call hands it, and never with its parameters
 *               unknown. `called` says whether a call opened it.
 *               Evaluating a call of `value` with as many unfilled cells
 *               as `parameters` goes over its body for every argument.
 *   "binding"   a binding of a block that nothing read.
 *   "argument"  an argument that the function it was handed to did not need.
 *   "entry"     an entry of a structure that nothing read.
 *
 * For the last three, evaluating `value` evaluates the part, where it
 * was written. Each with its place where it has one.
 */
export type Untouched =
  | { readonly kind: "function"; readonly value: Value; readonly parameters: number; readonly called: boolean; readonly at?: Place }
  | { readonly kind: "binding" | "argument" | "entry"; readonly value: Value; readonly at?: Place };

/**
 * How strongly a claim holds, as the kernel recorded it. It says how the
 * claim itself was settled, and nothing lowers it but another claim:
 *   "decided"   a kernel evaluated the claim, on the values in hand, and
 *               it came out true;
 *   "sampled"   it was evaluated on some cases;
 *   "assumed"   someone stated it and no kernel evaluated it;
 *   "undecided" nothing decided it: it still waits, and its value is then of
 *               kind "expression"; or it was evaluated and what decides it
 *               answered that it cannot tell, and `reasonOf` says why;
 *   "refuted"   it was evaluated and is not true.
 * Only the kernel records an outcome. Code can ask for a weaker one, by
 * the kernel's primitives `assume` and `undecided`, and never for a
 * stronger: nothing but the kernel's own evaluation gives "decided".
 */
export type Outcome = "decided" | "refuted" | "undecided" | "sampled" | "assumed";

/**
 * One thing a result rests on: something its evaluation used that the
 * kernel did not itself evaluate. It is recorded beside the outcome and
 * never changes the outcome's word.
 */
export type Rest =
  /** The kernel variant that evaluated it. */
  | {
      readonly kind: "kernel";
      readonly variant: string;
      /**
       * Present where the kernel did not evaluate the claim in full: its
       * `sample` evaluated it on this many cases and found it true of
       * each. What rests on such a record holds for those cases, and is no
       * stronger than sampled.
       */
      readonly sampled?: number;
    }
  /** A pure primitive function, by content hash. */
  | { readonly kind: "primitive"; readonly hash: string; readonly name: string }
  /** An effectful primitive whose answer was an input: a part of a capability. */
  | { readonly kind: "capability"; readonly capability: string; readonly part: string }
  /** Whoever built the saved program a restored outcome came from. */
  | { readonly kind: "builder"; readonly builder: string }
  /**
   * An assumption: the module whose code wrote it, by identity, taken by
   * the kernel from the mark on that code. Empty where the code that
   * assumed belongs to no module. `at` is the assumption as written, the
   * application of the kernel's `assume`, so that everything resting on
   * one assumption can be listed and that assumption withdrawn. It is
   * a handle of this kernel and is no part of a stored outcome.
   */
  | { readonly kind: "assumption"; readonly by: string; readonly at?: Value }
  /**
   * A limit: an attempt inside the evaluation ran out of steps, and the
   * program went on from that answer. Where steps run out may differ
   * between kernels and with the order answers arrive, so a result that
   * rests on a limit holds for this evaluation only: it is never stored
   * or restored, and is not compared between kernels.
   */
  | { readonly kind: "limit" };

/** What one call of `evaluate` returns: how things stood when it returned. */
export interface Result {
  /**
   * The value, or the residual where information was missing. A residual
   * is a value of kind "expression". After cells are filled and the
   * kernel has advanced, `Kernel.current` gives the value as it now
   * stands.
   */
  readonly value: Value;
  /**
   * "complete": evaluation went as far as the information allows.
   * "limit": a limit was reached; what was unfinished is undecided.
   * "paused": the call's slice was spent, or the observer asked for a
   * pause. `value` stands for the value, as it does for an evaluation
   * that waits, and `advance` goes on.
   */
  readonly ended: "complete" | "limit" | "paused";
  /**
   * Where the observer asked for the pause: how many things it was told
   * after the one it answered `"pause"` to, before the kernel stopped.
   */
  readonly toldSince?: number;
  /** The number of steps spent. */
  readonly steps: number;
  /**
   * The depth of the evaluation: the most calls it kept waiting at once. The machine gives
   * it. The reference kernel does not: its calls wait on the host's stack. It is a measure
   * for comparing two ways of writing one thing, and no limit is set on it.
   */
  readonly depth?: number;
  /**
   * Present where the call specialized a function: what every `specialize` of the call took together
   * (docs/records/book-pass/conforming-type.md section 7). `calls` is the specializations asked for,
   * not counting one begun inside another; `steps` is what they spent, and is part of `steps` above;
   * `instances` is the specialized instances made, those of a function made in a body among them;
   * `parts` is the expressions left in the functions that were made, each counted once, before a function is
   * written out; `written` is the expressions of the functions as written out, where an instance put in place of
   * its call, or dropped, is not counted apart.
   */
  readonly specializing?: { readonly calls: number; readonly steps: number; readonly instances: number; readonly parts: number; readonly written: number };
  /** True when a refutation is recorded on `value`: the program is wrong. */
  readonly refuted: boolean;
  /** The claims this call evaluated: one record for each claim as written. */
  readonly claims: readonly ClaimRecord[];
  /**
   * Present, and true, where the call met a refutation and its steps ran
   * out while it looked for further ones. A refutation outranks a limit:
   * the refutation stands, and this says the list of them may be short.
   */
  readonly cutShort?: true;
  /**
   * From a speculative evaluation: the refutations found in parts that do not refute
   * the whole, each with the place of the part where it has one. A
   * refuted claim is not repeated here: it is among `claims`.
   */
  readonly refutations?: ReadonlyArray<{ readonly reason: string; readonly at?: Place }>;
  /** From a speculative evaluation only: what it met and did not go into, in the order met. */
  readonly untouched?: readonly Untouched[];
}

/**
 * What one call of `evaluate` or `advance` did with one claim.
 *
 * There is one record for a claim as written, however often the call
 * evaluated it: a claim in a function called a thousand times is one
 * record with a count of a thousand. The four counts are of this call.
 * `waiting` is a level, not a count of this call: how many evaluations
 * of the claim wait now. A claim a call did not evaluate has no record
 * in it, and its level is what its last record said.
 *
 * An evaluation that waited and is taken up again by a later call is
 * counted there under how it came out, and leaves the level.
 */
export interface ClaimRecord {
  /**
   * The claim as written: the application of the kernel's claim
   * primitive that the host constructed or a saved program built. It is
   * the same handle, so a host finds it by `===`, and it is what
   * `claimKey` takes.
   */
  readonly claim: Value;
  /** The identity of the module whose code wrote the claim, where a module did. */
  readonly module?: string;
  /** Where the claim was written, where the kernel was told. */
  readonly at?: Place;
  /** Evaluations that came out decided, a restored outcome among them. */
  readonly decided: number;
  /** Evaluations that came out sampled: true of each case tried, or resting on such a sample. */
  readonly sampled: number;
  /** Evaluations that came out resting on an assumption. */
  readonly assumed: number;
  /** Evaluations where what decides the claim answered that it cannot tell. */
  readonly undecided: number;
  /** Evaluations that were refuted: the claim was not true, or what it claimed was a refutation. */
  readonly refuted: number;
  /** How many evaluations of the claim wait now, on a cell or on anything else not yet known. */
  readonly waiting: number;
  /** The reasons given by this call's undecided and refuted evaluations, each once. */
  readonly reasons: readonly string[];
  /** What this call's decided, assumed and undecided evaluations rest on, each once. */
  readonly restsOn: readonly Rest[];
}

/** What one call of `advance` returns. */
export interface Advance {
  /**
   * "complete": everything that was ready has been evaluated again.
   * "limit": the kernel reached a limit of its own in the middle of the
   * call: its host's stack. The reference kernel evaluates on it, and
   * meets it where a function calls itself a thousand or so deep. The
   * machine evaluates off it; it meets it only where an expression is
   * nested some thousands deep in its own arguments, in the walks that
   * are not evaluation. An evaluation whose budget is spent does not end
   * the call: see `limited`.
   * "paused": the call's slice was spent, or the observer asked for a
   * pause; call `advance` again to go on.
   */
  readonly ended: "complete" | "limit" | "paused";
  /**
   * Where the observer asked for the pause: how many things it was told
   * after the one it answered `"pause"` to, before the kernel stopped.
   */
  readonly toldSince?: number;
  /** The number of steps spent. */
  readonly steps: number;
  /** The values on which a refutation was recorded during this call. */
  readonly refuted: readonly Value[];
  /** The claims this call evaluated: one record for each claim as written. */
  readonly claims: readonly ClaimRecord[];
  /**
   * Present, and true, where the call met a refutation and its steps ran
   * out while it looked for further ones. A refutation outranks a limit:
   * the refutation stands, and this says the list of them may be short.
   */
  readonly cutShort?: true;
  /**
   * Present where the budget of an evaluation was spent during this
   * call: what `evaluate` gave as the value of each such evaluation. Each
   * is over, at its limit. The call went on with the others.
   */
  readonly limited?: readonly Value[];
}

/**
 * Thrown when one of the kernel's own invariants is broken. A fault in
 * the kernel, never in the program: a wrong program is refuted, it does
 * not throw.
 */
export class KernelFault extends Error {
  constructor(readonly invariant: string) {
    super(`kernel fault: ${invariant}`);
  }
}

/**
 * Thrown to a host that reads the bytes of a value which the budget of
 * the evaluation that made it does not cover. A value made by joining is
 * kept as its parts until its bytes are read; laying them out is the
 * last of the work of calculating it, and is counted against the
 * evaluation that made it. Where what is left of that budget is too
 * little, the bytes are not laid out, this is thrown, and the evaluation
 * is over, at its limit. It is a failure, not a fault of the kernel and
 * not a misuse: a host that means to avoid it reads `bitLength` first,
 * which lays nothing out. Inside an evaluation the same shortfall ends
 * the evaluation at its limit, as any spent budget does.
 */
export class LimitFailure extends Error {
  constructor(readonly bits: number, readonly left: number) {
    super(`a value of ${bits} bit(s) is not laid out: ${left} step(s) are left of the budget of the evaluation that made it`);
  }
}

/**
 * Thrown when the host misuses the interface: a value of another
 * kernel, a call on the wrong kind, a symbol bound twice in one scope,
 * a cell filled twice.
 */
export class InterfaceError extends Error {}

/**
 * What a primitive function's host code throws when it is applied outside
 * its domain: division by zero, a text that is not a number. The kernel
 * turns it into a refutation with this reason. Any other error a primitive
 * throws is a fault of the primitive and is not caught.
 */
export class Refusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * What one parameter of a module is declared to be. It is part of the
 * module's content: the same code declared otherwise is another module.
 * For an import, `identity` is the identity of the module imported, so a
 * module's identity covers, through its imports, everything it depends on.
 */
export interface Declaration {
  readonly role: "capability" | "input" | "module";
  /** The capability's name, the input's name, or the name the module is imported under. */
  readonly name: string;
  /** For a module: the identity of the module imported, as `sha256:<hex>`. */
  readonly identity?: string;
}

/** One point in a text. */
export interface Location {
  /** How many characters come before it in the text, from 0. */
  readonly index: number;
  /** Its line, from 1. */
  readonly line: number;
  /** Its column in that line, from 1. */
  readonly column: number;
}

/**
 * Where a part was written: the text, and where the part starts and ends
 * in it. The source is what whoever read the text calls it, a file's path
 * or a module's name; the kernel gives it no meaning. A place is no part
 * of a module's identity or of a claim's key: the same text laid out
 * otherwise is the same module.
 */
export interface Place {
  readonly source: string;
  readonly start: Location;
  /** The point after the part's last character. */
  readonly end: Location;
}

/**
 * One thing the kernel did, as it tells a host that listens
 * (`Kernel.observe`). Each names the part of the program it is about, and
 * the part's place where it has one. `ahead` is true where the part was
 * evaluated ahead of what is done: while a function is specialized, for
 * what a `then` or a waiting claim holds back, and after a refutation.
 * Nothing is performed there.
 * `steps` is the steps the evaluation had spent when the thing was told.
 *   "branch"  a conditional's condition was evaluated. `taken` says which
 *             branch was then evaluated: "then", "else", "both" where the
 *             condition is unknown and a function is being specialized,
 *             or "neither" where it is unknown and nothing is.
 *   "call"    a composed function's body was opened. `function` is the
 *             function. `arguments` is what the body receives, in the
 *             order of the parameters, each as it stands: one not
 *             evaluated yet is an expression, and reading it does not
 *             evaluate it.
 *   "result"  the body of a composed function gave its value. `part` is
 *             the call, as in its "call". The value is as it stands: a
 *             structure in it may hold entries not evaluated yet. To
 *             tell it the kernel keeps each call open while a host
 *             listens, so a function that calls itself as the value of
 *             its body takes memory by its turns then, and the ends are
 *             told innermost first. A call that is refuted on the way,
 *             or that the evaluation's limit cuts off, has none.
 *   "bound"   a name bound in a block was evaluated. `part` is what the
 *             name is bound to, `name` the name. A name read again,
 *             its value remembered, is not told again. A parameter is
 *             not told: its value is an argument of the "call".
 *   "claim"   an evaluation of a claim came out. `part` is the claim as
 *             written. "waiting" says it is not decided yet.
 *   "effect"  a part of a capability was performed.
 *   "refutation" a check found a part refuted that the program as a
 *             whole is not refuted by: a branch under an unknown
 *             condition, a function nothing called, a value nothing
 *             read. It is one entry of the result's `refutations`, told
 *             when it is found.
 *   "specializing" one thing the specializer did (`Specializing`). Added
 *             on 2026-12-09; it changes no call and no other kind. The
 *             machine tells it; the reference kernel tells none.
 * `steps` on every kind, `arguments`, "result" and "bound" were added on
 * 2026-12-10 (docs/records/book-pass/told-to-an-observer.md). A run takes
 * the same steps with a host listening as without.
 */
export type Observed =
  | { readonly kind: "branch"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly taken: "then" | "else" | "both" | "neither" }
  | { readonly kind: "call"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly function: Value; readonly arguments: readonly Value[] }
  | { readonly kind: "result"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly function: Value; readonly value: Value }
  | { readonly kind: "bound"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly name: string; readonly value: Value }
  | { readonly kind: "claim"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly outcome: Outcome | "waiting" }
  | { readonly kind: "effect"; readonly part: Value; readonly at?: Place; readonly ahead: false; readonly steps: number; readonly capability: string; readonly operation: string }
  | { readonly kind: "refutation"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly reason: string }
  | { readonly kind: "specializing"; readonly part: Value; readonly at?: Place; readonly ahead: boolean; readonly steps: number; readonly did: Specializing };

/**
 * A fact as a host is told it: what it is about, as that was left, the values known of it, and the field where
 * it is a fact of a field. `values` is a set: what it is about has one of them, and which is not known where
 * there are two or more (docs/records/book-pass/conforming-type.md, section 20). `value` is one of `values`,
 * and is kept only until every reader reads `values`.
 */
export interface FactTold {
  readonly about: Value;
  readonly value: Value;
  readonly values: readonly Value[];
  readonly field?: string;
}

/**
 * What is known of one argument of a call met while a function is
 * specialized: all of it, none, or a part (a structure made anew with
 * entries not known). `unknowns` counts what the call hands over in its
 * place, and `fields` names the fields those carry that are known.
 */
export interface ArgumentTold {
  readonly known: "all" | "none" | "part";
  readonly unknowns: number;
  readonly fields: readonly string[];
}

/**
 * One thing the specializer did. An instance is told by its number, from
 * 1, among the instances of the specialization it was made in; `begun`
 * and `ended` enclose a specialization, and one may be told inside
 * another: a function written in a body, specialized where it was made.
 *   "begun"    a specialization began: of `function`, with `allowed` steps.
 *   "ended"    it ended. "made": a function was made, and `made` is that
 *              function (added 2026-12-11). "limit": the steps
 *              did not cover it. "as written": a function written in a
 *              body did not fit its steps or was refuted, and stays as
 *              written. "refuted": the body is refuted whatever it is given.
 *   "met"      a call of a function being opened, or of an instance
 *              written out, was met under `conditions` conditions not
 *              decided. `arguments` says what is known of each.
 *   "left"     the call met stays a call, and why.
 *   "sent"     the call met goes to `instance`. `how` says whether the
 *              instance was made for this call, was made before, or is
 *              the one whose body is open now. `applies` are the facts
 *              the instance was made knowing.
 *              `answered` is true where the instance's body left a
 *              known value, and the call is that value.
 *   "instance" the body of a new instance is evaluated from here to its
 *              "done". `knows` are the facts it is made knowing; `beside`
 *              is the instance that knows nothing, where this one was
 *              made for a knowledge.
 *   "done"     the body of `instance` is evaluated. `gives` is what the
 *              answer of any call of it carries, each a fact of a field.
 *              `left` is the body as it was left: an expression over the
 *              instance's unknowns, in which a call of an instance is a
 *              call of that instance's name. It is not yet written as a
 *              function's body: a value used twice is one value in it.
 *              Where the instance is a loop split from the paths that end
 *              it, `left` is the loop. "again" carries what the first
 *              evaluation left. Added 2026-12-11.
 *   "learnt"   a branch under a condition not decided, or a claim, put
 *              `facts` facts in force: `condition` came out `held`.
 *   "lapsed"   the facts the "learnt" of this `condition` and `held` put
 *              in force are in force no longer: the branch, or what
 *              followed the claim, is evaluated. Each "learnt" has one,
 *              and the two nest as brackets do, unless the specialization
 *              ends at its limit in between. Inside an instance's body,
 *              from its "instance" to its "done", the facts in force are
 *              those the instance `knows` and those learnt in that body:
 *              what was in force around the call is not.
 *   "used"     what `part` would have left was answered, by the rule
 *              named, from the fact told.
 *   "field"    a field of a value not known was read. `answered` says
 *              whether anything said what it holds, and `rule` which
 *              rule did. The rules are listed in the machine (`RULES`).
 */
export type Specializing =
  | { readonly what: "begun"; readonly function: Value; readonly allowed: number }
  | { readonly what: "ended"; readonly function: Value; readonly outcome: "made" | "limit" | "as written" | "refuted"; readonly spent: number; readonly instances: number; readonly made?: Value }
  | { readonly what: "met"; readonly function: Value; readonly conditions: number; readonly arguments: readonly ArgumentTold[] }
  | { readonly what: "left"; readonly function: Value; readonly why: "written in the body" | "nothing known" | "knows nothing more" }
  | { readonly what: "sent"; readonly function: Value; readonly instance: number; readonly how: "made" | "made before" | "open"; readonly applies: readonly FactTold[]; readonly answered: boolean }
  | { readonly what: "instance"; readonly function: Value; readonly instance: number; readonly knows: readonly FactTold[]; readonly beside?: number }
  | { readonly what: "done"; readonly function: Value; readonly instance: number; readonly gives: readonly FactTold[]; readonly left: Value }
  /** The body of an instance is evaluated once more: it asked what a call of itself carries, and that is now found. */
  | { readonly what: "again"; readonly function: Value; readonly instance: number; readonly gives: readonly FactTold[]; readonly left: Value }
  | { readonly what: "learnt"; readonly condition: Value; readonly held: boolean; readonly facts: number }
  | { readonly what: "lapsed"; readonly condition: Value; readonly held: boolean; readonly facts: number }
  | { readonly what: "used"; readonly rule: string; readonly fact: FactTold }
  | { readonly what: "field"; readonly field: string; readonly answered: boolean; readonly rule?: string; readonly among?: number };

/** What `Kernel.keyOf` reads of a key. */
export interface KeyDescription {
  /** The identity of the module the key was made with. */
  readonly module: string;
  /** Which of that module's keys it is, from 0. */
  readonly slot: number;
}

/**
 * The kernel, as host code sees it.
 *
 * Whoever holds this object is trusted as the launcher is. It restores
 * an outcome under any builder's name, takes the inspection right and
 * reads any function's body. So it is not handed to host code a
 * launcher does not trust, such as a plug-in of an application that
 * embeds a kernel. Allegro code never holds it: what Allegro code may
 * do of this, it does through a capability the launcher makes, as
 * narrow as the launcher chooses (restore under one builder's name,
 * for one).
 */
/** One call that is open: made, and its body not yet at its value. */
export interface OpenCall {
  /** The function called. */
  readonly function: Value;
  /** The call as written. */
  readonly call: Value;
  /** Where the call was written, where whoever made it said. */
  readonly at?: Place;
  /** What the function's parameters were given, each as it stands. */
  readonly given: readonly Value[];
  /**
   * The names the call can read, nearest first: its parameters, then the
   * names of the blocks open in its body where the evaluation now is.
   * Each value is given as it stands: one not yet evaluated is the
   * expression written. A name hidden by a nearer one is left out.
   */
  readonly names: readonly { readonly name: string; readonly value: Value }[];
}
/** What `Kernel.open` gives. */
export interface Open {
  readonly calls: readonly OpenCall[];
  /** At a pause: the part whose evaluation was begun last. */
  readonly part?: Value;
  /** Where that part was written. */
  readonly at?: Place;
}
export interface Kernel {
  readonly interfaceVersion: typeof INTERFACE_VERSION;
  /** The hash that identifies this kernel variant. */
  readonly variant: string;

  // ---- Constructing values -------------------------------------------

  /**
   * A sequence of bits. `bitLength` defaults to eight times the byte count.
   * Where it is not a multiple of eight, the bits are the last `bitLength`
   * bits of the bytes, and the bits before them are ignored: the truth
   * value true is the byte 1 with `bitLength` 1.
   */
  bits(bytes: Uint8Array, bitLength?: number): Value;
  /**
   * The symbol with this spelling. The same spelling gives the same
   * symbol; a fully-qualified name is a spelling, and the kernel reads
   * nothing into it. In an expression the symbol is a name and is looked
   * up. As the key of a structure's entry it names the entry and is not
   * evaluated. For a symbol as data, see `symbolData`.
   */
  symbol(fqn: string): Value;
  /** A new positional parameter. Its name is for reports; a function owns it by listing it. */
  param(name: string): Value;
  /**
   * A structure. Complete in shape; an entry's value may be a cell. An
   * entry's key is null, a symbol made with `symbol`, or a key.
   */
  structure(entries: readonly Entry[], at?: Place): Value;
  /** An unevaluated application of a function value to arguments. */
  expression(fn: Value, args: readonly Value[], at?: Place): Value;
  /** A composed function: parameters and a body. */
  composedFunction(params: readonly Value[], body: Value, at?: Place): Value;
  /**
   * A primitive function. An effectful one is authority: whoever is
   * handed the value can use it. A pure one is available to all code: a
   * description that names its hash is built into it. Its hash and its
   * purity are the caller's statement; the kernel verifies neither.
   */
  primitiveFunction(declaration: PrimitiveDeclaration): Value;
  /**
   * One of the kernel's own primitives, by name. The names are Part II's
   * and are listed by `kernelPrimitiveNames`; an unknown name is an
   * InterfaceError.
   */
  kernelPrimitive(name: string): Value;
  kernelPrimitiveNames(): readonly string[];

  // ---- Cells ----------------------------------------------------------

  /** A new, unfilled cell. */
  cell(): Cell;
  /**
   * Fills a cell with plain data: bits, symbols and structures of them,
   * carrying no metadata. Once only.
   *
   * It then takes up what waited on the cell, as `advance` does and with
   * the same slice, and returns what `advance` returns: a refutation the
   * answer leads to, and its claim records, come back from the call that
   * brought the answer.
   *
   * With `hold: true` it records the value and evaluates nothing: what
   * waited on the cell is taken up by the next `advance`, or by the next
   * `fill` that does not hold, after what waited on cells filled before
   * this one. That is for filling several cells before any is acted on.
   * It never changes what happens, only how much is done in one call.
   * What it returns then says that nothing was done.
   *
   * Either way the order of the calls to `fill` is the order in which
   * answers are acted on.
   *
   * Only the launcher fills. A capability's host code does not hold the
   * kernel: it returns a cell and hands the launcher the promise of its
   * answer, and the launcher fills the cell when the answer comes. So
   * every refutation and every claim record that an answer leads to
   * reaches the launcher, in one place.
   */
  fill(cell: Cell, value: Value, how?: Slice & { readonly hold?: boolean }): Advance;
  /** True when the cell has been filled. */
  filled(cell: Cell): boolean;
  /**
   * The unfilled cells that something in this kernel still waits on.
   * Empty when nothing is outstanding. The kernel knows every waiter,
   * whoever built it; the host need not.
   */
  waiting(): readonly Cell[];

  /**
   * The unfilled cells that are kept: no task waits for them now, and a
   * value with a name, or an entry of a structure, still holds their
   * answer and may be read. That happens where such a value lost in
   * `first`. A launcher does not abort the operation behind a kept cell
   * while its run goes on, and does not wait for one: a run is over when
   * nothing is waited for. A cell leaves this list when its answer comes,
   * when something comes to wait for it, or when nothing can reach the
   * value any more; when that last happens is the host's to say, and
   * nothing a program does depends on it. The reference kernel keeps
   * nothing of an argument that lost, and gives none.
   */
  kept(): readonly Cell[];

  // ---- Evaluating -----------------------------------------------------

  /**
   * Evaluates an expression, as far as the information allows and within
   * the limits. A budget given here is the evaluation's: what `advance`
   * and `fill` later do for this evaluation counts against what is left of
   * it.
   */
  evaluate(expression: Value, limits?: Limits): Result;
  /**
   * Takes up every evaluation in this kernel that waited on a cell filled
   * since the last call, within the limits. The kernel knows which
   * evaluations wait on which cells; the host says when the work happens
   * and how much of it. An evaluation that waits on none of the cells
   * filled is left alone. With nothing ready it does nothing.
   *
   * Evaluations are taken up in the order their cells were filled, each
   * once. Several cells may be filled before one call: the effects are
   * then the same, in the same order, as with a call after each fill. An
   * evaluation is the one a call of `evaluate` left waiting, or work
   * that an `also` left going after its value was given.
   *
   * Where a slice pauses the call, the next call goes on with what was
   * paused, and then with the rest.
   *
   * Once an evaluation comes out refuted, the call performs no further
   * effect: the evaluations still to be taken up stay for a later call. A
   * launcher that ends its phase at a refutation does not call again; one
   * that goes on calls again, and what was held is done. The reference
   * kernel also evaluates what is held ahead, and reports a refutation
   * it finds there in the same call.
   *
   * The reference kernel takes up a whole evaluation, walked again from
   * its top, so it counts again steps already counted. The variant that
   * keeps its own stack takes a computation up at the point where it
   * stopped.
   */
  advance(limits?: Slice): Advance;
  /**
   * The value as it now stands: where a residual has since been
   * evaluated further, the result of that; otherwise the value itself.
   */
  current(value: Value): Value;

  // ---- Reading --------------------------------------------------------

  kind(value: Value): Kind;
  /**
   * The bits of a bits value. `bitLength` is known at once. Reading
   * `bytes` lays out a value made by joining, which is counted against
   * the evaluation that made it, and throws `LimitFailure` where that
   * evaluation's budget does not cover it.
   */
  bitsOf(value: Value): { readonly bytes: Uint8Array; readonly bitLength: number };
  symbolName(value: Value): string;
  paramName(value: Value): string;
  entriesOf(value: Value): readonly Entry[];
  expressionOf(value: Value): { readonly fn: Value; readonly args: readonly Value[] };
  composedFunctionOf(value: Value): { readonly params: readonly Value[]; readonly body: Value };
  /** The declaration a primitive function was made from, without its `run`. */
  primitiveFunctionOf(value: Value): Omit<PrimitiveDeclaration, "run">;
  /**
   * The metadata fields a value carries, by the symbol each was registered under: an
   * extension's, in the order they were written, and then the kernel's own, `kernel.outcome`
   * and `kernel.key`. Read-only.
   */
  fieldsOf(value: Value): readonly Value[];
  /** One field's value, or undefined where the value does not carry it. Read-only: no call writes a field. */
  field(value: Value, field: Value): Value | undefined;
  /** The kernel's record of a claim's outcome on this value, where there is one. */
  outcomeOf(value: Value): Outcome | undefined;
  /**
   * Has the kernel tell a host what it does: one call of `observer` for
   * each thing, as it happens. One observer at a time; `undefined` stops
   * it. It is for diagnostics that leave the program as it is: which
   * branches a run took, a trace, what a check reached. The observer is
   * host code and is trusted as the holder of this object is. It may
   * read values with the calls of this interface that only read. It may
   * not evaluate, advance or fill from inside the call. Allegro code
   * never sees this.
   *
   * Since 2026-12-11 the observer may answer `"pause"`
   * (docs/records/book-pass/told-to-an-observer.md, sections 12 and 13).
   * The machine then stops at the first point it can, as a spent slice
   * does: the call returns "paused" with `toldSince`, and `advance` goes
   * on. It does not stop inside a specialization, nor in any evaluation
   * ahead of what is done or made from inside another: the pause takes
   * effect when that is over, and is dropped where the call ends first.
   * While an evaluation is paused, another `evaluate` is an evaluation of
   * its own: it runs to its end and leaves the paused one as it was, open
   * and advanced by `advance` as before (a host reads a text at a pause
   * so, 2026-12-17). A second evaluation that pauses is not provided for.
   * The reference kernel ignores the answer, as it ignores a slice.
   */
  observe(observer: ((seen: Observed) => void | "pause") | undefined): void;
  /**
   * The calls open now, innermost first. It only reads, and answers at a
   * pause and from inside a call of the observer; anywhere else it gives
   * no calls. A call is listed where a host listened when it was made:
   * the machine keeps a call open only then. At a pause, the calls are
   * those of the evaluation that was paused, and `part` is the part
   * whose evaluation was begun last. With `all`, the names of the scopes
   * around each call are given too. The reference kernel gives no calls.
   */
  open(how?: { readonly all?: boolean }): Open;
  /**
   * Where a part was written, where whoever made it said: an application,
   * a function or a structure written in a text. A copy keeps it, and so
   * does what an evaluation leaves of the part.
   */
  placeOf(value: Value): Place | undefined;
  /** The expression this value came from, where the kernel kept one. */
  originOf(value: Value): Value | undefined;
  /**
   * A symbol as data. Evaluating it gives the symbol itself, where the
   * value `symbol` makes is a name and is looked up. It is what a
   * notation's symbol literal stands for.
   */
  symbolData(fqn: string): Value;

  // ---- Modules and keys -----------------------------------------------

  /**
   * Makes a module from a composed function. The function's first `keys`
   * parameters are its key slots; the rest are what the module declares:
   * capabilities, inputs, other modules.
   *
   * The kernel derives the module's identity from the function's content
   * and makes one key for each slot from that identity. A key is a
   * structure that the kernel marks: its entries say which module and
   * which slot, and anyone can build a structure with the same entries,
   * but only the kernel can mark one, and the mark is never carried onto
   * another value. So a key is told from a lookalike by `isKey`, never
   * by its content. It returns the
   * module function: a composed function of the remaining parameters,
   * with the keys in place. The same content gives the same identity and
   * the same keys in every kernel; no other content gives them.
   *
   * The function must be closed: an InterfaceError where it holds a
   * cell, a parameter of no function in it, an effectful primitive, or
   * anything else that has no content to hash.
   *
   * `declares` says what each parameter after the key slots is, in
   * order, and is part of the content. Calling the module function
   * instantiates it, and is done with one argument for each capability
   * and input, in their order. Nobody passes an import: the kernel
   * supplies the module made under the identity declared, and a module
   * that imports one not made in this kernel is refuted when called.
   * Inside its body an import is the imported module's function, which
   * the body calls to instantiate it. Two calls of a module function
   * with the same arguments give one instance: its statements happen
   * once.
   */
  module(fn: Value, keys: number, declares?: readonly Declaration[]): Value;
  /** The identity of the module a module function was made as, or undefined for any other value. */
  moduleOf(value: Value): string | undefined;
  /**
   * The inspection right: the authority to describe any function,
   * whichever module made it. A key that no module's content gives. The
   * host hands it to the code a configuration trusts to inspect, such as
   * an analysis or an optimiser; code that is not handed it can describe
   * only the functions of a module whose key it holds.
   */
  inspectionRight(): Value;
  /**
   * Withdraws an assumption: from then on it is not taken on trust. The
   * kernel evaluates what was assumed as a claim, which comes out
   * decided, refuted or undecided like any other and is listed among a
   * result's claims. `what` is one assumption as written (the `at` of
   * what a result rests on), or the identity of a module, for every
   * assumption its code makes. A launcher calls this for what its
   * configuration does not accept. It does not reach back: a result
   * already given keeps the word it was given with.
   */
  withdraw(what: Value | string): void;
  /** True for a key: a structure carrying the kernel's mark. False for a structure with the same entries and no mark. */
  isKey(value: Value): boolean;
  /** Reads a key. An InterfaceError for a value that is not one. */
  keyOf(value: Value): KeyDescription;

  // ---- What a result rests on -------------------------------------------

  /**
   * What the kernel's record of a claim's outcome on this value rests
   * on. Empty where the value carries no outcome.
   */
  restsOn(value: Value): readonly Rest[];
  /** Why a refutation was recorded on this value, in a sentence, or undefined where none was. */
  reasonOf(value: Value): string | undefined;

  // ---- Restore ------------------------------------------------------------

  /**
   * The key of a claim's outcome: a hash the kernel computes from the
   * claim's content, the content of the function it sits in, and what
   * the outcome rests on. `within` is that function, as built and before
   * `module` is applied to it; `claim` is an application of the kernel's
   * claim primitive somewhere inside it. A builder stores the key beside
   * the outcome. The same claim in the same function, resting on the
   * same things, has the same key in every kernel; any change to one of
   * the three changes it. An InterfaceError where `claim` is not inside
   * `within`.
   */
  claimKey(claim: Value, within: Value, restsOn: readonly Rest[], declares?: readonly Declaration[]): string;
  /**
   * Records that a claim was decided by the kernel of whoever built the
   * saved program it came from. The kernel computes the claim's key
   * itself, as `claimKey` does, and refuses with an InterfaceError
   * unless it equals `key`: a stored outcome cannot be attached to
   * another claim, to the claim in another function, or to other
   * grounds. When evaluation reaches the claim it is not evaluated
   * again: its outcome is "decided", resting on the builder named here
   * and on what `restsOn` lists.
   *
   * The only call that records an outcome the kernel did not itself
   * reach, and it cannot record one without a builder's name. An
   * InterfaceError also where `claim` is not such an application, or
   * where `restsOn` names a capability: an outcome that rests on a
   * capability's answer is never stored.
   */
  restore(claim: Value, within: Value, builder: string, restsOn: readonly Rest[], key: string, declares?: readonly Declaration[]): void;

  // ---- Cells --------------------------------------------------------------

  /** True for a cell, filled or not. */
  isCell(value: Value): boolean;
}

/** How a host obtains a kernel. Creating one performs nothing else. */
export type CreateKernel = () => Kernel;


