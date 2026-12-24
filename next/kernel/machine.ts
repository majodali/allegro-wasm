// The machine: the kernel variant that evaluates with a stack of its own
// (docs/plans/book-pass.md section 9).
//
// It implements the same interface as the reference kernel
// (next/kernel/kernel.ts) and follows the same rules, case for case. "One
// reference kernel is the root of trust": this variant is right where it
// answers as the reference does. The tests of the kernel run against both.
//
// What differs is how one evaluation asks for another. The reference
// calls itself, on the host's stack, so a deep recursion ends at the
// host's limit. Here evaluating gives a value at once or a call, and `run`
// keeps the calls that wait in a list of frames:
//   - a frame is a generator: what is to be done with a value once it is
//     known;
//   - a frame that ends by handing on another call is replaced by it, so a
//     call that is the value of its function's body takes no room, and a
//     loop written as a recursion runs in constant space;
//   - the body of a composed function is always evaluated from `run`, so
//     no chain of calls grows the host's stack.
//
// Values, what is known, marks, claims, descriptions and the part of the
// interface that evaluates nothing are shared with the reference
// (next/kernel/values.ts, next/kernel/core.ts).
//
// There are two ways not to know a value, and they are treated apart.
//   - A parameter left unknown: no answer will come during this
//     evaluation. What could be evaluated is, and the rest is left as an
//     expression, as in the reference.
//   - A cell not yet filled, the answer of an operation that takes time:
//     an answer will come. The computation stops where it stands. Its
//     frames, down to the nearest frame that does not need the value yet,
//     become a task, registered on the cell. When the cell is filled,
//     `advance` takes the task up at the point where it stopped. Nothing
//     is evaluated or counted twice.
// Ahead of what is done (what a `then` or a claim holds back, and what
// follows a refutation) nothing waits: there a cell is one more unknown,
// and the evaluation is the reference's.
//
// A count of steps limits two things. A budget is an evaluation's: every
// task of the evaluation counts against it, in whichever call it runs,
// and when it is spent the evaluation is over and its tasks are dropped.
// A slice is a call's: when it is spent the stack is kept as it stands,
// the call returns "paused", and the next call goes on with that task
// first.
//
// `first(a, b)` starts both and gives the value of whichever is known
// first. The work of the one that lost is dropped: its task is an
// orphan, and nothing is done for it unless something reads a value it
// was working out. A cell that such a value with a name waits for is
// kept, and reported apart from the cells waited for.
//
// Values are shared, since none ever changes. A structure made by putting
// an entry at the end of another holds the same list of entries. A part
// of a bits value is a view of it. Two bits values joined are kept as the
// two, and laid out once when something reads the bytes.
//
// `specialize` evaluates a function's body with its parameters unknown,
// ahead of what is done and with both branches of an unknown conditional,
// and gives a function whose body is what is left. `sample` evaluates a
// claim on the cases it is given, and records it as sampled.

import type { Advance, ArgumentTold, Cell, CreateKernel, FactTold, Kernel, Limits, Open, OpenCall, Place, PrimitiveContext, Rest, Result, Specializing, Untouched, Value } from "./interface.js";
import { INTERFACE_VERSION, InterfaceError, KernelFault, LimitFailure, Refusal } from "./interface.js";
import { createCore } from "./core.js";
import { walked, type Walk } from "./walk.js";
import { Bits, CellV, Decided, Expr, Fn, INSPECT, KernelPrim, Key, Lazy, LimitReached, NameRef, Param, Prim, Quoted, Refuted, ScopeV, Struct, Sym, Writer } from "./values.js";
import type { Account, Mark, V } from "./values.js";

/** Inside a walk: walks a part and gives back its answer, typed. */
function* answer<T>(part: Walk<T>): Walk<T> {
  return (yield part) as T;
}

/** What evaluating gives: a value, or a call still to be run. */
type Step = V | Call;
/** A frame: it asks for calls to be run, is handed their values, and ends in a value or in a call that takes its place. */
type Gen = Generator<Call, Step, V>;
/** The marks a value takes from what was evaluated to give it. */
interface Marks {
  readonly owner: Mark | undefined;
  readonly site: Expr | undefined;
  readonly group: MGroup | undefined;
  readonly at: Place | undefined;
}
/** A call still to be run: a frame, or a function `run` calls in its place. */
/** Something a computation waits for: a late answer, a value another task is working out, or the work a sequence's first part started. */
type Waitable = CellV | Lazy | MGroup;
/** The work a sequence's first part started and that still goes on. */
interface MGroup {
  readonly pending: Set<Task>;
  refuted: Refuted | undefined;
}
/** What a frame tells `run` about itself. */
interface Ctl {
  /** True while the frame does not need the value it asked for: a wait above it becomes a task, and the frame goes on. */
  boundary?: boolean;
  /** The scope of a boundary frame. */
  scope?: ScopeV;
  /** The value evaluated when needed that this frame is working out. */
  lazy?: Lazy;
  /** True where the frame's value is the value it asked for, unchanged. */
  pass?: boolean;
  /** Called when the frame is first made to wait. A value it gives is the frame's answer at once, and nothing waits. */
  onSuspend?: () => V | undefined;
  /** Values being worked out whose refutation refutes this frame. */
  watch?: Lazy[];
  /** Values tasks are working out for this frame: orphans if the frame goes without reading them. */
  holds?: Lazy[];
  /** Values being worked out, any of which settles what the frame waits for. */
  either?: Lazy[];
  /** The claims found waiting while the frame looked ahead, and how many evaluations of each. */
  heldWaits?: Map<Expr, number>;
  /** Cells the frame will come to wait for, beyond the one it waits for now. */
  cells?: CellV[];
  /** The call this frame keeps open while a host listens. */
  open?: OpenRecord;
}
/** A call kept open: the function, the call as written, what it was given, the scope of its body where it has one, and the scope the call was met in. */
interface OpenRecord {
  readonly fn: Fn;
  readonly call: Expr;
  readonly given: readonly V[];
  readonly inner: ScopeV | undefined;
  readonly site: ScopeV;
}
class Call {
  marks: Marks | undefined = undefined;
  /** What the evaluation rests on is collected here while the frame lives. */
  collector: Map<string, Rest> | undefined = undefined;
  /** The sequence whose first part the frame evaluates. */
  group: MGroup | undefined = undefined;
  /** A budget of steps for the frame. */
  cap: number | undefined = undefined;
  ctl: Ctl | undefined = undefined;
  /** Set on a call that only says what the frame waits for. */
  wait: Waitable | undefined = undefined;
  constructor(readonly gen: Gen | undefined, readonly thunk: (() => Step) | undefined) {}
}
/** One frame of a stack. */
interface Frame {
  readonly gen: Gen;
  marks: Marks | undefined;
  readonly collector: Map<string, Rest> | undefined;
  readonly group: MGroup | undefined;
  readonly capped: boolean;
  /** The budget in force while the frame runs, and the one before it. */
  cap: number;
  saved: number;
  /** The steps left to the frame while its task waits. */
  remaining: number;
  readonly ctl: Ctl | undefined;
}
/** A suspended stack: the frames of a computation that waits or is paused, and what it waits for. */
class Task {
  /** Where a slice paused it: what was about to be run, and the marks its value will take. */
  paused: { item: Step; marks: Marks | undefined; part: V | undefined; scope: ScopeV | undefined } | undefined = undefined;
  frames: Frame[] = [];
  on: Waitable | undefined = undefined;
  /** The task whose value this one is handed when it goes on. */
  deliver: Task | undefined = undefined;
  /** A watched value came out refuted: the frame that watched it, and the refutation. */
  woken: { frame: number; value: V } | undefined = undefined;
  /** True for the top of an evaluation and for work a block left going: its refutation is reported. */
  root = false;
  done = false;
  result: V | undefined = undefined;
  queued = false;
  /** True where nothing will read its value: the frame that was to read it is gone. */
  orphan = false;
  /** True where what woke it is a refutation, which it only has to hand on. */
  carries = false;
  /** Raised each time it is taken up: what it registered for before no longer counts. */
  epoch = 0;
  /** What its own work rests on. */
  readonly base = new Map<string, Rest>();
  /** The sequences around it when it was split off, outermost first. */
  inherited: MGroup[] = [];
  /** The sequences that wait for it to be over. */
  memberOf: MGroup[] = [];
  /** `slot` is where its value goes. `fills` is true where the task itself must write it there. */
  constructor(public slot: Lazy | undefined, readonly fills: boolean, readonly account: Account) {}
}
/** Thrown into a frame to hand it an answer in place of the value it asked for. */
class Signal {
  constructor(readonly value: V) {}
}
interface Registration {
  readonly task: Task;
  readonly epoch: number;
  readonly frame: number;
}
/** A stack being run. */
interface Stack {
  readonly frames: Frame[];
  task: Task | undefined;
  readonly nested: boolean;
}
const SUSPENDED = Symbol("suspended");
/** The marks of an inner evaluation come first; an outer one fills what is still missing. */
const merge = (inner: Marks | undefined, outer: Marks | undefined): Marks | undefined =>
  inner === undefined ? outer : outer === undefined ? inner : { owner: inner.owner ?? outer.owner, site: inner.site ?? outer.site, group: inner.group ?? outer.group, at: inner.at ?? outer.at };

/** Creates a machine. It does nothing until it is called. */
export const createMachine: CreateKernel = () => machineWith(undefined);

/**
 * What may answer a call of a composed function in place of the machine (compile/enter.ts). It gives the answer;
 * or an argument it needs that is not worked out, and it is asked again when that is; or nothing, and the machine
 * evaluates the call. `written` is the function as written, `turn` how often it has been asked for this call.
 */
export type Enter = (fn: Fn, written: Fn, given: readonly V[], turn: number) => V | Needed | undefined;
/** What the machine lends it. `structure` makes a structure the machine takes as one it evaluated. */
export interface Lent {
  structure(entries: Struct["entries"]): Struct;
  /** The function as written that one was made from. */
  writtenOf(fn: Fn): Fn;
  /** Counts the claims a call it answered decided, each as it was evaluated and how often, with what they and the answer may rest on, and the steps it took. */
  answered(claims: readonly (readonly [Expr, number])[], rests: readonly Rest[], steps: number): void;
  /** How many steps a call may take now: none where those that came to nothing were as many as the budget. */
  steps(): number;
  /** Tells of steps that came to no answer. They are not the evaluation's, which takes others for the same. */
  wasted(steps: number): void;
  /** Ends the evaluation at its limit: the steps a call was given ran out. */
  spent(): never;
}
export type Entering = (k: Kernel, lent: Lent) => Enter;
export class Needed {
  /** `givenUp` is called where the machine does not work it out, and evaluates the call. */
  constructor(readonly value: Lazy, readonly givenUp: () => void) {}
}
/** Thrown where an argument worked out for an `Enter` came to an effect: only the machine's own order may perform it. */
class NotAhead {}

export const machineWith = (entering: Entering | undefined): Kernel => {
  const core = createCore();
  const {
    symbols, kernelPrims, settled, built, moduleIds, moduleDeclares, modulesById, pureByHash, keys,
    restKey, TRUE, FALSE, out, isV, into, through, seen, bindingOf, known, hidden, knownInFull,
    asData, blockNames, freeNames, utf8, intern, kindOf, wrong, bitsOf, symbolName, entriesOf, hex,
    contentOf, enclosing, markAll, identityOf, declarationsFor, closedFor, claimKey, text, number,
    numberOf, bitList, partOf, sameBits, whole, packed, count64, countOf, textOf, data, failure, list, build, closed,
    restored, thenGroups, localKey, keep, writtenOf, tallies, waitingAt, waitingClaims, counted, tallyOf,
    tallied, decidedElsewhere, claimRecords, supply, tie, close, capturedIn, substitute, heldByClaim, oneStep, sameInformation,
    fieldsExist, carriedBy, carrying, registered, written, ruled, asksRules,
    truthOf, describe, closedTo, boundValue, describeWhole, withdrawnModules, withdrawnSites, asBody, tell, observed, pauseIs, toldSinceAsked, askForgotten, aheadIs, stepsAre,
    shared,
  } = core;
  /** The instances of each module: one for each distinct set of arguments. */
  const instancesOf = new WeakMap<Fn, { args: readonly V[]; value: Lazy }[]>();
  const VARIANT = entering === undefined ? "machine-k18" : "machine-k18-compiled";
  let enter: Enter | undefined;
  /** How many attempts are open around what is evaluated now: their budget is the program's to see, so the machine evaluates alone. */
  let attempts = 0;
  /** Above 0 while an argument is worked out for an `Enter`: then no effect is performed. */
  let withoutEffects = 0;
  /**
   * The tasks `advance` is to take up, in order. A task is put here when what it waits for
   * arrives, so answers are acted on in the order they arrive.
   */
  const ready: Task[] = [];
  /** Where in `ready` a task woken by the one now running is put: straight after it. */
  let cursor = 1;
  /** The task whose value each value being worked out will be. */
  const taskOf = new WeakMap<Lazy, Task>();
  /** What waits for each cell, value and sequence, in the order it came to wait. */
  const waitersOf = new WeakMap<object, Registration[]>();
  const watchersOf = new WeakMap<Lazy, Registration[]>();
  const interestOf = new WeakMap<CellV, Registration[]>();
  /** The cells something has waited for, in the order they were first waited for. */
  const waitedCells: WeakRef<CellV>[] = [];
  const waitedFor = new WeakSet<CellV>();
  const noteCell = (c: CellV): void => {
    if (waitedFor.has(c)) return;
    waitedFor.add(c);
    waitedCells.push(new WeakRef(c));
  };
  /**
   * Cells that are kept: no task waits for them, and a value with a name or an entry of
   * a structure still holds their answer. Each goes when its answer comes, when a task
   * comes to wait for it, or when nothing can reach the value any more.
   */
  let keptCells: { readonly cell: WeakRef<CellV>; readonly holder: WeakRef<Lazy> }[] = [];
  /** The roots that came out refuted in the call of `advance` now running. */
  let refutedNow: V[] = [];
  /** The evaluation whose work is being done now. */
  let account: Account = { left: Infinity, dead: false, handle: undefined };
  /** The count of steps at which the call now running pauses: its slice. */
  let pauseAt = Infinity;
  /** True once the call now running has paused a task. */
  let pausedNow = false;
  /**
   * While an expression is evaluated in the scope of a pause: what to put back when it is over. A value of the
   * paused run that the expression needed is evaluated for the expression and not kept, so the run goes on in
   * the steps it would have taken (docs/records/book-pass/told-to-an-observer.md, sections 12.4 and 14).
   */
  let scratch: { readonly from: number; readonly undo: (() => void)[] } | undefined;
  /** While a host listens: the expression whose evaluation was begun last, and its scope. */
  let nowPart: V | undefined;
  let nowScope: ScopeV | undefined;
  /** While a host listens: the stacks being run, outermost first. */
  const stacksRun: Stack[] = [];
  let spent = 0;
  let budget = Infinity;
  /** The steps an `Enter` took for what it did not answer, in the call of the interface now running. */
  let wasted = 0;
  /** What the evaluations now under way rest on: one collector for each claim or binding being evaluated. */
  let collectors: Map<string, Rest>[] = [];
  /** The capability part now running, so a cell it makes knows where its answer comes from. */
  let running: Rest | undefined;
  /** True while evaluating what follows something not yet done: no effect is performed there. */
  let ahead = false;
  /** True where this call met a refutation and ran out of steps while looking for more. */
  let cut = false;
  /** True while a function is specialized: both branches of a conditional whose condition is unknown are evaluated. */
  let speculative = false;
  /**
   * How many evaluations stand one inside another on the host's stack. An expression nested
   * in its own arguments is evaluated so. Past NESTED, the evaluation is handed to `run`,
   * which starts it from its own place on the host's stack, and the count begins again.
   */
  let nesting = 0;
  /**
   * The frames kept waiting now in this piece of evaluation, and the most there were at once
   * with the evaluations standing inside one another: the evaluation's depth. A measure
   * beside steps: a function that calls itself and then goes on keeps a frame for each call,
   * where a loop keeps none. Frames set aside to wait on a cell are not followed.
   */
  let standing = 0;
  let deepest = 0;
  /** What every `specialize` of the evaluation took together: `Result.specializing` says each. */
  let specializing = { calls: 0, steps: 0, instances: 0, parts: 0, written: 0 };
  const specializingSaid = (): { specializing?: { calls: number; steps: number; instances: number; parts: number; written: number } } => (specializing.calls === 0 ? {} : { specializing: { ...specializing } });
  const NESTED = 64;
  /**
   * While a function is specialized: the values evaluated ahead that came to something not
   * known. Each is final for that specialization: what is left of it is not evaluated again.
   * A call it left as a call would otherwise be opened one level further at every use.
   */
  let finals: Set<Lazy> | undefined;
  /** What was said of expressions under one set of places and one set of own parameters: the sayings, and the expressions whose saying is empty for good. */
  type Said = { readonly sayings: WeakMap<Expr, string[]>; readonly empty: WeakSet<Expr> };
  /**
   * While a function is specialized: which values are the program's and not the function's.
   * One made before the specialization began is. So is one made while such a value was
   * worked out: a value of the program first needed during the specialization is the
   * program's still, with every part of it. `before` is the count of values made when the
   * specialization began; `ranges` are the counts between which a value of the program was
   * worked out, in order and apart; `within` is how many such stand one inside another now.
   */
  type Programs = NonNullable<typeof programs>;
  let programs: { readonly before: number; readonly ranges: [number, number][]; within: number; readonly anew: WeakSet<object>; readonly scopes: Map<ScopeV, { readonly owner: Specialized | undefined; readonly n: number; readonly facts: readonly Fact[] }>; current: Specialized | undefined; facts: Fact[]; readonly standsFor: Map<Param, V>; readonly asking: Specialized[]; readonly using: Set<Fact>[]; readonly answers: WeakMap<Lazy, { facts: readonly Fact[]; value: Lazy }[]>; readonly keys: WeakMap<Expr, number>; readonly unkeyed: WeakSet<Expr>; readonly said: WeakMap<object, WeakMap<object, Said>>; readonly instancesMade: Map<Fn, Specialized[]>; readonly made: Specialized[]; readonly finals: Set<Lazy> } | undefined;
  /**
   * A specialized instance: the function the specializer makes for one function as written and the arguments
   * of it that are known. `args` holds a value where the argument is known and nothing where
   * it is not; `params` are the specialized instance's own, one for each argument not known; `ref` stands for
   * the specialized instance in what is left until the function made is put together, where it becomes the
   * name the specialized instance is bound to; `left` is what is left of the body, once it is evaluated.
   */
  /**
   * One thing a branch has learned: the expression of this key has this value. A field fact says of a
   * value not known what it carries in a field: `about` is the value, `field` the field, and the key is
   * of the two together (`fieldKey`), so no expression's key is the same.
   */
  interface Fact { readonly key: number; readonly value: V; readonly about: V; readonly field?: Sym }
  interface Specialized {
    readonly fn: Fn;
    readonly args: readonly (V | undefined)[];
    /** The knowledge it was made with, as `knowing` writes it: none for the instance that knows nothing. */
    readonly knowing: string;
    readonly params: Param[];
    readonly ref: Param;
    left?: V;
    /** For the instance that knows nothing: what its body looked up, in its own terms. Only of these can knowledge apply to the function. */
    readonly asks: Set<string>;
    /** Each thing in `asks` as it was asked, in the instance's own terms: said again in a caller's terms where the caller's body is itself being noted (`chosen`). */
    readonly questions: { readonly of: V; readonly field?: Sym }[];
    /** The keys of what its unknown arguments were at the call it was made at. */
    readonly places: readonly (number | undefined)[];
    /** True once its body is evaluated. */
    whole: boolean;
    /** The instance of the same function and arguments that knows nothing: itself, for that one. */
    readonly general?: Specialized;
    /** What it was made knowing something of, as `knowing` says each: nothing more can be learned of these at a call. */
    readonly knows: readonly string[];
    /** What the answer of any call of it carries, by the field's name: read off what its body left, once that is whole (`givesOf`). */
    gives?: Given;
    /** True where something asked what a call of it carries while its body was open and nothing was known of that yet. */
    askedOpen?: boolean;
    /** True where a body other than its own called it while its own was open: it reaches itself through others. */
    calledElsewhere?: boolean;
    /** Where its body is a loop split from the paths that end it: those paths (`splitOf`). */
    split?: Split;
  }
  /**
   * A loop split from the paths that end it (docs/records/book-pass/conforming-type.md, sections 22.9 and 24).
   * The instance's body gives back, where a path ends the loop, a structure: the number of the path, then what
   * the paths read of the instance's unknowns. A call of the instance from outside its body is the path the
   * number says, with each unknown read from that structure (`finished`).
   */
  interface Split {
    /** The paths that end the loop, each as the body left it, in the order of their numbers. */
    readonly ends: readonly V[];
    /** The unknowns of the instance the paths read, in the order the loop gives them back. */
    readonly read: readonly Param[];
  }
  /** The calls of an instance split that give its structure and not its answer: those its own loop makes, and the one each call from outside reads. */
  const loopCalls = new WeakSet<object>();
  /** What an answer carries, by the name of each field known. */
  type Given = ReadonlyMap<string, { readonly field: Sym; readonly values: readonly V[] }>;
  /**
   * The structures made by evaluating one written out in a body: its keys are those written, so it cannot grow from
   * call to call (docs/records/book-pass/conforming-type.md, section 18).
   */
  const writtenOut = new WeakSet<object>();
  /** The arguments a read of a field met as a set of values: a call handed one that is a conditional is carried into its branches (where a function is opened). */
  const metASet = new WeakSet<object>();
  /**
   * The instance a name of one stands for, and the specialization it was made in. What an instance gives is said only
   * inside that specialization. Said in another it may be as right; no program asks it, so it is not said.
   */
  const instancesNamed = new WeakMap<Param, { readonly instance: Specialized; readonly within: object }>();
  const instanceNamed = (p: object, name: V | undefined): Specialized | undefined => {
    const found = name instanceof Param ? instancesNamed.get(name) : undefined;
    return found !== undefined && found.within === p ? found.instance : undefined;
  };
  /** True while a value left unevaluated is evaluated ahead at the end of a specialization, outside any specialized instance's body. */
  let forcing = false;
  /** How many scopes have been numbered for writing out: a number is never used twice, so a function made and specialized again keeps its names apart. */
  let scopesNumbered = 0;
  /**
   * Notes that the values made between two counts are the program's: they were made while a value of the
   * program was worked out. It is noted for the specialization at hand and for each one around it: a value
   * of the program made while a function made is specialized is the program's still when the body around
   * reads it. Before, only the one at hand knew, and the body around took a function in such a value for
   * one written in it (docs/records/book-pass/claim-knowledge.md section 10). The ranges are kept apart
   * and in order: one inside another is not kept beside it.
   */
  const notedOfProgram = (p: NonNullable<typeof programs>, from: number, to: number): void => {
    const r = p.ranges;
    if (r.some(([a, b]) => a <= from && to <= b)) return;
    let i = r.length;
    while (i > 0 && r[i - 1][0] >= from) i--;
    let n = 0;
    while (i + n < r.length && r[i + n][1] <= to) n++;
    r.splice(i, n, [from, to]);
  };
  const ofProgram = (p: NonNullable<typeof programs>, v: Lazy): boolean => {
    if (v.serial < p.before) return true;
    let [lo, hi] = [0, p.ranges.length - 1];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (v.serial < p.ranges[mid][0]) hi = mid - 1;
      else if (v.serial >= p.ranges[mid][1]) lo = mid + 1;
      else return true;
    }
    return false;
  };
  /** Whose a value is, while a function is specialized: the specialization's, where it was made in its body, or `undefined` for a value of the program. */
  const ownerOf = (p: Programs, v: Lazy): Programs | undefined => (v.serial >= p.before && !ofProgram(p, v) ? p : undefined);
  /** In a speculative evaluation: how many conditions it could not decide enclose what is being evaluated. */
  let unsure = 0;
  /**
   * Set during a speculative evaluation: what it made and has not needed, the functions it
   * met, and the refutations found in parts that do not refute the whole.
   */
  interface Reaching { readonly lazies: Lazy[]; readonly why: Map<Lazy, Untouched["kind"]>; readonly instances: { fn: Fn; instance: { args: readonly V[]; value: Lazy } }[]; readonly fns: Fn[]; readonly opened: Set<Fn>; readonly found: { reason: string; at?: Place }[]; readonly noted: Set<Refuted> }
  let reaching: Reaching | undefined;
  /** A part came out refuted that the whole is not refuted by. A refuted claim is in the claims' records already. */
  const found = (r: V, part: V): void => {
    if (reaching === undefined || !(r instanceof Refuted) || counted.has(r) || reaching.noted.has(r)) return;
    reaching.noted.add(r);
    const at = part instanceof Expr || part instanceof Fn || part instanceof Struct ? part.at : undefined;
    reaching.found.push({ reason: r.reason, ...(at === undefined ? {} : { at }) });
    tell(part, { kind: "refutation", reason: r.reason });
  };
  /** The functions being opened while evaluating ahead. */
  /**
   * The functions being opened ahead, innermost first: each with what its call was given, where a call opened it,
   * and the one it was opened in. Kept as a chain and not a list, so that a value put off can hold the chain as
   * it stood where the value was written at no cost.
   */
  interface Opened {
    readonly fn: Fn;
    readonly given: readonly V[] | undefined;
    readonly up: Opened | undefined;
    /** The conditions not decided when it was opened, and the specialization and the body it was opened in. */
    readonly unsure: number;
    readonly within: object | undefined;
    readonly body: object | undefined;
  }
  let opened: Opened | undefined;
  // ---- Functions that call each other in a ring, read from what is written.
  //
  // `isOpening` tells a call of the function itself only when the ring closes: when a function is met that
  // is already being opened. Until then each function of a ring is opened as if it called nothing of the
  // kind. Where nothing is known to decide a condition, in a value evaluated after the body is done, that
  // follows every way round the ring (docs/records/book-pass/what-is-known.md, section 22.10). So there the
  // ring is read beforehand, from the bodies as written: the functions a body names, and those they name.
  // A function handed over as a value and called by its parameter's name is not seen.
  const namedIn = new WeakMap<Fn, ReadonlySet<Fn>>();
  const functionsNamedIn = (f: Fn): ReadonlySet<Fn> => {
    const had = namedIn.get(f);
    if (had !== undefined) return had;
    const found = new Set<Fn>();
    namedIn.set(f, found);
    const met = new Set<V>();
    const todo: V[] = [f.body];
    while (todo.length > 0) {
      const v = todo.pop() as V;
      if (typeof v !== "object" || v === null || met.has(v)) continue;
      met.add(v);
      if (v instanceof Fn) found.add(v);
      else if (v instanceof NameRef) {
        const b = bindingOf(v);
        if (b !== undefined) todo.push((b.binding.memo ?? b.binding.value) as V);
      } else if (v instanceof Lazy) todo.push(v.value);
      else if (v instanceof Expr) todo.push(v.fn, ...v.args);
      else if (v instanceof Struct) for (const [, e] of v.entries) todo.push(e);
    }
    return found;
  };
  const ringsKnown = new WeakMap<Fn, boolean>();
  /** True where the function, as written, names itself or names a function that comes round to it. */
  const inRingOfCalls = (f: Fn): boolean => {
    const had = ringsKnown.get(f);
    if (had !== undefined) return had;
    const met = new Set<Fn>();
    const todo = [...functionsNamedIn(f)];
    let round = false;
    while (todo.length > 0 && !round) {
      const g = todo.pop() as Fn;
      if (g === f) round = true;
      else if (!met.has(g)) {
        met.add(g);
        todo.push(...functionsNamedIn(g));
      }
    }
    ringsKnown.set(f, round);
    return round;
  };
  const isOpening = (fn: Fn): boolean => {
    for (let o = opened; o !== undefined; o = o.up) if (o.fn === fn) return true;
    return false;
  };
  /**
   * The conditions not decided that a call of a function being opened is measured against. Specializing, that
   * is the count there was when the function was last opened, in the same body: a call of itself met under no
   * condition more is one a run that opened the function comes to, whatever is undecided around the first call.
   * So a walk over what is known is opened turn by turn inside a branch as it is outside one. Anywhere else,
   * and in a value left unevaluated, it is none: any condition not decided leaves the call a call.
   */
  const unsureWhenOpened = (fn: Fn): number => {
    // Outside a specialization, and in a value left unevaluated, a function being opened is never opened again.
    if (programs === undefined || forcing) return -1;
    for (let o = opened; o !== undefined; o = o.up) if (o.fn === fn) return o.within === programs && o.body === programs.current ? o.unsure : -1;
    return -1;
  };
  /**
   * For a value put off while a function is specialized: the functions that were being opened where it was
   * written. It is evaluated among those, wherever it is first needed: an argument is needed inside the
   * function it was handed to, and a call written in the argument is not a call that function makes
   * (docs/records/book-pass/what-is-known.md, section 21).
   */
  const openWhere = new WeakMap<Lazy, { readonly opened: Opened | undefined; readonly unsure: number }>();
  const putOff = <T extends V>(l: T): T => {
    if (l instanceof Lazy && programs !== undefined && ahead) openWhere.set(l, { opened, unsure });
    return l;
  };
  /** The sequences whose first part is being evaluated now, outermost first. */
  let groups: MGroup[] = [];
  const groupOf = thenGroups as unknown as WeakMap<Expr, MGroup>;
  /** What stands in a value being worked out by a task until the task writes it. */
  const PENDING = new Expr(new Param("pending"), []);
  /**
   * Records something the evaluation now under way rests on. Only the innermost collector
   * is written: each collector hands what it holds to the one around it when its
   * evaluation ends, so a deep evaluation does not pay for its depth at every record.
   */
  aheadIs(() => ahead);
  stepsAre(() => spent);
  /** What a call of a primitive rests on, one record for each declaration: a call notes it and makes nothing. */
  const restOfPrimitive = new WeakMap<object, Rest>();
  const rest = (r: Rest): void => {
    if (collectors.length > 0) collectors[collectors.length - 1].set(localKey(r), r);
  };

  const step = (): void => {
    if (spent >= budget) throw new LimitReached();
    spent++;
  };
  /** Charges work on bits: one step for each 64 bits handled, beyond the step of the call itself. */
  const charge = (bits: number): void => {
    const steps = Math.floor(bits / 64);
    if (steps === 0) return;
    if (spent + steps > budget) {
      spent = budget;
      throw new LimitReached();
    }
    spent += steps;
  };

  // ---- Sharing --------------------------------------------------------------
  //
  // "The kernel shares what an operation does not change."

  type Entry = readonly [V | null, V];
  /** The lists of entries this kernel made, and so may add to. One a host or the program's text gave is never added to. */
  const owned = new WeakSet<readonly Entry[]>();
  /** What is known of a list of entries: where each key is, and which entries are private. Brought up to date as the list grows. */
  interface Known {
    scanned: number;
    readonly byKey: Map<V, number>;
    readonly hiddenAt: number[];
  }
  const knownOf = new WeakMap<readonly Entry[], Known>();
  const viewOf = (s: Struct): { items: readonly Entry[]; length: number } => s.shared ?? { items: s.entries, length: s.entries.length };
  const scanned = (items: readonly Entry[]): Known => {
    let k = knownOf.get(items);
    if (k === undefined) knownOf.set(items, (k = { scanned: 0, byKey: new Map(), hiddenAt: [] }));
    for (; k.scanned < items.length; k.scanned++) {
      const key = items[k.scanned][0];
      if (key === null) continue;
      const name = seen(key);
      if (name instanceof Key) k.hiddenAt.push(k.scanned);
      if (!k.byKey.has(name)) k.byKey.set(name, k.scanned);
    }
    return k;
  };
  /** The place of the entry under a key among a structure's own entries, or -1. */
  const placeOfKey = (items: readonly Entry[], length: number, key: V): number => {
    const at = scanned(items).byKey.get(key);
    return at !== undefined && at < length ? at : -1;
  };
  /** The entry at a place, counting only the entries a place can reach, and how many of those there are. */
  const openEntries = (s: Struct): { count: number; at: (place: number) => Entry } => {
    const { items, length } = viewOf(s);
    const hiddenAt = scanned(items).hiddenAt;
    // No private entry among its own: a place is a position in the list.
    if (hiddenAt.length === 0 || hiddenAt[0] >= length) return { count: length, at: (place) => items[place] };
    const open = items.slice(0, length).filter(([k]) => !hidden(k));
    return { count: open.length, at: (place) => open[place] };
  };
  /** True while a call into the kernel is running: only then is laying out a joined value charged. */
  let evaluating = false;
  /**
   * The charge for laying out a value joined in an evaluation. The evaluation running
   * when the bytes are read pays. With none running, a host is reading a result: the
   * evaluation that made the value pays, and where its budget does not cover the work the
   * read fails and that evaluation is over.
   */
  const layingOut = new WeakMap<Account, (bits: number) => void>();
  const laidOutFor = (maker: Account): ((bits: number) => void) => {
    let f = layingOut.get(maker);
    if (f === undefined)
      layingOut.set(
        maker,
        (f = (bits) => {
          if (evaluating) return charge(bits);
          const steps = Math.floor(bits / 64);
          if (steps > maker.left) {
            const left = maker.left;
            maker.left = 0;
            maker.dead = true;
            throw new LimitFailure(bits, left);
          }
          maker.left -= steps;
        }),
      );
    return f;
  };

  const context: PrimitiveContext = {
    bits: (bytes, bitLength) => out(new Bits(bytes, bitLength ?? bytes.length * 8)),
    symbol: (fqn) => out(new Quoted(intern(fqn))),
    structure: (entries) => out(asData(new Struct(entries.map(([k, e]) => [k === null ? null : into(k, "a key"), into(e, "an entry")] as const)), "a structure a primitive builds")),
    kind: (v) => kindOf(into(v, "the value")),
    bitsOf: (v) => bitsOf(into(v, "the value")),
    symbolName: (v) => symbolName(into(v, "the value")),
    entriesOf: (v) => entriesOf(into(v, "the value"), true),
    cell: () => out(new CellV(running)) as Cell,
  };

  // ---- Frames ---------------------------------------------------------------
  //
  // Evaluating gives a value at once, or a call: something still to be run. `run` keeps
  // the calls that wait for one another in a stack of its own, so nothing here uses the
  // host's stack in proportion to the program.

  const CLAIM = kernelPrims.get("claim");
  const ASSUME = kernelPrims.get("assume");
  /** The marks a result takes from what was evaluated: what `keep` would give it. */
  const marksOf = (v: V): Marks | undefined => {
    if (v instanceof Expr) {
      const site = v.site ?? (v.fn === CLAIM || v.fn === ASSUME ? v : undefined);
      const group = groupOf.get(v);
      return v.owner === undefined && site === undefined && group === undefined && v.at === undefined ? undefined : { owner: v.owner, site, group, at: v.at };
    }
    if (v instanceof Struct || v instanceof Fn) return v.owner === undefined && v.at === undefined ? undefined : { owner: v.owner, site: undefined, group: undefined, at: v.at };
    return undefined;
  };
  /** Gives a value the marks kept for it, where it has none of its own. */
  const marked = (m: Marks | undefined, r: V): V => {
    if (m === undefined) return r;
    if ((r instanceof Expr || r instanceof Struct || r instanceof Fn) && r.owner === undefined) r.owner = m.owner;
    if ((r instanceof Expr || r instanceof Struct || r instanceof Fn) && r.at === undefined) r.at = m.at;
    if (r instanceof Expr) {
      if (r.site === undefined && m.site !== undefined && m.site !== r) r.site = m.site;
      if (m.group !== undefined && !groupOf.has(r)) groupOf.set(r, m.group);
    }
    return r;
  };

  // ---- Tasks ----------------------------------------------------------------
  //
  // A computation that needs a late answer stops where it stands. Its frames, from the
  // point of the wait down to the nearest frame that does not need the value yet, become
  // a task. The frames below go on. When the answer comes, `advance` takes the task up at
  // the point where it stopped.
  //
  // A task is wanted until the frame that was to read its value is gone without reading
  // it. From then it is an orphan: its answer may come, and nothing is done with it.

  const registrations = (of: WeakMap<object, Registration[]>, w: object): Registration[] => {
    let list = of.get(w);
    if (list === undefined) of.set(w, (list = []));
    return list;
  };
  const live = (r: Registration): boolean => !r.task.done && !r.task.orphan && !r.task.account.dead && r.epoch === r.task.epoch;
  /** True where what a task waits for has come. */
  const arrived = (w: Waitable | undefined): boolean =>
    w === undefined ? true : w instanceof CellV ? w.filled : w instanceof Lazy ? !taskOf.has(w) : w.pending.size === 0 || w.refuted !== undefined;
  /** Puts a task in line. An orphan is left where it is. */
  const enqueue = (t: Task, front: boolean): void => {
    if (t.queued || t.done || t.orphan || t.account.dead) return;
    t.queued = true;
    if (front) ready.splice(Math.min(cursor++, ready.length), 0, t);
    else ready.push(t);
  };
  /** Records what a suspended task waits for, and which values its frames are working out. */
  const register = (t: Task): void => {
    t.epoch++;
    const on = t.on;
    if (on !== undefined) registrations(waitersOf, on).push({ task: t, epoch: t.epoch, frame: 0 });
    if (on instanceof CellV) noteCell(on);
    t.frames.forEach((f, i) => {
      const c = f.ctl;
      if (c === undefined) return;
      if (c.lazy !== undefined) taskOf.set(c.lazy, t);
      for (const l of c.either ?? []) if (taskOf.has(l)) registrations(waitersOf, l).push({ task: t, epoch: t.epoch, frame: i });
      for (const l of c.watch ?? []) {
        if (!taskOf.has(l)) continue;
        registrations(watchersOf as WeakMap<object, Registration[]>, l).push({ task: t, epoch: t.epoch, frame: i });
      }
      for (const cell of c.cells ?? []) {
        if (cell.filled) continue;
        registrations(interestOf as WeakMap<object, Registration[]>, cell).push({ task: t, epoch: t.epoch, frame: i });
        noteCell(cell);
      }
    });
    if (t.slot !== undefined) taskOf.set(t.slot, t);
    // A value an orphan is working out is wanted again: the part that works it out goes on.
    if (on instanceof Lazy && !t.orphan) rescue(on);
    if (on !== undefined && arrived(on)) enqueue(t, false);
  };
  /**
   * Takes the frames that work out a value, and those above them, out of an orphan into a
   * task of their own, which is wanted. What is left of the orphan waits for that value.
   */
  const rescue = (l: Lazy): void => {
    const u = taskOf.get(l);
    if (u === undefined || !u.orphan || u.slot === l) return;
    const j = u.frames.findIndex((f) => f.ctl?.lazy === l);
    if (j < 0) return;
    const t = new Task(undefined, false, u.account);
    t.frames = u.frames.splice(j);
    t.inherited = u.inherited;
    t.on = u.on;
    t.deliver = u.deliver;
    u.on = l;
    u.deliver = t;
    register(u);
    revive(t);
  };
  /** A task is wanted again, and so is what its frames hold. */
  const revive = (t: Task): void => {
    t.orphan = false;
    for (const f of t.frames)
      for (const l of f.ctl?.holds ?? []) {
        const held = taskOf.get(l);
        if (held !== undefined && held.slot === l && held.orphan) revive(held);
      }
    register(t);
  };
  /**
   * The work of an argument that lost is dropped: its task is an orphan, and nothing is
   * done for it unless something comes to read a value it was working out. A value in it
   * that has a name, or is an entry of a structure, may still be read by something else,
   * so the cell it waits for is kept: a launcher does not abort the operation behind it.
   */
  const cancel = (slot: Lazy, holder?: Lazy): void => {
    const made = orphan([slot]);
    const bySlot = new Map(made.filter((t) => t.slot !== undefined).map((t) => [t.slot as Lazy, t] as const));
    // The value each orphan works for: its own, or that of the task whose frames held it.
    const under = new Map<Task, Lazy>();
    const mark = (t: Task, inherited: Lazy | undefined): void => {
      const named = t.frames.find((f) => f.ctl?.lazy !== undefined)?.ctl?.lazy ?? inherited;
      if (named !== undefined) under.set(t, named);
      for (const f of t.frames) for (const l of f.ctl?.holds ?? []) if (bySlot.has(l)) mark(bySlot.get(l) as Task, named);
    };
    const top = bySlot.get(slot);
    if (top !== undefined) mark(top, holder);
    for (const [t, named] of under) {
      // The cell it waits for, and those its frames will come to wait for.
      const cells = [t.on, ...t.frames.flatMap((f) => f.ctl?.cells ?? [])].filter((c): c is CellV => c instanceof CellV && !c.filled);
      for (const cell of cells) keptCells.push({ cell: new WeakRef(cell), holder: new WeakRef(named) });
    }
  };
  /** Nothing will read these values: the tasks working them out are orphans, and so is what those hold. */
  const orphan = (slots: readonly Lazy[]): Task[] => {
    const made: Task[] = [];
    const work = [...slots];
    while (work.length > 0) {
      const l = work.pop() as Lazy;
      const t = taskOf.get(l);
      if (t === undefined || t.slot !== l || t.root || t.orphan || t.done) continue;
      t.orphan = true;
      made.push(t);
      // Nothing holds an orphan but the values it works out: when nothing can reach them it goes.
      if (t.on !== undefined) {
        const list = waitersOf.get(t.on);
        if (list !== undefined) waitersOf.set(t.on, list.filter((r) => r.task !== t));
      }
      if (t.queued) {
        ready.splice(ready.indexOf(t), 1);
        t.queued = false;
      }
      work.push(...abandoned(t));
    }
    return made;
  };
  /** What an orphan's frames held. A value in it that something else waits for is still wanted: its part goes on. */
  const abandoned = (t: Task): Lazy[] => {
    const wantedAt = t.frames.findIndex((f) => f.ctl?.lazy !== undefined && (waitersOf.get(f.ctl.lazy) ?? []).some(live));
    if (wantedAt >= 0) rescue(t.frames[wantedAt].ctl?.lazy as Lazy);
    return t.frames.flatMap((f) => f.ctl?.holds ?? []);
  };
  /** A frame is gone: what it held and did not read is an orphan. */
  const release = (f: Frame): void => {
    const holds = f.ctl?.holds;
    if (holds !== undefined && holds.length > 0) orphan(holds);
  };

  const pushBinds = (c: Call): Frame => {
    const f: Frame = { gen: c.gen as Gen, marks: undefined, collector: c.collector, group: c.group, capped: c.cap !== undefined, cap: 0, saved: 0, remaining: 0, ctl: c.ctl };
    if (f.collector !== undefined) collectors.push(f.collector);
    if (f.group !== undefined) groups.push(f.group);
    if (c.cap !== undefined) {
      f.saved = budget;
      f.cap = budget = Math.min(budget, spent + c.cap);
      attempts++;
    }
    return f;
  };
  const popBinds = (f: Frame): void => {
    if (f.collector !== undefined) collectors.pop();
    if (f.group !== undefined) groups.pop();
    if (f.capped) {
      budget = f.saved;
      attempts--;
    }
    if (f.ctl !== undefined) release(f);
  };
  /** Moves the frames from a place up into a task that waits. */
  const park = (t: Task, frames: Frame[], from: number, on: Waitable | undefined, deliver: Task | undefined): void => {
    // The whole of a task taken up again keeps its frames where they are.
    const moved = from === 0 && t.frames === frames ? frames : frames.splice(from);
    let [nCollectors, nGroups] = [0, 0];
    for (let j = moved.length - 1; j >= 0; j--) {
      const f = moved[j];
      if (f.collector !== undefined) nCollectors++;
      if (f.group !== undefined) nGroups++;
      if (f.capped) {
        f.remaining = f.cap - spent;
        budget = f.saved;
        attempts--;
      }
    }
    collectors.length -= nCollectors;
    groups.length -= nGroups;
    t.inherited = [...groups];
    t.frames = moved;
    t.on = on;
    t.deliver = deliver;
    register(t);
  };
  /** Calls a frame's hook as the frame stands: what the frames above it collect is not its own. */
  const atLevel = (frames: Frame[], i: number, hook: () => V | undefined): V | undefined => {
    let [nCollectors, nGroups] = [0, 0];
    for (let j = i + 1; j < frames.length; j++) {
      if (frames[j].collector !== undefined) nCollectors++;
      if (frames[j].group !== undefined) nGroups++;
    }
    const [heldCollectors, heldGroups] = [collectors.splice(collectors.length - nCollectors), groups.splice(groups.length - nGroups)];
    try {
      return hook();
    } finally {
      collectors.push(...heldCollectors);
      groups.push(...heldGroups);
    }
  };
  /** Frames whose value nothing will read are kept as an orphan: a value one of them is working out may yet be wanted. */
  const shelve = (frames: Frame[], from: number, on: Waitable, deliver: Task | undefined): void => {
    const t = new Task(undefined, false, account);
    t.orphan = true;
    park(t, frames, from, on, deliver);
    orphan(abandoned(t));
  };
  /**
   * The frame on top waits for something. Going down the stack, the nearest frame that
   * does not need the value yet takes the frames above it into a task, is handed a value
   * that stands for the task's, and goes on. With no such frame the whole stack waits.
   */
  const suspend = (S: Stack, on: Waitable): { value: V } | { error: Signal } | undefined => {
    const frames = S.frames;
    for (let i = frames.length - 1; i >= 0; i--) {
      const c = frames[i].ctl;
      if (c === undefined) continue;
      if (c.onSuspend !== undefined) {
        const answer = atLevel(frames, i, c.onSuspend);
        if (answer !== undefined) {
          shelve(frames, i + 1, on, undefined);
          return { error: new Signal(answer) };
        }
      }
      if (c.boundary === true) {
        const slot = new Lazy(PENDING, c.scope as ScopeV);
        slot.busy = true;
        (c.holds ??= []).push(slot);
        park(new Task(slot, true, account), frames, i + 1, on, undefined);
        return { value: slot };
      }
    }
    if (S.nested) throw new KernelFault("an evaluation that may not wait came to wait");
    let t = S.task;
    if (t === undefined) {
      // The top of an evaluation: a root.
      t = S.task = new Task(undefined, true, account);
      t.root = true;
    } else t.frames = frames;
    park(t, frames, 0, on, undefined);
    return undefined;
  };
  /**
   * The call's slice is spent. The whole stack is kept as it stands, with what was about
   * to be run, and is the first to go on.
   */
  const pause = (S: Stack, item: Step, marks: Marks | undefined): void => {
    let t = S.task;
    if (t === undefined) {
      t = S.task = new Task(undefined, true, account);
      t.root = true;
    } else t.frames = S.frames;
    t.paused = { item, marks, part: nowPart, scope: nowScope };
    park(t, S.frames, 0, undefined, undefined);
    if (t.queued) ready.splice(ready.indexOf(t), 1);
    t.queued = true;
    ready.unshift(t);
    pausedNow = true;
  };

  /**
   * Runs a stack until it has a value or waits. The frames are generators; a frame that
   * ends by handing on another call is replaced by it, so a call that is the value of its
   * function's body takes no room.
   */
  const runStack = (S: Stack, start: Step | undefined, thrown: Signal | undefined, marks0?: Marks): V | typeof SUSPENDED => {
    if (!observed()) return runStackOf(S, start, thrown, marks0);
    stacksRun.push(S);
    try {
      return runStackOf(S, start, thrown, marks0);
    } finally {
      stacksRun.pop();
    }
  };
  const runStackOf = (S: Stack, start: Step | undefined, thrown: Signal | undefined, marks0?: Marks): V | typeof SUSPENDED => {
    const frames = S.frames;
    let item = start as Step; // what is being worked out for the frame on top
    let marks: Marks | undefined = marks0; // the marks its value will take
    let failed = thrown !== undefined;
    let error: unknown = thrown;
    for (;;) {
      while (!failed && item instanceof Call) {
        const call: Call = item;
        // A slice that is spent pauses here, before the next thing is run. An evaluation
        // made from inside another is not paused: it is over soon.
        // Nor is anything paused while it is evaluated ahead of what is done: that is short too.
        if (spent >= pauseAt && !S.nested && !ahead && call.wait === undefined) {
          pause(S, call, marks);
          return SUSPENDED;
        }
        if (call.wait !== undefined) {
          let answer: { value: V } | { error: Signal } | undefined;
          try {
            answer = suspend(S, call.wait);
          } catch (e) {
            failed = true;
            error = e;
            continue;
          }
          if (answer === undefined) return SUSPENDED;
          marks = undefined;
          if ("error" in answer) {
            failed = true;
            error = answer.error;
          } else item = answer.value;
          break;
        }
        marks = merge(call.marks, marks);
        if (call.thunk !== undefined) {
          const was = nesting;
          nesting = 0;
          try {
            item = call.thunk();
          } catch (e) {
            failed = true;
            error = e;
          } finally {
            nesting = was;
          }
          continue;
        }
        const f = pushBinds(call);
        try {
          const res = f.gen.next(undefined as never);
          item = res.value;
          if (!res.done) {
            f.marks = marks;
            frames.push(f);
            if (++standing + nesting > deepest) deepest = standing + nesting;
            marks = undefined;
          } else popBinds(f);
        } catch (e) {
          popBinds(f);
          failed = true;
          error = e;
        }
      }
      if (!failed) item = marked(marks, item as V);
      marks = undefined;
      if (frames.length === 0) {
        if (failed) throw error;
        return item as V;
      }
      const f = frames[frames.length - 1];
      try {
        const res = failed ? f.gen.throw(error) : f.gen.next(item as V);
        failed = false;
        item = res.value;
        if (res.done) {
          frames.pop();
          standing--;
          popBinds(f);
          marks = f.marks;
        }
      } catch (e) {
        frames.pop();
        standing--;
        popBinds(f);
        failed = true;
        error = e;
      }
    }
  };
  /** Runs a call to its value, from inside the running of another. It may not wait. */
  const run = (start: Step): V => runStack({ frames: [], task: undefined, nested: true }, start, undefined) as V;

  /** A task is over: its value is written where it goes, and what waited for it is put in line. */
  const finish = (t: Task, x: V): void => {
    t.done = true;
    t.result = x;
    const slot = t.slot;
    if (slot !== undefined) {
      taskOf.delete(slot);
      if (t.fills) {
        slot.busy = false;
        slot.value = x;
        slot.done = x instanceof Refuted || known(x);
        slot.rests = [...t.base.values()];
      }
      woke(slot, x);
    }
    if (!t.root) return;
    if (x instanceof Refuted) refutedNow.push(x);
    for (const g of t.memberOf) {
      g.pending.delete(t);
      if (x instanceof Refuted && g.refuted === undefined) g.refuted = x;
      if (!arrived(g)) continue;
      for (const r of waitersOf.get(g) ?? []) {
        if (!live(r)) continue;
        if (g.refuted !== undefined) r.task.carries = true;
        enqueue(r.task, false);
      }
    }
  };
  /** A value being worked out is settled: what waited for it goes on straight after, and a refutation reaches what watched it. */
  const woke = (slot: Lazy, x: V | undefined): void => {
    for (const r of waitersOf.get(slot) ?? []) {
      if (!live(r)) continue;
      if (x instanceof Refuted) r.task.carries = true;
      enqueue(r.task, true);
    }
    if (!(x instanceof Refuted)) return;
    for (const r of watchersOf.get(slot) ?? []) {
      if (!live(r) || r.task.queued) continue;
      r.task.woken = { frame: r.frame, value: x };
      r.task.carries = true;
      enqueue(r.task, true);
    }
  };
  /** Work a block left going: it is a root from here, and every sequence around it waits for it. */
  const detach = (t: Task): void => {
    if (t.done || t.root) return;
    t.root = true;
    t.memberOf = [...groups];
    for (const g of t.memberOf) g.pending.add(t);
  };
  /** Takes a task up at the point where it stopped. */
  const resume = (t: Task): void => {
    t.epoch++;
    t.carries = false;
    if (t.slot !== undefined) taskOf.delete(t.slot);
    const woken = t.woken;
    t.woken = undefined;
    const handed = woken === undefined ? t.deliver?.result : undefined;
    const [wasOn, wasDeliver] = [t.on as Waitable, t.deliver];
    const paused = t.paused;
    t.paused = undefined;
    t.deliver = undefined;
    t.on = undefined;
    const [outerCollectors, outerGroups, outerBudget] = [collectors, groups, budget];
    collectors = [t.base];
    groups = [...t.inherited];
    for (const f of t.frames) {
      if (f.collector !== undefined) collectors.push(f.collector);
      if (f.group !== undefined) groups.push(f.group);
      if (f.capped) {
        f.saved = budget;
        f.cap = budget = Math.min(budget, spent + f.remaining);
        attempts++;
      }
      if (f.ctl?.lazy !== undefined) taskOf.delete(f.ctl.lazy);
    }
    // What was above a frame that a watched refutation woke is given up.
    if (woken !== undefined && t.frames.length > woken.frame + 1) shelve(t.frames, woken.frame + 1, wasOn, wasDeliver);
    const S: Stack = { frames: t.frames, task: t, nested: false };
    try {
      const r =
        paused !== undefined
          ? runStack(S, paused.item, undefined, paused.marks)
          : S.frames.length === 0
            ? (handed as V)
            : runStack(S, handed, woken === undefined ? undefined : new Signal(woken.value));
      if (r !== SUSPENDED) finish(t, r);
    } catch (e) {
      // Its steps ran out, or it failed: what it was doing is dropped, and nothing it was to give comes.
      t.done = true;
      if (t.slot !== undefined) taskOf.set(t.slot, t);
      throw e;
    } finally {
      [collectors, groups, budget] = [outerCollectors, outerGroups, outerBudget];
    }
  };

  /** What is to be done with a value once it is known. With the value at hand it is done at once. */
  const after = (s: Step, k: (x: V) => Step): Step => (s instanceof Call ? new Call(afterGen(s, k), undefined) : k(s));
  const afterGen = function* (s: Call, k: (x: V) => Step): Gen {
    return k(yield s);
  };
  /** A call run from `run` itself, not from where it was made: what keeps a long chain of calls off the host's stack. */
  const bounce = (thunk: () => Step): Call => new Call(undefined, thunk);
  /** A frame whose whole life is one evaluation: what is bound to its call is in force for all of it. */
  const passGen = function* (make: () => Step): Gen {
    const s = make();
    return s instanceof Call ? yield s : s;
  };
  const framed = (gen: Gen, ctl: Ctl | undefined): Call => {
    const c = new Call(gen, undefined);
    c.ctl = ctl;
    return c;
  };
  const hooked = (make: (ctl: Ctl) => Gen): Call => {
    const ctl: Ctl = {};
    return framed(make(ctl), ctl);
  };
  const waitFor = (w: Waitable): Call => {
    const c = new Call(undefined, undefined);
    c.wait = w;
    return c;
  };
  /** Evaluates under a fresh collector, and hands on the value with what the evaluation rested on. */
  const collectingGen = function* (make: () => Step, k: (value: V, rests: Rest[]) => Step): Gen {
    const mine = new Map<string, Rest>();
    const c = framed(passGen(make), { pass: true });
    c.collector = mine;
    const value: V = yield c;
    return k(value, [...mine.values()]);
  };

  /**
   * What a value still waits for that will come: an unfilled cell, or a value a task is
   * working out. A parameter left unknown is not that: no answer comes for it, and what
   * needs it is left as an expression.
   */
  const awaited = (x: V): CellV | Lazy | undefined => {
    for (;;) {
      if (x instanceof CellV) {
        if (!x.filled) return x;
        x = x.value as V;
      } else if (x instanceof Lazy) {
        if (!x.done && x.busy) return taskOf.has(x) ? x : undefined;
        x = x.value;
      } else return undefined;
    }
  };
  /** True for a handle that waits for something that will come, or stands for more than it did when it was last evaluated. */
  const behind = (x: V): boolean => {
    if (x instanceof CellV) return true;
    if (!(x instanceof Lazy) || x.done) return false;
    if (x.busy) return taskOf.has(x);
    const inner = x.value;
    return inner instanceof CellV || (inner instanceof Lazy && (inner.done || behind(inner)));
  };
  /** Waits until a value no longer waits for anything that will come, evaluating it again each time something came. */
  const needGen = function* (x: V, scope: ScopeV, one: (a: V, scope: ScopeV) => Step): Gen {
    for (;;) {
      const w = awaited(x);
      if (w === undefined) return x;
      yield waitFor(w);
      const s = one(x, scope);
      x = s instanceof Call ? yield s : s;
    }
  };
  /** What is to be done with a value that is needed. Ahead of what is done nothing waits. */
  const needed = (s: Step, scope: ScopeV, k: (x: V) => Step): Step =>
    after(s, (x) => (ahead || awaited(x) === undefined ? k(x) : after(framed(needGen(x, scope, evaluate), { pass: true }), k)));
  /** The value of an evaluation, once it waits for nothing that will come. */
  const needStep = (s: Step, scope: ScopeV): Step =>
    s instanceof Call ? framed(needFromGen(s, scope), { pass: true }) : ahead || awaited(s) === undefined ? s : framed(needGen(s, scope, evaluate), { pass: true });
  const needFromGen = function* (s: Call, scope: ScopeV): Gen {
    let x: V = yield s;
    for (;;) {
      const w = ahead ? undefined : awaited(x);
      if (w === undefined) return x;
      yield waitFor(w);
      const again = evaluate(x, scope);
      x = again instanceof Call ? yield again : again;
    }
  };
  /** A task that waits for a value in hand, and the value that stands for the task's. */
  const spawn = (x: V, scope: ScopeV): Lazy => {
    const slot = new Lazy(PENDING, scope);
    slot.busy = true;
    const t = new Task(slot, true, account);
    const gen = needGen(x, scope, evaluate);
    const w = gen.next(undefined as never).value as Call;
    t.frames = [{ gen, marks: undefined, collector: undefined, group: undefined, capped: false, cap: 0, saved: 0, remaining: 0, ctl: { pass: true } }];
    t.inherited = [...groups];
    t.on = w.wait as Waitable;
    register(t);
    return slot;
  };
  /** True where a task's value will be a claim's: the claim waits. */
  const claimWaits = (t: Task | undefined): boolean => {
    let from = 0;
    while (t !== undefined) {
      for (let i = from; i < t.frames.length; i++) {
        const f = t.frames[i];
        if (f.marks?.site !== undefined) return true;
        if (f.ctl?.pass !== true) return false;
      }
      // It only hands on a value another task is working out.
      const l = t.on;
      t = l instanceof Lazy ? taskOf.get(l) : undefined;
      from = t === undefined || t.slot === l ? 0 : Math.max(0, t.frames.findIndex((f) => f.ctl?.lazy === l));
    }
    return false;
  };
  /** The unfilled cells met while evaluating ahead: what is held will come to wait for them. */
  let seenAhead: Set<CellV> | undefined;
  /**
   * Evaluates ahead of what is done, at once: no effect is performed, and nothing waits.
   * The cells it meets are noted for the frame that holds what was evaluated.
   */
  const aheadOf = (e: V, scope: ScopeV, ctl: Ctl): V => {
    const [before, seenBefore] = [ahead, seenAhead];
    ahead = true;
    const met = (seenAhead = new Set<CellV>());
    const waitingBefore = new Map(waitingAt);
    try {
      return run(evaluate(e, scope));
    } finally {
      ahead = before;
      seenAhead = seenBefore;
      ctl.cells = [...met];
      // A claim in what is held waits, and is counted so. The count is taken back when
      // what is held is evaluated in earnest, where the claim is counted as it comes out.
      const held = new Map<Expr, number>();
      for (const [site, n] of waitingAt) if (n > (waitingBefore.get(site) ?? 0)) held.set(site, n - (waitingBefore.get(site) ?? 0));
      ctl.heldWaits = held;
    }
  };
  /** What a frame held is evaluated in earnest, or given up: its claims no longer wait as held. */
  const unheld = (ctl: Ctl): void => {
    for (const [site, n] of ctl.heldWaits ?? []) waitingAt.set(site, Math.max(0, (waitingAt.get(site) ?? 0) - n));
    ctl.heldWaits = undefined;
  };

  /**
   * Each of some values in turn. They are started in order and none waits for one before
   * it: where one comes to wait, the next is started all the same. Then every one is
   * needed. A refutation ends it.
   */
  const each = (items: readonly V[], scope: ScopeV, one: (a: V, scope: ScopeV) => Step, k: (args: V[]) => Step): Step => {
    const args: V[] = [];
    for (let i = 0; i < items.length; i++) {
      const s = one(items[i], scope);
      if (s instanceof Call) {
        const ctl: Ctl = { boundary: true, scope };
        return framed(eachGen(items, i, s, args, scope, one, k, ctl), ctl);
      }
      if (s instanceof Refuted) return s;
      args.push(s);
    }
    return all(args, scope, one, k);
  };
  const eachGen = function* (items: readonly V[], i: number, s: Step, args: V[], scope: ScopeV, one: (a: V, scope: ScopeV) => Step, k: (args: V[]) => Step, ctl: Ctl): Gen {
    try {
      for (;;) {
        // With nothing left to start after it, the last is simply needed: where it waits, this waits.
        if (i === items.length - 1) {
          ctl.boundary = false;
          ctl.watch = ctl.holds;
        }
        const r: V = s instanceof Call ? yield s : s;
        if (r instanceof Refuted) return r;
        args.push(r);
        if (++i >= items.length) break;
        s = one(items[i], scope);
      }
    } catch (e) {
      if (e instanceof Signal) return e.value;
      throw e;
    }
    // The values tasks are working out pass to the frame that needs them all.
    const holds = ctl.holds;
    ctl.boundary = false;
    ctl.holds = ctl.watch = undefined;
    return all(args, scope, one, k, holds);
  };
  const all = (args: V[], scope: ScopeV, one: (a: V, scope: ScopeV) => Step, k: (args: V[]) => Step, holds?: Lazy[]): Step => {
    if (ahead || !args.some(behind)) return k(args);
    const ctl: Ctl = { holds };
    return framed(allGen(args, scope, one, k, ctl), ctl);
  };
  /** Every one of some values is needed. One that comes out refuted while another is waited for refutes the whole at once. */
  const allGen = function* (args: V[], scope: ScopeV, one: (a: V, scope: ScopeV) => Step, k: (args: V[]) => Step, ctl: Ctl): Gen {
    ctl.watch = ctl.holds;
    ctl.cells = args.map(awaited).filter((w): w is CellV => w instanceof CellV);
    try {
      for (let i = 0; i < args.length; i++) {
        let a = args[i];
        if (!behind(a)) continue;
        for (;;) {
          const w = awaited(a);
          if (w !== undefined) yield waitFor(w);
          const s = one(a, scope);
          a = s instanceof Call ? yield s : s;
          if (awaited(a) === undefined) break;
        }
        if (a instanceof Refuted) return a;
        args[i] = a;
      }
    } catch (e) {
      if (e instanceof Signal) return e.value;
      throw e;
    }
    ctl.watch = ctl.holds = ctl.cells = undefined;
    return k(args);
  };

  // ---- Evaluation ---------------------------------------------------------
  //
  // The rules are the reference kernel's (next/kernel/kernel.ts), case for case. What
  // differs is how a nested evaluation is asked for.

  /** What an evaluation leaves in place of a part is that part's writer's: a residual keeps its mark. */
  /** The scope a value keeps once it is known: it no longer needs the one it was written in, nor what that scope holds. */
  const NO_SCOPE = new ScopeV(undefined);
  const evaluate = (v: V, scope: ScopeV): Step => {
    if (v instanceof Expr && observed()) [nowPart, nowScope] = [v, scope];
    // A parameter of the call being evaluated is what the call was given.
    if (v instanceof Param) v = scope.params?.get(v) ?? v;
    // Ahead of a run, and specializing, what is evaluated is looked into as well: it has the arguments put in first.
    else if (scope.params !== undefined && (ahead || programs !== undefined) && (v instanceof Expr || v instanceof Struct)) v = substitute(v, scope.params, new Map());
    // A structure already built is not built again: it is read as it stands, so the arguments are put into it.
    else if (scope.params !== undefined && v instanceof Struct && built.has(v)) v = substitute(v, scope.params, new Map());
    if (nesting >= NESTED && v instanceof Expr) return bounce(() => evaluate(v, scope));
    if (++nesting + standing > deepest) deepest = standing + nesting;
    try {
      const r = evaluated(v, scope);
      if (r instanceof Call) {
        r.marks = merge(r.marks, marksOf(v));
        return r;
      }
      return keep(v, r);
    } finally {
      nesting--;
    }
  };
  const evaluated = (v: V, scope: ScopeV): Step => {
    if (v instanceof Sym) return evaluate(new NameRef(scope, v), scope);
    if (v instanceof NameRef) {
      const found = bindingOf(v);
      if (found === undefined) return new Refuted(`the name ${v.sym.fqn} is bound by no block around it`, undefined);
      if (found.binding.memo !== undefined) {
        found.binding.rests.forEach(rest);
        return found.binding.memo;
      }
      // While a function is specialized, a value known only by what a branch knows is not
      // remembered on the binding: the binding is read from other branches too.
      const used = new Set<Fact>();
      const p = programs;
      return new Call(
        collectingGen(
          () => {
            p?.using.push(used);
            // A function bound by a name of the program is the program's: it was not made here.
            if (p === undefined || !(found.binding.value instanceof Fn)) return evaluate(found.binding.value, found.scope);
            if (madeHere(p, found.scope)) return evaluate(found.binding.value, found.scope);
            p.within++;
            try {
              return evaluate(found.binding.value, found.scope);
            } finally {
              p.within--;
            }
          },
          (r, rests) => {
            if (p !== undefined) p.using.splice(p.using.lastIndexOf(used), 1);
            rests.forEach(rest);
            if (known(r) && used.size === 0) {
              if (scratch !== undefined) {
                const [b, wasMemo, wasRests] = [found.binding, found.binding.memo, found.binding.rests];
                scratch.undo.push(() => {
                  [b.memo, b.rests] = [wasMemo, wasRests];
                });
              }
              found.binding.memo = r;
              found.binding.rests = rests;
            }
            // Told where the binding was evaluated: a name read again, its value remembered, is not told again.
            if (observed() && !(r instanceof Refuted)) tell(found.binding.value as V, { kind: "bound", name: v.sym.fqn, value: out(r) });
            return r;
          },
        ),
        undefined,
      );
    }
    if (v instanceof CellV) {
      if (!v.filled) {
        seenAhead?.add(v);
        return v;
      }
      if (v.source !== undefined) rest(v.source);
      return v.value as V;
    }
    if (v instanceof Fn) {
      const made = close(v, scope);
      reaching?.fns.push(made);
      // A function written in a body that is being specialized holds an argument or an unknown
      // of that body. A function of the program holds neither. (One that reads the body only
      // through the names of a block evaluated there is met when the function is put together.)
      // A function met before is a value that was made then: one of the program's read from a structure, or
      // one in what is left, evaluated again. Only a function written here is made here.
      const before = met.has(made);
      met.add(made);
      if (programs === undefined || programs.within !== 0) return made;
      if (isWrittenInstance(v)) return made;
      if (captures(v, [])) programs.anew.add(made);
      // A function made is not specialized where it is made (ruled 2026-12-09,
      // docs/records/book-pass/what-is-known.md section 15.7): it stays as written. Where a call of it is met
      // in the specialization, the call is opened there or goes to an instance, knowing all the body knows.
      // Until then it was: its body evaluated here, its parameters unknown, in 2,000 steps of its own.
      return made;
    }
    if (v instanceof Lazy) {
      if (v.done) {
        v.rests.forEach(rest);
        return v.value;
      }
      // A value that needs itself has no value: `n = n + 1`, read, would never end.
      // Unless a task that waits is working it out: then it is that task's to give, and still waits.
      if (v.busy) return taskOf.has(v) ? v : new Refuted("a value that needs itself to be known", undefined);
      if (finals?.has(v)) {
        // What is left of it may be something a branch around this use knows the value of.
        const told = consulted(v);
        return told;
      }
      // An answer kept with the facts it used serves where those facts hold.
      const answers = programs?.answers.get(v);
      if (programs !== undefined && answers !== undefined) {
        const p = programs;
        const fit = answers.find((a) => a.facts.every((f) => holds(p, f)));
        if (fit !== undefined) {
          for (const used of p.using) fit.facts.forEach((f) => used.add(f));
          return fit.value.done ? fit.value.value : fit.value;
        }
      }
      return framed(lazyGen(v), { lazy: v, pass: true });
    }
    if (v instanceof Struct) {
      // A structure does not need its entries. Each is kept as written, tied to this scope,
      // and is evaluated when something reads it, at most once.
      if (settled.has(v) || built.has(v)) return v;
      const r = new Struct(v.entries.map(([k, e]) => [k, later(e, scope, "entry")] as const));
      built.add(r);
      writtenOut.add(r);
      if (programs !== undefined && programs.within === 0) programs.anew.add(r);
      return r;
    }
    if (!(v instanceof Expr)) {
      // An outcome written in a body is what a specialization left of a claim it decided. What it
      // rests on is what the answer rests on, as where the claim itself was evaluated.
      if (v instanceof Decided) v.rests.forEach(rest);
      return v; // bits, a parameter, a primitive, a quotation, an outcome, a refutation
    }

    const stored = restored.get(v);
    if (stored !== undefined) {
      stored.forEach(rest);
      return tallied(v, new Decided(TRUE, stored), []);
    }
    step();
    return needed(evaluate(v.fn, scope), scope, (fn) => {
      const s = applied(v, fn, scope);
      // While a function is specialized, what a primitive works out is a value made anew. What `get` gives is a part.
      const p = programs;
      if (p === undefined) return s;
      // What is left of an application may be something a branch around it knows the value of.
      const told = after(p.facts.length === 0 && p.asking.length === 0 ? s : after(s, (r) => (r instanceof Expr ? consulted(r) : r)), (r) => (r instanceof Expr ? after(carriedIn(r, fn, scope), (c) => (c instanceof Expr ? joinedAs(c, scope) : c)) : r));
      if (p.within > 0 || !(fn instanceof Prim || (fn instanceof KernelPrim && ANEW.has(fn.name)))) return told;
      return after(told, (r) => {
        if (r instanceof Bits || r instanceof Struct) p.anew.add(r);
        return r;
      });
    });
  };
  /**
   * The facts in force where a value was made, while a function is specialized. A value made in a branch, or
   * after a claim, is part of what that branch or what follows that claim comes to, and is reached only where
   * those facts hold. So what is left of it may rest on them and still be the one thing a run works out.
   */
  const madeKnowing = new WeakMap<Lazy, readonly Fact[]>();
  /**
   * While a function is specialized: for a refutation that a branch or a value of the body came to, the
   * expression that came to it, as written. What is left is written with that expression (`asBody`): a
   * function's body holds no refutation, and a run of it comes to the refutation where the original does.
   */
  const refutedFrom = new WeakMap<Refuted, V>();
  const refutedAs = (r: V, written: V, scope: ScopeV): void => {
    if (r instanceof Refuted && !refutedFrom.has(r)) refutedFrom.set(r, tie(written, scope, new Map()));
  };
  const lazyGen = function* (v: Lazy): Gen {
    v.busy = true;
    const mine = new Map<string, Rest>();
    let r: V;
    // A value of the program, worked out while a function is specialized: what is made meanwhile is the program's.
    const p = programs;
    const outermost = p !== undefined && p.within === 0 && ofProgram(p, v);
    const from = Lazy.made;
    if (p !== undefined && (outermost || p.within > 0)) p.within++;
    // It is worked out as it would have been before the specialization began: the conditions
    // not decided around the place that first needs it are none of its own. Counted in, they
    // left a call it makes to a function being opened as a call, and the value was not known.
    const unsureAround = unsure;
    if (outermost) unsure = 0;
    const counted = p !== undefined && p.within > 0;
    // The facts this evaluation uses are noted: its answer is kept with them.
    const used = new Set<Fact>();
    const [written, untied] = [v.written, v.untied];
    p?.using.push(used);
    const where = p !== undefined ? openWhere.get(v) : undefined;
    const wasOpened = opened;
    if (where !== undefined) opened = where.opened;
    if (where !== undefined && !outermost) unsure = Math.max(unsure, where.unsure);
    try {
      const c = framed(passGen(() => evaluate(v.written, v.scope)), { pass: true });
      c.collector = mine;
      r = yield c;
    } finally {
      opened = wasOpened;
      v.busy = false;
      if (counted) p.within--;
      if (outermost || where !== undefined) unsure = unsureAround;
      if (outermost && Lazy.made > from) notedOfProgram(p, from, Lazy.made);
      if (p !== undefined) p.using.splice(p.using.lastIndexOf(used), 1);
    }
    const born = madeKnowing.get(v);
    if (p !== undefined && used.size > 0 && !(born !== undefined && [...used].every((f) => born.includes(f)))) {
      // The answer rests on what a branch knows. The value stays as it was written, for a use
      // where that is not known.
      v.value = written;
      v.untied = untied;
      if (r instanceof Refuted || known(r)) {
        // Known, it costs a run nothing: it is kept beside the value, a value of its own, with the facts it used.
        const answer = new Lazy(r, v.scope);
        answer.done = true;
        p.answers.set(v, [...(p.answers.get(v) ?? []), { facts: [...used], value: answer }]);
        return r;
      }
      // Still not known, it would be one more thing for a run to work out beside the value
      // itself, where a use outside the branch needs that too: a run would do the work
      // twice. So the value is evaluated as it is anywhere, once, knowing nothing of the branch.
      const wasFacts = p.facts;
      p.facts = [];
      v.busy = true;
      try {
        const c = framed(passGen(() => evaluate(v.written, v.scope)), { pass: true });
        c.collector = mine;
        r = yield c;
      } finally {
        v.busy = false;
        p.facts = wasFacts;
      }
    }
    const rests = [...mine.values()];
    rests.forEach(rest);
    if (scratch !== undefined && v.serial < scratch.from) {
      const [wasRests, wasScope] = [v.rests, v.scope];
      scratch.undo.push(() => {
        [v.value, v.rests, v.scope, v.done] = [written, wasRests, wasScope, false];
        finals?.delete(v);
      });
    }
    v.rests = [...v.rests, ...rests];
    v.value = r;
    if (r instanceof Refuted && p !== undefined && !counted) refutedAs(r, written, v.scope);
    if (r instanceof Refuted || known(r)) {
      v.done = true;
      // In a run, a value that is known lets go of the scope of the call it was written in: a loop of a
      // million turns would otherwise keep a million scopes, each held by the argument of the next.
      if (p === undefined && !ahead && v.scope.params !== undefined) v.scope = NO_SCOPE;
    }
    else finals?.add(v);
    // What waited for this value in other tasks goes on.
    if (waitersOf.has(v)) woke(v, r);
    return v.done ? r : v; // Not done, it still waits. It stays one thing, so whatever is left in it is done once.
  };

  /** An application, once what is applied is known. */
  const applied = (v: Expr, fn: V, scope: ScopeV): Step => {
    if (fn instanceof Refuted) return fn;

    if (fn instanceof KernelPrim) {
      if (v.args.length !== fn.arity) return new Refuted(`"${fn.name}" takes ${fn.arity} argument(s) and was given ${v.args.length}`, undefined);
      // A field's writer: the value given, carrying the field. The value is needed; what the field holds is kept as it is.
      if (fn instanceof Writer) return after(evaluate(v.args[0], scope), (value) => (value instanceof Refuted ? value : known(value) ? written(fn, value, later(v.args[1], scope)) : programs !== undefined ? after(evaluate(v.args[1], scope), (held) => new Expr(fn, [value, held])) : new Expr(fn, [value, later(v.args[1], scope)])));
      if (fn.name === "carried") {
        // The value and the field's name are needed. What is given where the field is not carried is evaluated only then.
        return each([v.args[0], v.args[1]], scope, evaluate, ([value, name]) => {
          // While a function is specialized, a value not known that a writer of this field was applied to
          // carries what the writer wrote: it is known in that field, whatever the value comes to.
          if (programs !== undefined && known(name)) {
            // Or a field fact is in force of it: an argument that carried the field where the instance now evaluated
            // was called. Either way the one place says, and what it says is evaluated: a writer's is as written.
            const field = seen(name);
            const said = field instanceof Sym ? asked(programs, { of: value, field }) : undefined;
            if (said !== undefined) return evaluate(said.value, scope);
            // The field is one of a set of values, and which is not known here: the value handed over is noted,
            // so that the call it was handed to is carried into the branches that tell the values apart.
            if (field instanceof Sym && programs.within === 0 && typeof v.args[0] === "object" && v.args[0] !== null && (possible(programs, value, field)?.length ?? 0) > 1) metASet.add(v.args[0]);
          }
          // What is left names what is given where the field is not carried. While a function is specialized that is
          // evaluated now, ahead: left unevaluated, two readings of one field of one value would not be seen to be one.
          if ((!known(value) || !known(name)) && programs !== undefined) return after(evaluate(v.args[2], scope), (otherwise) => new Expr(fn, [value, name, otherwise]));
          if (!known(value) || !known(name)) return new Expr(fn, [value, name, later(v.args[2], scope)]);
          const field = seen(name);
          if (!(field instanceof Sym)) return new Refuted("a field is named by a symbol", name);
          return evaluate(carriedBy(value)?.get(field) ?? v.args[2], scope);
        });
      }
      // An assumption a configuration has withdrawn is not taken on trust: it is a claim.
      const withdrawn = fn.name === "assume" && (withdrawnSites.has(v.site ?? v) || withdrawnModules.has(v.owner?.module ?? ""));
      if (fn.name === "claim" || withdrawn) return hooked((ctl) => claimGen(v, fn, scope, ctl));
      if (fn.name === "assume") {
        // The claim is not evaluated. The record says who assumed it, the module whose code
        // this is, and which assumption it is: the one written here.
        const by: Rest = { kind: "assumption", by: v.owner?.module ?? "", at: out(v.site ?? v) };
        rest(by);
        return new Decided(TRUE, [by], "assumed");
      }
      if (fn.name === "if") {
        // The condition is needed; a branch is needed only if it is the one taken.
        return needed(evaluate(v.args[0], scope), scope, (condition) => {
          if (condition instanceof Refuted) return condition;
          // (A condition a branch around it knows the outcome of comes here already decided:
          // it is looked up where what is left of it is made.)
          const truth = truthOf(condition);
          if (observed() && (truth !== undefined || !known(condition))) tell(v, { kind: "branch", taken: truth === true ? "then" : truth === false ? "else" : speculative ? "both" : "neither" });
          if (truth === true) return evaluate(v.args[1], scope);
          if (truth === false) return evaluate(v.args[2], scope);
          if (known(condition)) return new Refuted("a condition that is neither true nor false", condition);
          // Specializing, both branches are evaluated though the condition is unknown. A
          // refutation inside a branch stays in that branch.
          if (speculative) {
            // Counted until both branches are evaluated. A branch that is left waiting leaves the
            // count up, and what is evaluated after it is then held to the stricter rule.
            unsure++;
            // Each branch is evaluated knowing how the condition came out.
            const p = programs;
            const before = p?.facts;
            // How many facts the side being evaluated put in force: told again when they lapse.
            let inForce = 0;
            // What is being evaluated around this conditional holds the whole of it. A fact a side learns and uses
            // is no fact the whole rests on: it is taken out of what each of those used, when the side is done.
            const around = p === undefined ? [] : [...p.using];
            const inside = (): void => {
              if (p === undefined || before === undefined) return;
              for (const f of p.facts.slice(before.length)) for (const used of around) used.delete(f);
            };
            if (p !== undefined && before !== undefined) p.facts = [...before, ...learns(p, condition, true)];
            if (p !== undefined && before !== undefined) inForce = p.facts.length - before.length;
            return after(evaluate(v.args[1], scope), (yes) => {
              if (p !== undefined && before !== undefined) {
                inside();
                lapses(condition, true, inForce);
                p.facts = [...before, ...learns(p, condition, false)];
                inForce = p.facts.length - before.length;
              }
              return after(evaluate(v.args[2], scope), (no) => {
                if (p !== undefined && before !== undefined) {
                  inside();
                  lapses(condition, false, inForce);
                  p.facts = before;
                }
                unsure--;
                if (p !== undefined) {
                  refutedAs(yes, v.args[1], scope);
                  refutedAs(no, v.args[2], scope);
                }
                found(yes, v.args[1]);
                found(no, v.args[2]);
                const [on, flipped] = choiceOf(condition);
                // A choice of true where a comparison holds and false where it does not is the comparison:
                // `same` gives a truth and nothing else.
                if (p !== undefined && truthOfComparison(on, flipped ? no : yes, flipped ? yes : no)) return on;
                // A choice between two known values may have its uses carried into its branches, each use then
                // a choice on this condition: the condition is held as one value, worked out once for them all.
                let held = on;
                if (finals !== undefined && on instanceof Expr && known(yes) && known(no) && !(yes instanceof Refuted) && !(no instanceof Refuted)) {
                  held = putOff(new Lazy(on, scope));
                  finals.add(held as Lazy);
                  heldLeft.add(held as Lazy);
                }
                return new Expr(fn, flipped ? [held, no, yes] : [held, yes, no]);
              });
            });
          }
          return new Expr(fn, [condition, later(v.args[1], scope), later(v.args[2], scope)]);
        });
      }
      if (fn.name === "block") {
        // The bindings are one group in a scope of their own: each may use any other, and
        // itself. A binding's value is evaluated when something needs it, at most once.
        const bindings = v.args[0];
        if (!(bindings instanceof Struct)) return new Refuted("a block's bindings are written as a structure", undefined);
        const inner = new ScopeV(scope);
        // The body being specialized when the block is evaluated is where its names are written out.
        // A block of specialized instances written out holds nothing of the body it is evaluated in: an instance
        // is bound outside every body, and is called from anywhere. So its names are the whole's to write out,
        // whichever body evaluates the block: a call of one that stays a call may be read from another body.
        // One that holds an unknown of a body around it (an instance of a function made there) is that body's still.
        const ofInstances = bindings.entries.length > 0 && bindings.entries.every(([, e]) => e instanceof Fn && isWrittenInstance(e) && !captures(e, []));
        if (programs !== undefined && programs.within === 0) programs.scopes.set(inner, { owner: ofInstances ? undefined : programs.current, n: ++scopesNumbered, facts: programs.facts });
        for (const [k, e] of bindings.entries) {
          const name = k === null ? undefined : seen(k);
          if (!(name instanceof Sym)) return new Refuted("each binding of a block is keyed by a symbol", undefined);
          if (inner.bindings.has(name)) return new Refuted(`the name ${name.fqn} is bound twice in one block`, undefined);
          const bound = e instanceof Fn || !(e instanceof Expr || e instanceof Sym || e instanceof Struct) ? e : putOff(new Lazy(e, inner));
          if (bound instanceof Lazy && reaching !== undefined) {
            reaching.lazies.push(bound);
            reaching.why.set(bound, "binding");
          }
          // A function bound by a block is a function met, whether or not anything reads the name.
          else if (bound instanceof Fn && reaching !== undefined) {
            const met = putOff(new Lazy(new NameRef(inner, name), inner));
            reaching.lazies.push(met);
            reaching.why.set(met, "function");
          }
          inner.bindings.set(name, { value: bound, memo: undefined, rests: [] });
        }
        return evaluate(v.args[1], inner);
      }
      if (fn.name === "put") {
        // A new structure: the old one with this entry added at its end, or put in place of the
        // entry already under that key. The value is not evaluated: an entry is evaluated when read.
        return needed(evaluate(v.args[0], scope), scope, (target) =>
          needed(evaluate(v.args[1], scope), scope, (k) => {
            if (target instanceof Refuted) return target;
            if (k instanceof Refuted) return k;
            const s = seen(target);
            if (!(s instanceof Struct)) return known(target) ? new Refuted("only a structure can be given an entry", target) : new Expr(fn, [target, k, later(v.args[2], scope)]);
            if (!known(k)) return new Expr(fn, [target, k, later(v.args[2], scope)]);
            const key = seen(k);
            const none = key instanceof Struct && key.entries.length === 0;
            if (!none && !(key instanceof Sym) && !(key instanceof Key)) return new Refuted("an entry's key is a symbol, a key, or the empty structure for none", k);
            const value = later(v.args[2], scope, "entry");
            const { items, length } = viewOf(s);
            const at = none ? -1 : placeOfKey(items, length, key);
            let made: Struct;
            if (at < 0 && items.length === length && owned.has(items)) {
              // The entry goes at the end of a list nothing else has added to: the new
              // structure shares it, and nothing is copied.
              (items as Entry[]).push([none ? null : (key as V), value]);
              made = Struct.sharing(items as Entry[], length + 1);
            } else {
              // Otherwise the entries are copied, once: an entry in the middle is put in
              // place of another, or the list has gone on past this structure's own entries.
              charge(length);
              const copy: Entry[] = items.slice(0, length);
              if (at < 0) copy.push([none ? null : (key as V), value]);
              else copy[at] = [copy[at][0], value];
              owned.add(copy);
              made = Struct.sharing(copy, copy.length);
            }
            built.add(made);
            return made;
          }),
        );
      }
      if (fn.name === "then") return hooked((ctl) => thenGen(v, fn, scope, ctl));
      if (fn.name === "also") {
        const ctl: Ctl = { boundary: true, scope };
        return framed(alsoGen(v, fn, scope, ctl), ctl);
      }
      if (fn.name === "first") {
        const ctl: Ctl = { boundary: true, scope };
        return framed(firstGen(v, fn, scope, ctl), ctl);
      }
      if (fn.name === "attempt") {
        // The budget is needed; what is attempted is evaluated inside the attempt.
        return needed(evaluate(v.args[1], scope), scope, (steps) => {
          if (steps instanceof Refuted) return steps;
          const budgetBits = seen(steps);
          if (!known(steps)) return new Expr(fn, [later(v.args[0], scope), steps]);
          if (!(budgetBits instanceof Bits)) return new Refuted("an attempt's budget is a number of steps, as bits", steps);
          return new Call(attemptGen(v, fn, steps, numberOf(budgetBits), scope), undefined);
        });
      }
      if (fn.name === "specialize") {
        return each(v.args, scope, evaluate, (args) => {
          if (!known(args[0]) || !known(args[1])) return new Expr(fn, args);
          const [f, budgetBits] = [seen(args[0]), seen(args[1])];
          if (!(budgetBits instanceof Bits)) return new Refuted("a specialization's budget is a number of steps, as bits", args[1]);
          // A primitive has no body to evaluate: it is its own specialization.
          if (f instanceof Prim || f instanceof KernelPrim) return f;
          if (!(f instanceof Fn)) return new Refuted("only a function can be specialized", args[0]);
          return specialized(f, numberOf(budgetBits), scope);
        });
      }
      if (fn.name === "sample") {
        return each(v.args, scope, evaluate, (args) => {
          if (!known(args[0]) || !known(args[1])) return new Expr(fn, args);
          const cases = seen(args[1]);
          if (!(cases instanceof Struct)) return new Refuted("the cases of a sample are a structure", args[1]);
          return new Call(sampleGen(v, fn, args, cases, scope), undefined);
        });
      }
      if (fn.name === "build") {
        return each(v.args, scope, evaluate, (args) =>
          // A description is read whole, so it is needed in full.
          after(inFull(args[0], scope), (description) => {
            const waits = (): V => new Expr(fn, args);
            if (description instanceof Refuted) return description;
            if (!knownInFull(description)) return waits();
            const built = build(description, []);
            if (built instanceof Refuted) return built;
            // A function, or a block around one: the bindings the function reads, each evaluated at most once.
            const blockOf = built instanceof Expr && built.fn === kernelPrims.get("block") && built.args.length === 2 && built.args[1] instanceof Fn;
            if (!(built instanceof Fn) && !blockOf) return new Refuted("only the description of a function can be built", args[0]);
            // A built function reads nothing from where it is built: each name the description
            // leaves free takes the value supplied for it, and one with no value is refused.
            const supplied = seen(args[1]);
            if (!(supplied instanceof Struct)) return known(args[1]) ? new Refuted("the names supplied to build are a structure keyed by symbols", args[1]) : waits();
            const values = new Map<Sym, V>();
            for (const [k, e] of supplied.entries) {
              const name = k === null ? undefined : seen(k);
              if (!(name instanceof Sym)) return new Refuted("the names supplied to build are a structure keyed by symbols", args[1]);
              values.set(name, e);
            }
            const whole = supply(built, values, new Set());
            const missing = freeNames(whole, new Set(), [], new Map());
            if (missing.length > 0) return new Refuted(`the description leaves ${missing.map((m) => m.fqn).join(", ")} free, and no value was supplied`, undefined);
            // What is built is the builder's: it takes the mark of the code that called `build`.
            if (v.owner !== undefined) markAll(whole, v.owner.module, v.owner.fn, new Set());
            return whole instanceof Fn ? close(whole, scope) : evaluate(whole, scope);
          }),
        );
      }
      return each(v.args, scope, evaluate, (args) => fielded(fn, args, computed(v, fn, args, scope), scope));
    }

    if (fn instanceof Fn) {
      // A composed function's arguments are not evaluated here. Each goes into the body as
      // it was written, and is evaluated when something in the body needs it.
      const identity = moduleIds.get(fn);
      if (identity !== undefined) {
        // Calling a module function instantiates it. It is handed its capabilities and inputs;
        // the kernel supplies each module it imports, by the identity declared, so nobody can
        // connect it to another. The module instantiates its imports itself, in its body.
        const declares = moduleDeclares.get(fn);
        const handed = fn.params.map((_, i) => i).filter((i) => declares === undefined || declares[i].role !== "module");
        if (handed.length !== v.args.length)
          return new Refuted(`a module of ${handed.length} capability and input parameter(s) was given ${v.args.length} argument(s)`, undefined);
        const args: V[] = [];
        handed.forEach((i, j) => (args[i] = later(v.args[j], scope)));
        for (let i = 0; i < fn.params.length; i++) {
          const d = declares?.[i];
          if (d === undefined || d.role !== "module") continue;
          const imported = d.identity === undefined ? undefined : modulesById.get(d.identity);
          if (imported === undefined) return new Refuted(`the module ${d.name}, which it imports, is not loaded`, undefined);
          args[i] = imported;
        }
        // One instance for each distinct set of arguments: its statements happen once.
        const all = instancesOf.get(fn) ?? [];
        let instance = all.find((x) => x.args.every((a, i) => sameInformation(a, args[i])));
        if (instance === undefined) {
          instance = { args, value: new Lazy(substitute(fn.body, new Map(fn.params.map((p, i) => [p, args[i]] as const)), new Map()), scope) };
          instancesOf.set(fn, [...all, instance]);
          // An instance made ahead of what is done is not one a run may find: it is dropped when that evaluation ends.
          reaching?.instances.push({ fn, instance });
        }
        // A module's function is a function called.
        reaching?.opened.add(fn);
        return evaluate(instance.value, scope);
      }
      if (fn.params.length !== v.args.length)
        return new Refuted(`a function of ${fn.params.length} parameter(s) was given ${v.args.length} argument(s)`, undefined);
      const given = v.args.map((a) => {
        const l = later(a, scope);
        // An argument that is one step of work on values already known is evaluated now: a
        // loop's counter or total then never grows into a chain of work put off. It has no
        // effect, and a refutation it comes to is held until something needs the argument.
        // The test reads the expression as written: a name is not a known value, tied or not.
        if (l instanceof Lazy && oneStep(l.written, scope.params)) {
          collectors.push(new Map());
          try {
            run(evaluate(l, scope));
          } finally {
            collectors.pop();
          }
        }
        return l;
      });
      const env = new Map(fn.params.map((p, i) => [p, given[i]] as const));
      // Ahead of what is done, a function already being opened ahead is not opened again,
      // whatever it is given: the call stays in the residual. Evaluation ahead only finds a
      // refutation early, and a loop that carries state would otherwise never end.
      // A speculative evaluation is otherwise: it has a budget, and it must find what a run would find. There a
      // call stays a call only under a condition it could not decide, where a run might
      // not make it. A call a run would make is opened as a run would open it, a function that
      // calls itself among them, so a claim that rests on such a call is decided or refuted.
      // A specialization is held to the same, and a call it leaves goes to a specialized instance: see `specializedFor`.
      // In a value left unevaluated (`forcing`), a call of a function in a ring of calls is such a call,
      // whether or not the function is being opened: nothing there decides a condition, and opening
      // each function of the ring until it closes follows every way round it. A function in no ring
      // is opened there as anywhere (docs/records/book-pass/what-is-known.md, sections 22.10 to 22.12).
      const leftAsCall = ahead && ((reaching === undefined && finals === undefined) || unsure > 0) && ((isOpening(fn) && unsure > unsureWhenOpened(fn)) || isWrittenInstance(fn) || (forcing && programs !== undefined && programs.within === 0 && inRingOfCalls(fn)));
      // While a host listens, the end of the call is told too, with the value its body gave: the call is kept
      // open until then, where otherwise a call that is the value of its caller's body keeps nothing
      // (docs/records/book-pass/told-to-an-observer.md, section 2.3). A call refuted on the way has no end told.
      const telling = observed() && !leftAsCall;
      if (telling) tell(v, { kind: "call", function: out(fn), arguments: given.map((a) => out(a as V)) });
      const ended = (body: Step, inner?: ScopeV): Step => {
        if (!telling) return body;
        const end = (value: V): V => {
          if (!(value instanceof Refuted)) tell(v, { kind: "result", function: out(fn), value: out(value) });
          return value;
        };
        // The frame that waits for the body says which call it keeps open, for a host that asks what is open.
        return body instanceof Call ? framed(afterGen(body, end), { open: { fn, call: v, given, inner, site: scope } }) : end(body);
      };
      if (!leftAsCall) reaching?.opened.add(fn);
      // The body is evaluated from `run`, in place of this call: a function that calls itself
      // as the value of its body goes round with no frame kept for each turn.
      // In a run the arguments are put in nowhere: a parameter is looked up when it is evaluated.
      // Ahead of a run, and specializing, what is evaluated is looked into as well, and the arguments are put in at once.
      if (!ahead) {
        // The body is evaluated as written, in a scope that holds what its parameters were given. The scope's parent
        // is the parent of the caller's own call: a chain of calls does not keep a chain of scopes.
        const home = scope.call === undefined ? scope : scope.call.parent;
        const inner = new ScopeV(home, env);
        const opened = (): Step => ended(bounce(() => evaluate(fn.body, inner)), inner);
        return enter === undefined || telling || attempts > 0 || pauseAt !== Infinity ? opened() : entered(enter, fn, given, scope, opened);
      }
      if (leftAsCall) return programs !== undefined && programs.within === 0 ? specializedFor(programs, fn, given, scope, v.fn, v) : new Expr(fn, given);
      const opening = ended(new Call(openingGen(fn, () => evaluate(substitute(fn.body, env, new Map()), scope), given), undefined));
      // A call handed a conditional not decided, whose branches carry different values of a field the body read
      // (docs/records/book-pass/conforming-type.md, sections 22.4 and 24). The body could not know which, so the
      // call is evaluated once more as the conditional of the two calls, on the conditional's own condition:
      // each is then met in its branch, handed what that branch gives. Only the call the argument was written
      // at is carried: a call inside it that hands the argument on is evaluated again with it.
      if (programs === undefined || programs.within !== 0 || !fieldsExist()) return opening;
      return after(opening, (value) => {
        if (value instanceof Refuted) return value;
        for (let i = 0; i < given.length; i++) {
          const l = given[i];
          if (l === v.args[i] || typeof l !== "object" || l === null || !metASet.has(l)) continue;
          const choice = leftOf(l);
          if (!(choice instanceof Expr) || leftOf(choice.fn) !== IF || choice.args.length !== 3) continue;
          const handed = (branch: V): V[] => given.map((g, j) => (j === i ? branch : g));
          return evaluate(new Expr(IF as V, [choice.args[0], new Expr(v.fn, handed(choice.args[1])), new Expr(v.fn, handed(choice.args[2]))]), scope);
        }
        return value;
      });
    }
    if (!(fn instanceof Prim)) {
      if (known(fn)) return new Refuted("a call on something that is not a function", fn);
      const given = v.args.map((a) => later(a, scope));
      // While a function is specialized, a call of a conditional not decided is the conditional of the two calls:
      // the condition is evaluated once and first either way, and an argument is evaluated when needed. Each
      // call is then met in its branch, knowing the condition (docs/records/book-pass/what-is-known.md, section 16).
      const chosen = programs !== undefined && programs.within === 0 ? leftOf(fn) : undefined;
      const head = chosen instanceof Expr ? leftOf(chosen.fn) : undefined;
      if (chosen instanceof Expr && head instanceof KernelPrim && head.name === "if" && chosen.args.length === 3)
        return evaluate(new Expr(head, [chosen.args[0], new Expr(chosen.args[1], given), new Expr(chosen.args[2], given)]), scope);
      // And a call of one thing after another is the first, and then the call of the second: after a claim, knowing it.
      if (chosen instanceof Expr && head instanceof KernelPrim && head.name === "then" && chosen.args.length === 2)
        return evaluate(new Expr(head, [chosen.args[0], new Expr(chosen.args[1], given)]), scope);
      return new Expr(fn, given);
    }
    // A primitive function needs every argument, in full: its host code cannot evaluate, so
    // a structure it is handed has every entry evaluated first. The arguments are started
    // left to right, and none waits for one before it: where one waits on a late answer, an
    // effect in a later one is performed all the same. Need and `then` order effects.
    return each(v.args, scope, inFull, (args) => {
      if (fn.declaration.arity !== args.length)
        return new Refuted(`a primitive of ${fn.declaration.arity} parameter(s) was given ${args.length} argument(s)`, undefined);
      if (!args.every(knownInFull)) return new Expr(fn, args);
      const d = fn.declaration;
      if (ahead && d.purity === "effectful") return new Expr(fn, args);
      let what = restOfPrimitive.get(d);
      if (what === undefined) restOfPrimitive.set(d, (what = d.purity === "pure" ? { kind: "primitive", hash: d.hash, name: d.name } : { kind: "capability", capability: d.capability, part: d.part }));
      rest(what);
      if (d.purity === "effectful" && withoutEffects > 0) throw new NotAhead();
      if (d.purity === "effectful" && observed()) tell(v, { kind: "effect", capability: d.capability, operation: d.part });
      const before = running;
      running = d.purity === "effectful" ? what : undefined;
      let r: V;
      try {
        r = into(d.run(args.map(out), context), "what a primitive returned");
      } catch (e) {
        if (e instanceof Refusal) return new Refuted(e.reason, undefined);
        throw e;
      } finally {
        running = before;
      }
      return r instanceof CellV ? r : fielded(fn, args, asData(r, "what a primitive returned"), scope);
    });
  };

  /** A call that something else may answer. `machine` evaluates it here. */
  const entered = (enter: Enter, fn: Fn, given: readonly V[], scope: ScopeV, machine: () => Step): Step => {
    const r = enter(fn, writtenOf(fn), given, 0);
    if (r === undefined) return machine();
    if (!(r instanceof Needed)) return evaluate(r, scope);
    const ctl: Ctl = {};
    return framed(enteredGen(enter, fn, given, scope, machine, r, ctl), ctl);
  };
  /**
   * What is needed is worked out here, and only where that performs nothing and waits for nothing. Else the
   * machine evaluates the call: it starts what a primitive takes together, and orders what is performed.
   */
  const enteredGen = function* (enter: Enter, fn: Fn, given: readonly V[], scope: ScopeV, machine: () => Step, first: Needed, ctl: Ctl): Gen {
    const waits = new Refuted("it would wait", undefined);
    let r: V | Needed | undefined = first;
    for (let turn = 1; r instanceof Needed; turn++) {
      const { value: needed, givenUp }: Needed = r;
      withoutEffects++;
      ctl.onSuspend = () => waits;
      try {
        const s = evaluate(needed, scope);
        if (s instanceof Call) yield s;
      } catch (e) {
        if (!(e instanceof NotAhead || (e instanceof Signal && e.value === waits))) throw e;
        givenUp();
        return machine();
      } finally {
        withoutEffects--;
        ctl.onSuspend = undefined;
      }
      if (!needed.done || needed.value instanceof Refuted) {
        givenUp();
        return machine();
      }
      r = enter(fn, writtenOf(fn), given, turn);
    }
    return r === undefined ? machine() : evaluate(r, scope);
  };

  /**
   * What a primitive function gave, with the fields its rules give it. Until a field is
   * registered this is one test. A rule is evaluated to its end here, as an argument of one
   * step is: it is pure, and it has a budget.
   */
  const fielded = (fn: V, args: readonly V[], s: Step, scope: ScopeV): Step =>
    !asksRules(fn, args)
      ? s
      : after(s, (given) =>
          ruled(fn, args, given, (e) => {
            collectors.push(new Map());
            try {
              return run(evaluate(e, scope));
            } finally {
              collectors.pop();
            }
          }),
        );

  const claimGen = function* (v: Expr, fn: KernelPrim, scope: ScopeV, ctl: Ctl): Gen {
    const site = v.site ?? v;
    // A claim made to wait is counted as waiting, once, until it is decided.
    let waits = false;
    ctl.onSuspend = () => {
      if (!waits) {
        waits = true;
        tell(site, { kind: "claim", outcome: "waiting" });
        tallyOf(site);
        waitingAt.set(site, (waitingAt.get(site) ?? 0) + 1);
      }
      return undefined;
    };
    const mine = new Map<string, Rest>();
    const c = framed(passGen(() => needStep(evaluate(v.args[0], scope), scope)), undefined);
    c.collector = mine;
    const claimed: V = yield c;
    ctl.onSuspend = undefined;
    if (waits) waitingAt.set(site, (waitingAt.get(site) ?? 1) - 1);
    const rests = [...mine.values()];
    rests.forEach(rest);
    if (claimed instanceof Refuted) return tallied(v, claimed, rests);
    // What decides the claim answered that it cannot tell: the claim is done, and undecided.
    const told = through(claimed);
    if (told instanceof Decided && told.outcome === "undecided") return tallied(v, new Decided(told.inner, [{ kind: "kernel", variant: VARIANT }, ...rests], "undecided", told.reason), rests);
    if (truthOf(claimed) === true) {
      // A claim that rests on an assumption is no stronger than assumed.
      // And one that rests on a sample is no stronger than sampled.
      const assumed = rests.some((r) => r.kind === "assumption");
      const sampled = rests.some((r) => r.kind === "kernel" && r.sampled !== undefined);
      return tallied(v, new Decided(seen(claimed), [{ kind: "kernel", variant: VARIANT }, ...rests], assumed ? "assumed" : sampled ? "sampled" : "decided"), rests);
    }
    if (known(claimed)) return tallied(v, new Refuted("a claim that is not true", claimed), rests);
    return tallied(v, new Expr(fn, [claimed]), rests);
  };
  const thenGen = function* (v: Expr, fn: KernelPrim, scope: ScopeV, ctl: Ctl): Gen {
    // The first is over, and only then the second. Over means its value is known and
    // nothing that evaluating it started still goes on: a caller who writes `then` cannot
    // see what a function it calls left going. When the first is made to wait, the second is
    // evaluated ahead with no effect performed, once, so a refutation in it is found now.
    const group: MGroup = groupOf.get(v) ?? { pending: new Set(), refuted: undefined };
    let looked: V | undefined;
    ctl.onSuspend = () => {
      if (looked !== undefined) return undefined;
      looked = aheadOf(v.args[1], scope, ctl);
      return looked instanceof Refuted ? looked : undefined;
    };
    let first: V;
    try {
      const c = framed(passGen(() => evaluate(v.args[0], scope)), undefined);
      c.group = group;
      first = yield c;
      for (;;) {
        // A refutation in what the first started is a refutation of the first.
        const wrong = first instanceof Refuted ? first : group.refuted;
        if (wrong !== undefined) {
          ctl.onSuspend = undefined;
          unheld(ctl);
          return new Call(lookAheadGen(v.args[1], scope, wrong), undefined);
        }
        if (ahead) break;
        if (awaited(first) !== undefined) first = yield framed(needGen(first, scope, evaluate), { pass: true });
        else if (group.pending.size > 0) yield waitFor(group);
        else break;
      }
    } catch (e) {
      if (e instanceof Signal) return e.value;
      throw e;
    }
    ctl.onSuspend = undefined;
    if (known(first) && group.pending.size === 0) {
      unheld(ctl);
      return evaluate(v.args[1], scope);
    }
    // The first rests on something no answer will come for: what is left is an expression.
    let second: V;
    if (looked !== undefined) second = looked;
    else {
      const before = ahead;
      ahead = true;
      // While a function is specialized, what follows a claim is evaluated knowing the claim,
      // as a branch knows its condition: it is reached only where the claim held.
      const p = programs;
      const known_before = p?.facts;
      const claim = leftOf(first);
      const claimed = p !== undefined && known_before !== undefined && claim instanceof Expr && leftOf(claim.fn) === CLAIM ? claim.args[0] : undefined;
      if (p !== undefined && known_before !== undefined && claimed !== undefined) p.facts = [...known_before, ...learns(p, claimed, true)];
      try {
        const s = evaluate(v.args[1], scope);
        second = s instanceof Call ? yield s : s;
      } finally {
        ahead = before;
        if (p !== undefined && known_before !== undefined) {
          if (claimed !== undefined) lapses(claimed, true, p.facts.length - known_before.length);
          p.facts = known_before;
        }
      }
    }
    if (second instanceof Refuted) return second;
    const left = new Expr(fn, [first, second instanceof Lazy || !(second instanceof Expr || second instanceof NameRef) ? second : later(second, scope, "kept")]);
    groupOf.set(left, group);
    return left;
  };
  const alsoGen = function* (v: Expr, fn: KernelPrim, scope: ScopeV, ctl: Ctl): Gen {
    // The first is started, and then the second; the second does not wait for the first.
    const s1 = evaluate(v.args[0], scope);
    let first: V = s1 instanceof Call ? yield s1 : s1;
    ctl.boundary = false;
    if (first instanceof Refuted) return new Call(lookAheadGen(v.args[1], scope, first), undefined);
    if (known(first)) return evaluate(v.args[1], scope);
    if (!ahead) {
      // The first waits for an answer that will come: it is a task.
      const slot = first instanceof Lazy && taskOf.get(first)?.slot === first ? first : awaited(first) !== undefined ? spawn(first, scope) : undefined;
      ctl.holds = slot === undefined ? undefined : [slot];
      if (slot !== undefined && claimWaits(taskOf.get(slot))) {
        // A claim that waits holds what is written after it: no effect of it is performed
        // until the claim is decided. It is evaluated ahead, so a refutation in it is found now.
        const looked = aheadOf(v.args[1], scope, ctl);
        if (looked instanceof Refuted) return looked;
        first = yield framed(needGen(slot, scope, evaluate), { pass: true });
        ctl.holds = undefined;
        unheld(ctl);
        if (first instanceof Refuted) return new Call(lookAheadGen(v.args[1], scope, first), undefined);
        if (known(first)) return evaluate(v.args[1], scope);
      } else if (slot !== undefined) {
        // Nothing holds the second. Its value is the whole's, and the first goes on as work
        // of this evaluation. A refutation of the first while the second is worked out is
        // the whole's.
        ctl.watch = [slot];
        let second: V;
        try {
          const s = evaluate(v.args[1], scope);
          second = s instanceof Call ? yield s : s;
          // A second that itself waits is not the whole's value yet: both go on, and the first is still watched.
          while (awaited(second) !== undefined && !slot.done) second = yield framed(needGen(second, scope, evaluate), { pass: true });
        } catch (e) {
          if (e instanceof Signal) return new Call(lookAheadGen(v.args[1], scope, e.value), undefined);
          throw e;
        }
        ctl.watch = undefined;
        if (second instanceof Refuted) return second;
        if (slot.done && slot.value instanceof Refuted) return slot.value;
        const t = taskOf.get(slot);
        if (t !== undefined) detach(t);
        ctl.holds = undefined;
        return second;
      }
    }
    // The first rests on something no answer will come for. A claim that waits holds what
    // is written after it.
    const held = heldByClaim(first);
    const before = ahead;
    if (held) ahead = true;
    let second: V;
    try {
      const s = evaluate(v.args[1], scope);
      second = s instanceof Call ? yield s : s;
    } finally {
      ahead = before;
    }
    if (second instanceof Refuted) return second;
    if (!held && !ahead && known(second)) return second;
    return new Expr(fn, [first, second instanceof Lazy || !(second instanceof Expr || second instanceof NameRef) ? second : later(second, scope, "kept")]);
  };
  // ---- What a branch learns from its condition -------------------------------------------
  //
  // While a function is specialized and both branches of a conditional are evaluated, each
  // knows how the condition came out. A fact is one such thing: that an expression has a
  // value. In the branch where the condition held, the condition is true, and where it is an
  // equality with a known value, the other side is that value. In the other branch the
  // condition is false, and nothing more is concluded.
  //
  // Two expressions are the same where what is left of them has the same content. Equality
  // is the same either way round, and nothing else is. Only an expression that performs
  // nothing can be learned about: one of pure primitives over parameters, known values and
  // such expressions. Reading a cell is no effect: a cell is filled once.
  //
  // An answer is kept with the facts it used. A value evaluated in a branch may have used
  // what the branch knows; its answer then serves only where those facts hold, and elsewhere
  // the value is evaluated again. A value that used none has one answer, as it always had.

  /** A number for each object, and one for each shape: two expressions of one content have one key. */
  const numbered = new WeakMap<object, number>();
  const shapes = new Map<string, number>();
  let numbers = 0;
  const numberOfObject = (o: object): number => {
    let n = numbered.get(o);
    if (n === undefined) numbered.set(o, (n = ++numbers));
    return n;
  };
  const numberOfShape = (text: string): number => {
    let n = shapes.get(text);
    if (n === undefined) shapes.set(text, (n = ++numbers));
    return n;
  };
  /** The kernel's primitives that compute and do nothing else, for this purpose: those of one step, and reading a part and choosing. */
  const PERFORMS_NOTHING = new Set(["join", "length", "slice", "same", "count", "kind", "key", "symbol", "spelling", "get", "if", "carried", "refuse"]);
  /** Whether a function, as `leftOf` finds it, computes and does nothing else: a primitive declared pure, or one of the kernel's that performs nothing. */
  const performsNothing = (f: V | undefined): f is Prim | KernelPrim => (f instanceof Prim && f.declaration.purity === "pure") || (f instanceof KernelPrim && (PERFORMS_NOTHING.has(f.name) || f instanceof Writer));
  /**
   * Notes in `empty` that an expression comes out empty for good. That is so where its function is there and
   * performs something (`part` is left out), or where the part that came out empty is itself noted so. An expression
   * that came out empty for want of an answer that may yet come (a function or a part not yet evaluated) is not noted.
   */
  const noteEmpty = (empty: WeakSet<Expr>, x: Expr, part?: V): void => {
    if (part === undefined) {
      if (leftOf(x.fn) !== undefined) empty.add(x);
      return;
    }
    const left = leftOf(part);
    if (left instanceof Expr && empty.has(left)) empty.add(x);
  };
  /** Through the values evaluated ahead: what is left of one, or its value. One not yet evaluated is not seen through. */
  const leftOf = (v: V): V | undefined => {
    let x = v;
    while (x instanceof Lazy) {
      if (!x.done && !finals?.has(x) && !heldLeft.has(x)) return undefined;
      x = x.value;
    }
    return x instanceof Decided ? leftOf(x.inner) : x;
  };
  /**
   * The key of an expression's content, or nothing where it may perform something or is not yet evaluated.
   *
   * The walk keeps a stack of its own (B-207), so an expression's depth costs memory and not the host's
   * stack, and there is no count of levels. A key once found is kept with the expression (`keys`). So is
   * an expression that can never have one (`unkeyed`): it performs something, or holds a part
   * that does. Without these, each expression of a deep chain would be walked to the bottom again.
   *
   * Parked for the maintainer: an expression with no key for want of an answer that may yet come (its
   * function or a part is not yet evaluated) is kept in neither, so a deep chain above such a part is
   * walked down to it from every level, and the work grows with the square of the depth. No program
   * tried leaves such a part under a deep chain: the oracle's chains, and chains over an undecided
   * choice, grow in step with the depth. A memo that is right would hold the part it waits for and
   * lapse when that part is evaluated (`done`, or in `finals`).
   */
  const keyOf = (p: NonNullable<typeof programs>, v: V): number | undefined => {
    const x = leftOf(v);
    if (x instanceof Expr) {
      const kept = p.keys.get(x);
      if (kept !== undefined) return kept;
    }
    return walked(keyOfWalk(p, v));
  };
  const keyOfWalk = function* (p: NonNullable<typeof programs>, v: V): Walk<number | undefined> {
    const content = yield* answer(contentKeyOfWalk(p, v));
    if (content !== undefined) return content;
    // What is left of a value may be something with no content to compare: a call left as a
    // call, say. The value is still one value, evaluated once: it is itself wherever it is read.
    let [x, innermost]: [V, Lazy | undefined] = [v, undefined];
    while (x instanceof Lazy && (x.done || finals?.has(x) || heldLeft.has(x))) [innermost, x] = [x, x.value];
    return innermost !== undefined && !(x instanceof Lazy) ? numberOfObject(innermost) : undefined;
  };
  const contentKeyOfWalk = function* (p: NonNullable<typeof programs>, v: V): Walk<number | undefined> {
    const x = leftOf(v);
    if (x === undefined) return undefined;
    // A value that carries a field is not the value that carries none: now that reading a field can be learned about, the two are told apart.
    if (x instanceof Bits) return x.bitLength <= 512 && x.whole && x.fields === undefined ? numberOfShape(`b${x.bitLength}:${Array.from(x.bytes).join(",")}`) : numberOfObject(x);
    // The empty structure is written wherever nothing is given, and is one content each time.
    if (x instanceof Struct && x.entries.length === 0 && x.fields === undefined) return numberOfShape("empty");
    if (x instanceof Sym) return numberOfShape(`s${x.fqn}`);
    // A refutation left in a branch: two with one reason and nothing refuted are one content.
    if (x instanceof Refuted) return x.about === undefined ? numberOfShape(`r${x.reason}`) : numberOfObject(x);
    if (x instanceof Param) {
      // A specialized instance's own unknown stands, for the call it was made at, for what it was given there:
      // so what the caller's branch knows of that is known of it. What it stands for was evaluated before the
      // instance was made, so the walk goes down and not round (see `saidWalk`).
      const given = p.standsFor.get(x);
      return (given === undefined ? undefined : yield* answer(keyOfWalk(p, given))) ?? numberOfObject(x);
    }
    if (x instanceof Prim || x instanceof KernelPrim || x instanceof Struct || x instanceof Fn || x instanceof Key || x instanceof CellV || x instanceof Quoted) return numberOfObject(x);
    if (!(x instanceof Expr)) return undefined;
    const kept = p.keys.get(x);
    if (kept !== undefined) return kept;
    if (p.unkeyed.has(x)) return undefined;
    const f = leftOf(x.fn);
    if (!performsNothing(f)) {
      noteEmpty(p.unkeyed, x);
      return undefined;
    }
    const parts: number[] = [];
    for (const a of x.args) {
      const k = yield* answer(keyOfWalk(p, a));
      if (k === undefined) {
        noteEmpty(p.unkeyed, x, a);
        return undefined;
      }
      parts.push(k);
    }
    // Equality is the same either way round.
    if (f instanceof KernelPrim && f.name === "same") parts.sort((m, n) => m - n);
    const key = numberOfShape(`(${numberOfObject(f)} ${parts.join(" ")})`);
    p.keys.set(x, key);
    return key;
  };
  /** Tells a host that listens one thing the specializer did. Called only where `observed()`: what is told is put together only then. */
  const did = (part: V, what: Specializing): void => tell(part, { kind: "specializing", did: what });
  const factTold = (f: Fact): FactTold => ({ about: out(f.about), value: out(f.value), values: [out(f.value)], ...(f.field === undefined ? {} : { field: f.field.fqn }) });
  /** What a branch or a claim learns, told to a host that listens. */
  const learns = (p: NonNullable<typeof programs>, condition: V, held: boolean): Fact[] => {
    const facts = learnt(p, condition, held);
    if (observed()) did(condition, { what: "learnt", condition: out(leftOf(condition) ?? condition), held, facts: facts.length });
    return facts;
  };
  /** Tells a host that listens that what a branch or a claim learnt is in force no longer. */
  const lapses = (condition: V, held: boolean, facts: number): void => {
    if (observed()) did(condition, { what: "lapsed", condition: out(leftOf(condition) ?? condition), held, facts });
  };
  /** What a branch learns: from the condition as it was left, and how it came out. */
  const learnt = (p: NonNullable<typeof programs>, condition: V, held: boolean): Fact[] => {
    const c = leftOf(condition);
    if (!(c instanceof Expr)) return [];
    const facts: Fact[] = [];
    const key = keyOf(p, c);
    if (key !== undefined) facts.push({ key, value: held ? TRUE : FALSE, about: c });
    const f = leftOf(c.fn);
    // That two values are the same bits says nothing of what each carries: where a field is
    // registered, what is not known is not taken to be the value it was found equal to.
    if (f instanceof KernelPrim && f.name === "same" && held && c.args.length === 2 && !fieldsExist()) {
      const [a, b] = [leftOf(c.args[0]), leftOf(c.args[1])];
      for (const [value, other] of [[a, b], [b, a]] as const) {
        if (value === undefined || other === undefined || !(value instanceof Bits || value instanceof Sym || value instanceof Quoted) || known(other)) continue;
        const k = keyOf(p, other);
        if (k !== undefined) facts.push({ key: k, value, about: other });
      }
    }
    // A truth that carries a field is the truth it was written on: what is learned of the one is learned of the other.
    if (f instanceof Writer && c.args.length === 2) facts.push(...learnt(p, c.args[0], held));
    // `a != b` is written as a choice between false and true on `a == b`: what is learned of it is learned of the equality.
    if (f instanceof KernelPrim && f.name === "if" && c.args.length === 3) {
      const [yes, no] = [leftOf(c.args[1]), leftOf(c.args[2])];
      const [y, n] = [yes === undefined ? undefined : truthOf(yes), no === undefined ? undefined : truthOf(no)];
      if (y !== undefined && n !== undefined && y !== n) facts.push(...learnt(p, c.args[0], held === y));
    }
    return facts;
  };
  /**
   * The values that hold an expression left, made to hold it once for all its uses. Such a value
   * is seen through wherever it is met: in the body that made it, and in a function made inside
   * that body, to which a value of the body is otherwise a value not yet known.
   */
  const heldLeft = new WeakSet<Lazy>();
  /** For each body being specialized, the expressions left in it so far, by the key of their content. */
  const joinedIn = new WeakMap<object, Map<number, { readonly one: Lazy; readonly facts: readonly Fact[] }>>();
  /** A structure known in part, as a specialized instance holds it: its unknowns, one for each entry not known. */
  const templates = new WeakMap<Struct, Param[]>();
  /** The specialized instance each unknown made for one is an unknown of. */
  const unknownOf = new WeakMap<Param, object>();
  const MIXED = { mixed: true };
  const bodyOfLeft = new WeakMap<object, object | null>();
  /**
   * The body an expression left can be written in: the specialized instance whose unknowns it
   * holds, or nothing where it holds none of any instance. One that holds the unknowns of two
   * is written in neither.
   */
  const bodyOf = (v: V, depth: number): object | null => {
    const x = leftOf(v);
    if (x instanceof Param) return unknownOf.get(x) ?? null;
    if (x === undefined) return MIXED;
    if (!(x instanceof Expr || (x instanceof Struct && !settled.has(x)) || x instanceof Fn)) return null;
    const had = bodyOfLeft.get(x);
    if (had !== undefined) return had;
    if (depth > 200) return MIXED;
    let body: object | null = null;
    for (const part of x instanceof Expr ? [x.fn, ...x.args] : x instanceof Fn ? [x.body] : x.entries.map(([, e]) => e)) {
      const b = bodyOf(part, depth + 1);
      if (b === null || b === body) continue;
      body = body === null ? b : MIXED;
      if (body === MIXED) break;
    }
    bodyOfLeft.set(x, body);
    return body;
  };
  /**
   * Equal expressions joined. An expression left that has the content of one left before in
   * the same body is that one: both are one value, worked out once wherever the function made
   * is run. Only an expression that performs nothing has a content to compare.
   */
  const joinedAs = (r: Expr, scope: ScopeV): V => {
    const p = programs;
    if (p === undefined || p.within > 0 || finals === undefined) return r;
    // An expression over plain parts costs no more worked out twice than held and read twice.
    if (!r.args.some((a) => leftOf(a) instanceof Expr)) return r;
    const key = walked(contentKeyOfWalk(p, r));
    if (key === undefined) return r;
    const within = bodyOf(r, 0);
    if (within === MIXED) return r;
    const body = within ?? p;
    let had = joinedIn.get(body);
    if (had === undefined) joinedIn.set(body, (had = new Map()));
    // It is the one left before only where that one was left knowing no more than is known here: then,
    // wherever this one is worked out, that one's place was reached. Two in the two branches of a test
    // are each worked out at most once as they stand, and holding them as one would only cost.
    const before = had.get(key);
    if (before !== undefined && before.facts.every((f, i) => p.facts[i] === f)) return before.one;
    const one = new Lazy(r, scope);
    finals.add(one);
    heldLeft.add(one);
    if (before === undefined) had.set(key, { one, facts: p.facts });
    return one;
  };
  const IF = kernelPrims.get("if");
  /** The kernel's own primitives a use of which is carried into the branches of a choice: each needs its arguments and works out a value from them alone. */
  const CARRIED = new Set(["get", "same", "length", "kind", "count"]);
  /**
   * A use of a choice carried into its branches. Where a primitive that needs its arguments
   * is applied to a choice not yet decided, both of whose branches are known, and all else it
   * is given is known, the primitive is worked out for each branch: what is left is the choice
   * between the two answers, or the one answer where a branch around this use knows how the
   * choice's condition came out. Where either branch does not come to a known value, the
   * application is left as it was.
   */
  const carriedIn = (r: Expr, fn: V, scope: ScopeV): Step => {
    if (!((fn instanceof KernelPrim && CARRIED.has(fn.name)) || (fn instanceof Prim && fn.declaration.purity === "pure")) || leftOf(r.fn) !== fn) return r;
    // An argument that is a choice on a condition decided here is the side the condition chooses: where a use
    // was carried into the sides of a choice, the choice met again in a side is that side.
    if (programs !== undefined && programs.facts.length > 0) {
      for (let i = 0; i < r.args.length; i++) {
        const x = leftOf(r.args[i]);
        if (!(x instanceof Expr) || leftOf(x.fn) !== IF || x.args.length !== 3) continue;
        const how = consulted(x.args[0]);
        const truth = how === x.args[0] ? undefined : truthOf(how);
        if (truth === undefined) continue;
        return applied(new Expr(fn, r.args.map((a, j) => (j === i ? x.args[truth ? 1 : 2] : a))), fn, scope);
      }
    }
    let at = -1;
    for (let i = 0; i < r.args.length; i++) {
      if (known(r.args[i])) continue;
      const x = leftOf(r.args[i]);
      if (at >= 0 || !(x instanceof Expr) || leftOf(x.fn) !== IF || x.args.length !== 3) return r;
      at = i;
    }
    if (at < 0) return r;
    const choice = leftOf(r.args[at]) as Expr;
    const [yes, no] = [leftOf(choice.args[1]), leftOf(choice.args[2])];
    if (yes === undefined || no === undefined || yes instanceof Refuted || no instanceof Refuted) return r;
    // A read of a choice between two structures written, by a key that is known, is the choice between what each
    // holds there, whatever is known of that: the parts are read where they are, and no structure is made to read them from.
    // A side that is itself such a choice is read the same way, to a few levels.
    const readable = (x: V | undefined, depth: number): boolean =>
      x instanceof Struct ? known(x) || writtenOut.has(x) : x instanceof Expr && depth < 4 && leftOf(x.fn) === IF && x.args.length === 3 && readable(leftOf(x.args[1]), depth + 1) && readable(leftOf(x.args[2]), depth + 1);
    const reads = fn instanceof KernelPrim && (fn.name === "get" || fn.name === "count") && at === 0 && readable(yes, 0) && readable(no, 0);
    if (!reads && (!known(yes) || !known(no))) return r;
    // What comes of a branch is a value made anew, as what any primitive works out is: which branch it came of is not the program's to know.
    const p = programs;
    const anew = (x: V): V => {
      if (p === undefined || p.within > 0) return x;
      const made = x instanceof Bits && !p.anew.has(x) ? keep(x, new Bits(x.bytes, x.bitLength)) : x;
      if (made instanceof Bits || made instanceof Struct) p.anew.add(made);
      return made;
    };
    const one = (x: V): Step => after(applied(new Expr(fn, r.args.map((a, i) => (i === at ? x : a))), fn, scope), (got) => (got instanceof Lazy || got instanceof Refuted ? got : anew(got)));
    // Only a plain value is carried: bits, a symbol. A structure chosen stays a choice, and what reads it carries its own use.
    const plain = (x: V): boolean => { const y = seen(x); return y instanceof Bits || y instanceof Sym; };
    const how = consulted(choice.args[0]);
    const truth = how === choice.args[0] ? undefined : truthOf(how);
    if (truth !== undefined) return one(truth ? yes : no);
    const whole = (x: V): boolean => plain(x) || (reads && !(x instanceof Refuted));
    return after(one(yes), (y) =>
      !whole(y) ? r : after(one(no), (n) => (!whole(n) ? r : plain(y) && plain(n) && sameInformation(y, n) ? y : new Expr(IF as V, [choice.args[0], y, n]))),
    );
  };
  /**
   * The condition a choice is written on. A condition that is itself a choice between a truth
   * and its opposite is the inner choice's condition, the branches as they were or the other
   * way about.
   */
  const choiceOf = (condition: V): [V, boolean] => {
    const c = leftOf(condition);
    if (!(c instanceof Expr) || leftOf(c.fn) !== IF || c.args.length !== 3) return [condition, false];
    const [yes, no] = [leftOf(c.args[1]), leftOf(c.args[2])];
    const [y, n] = [yes === undefined || !known(yes) ? undefined : truthOf(yes), no === undefined || !known(no) ? undefined : truthOf(no)];
    return y !== undefined && n !== undefined && y !== n ? [c.args[0], n] : [condition, false];
  };
  /** True where a choice on this condition between these two is the condition itself: the condition is a comparison by `same`, which gives a truth and nothing else, and the choice is of true where it holds and false where it does not. */
  const truthOfComparison = (condition: V, then: V, otherwise: V): boolean => {
    const c = leftOf(condition);
    if (!(c instanceof Expr)) return false;
    const f = leftOf(c.fn);
    if (!(f instanceof KernelPrim && f.name === "same")) return false;
    const [y, n] = [seen(then), seen(otherwise)];
    return y instanceof Bits && n instanceof Bits && sameInformation(y, TRUE) && sameInformation(n, FALSE);
  };
  // ---- What is known, asked in one place (docs/records/book-pass/what-is-known.md) --------------------
  //
  // The specializer asks what is known here and nowhere else. There are two questions: what an expression
  // left comes to, and what a value that is not known carries in a field. The answer is a value with the
  // facts it rests on, or nothing, which is always right. It comes from a rule of `RULES`, tried in order.
  //
  // A rule is held to four things. It is right: its answer is what evaluating gives, wherever evaluating
  // gives anything. It ends, and searches for nothing: one look at the question, and at most a fixed number
  // of questions of its own. It says what it rests on. And it is told: the trace names the rule.

  /** A question: of `of`, what it comes to, or with `field`, what it carries there. */
  interface Question { readonly of: V; readonly field?: Sym }
  /** An answer. `value` may be a part not evaluated yet: who asks evaluates it, or takes it only where it is a value that cannot grow. */
  interface Answer { readonly value: V; readonly rests: readonly Fact[] }
  interface Rule {
    readonly name: string;
    /** What the rule concludes, in a sentence. */
    readonly says: string;
    readonly answers: (p: NonNullable<typeof programs>, q: Question) => Answer | undefined;
    /** The fields of a value the rule can answer for, where it can list them: what a call asks of each thing it hands over. */
    readonly fields?: (p: NonNullable<typeof programs>, of: V) => readonly Sym[];
  }
  const NOTHING_GIVEN: Given = new Map();
  /** True of a value that cannot grow without end: known, and there before the specialization. What a fact or an answer may hold. */
  const settledBefore = (p: NonNullable<typeof programs>, x: V): boolean =>
    !(x instanceof Refuted || x instanceof Lazy || x instanceof Expr || x instanceof NameRef || x instanceof Param || x instanceof Sym || x instanceof CellV) && known(x) && !(typeof x === "object" && x !== null && p.anew.has(x));
  /** How many values a set of a field's values holds at most: over this the field is not known (conforming-type.md, sections 5 and 19). */
  const SET_BOUND = 4;
  /** Two sets of a field's values as one, each value once; nothing where that is over the bound. */
  const united = (a: readonly V[], b: readonly V[]): readonly V[] | undefined => {
    const all = [...a];
    for (const v of b) if (!all.some((w) => sameInformation(w, v))) all.push(v);
    return all.length > SET_BOUND ? undefined : all;
  };
  /**
   * What two branches give: the fields both give, each with the values either gives. A field one branch does not
   * give is not known. A branch that gives no answer at all (`undefined`) takes nothing away.
   */
  const joined = (a: Given | undefined, b: Given | undefined): Given | undefined => {
    if (a === undefined) return b;
    if (b === undefined) return a;
    const both = new Map<string, { readonly field: Sym; readonly values: readonly V[] }>();
    for (const [name, g] of a) {
      const other = b.get(name);
      const values = other === undefined ? undefined : united(g.values, other.values);
      if (values !== undefined) both.set(name, { field: g.field, values });
    }
    return both;
  };
  /** What an answer carries, as a host is told it: one fact for each field, with its set of values. */
  const givenTold = (gives: Given, left: V): FactTold[] => [...gives.values()].map((g) => ({ about: out(left), value: out(g.values[0]), values: g.values.map(out), field: g.field.fqn }));
  /**
   * What a part left gives, read by its shape and evaluating nothing (docs/records/book-pass/what-is-known.md,
   * section 5.2). `undefined` is a part that gives no answer: it is refuted. A shape not read here gives nothing,
   * which is always right. The reading follows conditionals and nothing else that nests, and stops at a depth.
   */
  const givesOf = (p: NonNullable<typeof programs>, v: V, of: Specialized, facts: readonly Fact[], depth = 0): Given | undefined => {
    const x = leftOf(v);
    if (x === undefined || depth > 64) return NOTHING_GIVEN;
    if (x instanceof Refuted) return undefined;
    if (x instanceof Param) {
      // An unknown of the instance carries what the instance was made knowing of it: it is called only where that holds.
      const known = new Map<string, { readonly field: Sym; readonly values: readonly V[] }>();
      for (const fact of facts) if (fact.field !== undefined && settledBefore(p, fact.value) && fieldKey(p, x, fact.field) === fact.key) known.set(fact.field.fqn, { field: fact.field, values: [fact.value] });
      return known;
    }
    if (x instanceof Expr) {
      const f = leftOf(x.fn);
      if (f instanceof Writer && x.args.length === 2) {
        const held = seen(x.args[1]);
        return settledBefore(p, held) ? new Map([[f.field.fqn, { field: f.field, values: [held] }]]) : NOTHING_GIVEN;
      }
      if (f instanceof KernelPrim && f.name === "if" && x.args.length === 3) return joined(givesOf(p, x.args[1], of, facts, depth + 1), givesOf(p, x.args[2], of, facts, depth + 1));
      if (f instanceof KernelPrim && f.name === "then" && x.args.length === 2) return givesOf(p, x.args[1], of, facts, depth + 1);
      if (f instanceof KernelPrim && f.name === "refuse") return undefined;
      const instance = instanceNamed(p, f);
      // A path whose answer is the answer of a call of the instance itself takes nothing away: what the paths that
      // do not call again give, a call one deeper gives, and so this one does (section 6). A call of another
      // instance whose body is still open gives nothing here.
      if (instance === of) return undefined;
      return instance?.gives ?? NOTHING_GIVEN;
    }
    if (!(x instanceof Bits || x instanceof Struct || x instanceof Fn) || !settledBefore(p, x)) return NOTHING_GIVEN;
    const carried = new Map<string, { readonly field: Sym; readonly values: readonly V[] }>();
    for (const [field, held] of carriedBy(x) ?? []) {
      const value = seen(held);
      if (settledBefore(p, value)) carried.set(field.fqn, { field, values: [value] });
    }
    return carried;
  };
  // ---- What every entry of a structure carries (docs/plans/knowledge.md, sections 6.12, 6.13 and 11.2) ----
  //
  // One question more: what does every entry of this carry in a field? It is asked where an entry is read by a
  // place that is not known, and answered by the head of what is asked, from where the entries of the result come:
  //
  //   a structure                  the entries it holds
  //   an entry put                 the entries of the first, and what is put
  //   a field written              the entries of what it is written on
  //   a conditional not decided    the entries of one branch or of the other
  //   a call of an instance        asked of what the instance left, in its terms
  //   a parameter of an instance   asked of the call
  //
  // Nothing is set when a structure is made: the expression left is the record, and the question is answered
  // from it when it is asked. The question is said as a field of its own, so a fact of it is kept, carried to a
  // call and matched on what a body asked as a fact of any field is.
  const eachFields = new Map<string, { readonly each: Sym; readonly of: Sym }>();
  const eachOf = (field: Sym): Sym => {
    for (const e of eachFields.values()) if (e.of.fqn === field.fqn) return e.each;
    const each = new Sym(`items ${field.fqn}`);
    eachFields.set(each.fqn, { each, of: field });
    return each;
  };
  /** The answer for a structure of no entry, and for a path that gives no answer: it takes nothing away from what the others say. */
  const NO_ENTRY: V = new Param("no entry");
  /** What two sources of entries carry alike: one that has no entry takes nothing away. */
  const alike = (a: V | undefined, b: V | undefined): V | undefined => (a === undefined || b === undefined ? undefined : a === NO_ENTRY ? b : b === NO_ENTRY ? a : sameInformation(a, b) ? a : undefined);
  /** The body of an instance being read for a call of it: what the call hands over, and what was found of each unknown of the instance. */
  interface Within {
    readonly instance: Specialized;
    readonly args: readonly V[];
    readonly outer: Within | undefined;
    /** What every entry of an unknown carries, and what the unknown itself carries: each asked of the call once. */
    readonly each: Map<number, V | undefined>;
    readonly own: Map<number, V | undefined>;
    /** The calls of the instance to itself met in its body: what each hands over is held to what was found. */
    calls: (readonly V[])[];
  }
  const EACH_DEPTH = 48;
  const EACH_ENTRIES = 32;
  const refusal = (branch: V): boolean => {
    const left = leftOf(branch);
    const head = left instanceof Expr ? leftOf(left.fn) : undefined;
    return left instanceof Refuted || (head instanceof KernelPrim && head.name === "refuse");
  };
  /** A question asked in the body being specialized: by the rules, with what the answer rests on kept. */
  const askedHere = (p: NonNullable<typeof programs>, of: V, field: Sym, rests: Fact[]): V | undefined => {
    const a = asked(p, { of, field });
    if (a === undefined) return undefined;
    const value = seen(a.value);
    if (value !== NO_ENTRY && !settledBefore(p, value)) return undefined;
    rests.push(...a.rests);
    return value;
  };
  const eachAt = (p: NonNullable<typeof programs>, v: V, field: Sym, within: Within | undefined, rests: Fact[], depth: number): V | undefined =>
    within === undefined ? askedHere(p, v, eachOf(field), rests) : entriesCarry(p, v, field, within, rests, depth);
  const fieldAt = (p: NonNullable<typeof programs>, v: V, field: Sym, within: Within | undefined, rests: Fact[], depth: number): V | undefined =>
    within === undefined ? askedHere(p, v, field, rests) : entryCarries(p, v, field, within, rests, depth);
  /** What every entry of `v` carries in the field, by the head of `v`: nothing where the head is not one of the table's. */
  const entriesCarry = (p: NonNullable<typeof programs>, v: V, field: Sym, within: Within | undefined, rests: Fact[], depth: number): V | undefined => {
    if (depth > EACH_DEPTH) return undefined;
    const x = leftOf(v);
    if (x === undefined) return undefined;
    if (x instanceof Refuted) return NO_ENTRY;
    if (x instanceof Param) {
      const at = within === undefined ? -1 : within.instance.params.indexOf(x);
      if (within === undefined || at < 0 || at >= within.args.length) return undefined;
      if (!within.each.has(at)) within.each.set(at, eachAt(p, within.args[at], field, within.outer, rests, depth + 1));
      return within.each.get(at);
    }
    if (x instanceof Struct) {
      if (x.entries.length > EACH_ENTRIES) return undefined;
      let all: V | undefined = NO_ENTRY;
      for (const [, e] of x.entries) {
        all = alike(all, fieldAt(p, e, field, within, rests, depth + 1));
        if (all === undefined) return undefined;
      }
      return all;
    }
    if (!(x instanceof Expr)) return undefined;
    const f = leftOf(x.fn);
    if (f instanceof Writer && x.args.length === 2) return eachAt(p, x.args[0], field, within, rests, depth + 1);
    if (f instanceof KernelPrim) {
      if (f.name === "refuse") return NO_ENTRY;
      if (f.name === "then" && x.args.length === 2) return eachAt(p, x.args[1], field, within, rests, depth + 1);
      if (f.name === "if" && x.args.length === 3) {
        const [a, b] = [x.args[1], x.args[2]].map((branch) => (refusal(branch) ? NO_ENTRY : eachAt(p, branch, field, within, rests, depth + 1)));
        return alike(a, b);
      }
      if (f.name === "put" && x.args.length === 3) {
        const first = eachAt(p, x.args[0], field, within, rests, depth + 1);
        return first === undefined ? undefined : alike(first, fieldAt(p, x.args[2], field, within, rests, depth + 1));
      }
      return undefined;
    }
    const instance = instanceNamed(p, f);
    if (instance === undefined) return undefined;
    // A call of the instance whose body is being read, in that body: its answer carries what this reading finds,
    // where what it hands over is as what was found of each unknown. That is held below, and the call takes nothing away.
    for (let w = within; w !== undefined; w = w.outer)
      if (w.instance === instance) {
        if (w !== within) return undefined;
        within.calls.push(x.args);
        return NO_ENTRY;
      }
    if (!instance.whole || instance.left === undefined || instance.split !== undefined) return undefined;
    const inner: Within = { instance, args: x.args, outer: within, each: new Map(), own: new Map(), calls: [] };
    // What is found of an unknown is first what the call hands over carries. A call of the instance to itself may
    // hand over more: a structure of no entry, and then one of an entry. So what is found is widened by what each
    // such call hands over, and the body read again, until nothing changes. Each unknown changes once at most.
    for (let turn = 0; turn < 2 * instance.params.length + 2; turn++) {
      inner.calls = [];
      const all = entriesCarry(p, instance.left, field, inner, rests, depth + 1);
      if (all === undefined) return undefined;
      let changed = false;
      for (let c = 0; c < inner.calls.length; c++) {
        const handed = inner.calls[c];
        const [eachBefore, ownBefore] = [inner.each.size, inner.own.size];
        for (const [at, held] of [...inner.each]) {
          const wider = at < handed.length ? alike(held, entriesCarry(p, handed[at], field, inner, rests, depth + 1)) : undefined;
          if (wider === undefined) return undefined;
          if (wider !== held) (inner.each.set(at, wider), (changed = true));
        }
        for (const [at, held] of [...inner.own]) {
          const again = at < handed.length ? entryCarries(p, handed[at], field, inner, rests, depth + 1) : undefined;
          if (held === undefined || again === undefined || alike(held, again) !== held || again === NO_ENTRY) return undefined;
        }
        if (inner.each.size !== eachBefore || inner.own.size !== ownBefore) changed = true;
      }
      if (!changed) return all;
    }
    return undefined;
  };
  /** What `v` carries in the field, read in the body of an instance for a call of it: by its head, and of an unknown by what the call hands over. */
  const entryCarries = (p: NonNullable<typeof programs>, v: V, field: Sym, within: Within, rests: Fact[], depth: number): V | undefined => {
    if (depth > EACH_DEPTH) return undefined;
    const x = leftOf(v);
    if (x === undefined) return undefined;
    if (x instanceof Refuted) return NO_ENTRY;
    if (x instanceof Param) {
      const at = within.instance.params.indexOf(x);
      if (at < 0 || at >= within.args.length) return undefined;
      if (!within.own.has(at)) within.own.set(at, fieldAt(p, within.args[at], field, within.outer, rests, depth + 1));
      return within.own.get(at);
    }
    if (x instanceof Bits || x instanceof Struct || x instanceof Fn) {
      const held = [...(carriedBy(x) ?? [])].find(([f]) => f.fqn === field.fqn);
      const value = held === undefined ? undefined : seen(held[1]);
      return value !== undefined && settledBefore(p, value) ? value : undefined;
    }
    if (!(x instanceof Expr)) return undefined;
    const f = leftOf(x.fn);
    if (f instanceof Writer && x.args.length === 2) {
      if (f.field.fqn !== field.fqn) return entryCarries(p, x.args[0], field, within, rests, depth + 1);
      const value = seen(x.args[1]);
      return settledBefore(p, value) ? value : undefined;
    }
    if (f instanceof KernelPrim) {
      if (f.name === "refuse") return NO_ENTRY;
      if (f.name === "then" && x.args.length === 2) return entryCarries(p, x.args[1], field, within, rests, depth + 1);
      if (f.name === "if" && x.args.length === 3) {
        const [a, b] = [x.args[1], x.args[2]].map((branch) => (refusal(branch) ? NO_ENTRY : entryCarries(p, branch, field, within, rests, depth + 1)));
        return alike(a, b);
      }
      // An entry read by its place carries what every entry carries.
      if (f.name === "get" && x.args.length === 2) return entriesCarry(p, x.args[0], field, within, rests, depth + 1);
      return undefined;
    }
    const given = instanceNamed(p, f)?.gives?.get(field.fqn);
    return given !== undefined && given.values.length === 1 ? given.values[0] : undefined;
  };
  const RULES: readonly Rule[] = [
    {
      name: "what an instance gives back",
      says: "the answer of a call of a specialized instance carries what the instance's body was found to give",
      answers: (p, q) => {
        const w = leftOf(q.of);
        const f = w instanceof Expr ? leftOf(w.fn) : undefined;
        const instance = q.field === undefined ? undefined : instanceNamed(p, f);
        if (instance !== undefined && instance.gives === undefined) instance.askedOpen = true;
        const given = q.field === undefined ? undefined : instance?.gives?.get(q.field.fqn);
        // A set of two or more values answers nothing: which of them the answer carries is not known.
        return given === undefined || given.values.length !== 1 ? undefined : { value: given.values[0], rests: [] };
      },
      fields: (p, of) => {
        const w = leftOf(of);
        const f = w instanceof Expr ? leftOf(w.fn) : undefined;
        return [...(instanceNamed(p, f)?.gives?.values() ?? [])].filter((g) => g.values.length === 1).map((g) => g.field);
      },
    },
    {
      name: "a field written in view",
      says: "a value a writer of the field was applied to carries what the writer wrote, whatever the value comes to",
      answers: (_p, q) => {
        const w = leftOf(q.of);
        const writer = w instanceof Expr ? leftOf(w.fn) : undefined;
        return q.field !== undefined && w instanceof Expr && writer instanceof Writer && w.args.length === 2 && writer.field.fqn === q.field.fqn ? { value: w.args[1], rests: [] } : undefined;
      },
      fields: (_p, of) => {
        const w = leftOf(of);
        const writer = w instanceof Expr ? leftOf(w.fn) : undefined;
        return w instanceof Expr && writer instanceof Writer && w.args.length === 2 ? [writer.field] : [];
      },
    },
    {
      name: "a fact in force",
      says: "what a branch, a claim or the call an instance was made for put in force of exactly this",
      answers: (p, q) => {
        if (p.facts.length === 0) return undefined;
        if (q.field !== undefined && (known(q.of) || q.of instanceof Refuted)) return undefined;
        const x = q.field === undefined ? leftOf(q.of) : q.of;
        if (x === undefined || (q.field === undefined && !(x instanceof Expr))) return undefined;
        const key = q.field === undefined ? keyOf(p, x) : fieldKey(p, x, q.field);
        if (key === undefined) return undefined;
        for (let i = p.facts.length - 1; i >= 0; i--) if (p.facts[i].key === key) return { value: p.facts[i].value, rests: [p.facts[i]] };
        return undefined;
      },
    },
    {
      name: "a field a value carries",
      says: "a value that is known carries what it carries",
      answers: (_p, q) => {
        const x = leftOf(q.of);
        const carried = x === undefined || x instanceof Expr || q.field === undefined ? undefined : carriedBy(x);
        const held = carried === undefined ? undefined : [...carried].find(([f]) => f.fqn === q.field?.fqn);
        if (held === undefined) return undefined;
        // What the field holds may not have been needed yet: a list written out carries a type nothing has read.
        // It is evaluated ahead, as an argument is: it performs nothing, and a refutation it comes to is held.
        const e = held[1];
        if (e instanceof Lazy && !e.done && !e.busy && !finals?.has(e)) {
          collectors.push(new Map());
          try {
            run(evaluate(e, e.scope));
          } finally {
            collectors.pop();
          }
        }
        const value = seen(e);
        return value instanceof Lazy || value instanceof Expr || value instanceof NameRef || value instanceof Refuted ? undefined : { value, rests: [] };
      },
      fields: (_p, of) => {
        const x = leftOf(of);
        return x === undefined || x instanceof Expr ? [] : [...(carriedBy(x)?.keys() ?? [])];
      },
    },
    {
      name: "what every entry carries",
      says: "every entry of a structure carries in a field what each place its entries come from carries there alike",
      answers: (p, q) => {
        const e = q.field === undefined ? undefined : eachFields.get(q.field.fqn);
        if (e === undefined) return undefined;
        const rests: Fact[] = [];
        const value = entriesCarry(p, q.of, e.of, undefined, rests, 0);
        return value === undefined ? undefined : { value, rests };
      },
    },
    {
      name: "an entry by its place",
      says: "an entry read of a structure carries in a field what every entry of the structure carries there",
      answers: (p, q) => {
        const w = leftOf(q.of);
        const f = w instanceof Expr ? leftOf(w.fn) : undefined;
        if (q.field === undefined || !(w instanceof Expr) || !(f instanceof KernelPrim && f.name === "get") || w.args.length !== 2) return undefined;
        // An entry of an entry is asked of what holds both, and no deeper: a read by place of a read by place of
        // a read by place asks nothing, so that a chain of reads asks a bounded number of questions.
        const outer = eachFields.get(q.field.fqn);
        if (outer !== undefined && eachFields.has(outer.of.fqn)) return undefined;
        const a = asked(p, { of: w.args[0], field: eachOf(q.field) });
        return a === undefined || seen(a.value) === NO_ENTRY ? undefined : a;
      },
    },
    {
      name: "what both branches carry",
      says: "a conditional not decided carries in a field what both its branches carry there alike; a branch refuted takes nothing away",
      answers: (p, q) => {
        const w = leftOf(q.of);
        const f = w instanceof Expr ? leftOf(w.fn) : undefined;
        if (q.field === undefined || eachFields.has(q.field.fqn) || !(w instanceof Expr) || !(f instanceof KernelPrim && f.name === "if") || w.args.length !== 3) return undefined;
        const [a, b] = [w.args[1], w.args[2]].map((branch) => {
          const left = leftOf(branch);
          const head = left instanceof Expr ? leftOf(left.fn) : undefined;
          return left instanceof Refuted || (head instanceof KernelPrim && head.name === "refuse") ? ("none" as const) : asked(p, { of: branch, field: q.field });
        });
        if (a === "none") return b === "none" ? undefined : b;
        if (b === "none") return a;
        return a !== undefined && b !== undefined && sameInformation(a.value, b.value) ? { value: a.value, rests: [...a.rests, ...b.rests] } : undefined;
      },
      // The fields it can answer for: those a rule lists for both branches, or for the one that is not refuted.
      fields: (p, of) => {
        const w = leftOf(of);
        const f = w instanceof Expr ? leftOf(w.fn) : undefined;
        if (!(w instanceof Expr) || !(f instanceof KernelPrim && f.name === "if") || w.args.length !== 3) return [];
        const [a, b] = [w.args[1], w.args[2]].map((branch) => {
          const left = leftOf(branch);
          const head = left instanceof Expr ? leftOf(left.fn) : undefined;
          if (left instanceof Refuted || (head instanceof KernelPrim && head.name === "refuse")) return undefined;
          return RULES.flatMap((rule) => rule.fields?.(p, branch) ?? []);
        });
        if (a === undefined) return b ?? [];
        if (b === undefined) return a;
        return a.filter((x) => b.some((y) => y.fqn === x.fqn));
      },
    },
  ];
  /**
   * The values a field of this may hold, where that is known as a set: read by the shape of what is left, telling
   * nothing and noting nothing. A conditional not decided may hold what either branch may; a call of an instance,
   * what the instance was found to give. Nothing where any path is not known, or the set is over the bound.
   */
  const possible = (p: NonNullable<typeof programs>, of: V, field: Sym, depth = 0): readonly V[] | undefined => {
    const w = leftOf(of);
    if (w === undefined || depth > 64) return undefined;
    if (w instanceof Expr) {
      const f = leftOf(w.fn);
      if (f instanceof KernelPrim && f.name === "if" && w.args.length === 3) {
        const sets = [w.args[1], w.args[2]].flatMap((branch): (readonly V[] | undefined)[] => {
          const left = leftOf(branch);
          const head = left instanceof Expr ? leftOf(left.fn) : undefined;
          return left instanceof Refuted || (head instanceof KernelPrim && head.name === "refuse") ? [] : [possible(p, branch, field, depth + 1)];
        });
        if (sets.length === 0 || sets.some((x) => x === undefined)) return undefined;
        return sets.length === 1 ? sets[0] : united(sets[0] as readonly V[], sets[1] as readonly V[]);
      }
      const instance = instanceNamed(p, f);
      if (instance !== undefined) return instance.gives?.get(field.fqn)?.values;
      if (f instanceof Writer && w.args.length === 2 && f.field.fqn === field.fqn) return [w.args[1]];
    }
    return undefined;
  };
  /**
   * The one place. What is known of the question, by the first rule that answers; nothing where none does. The
   * instance that knows nothing, while its body is evaluated, notes what is asked, in its own terms: only of
   * that can knowledge apply to the function. What an answer rests on is noted as used.
   */
  const asked = (p: NonNullable<typeof programs>, q: Question): Answer | undefined => {
    let [answer, by]: [Answer | undefined, Rule | undefined] = [undefined, undefined];
    for (const rule of RULES) {
      answer = rule.answers(p, q);
      by = rule;
      if (answer !== undefined) break;
    }
    // An answer that rests on nothing is the same wherever the function is called: no knowledge of a caller's bears on it.
    const asker = answer !== undefined && answer.rests.length === 0 ? undefined : p.asking[p.asking.length - 1];
    if (asker !== undefined && !(q.field !== undefined && (known(q.of) || q.of instanceof Refuted))) {
      const x = q.field === undefined ? leftOf(q.of) : q.of;
      const text = x === undefined || (q.field === undefined && !(x instanceof Expr)) || (q.field === undefined ? keyOf(p, x) : fieldKey(p, x, q.field)) === undefined ? undefined : saidIn(p, [], x, asker.params)[0];
      const ask = text === undefined ? undefined : q.field === undefined ? text : `${q.field.fqn}@${text}`;
      if (ask !== undefined && x !== undefined && !asker.asks.has(ask)) {
        asker.asks.add(ask);
        asker.questions.push({ of: x, field: q.field });
      }
    }
    if (answer === undefined || by === undefined) {
      if (q.field !== undefined && observed() && !known(q.of) && !(q.of instanceof Refuted)) {
        const among = possible(p, q.of, q.field)?.length ?? 0;
        did(q.of, { what: "field", field: q.field.fqn, answered: false, ...(among > 1 ? { among } : {}) });
      }
      return undefined;
    }
    for (const fact of answer.rests) for (const used of p.using) used.add(fact);
    if (observed()) did(q.of, q.field === undefined ? { what: "used", rule: by.name, fact: factTold(answer.rests[0] ?? { key: 0, value: answer.value, about: q.of }) } : { what: "field", field: q.field.fqn, answered: true, rule: by.name });
    return answer;
  };
  /** What is known of an expression left: its value, where the one place says. Otherwise the expression. */
  const consulted = (r: V): V => {
    const p = programs;
    if (p === undefined || (p.facts.length === 0 && p.asking.length === 0) || r instanceof Refuted) return r;
    return asked(p, { of: r })?.value ?? r;
  };
  /** The key of what a value carries in a field: of the value's key and the field's name together. */
  const fieldKey = (p: NonNullable<typeof programs>, value: V, field: Sym): number | undefined => {
    const k = keyOf(p, value);
    return k === undefined ? undefined : numberOfShape(`field ${field.fqn} ${k}`);
  };
  /**
   * An expression said in the terms of a function called: with the place of each unknown
   * argument where that argument stands, so that two calls that hand over different things
   * say the same of what they hand over. Nothing where the expression mentions an unknown of
   * the caller's that is not handed over, or may perform something.
   *
   * The walk keeps a stack of its own (B-207), and has no count of levels. It is called for each
   * application left, and a saying is as long as the expression is deep, so what is said of an
   * expression is kept (`said`), for the places or the own parameters it was said under: a
   * deep chain is then said once, and each application above it finds the part below said.
   * Only what stays true is kept: a saying, which holds of the same expression under the same
   * places always, and an empty saying of an expression that performs something or holds a part
   * that is kept empty so (`noteEmpty`). An empty saying for want of an answer that may yet come is not kept.
   *
   * A saying of an expression is `#n`, where n is the number of the text of "say", the function and the
   * sayings of the parts. It holds the number of each part's text and not the text, so it is as long
   * as one level and not as the depth. Equality is all that is asked of a saying: `consulted` puts one
   * in `asks`, `knowing` looks one up there and joins them into the text of an instance's knowledge,
   * which is only compared with another, and they are sorted only to put a set in one order, which any
   * order does. None reaches a saved program, a hash, a diagnostic or a test's output. One text has one
   * number, so two sayings are equal where their texts were.
   */
  const NO_PLACES: readonly (number | undefined)[] = [];
  const NO_OWN: readonly Param[] = [];
  const saidIn = (p: NonNullable<typeof programs>, places: readonly (number | undefined)[], v: V, own?: readonly Param[]): string[] =>
    // In an instance's own body the places are not read, so they are one set whatever the caller passes: what is said there is kept for all.
    walked(saidWalk(p, own === undefined ? places : NO_PLACES, v, own));
  const saidWalk = function* (p: NonNullable<typeof programs>, places: readonly (number | undefined)[], v: V, own: readonly Param[] | undefined): Walk<string[]> {
    const x = leftOf(v);
    // In an instance's own body, its unknowns are said by their own places, whatever they stand for.
    if (own !== undefined && x instanceof Param && own.includes(x)) return [`p${own.indexOf(x)}`];
    const k = keyOf(p, v);
    // At a call, an expression that is what several arguments are can be said by the place of any of them: lowest first.
    const at = k === undefined || own !== undefined ? [] : places.flatMap((q, i) => (q === k ? [`p${i}`] : []));
    // A value written in the caller's body that is also what an argument is: the body called holds the same
    // value written, and says it by its content. So it is said both ways, by content first.
    if (at.length > 0) return x instanceof Bits || x instanceof Sym ? [`k${k}`, ...at] : at;
    if (x === undefined) return [];
    if (x instanceof Param) {
      // What a Param stands for was evaluated before the instance it belongs to was made (`standsFor` is set
      // only there, to the caller's arguments), so the Params lead down to values and never round to themselves:
      // the walk ends without a count of levels. The count of 400 that the walk had bounded nothing else.
      const given = p.standsFor.get(x);
      return given === undefined ? [] : yield* answer(saidWalk(p, places, given, own));
    }
    if (!(x instanceof Expr)) return k === undefined ? [] : [`k${k}`];
    // A saying depends on the places and on the own parameters both: each is a key of what is kept.
    let byPlaces = p.said.get(own ?? NO_OWN);
    if (byPlaces === undefined) p.said.set(own ?? NO_OWN, (byPlaces = new WeakMap()));
    let kept = byPlaces.get(places);
    if (kept === undefined) byPlaces.set(places, (kept = { sayings: new WeakMap(), empty: new WeakSet() }));
    if (kept.empty.has(x)) return [];
    const known = kept.sayings.get(x);
    if (known !== undefined) return known;
    const f = leftOf(x.fn);
    if (!performsNothing(f)) {
      noteEmpty(kept.empty, x);
      return [];
    }
    let ways: string[][] = [[]];
    for (const a of x.args) {
      const ts = yield* answer(saidWalk(p, places, a, own));
      if (ts.length === 0) {
        noteEmpty(kept.empty, x, a);
        return [];
      }
      // Every way of saying each part, up to a few: the first is the one with the lowest places.
      ways = ways.flatMap((w) => ts.map((t) => [...w, t])).slice(0, 8);
    }
    const same = f instanceof KernelPrim && f.name === "same";
    const said = ways.map((parts) => `#${numberOfShape(`say ${numberOfObject(f)} ${(same ? [...parts].sort() : parts).join(" ")}`)}`);
    kept.sayings.set(x, said);
    return said;
  };
  /**
   * The knowledge that applies to a call of a function: the facts in force about what the
   * function's body looks up. `asks` is what the body looked up when it was evaluated
   * knowing nothing. A fact about anything else cannot touch the function, and is left out:
   * without that, a function that walks a text would be made again for each thing known of
   * each place it has passed. With the facts goes which arguments are one and the same
   * expression, since what is known of one is then known of the other.
   */
  const knowing = (p: NonNullable<typeof programs>, places: readonly (number | undefined)[], asks: ReadonlySet<string>, carried: readonly Fact[] = []): { text: string; facts: Fact[]; about: string[] } => {
    const lines = new Set<string>();
    const facts: Fact[] = [];
    const about: string[] = [];
    for (const f of carried.length === 0 ? p.facts : [...p.facts, ...carried]) {
      // A field fact is said as the field of what its value is said as.
      const texts = saidIn(p, places, f.about).map((t) => (f.field === undefined ? t : `${f.field.fqn}@${t}`));
      const value = keyOf(p, f.value);
      if (texts.length === 0 || value === undefined || !texts.some((t) => asks.has(t))) continue;
      lines.add(`${texts[0]}=${value}`);
      facts.push(f);
      about.push(...texts);
    }
    if (lines.size === 0) return { text: "", facts: [], about };
    const alike = places.map((k, i) => (k === undefined ? i : places.indexOf(k))).join(",");
    return { text: `${[...lines].sort().join(";")}|${alike}`, facts, about };
  };
  const holds = (p: NonNullable<typeof programs>, fact: Fact): boolean => p.facts.some((f) => f === fact || (f.key === fact.key && sameInformation(f.value, fact.value)));

  const THEN = kernelPrims.get("then");
  const SAME = kernelPrims.get("same");
  const GET = kernelPrims.get("get");
  /** The most levels of a path that ends a loop: a deeper one is not moved, and the loop is not split. */
  const SPLIT_DEPTH = 150;
  /**
   * What a part of what a body left holds, for the split: a call of the instance itself, with where the
   * first one found sits; the instance's unknowns; and whether it holds `tree`, which is not walked.
   * `fixed` is false where the part holds something that cannot be written in another body: a value not
   * evaluated, a decision, a name or a function of the body, or a part too deep.
   */
  const heldIn = (p: NonNullable<typeof programs>, of: Specialized, root: V, tree: V | undefined): { self: "none" | "argument" | "function"; read: Set<Param>; tree: boolean; fixed: boolean } => {
    const found = { self: "none" as "none" | "argument" | "function", read: new Set<Param>(), tree: false, fixed: true };
    const seenParts = new Set<V>();
    const walk = (v0: V, depth: number, inFn: boolean): void => {
      let v = v0;
      while (v instanceof Lazy) {
        if (!v.done && !finals?.has(v) && !heldLeft.has(v)) {
          // One made before the specialization is a value of the program around: it holds nothing of this body.
          if (v.serial >= p.before) found.fixed = false;
          return;
        }
        v = v.value;
      }
      if (v === tree) {
        found.tree = true;
        return;
      }
      if (v instanceof Param) {
        if (of.params.includes(v)) found.read.add(v);
        else if (unknownOf.has(v)) found.fixed = false;
        return;
      }
      if (v instanceof Decided || v instanceof NameRef) {
        if (!(v instanceof NameRef) || p.scopes.has(bindingOf(v)?.scope as ScopeV)) found.fixed = false;
        return;
      }
      if (v instanceof Refuted) {
        if (refutedFrom.has(v)) found.fixed = false;
        return;
      }
      if (!(v instanceof Expr || (v instanceof Struct && !settled.has(v) && p.anew.has(v)) || (v instanceof Fn && p.anew.has(v))) || seenParts.has(v)) return;
      seenParts.add(v);
      if (depth > SPLIT_DEPTH) {
        found.fixed = false;
        return;
      }
      if (v instanceof Fn) {
        found.fixed = false;
        walk(v.body, depth + 1, true);
      } else if (v instanceof Struct) for (const [, e] of v.entries) walk(e, depth + 1, inFn);
      else {
        if (v.fn === of.ref && found.self === "none") found.self = inFn ? "function" : "argument";
        walk(v.fn, depth + 1, inFn);
        for (const a of v.args) walk(a, depth + 1, inFn);
      }
    };
    walk(root, 0, false);
    return found;
  };
  /**
   * The split of an instance whose body calls the instance itself, read off what the body left; nothing where it
   * is not split. It is split where every such call is the last thing a path does: the whole of a branch of the
   * conditionals the body left is made of.
   *
   * A declared type of the answer leaves a claim around such a call, which reads what the call gives and none of
   * the instance's unknowns. Every turn would make that claim of the one answer, and the path that ends the loop
   * makes it of what it gives. So the claim is left out of the loop, and the call is last (section 23.3).
   *
   * A call of itself that is not last is one of the forms known and left as they were (section 23.2): the
   * answer built from the call's, and the function reached through others. One inside a function written in the
   * body, and a claim around the call that reads an unknown, are forms not met: they are faults, said at once.
   */
  const splitOf = (p: NonNullable<typeof programs>, of: Specialized, left: V): { split: Split; loop: () => V; fixed: boolean } | undefined => {
    if (of.calledElsewhere === true || left instanceof Refuted) return undefined;
    const isIf = (x: V | undefined): x is Expr => x instanceof Expr && leftOf(x.fn) === IF && x.args.length === 3;
    const isCall = (x: V | undefined): x is Expr => x instanceof Expr && x.fn === of.ref;
    /** The call of the instance a path ends in: the call itself, or the call a claim of its answer stands around. */
    const callOf = (x: V | undefined): Expr | undefined => {
      if (isCall(x)) return x;
      if (!(x instanceof Expr && leftOf(x.fn) === THEN && x.args.length === 2)) return undefined;
      const call = leftOf(x.args[1]);
      if (!isCall(call)) return undefined;
      const h = holds(x.args[0], call);
      if (!h.tree || h.self !== "none") return undefined;
      if (h.read.size > 0) throw new KernelFault("specializing, a claim around a function's call of itself reads what the function was handed: a form of recursion not met before");
      return call;
    };
    const ends: V[] = [];
    const read = new Set<Param>();
    let [calls, fixed, apart] = [0, true, false];
    const holds = (v: V, tree: V | undefined): ReturnType<typeof heldIn> => {
      const h = heldIn(p, of, v, tree);
      if (h.self === "function") throw new KernelFault("specializing, a function calls itself from inside a function written in its body: a form of recursion not met before");
      return h;
    };
    const paths = (v: V, depth: number): void => {
      const x = leftOf(v);
      if (x === undefined || depth > SPLIT_DEPTH) {
        fixed = false;
        return;
      }
      if (isIf(x)) {
        if (holds(x.args[0], undefined).self !== "none") apart = true;
        paths(x.args[1], depth + 1);
        paths(x.args[2], depth + 1);
        return;
      }
      const call = callOf(x);
      if (call !== undefined) {
        calls++;
        if (call.args.some((a) => holds(a, undefined).self !== "none")) apart = true;
        return;
      }
      const h = holds(x, undefined);
      if (h.self !== "none") apart = true;
      if (!h.fixed) fixed = false;
      for (const q of h.read) read.add(q);
      ends.push(x);
    };
    paths(left, 0);
    // No call of itself that is last: the body is no loop. A call that is not last: a form left as it was.
    if (calls === 0 || apart || ends.length === 0) return undefined;
    const given = of.params.filter((q) => read.has(q));
    let n = 0;
    const loopOf = (v: V): V => {
      const x = leftOf(v) as V;
      if (isIf(x)) return keep(x, new Expr(x.fn, [x.args[0], loopOf(x.args[1]), loopOf(x.args[2])]));
      const call = callOf(x);
      if (call !== undefined) {
        loopCalls.add(call);
        return call;
      }
      const end = new Struct([[null, count64(n++)], ...given.map((q) => [null, q as V] as const)]);
      built.add(end);
      p.anew.add(end);
      return end;
    };
    return { split: { ends, read: given }, loop: () => loopOf(left), fixed };
  };
  /**
   * A call from outside its body of an instance that is split: the path that ended the loop, by its number, with
   * each unknown the paths read taken from what the loop gave back. The loop is called once and its structure
   * held. What is left is a choice between the paths, so a call handed it is carried into each (`metASet`).
   */
  const finished = (p: NonNullable<typeof programs>, to: Specialized, call: Expr, scope: ScopeV): V => {
    const s = to.split as Split;
    const held = (e: Expr): V => {
      const one = new Lazy(e, scope);
      if (finals === undefined) throw new KernelFault("specializing, a loop was split where nothing is held for later");
      finals.add(one);
      heldLeft.add(one);
      return one;
    };
    loopCalls.add(call);
    const gave = held(call);
    const places = new Map<V, V>(s.read.map((q, j) => [q, held(new Expr(GET as V, [gave, count64(j + 1)]))] as const));
    const memo = new Map<V, V>();
    const moved = (v: V): V => {
      const placed = places.get(v);
      if (placed !== undefined) return placed;
      const had = memo.get(v);
      if (had !== undefined) return had;
      let r: V = v;
      if (v instanceof Lazy) {
        const x = leftOf(v);
        const m = x === undefined ? undefined : moved(x);
        r = m === undefined || m === x ? v : m instanceof Expr ? held(m) : m;
      } else if (v instanceof Expr) {
        const parts = [v.fn, ...v.args].map(moved);
        if (parts.some((x, i) => x !== (i === 0 ? v.fn : v.args[i - 1]))) r = keep(v, new Expr(parts[0], parts.slice(1)));
      } else if (v instanceof Struct && !settled.has(v) && p.anew.has(v)) {
        const entries = v.entries.map(([k, e]) => [k, moved(e)] as const);
        if (entries.some(([, e], i) => e !== v.entries[i][1])) {
          r = keep(v, new Struct(entries));
          built.add(r as Struct);
          p.anew.add(r as Struct);
          if (writtenOut.has(v)) writtenOut.add(r as Struct);
        }
      }
      if (typeof v === "object" && v !== null) memo.set(v, r);
      return r;
    };
    const ends = s.ends.map(moved);
    let path = ends[ends.length - 1];
    if (ends.length > 1) {
      const number = held(new Expr(GET as V, [gave, count64(0)]));
      for (let k = ends.length - 2; k >= 0; k--) path = new Expr(IF as V, [new Expr(SAME as V, [number, count64(k)]), ends[k], path]);
    }
    return path;
  };
  /**
   * A call, met while a function is specialized, to a function being opened, under a condition
   * not decided. It goes to a specialized instance of the function made for the arguments that are known.
   *
   * An argument stays known only if it cannot grow without end. A value that was there before
   * the specialization, or a part of one, is such: there are finitely many. A value worked
   * out anew is such only where the innermost call of the function now open was given the
   * same. Any other becomes unknown: a counter that goes up under a condition not decided
   * would make a specialized instance for every number.
   *
   * With no argument left known, the specialized instance is the function as written, and the call stays a
   * call to it.
   */
  const specializedFor = (p: NonNullable<typeof programs>, fn: Fn, given: readonly V[], scope: ScopeV, callee?: V, site: V = fn): Step => {
    const numberOfInstance = (c: Specialized): number => p.made.indexOf(c) + 1;
    // A call that stays a call of the function as written goes by the function's name, where the name
    // is of a block made during the specialization: the name is written out bound to the function
    // made of it, whether that was made before this call was met or after.
    const named = callee instanceof NameRef ? callee : callee instanceof Sym ? new NameRef(scope, callee) : undefined;
    const bound = named === undefined ? undefined : bindingOf(named);
    const closed = bound !== undefined && bound.binding.value instanceof Fn && nameable(p, bound.scope) ? close(bound.binding.value, bound.scope) : undefined;
    const asWritten: V = closed !== undefined && closed === fn ? (named as V) : fn;
    // A function written during the specialization may read the unknowns of the body it was
    // written in. A specialized instance of it, bound outside that body, could not: it gets none.
    if (p.anew.has(fn)) {
      if (observed()) did(site, { what: "left", function: out(fn), why: "written in the body" });
      return new Expr(asWritten, given);
    }
    // A specialized instance written out, whose block was evaluated in an instance's body because another
    // instance of the block holds an unknown of that body, may call that other by its name. An instance of
    // it made here is bound outside the body and could not read the name. So the call stays a call.
    if (bound !== undefined && isWrittenInstance(fn) && p.scopes.get(bound.scope)?.owner !== undefined) {
      if (observed()) did(site, { what: "left", function: out(fn), why: "written in the body" });
      return new Expr(asWritten, given);
    }
    // Each argument is evaluated ahead, to learn whether it is known. It has no effect, and a
    // refutation it comes to is held until something needs the argument.
    for (const l of given) {
      if (!(l instanceof Lazy) || l.done || l.busy || finals?.has(l)) continue;
      collectors.push(new Map());
      try {
        run(evaluate(l, scope));
      } finally {
        collectors.pop();
      }
    }
    let open: readonly V[] | undefined;
    for (let o = opened; o !== undefined && open === undefined; o = o.up) if (o.fn === fn) open = o.given;
    // A function written as an argument is handed over tied to its scope and not put off: nothing has
    // evaluated it, so it has not been asked whether it holds an unknown of the body it is written in (see
    // `evaluate` of a function). It is evaluated here, as an argument put off is above. Before, it counted as known, and a
    // specialized instance was made around a function that reads an unknown of another instance, which
    // means nothing there (B-218 of docs/backlog.md).
    const met = given.map((l): V => (l instanceof Fn ? (run(evaluate(l, scope)) as V) : l));
    // A structure made anew that holds something unknown is known in part: its shape, and the entries
    // that are known. The instance is made for those. Each entry not known is an unknown of the instance,
    // and the call hands it over in the argument's place.
    // Two known structures made at two evaluations are the same argument where their entries are alike:
    // the same keys in the same order, and under each the same information, or structures alike in turn.
    // A structure written in a body is made again each time the body is evaluated, so without this a call
    // that hands one over, an empty list say, never finds the instance made for the call before it. An
    // entry not yet evaluated is the same only as itself. The comparison goes `ALIKE_DEPTH` structures
    // deep and no deeper; below that two structures are the same only where they are one.
    const ALIKE_DEPTH = 4;
    const alike = (a: V, b: V, depth: number): boolean => {
      if (sameInformation(a, b)) return true;
      const [x, y] = [seen(a), seen(b)];
      if (!(x instanceof Struct && y instanceof Struct) || depth === 0 || carriedBy(x) !== carriedBy(y)) return false;
      if (templates.has(x) || templates.has(y) || x.entries.length !== y.entries.length) return false;
      return x.entries.every(([k, e], j) => {
        const [k2, e2] = y.entries[j];
        if (!(k === k2 || (k !== null && k2 !== null && sameInformation(k, k2)))) return false;
        if ((e instanceof Lazy && !e.done) || (e2 instanceof Lazy && !e2.done)) return e === e2;
        return alike(e, e2, depth - 1);
      });
    };
    const sameArgument = (a: V, b: V): boolean => {
      const [ha, hb] = [a instanceof Struct ? templates.get(a) : undefined, b instanceof Struct ? templates.get(b) : undefined];
      if (ha === undefined && hb === undefined) return alike(a, b, ALIKE_DEPTH);
      if (ha === undefined || hb === undefined) return false;
      const [ea, eb] = [(a as Struct).entries, (b as Struct).entries];
      return (
        ea.length === eb.length &&
        ea.every(([k, x], j) => {
          const [k2, y] = eb[j];
          if (!(k === k2 || (k !== null && k2 !== null && sameInformation(k, k2)))) return false;
          const [hx, hy] = [x instanceof Param && ha.includes(x), y instanceof Param && hb.includes(y)];
          return hx || hy ? hx && hy : sameInformation(x, y);
        })
      );
    };
    // What a value not known carries in a field, where a writer was applied to it in view and what the field
    // holds cannot grow without end, as an argument that stays known cannot: a value that was there before
    // the specialization.
    const fieldsOf = (l: V): { field: Sym; held: V }[] =>
      RULES.flatMap((rule) => rule.fields?.(p, l) ?? []).flatMap((field) => {
        const a = RULES.map((rule) => rule.answers(p, { of: l, field })).find((x) => x !== undefined);
        const held = a === undefined ? undefined : seen(a.value);
        if (held === undefined || held instanceof Refuted || held instanceof Lazy || held instanceof Expr || held instanceof NameRef || held instanceof Param || held instanceof Sym || held instanceof CellV || !known(held)) return [];
        if (typeof held === "object" && held !== null && p.anew.has(held)) return [];
        return [{ field, held }];
      });
    // A structure a writer was applied to is not made anew, and what it carries is read as given. Handed over
    // as known, it may hold an unknown of the body the call is met in. Met inside a call of the same function,
    // one that is not the structure handed over there is known in part only: no two such are alike, each
    // holding the unknown of its own body, and a loop handing itself `[n]` made an instance at every call,
    // until its steps were spent. Every call of the standard language goes
    // through one function, so the call around is of the same function only where each function handed over
    // is the one handed over there.
    const sameFunctions = open !== undefined && met.every((m, k) => !(seen(m) instanceof Fn) || sameInformation(open[k], m));
    const holdsAnUnknown = (x: V, there: V | undefined): boolean =>
      sameFunctions &&
      x instanceof Struct &&
      !(there !== undefined && sameInformation(there, x)) &&
      carriedBy(x) !== undefined &&
      x.entries.some(([, e]) => {
        const y = seen(e);
        return y instanceof Param || y instanceof Expr || y instanceof NameRef || (y instanceof Lazy && !y.done);
      });
    // The entry at a place of the structure handed over at a place in the call around, where there is one.
    const thereAt = (i: number, j: number): V | undefined => {
      const was = open === undefined ? undefined : seen(open[i]);
      return was instanceof Struct ? was.entries[j]?.[1] : undefined;
    };
    const partsGiven = new Map<number, V[]>();
    const inPart = (x: V, i: number): V | undefined => {
      if (!(x instanceof Struct) || settled.has(x)) return undefined;
      let unknown: V[] = [];
      let holes: Param[] = [];
      let knownEntries = 0;
      // An entry that is not known and carries a field that is: something is known of it too.
      let fieldedEntries = 0;
      // True where the data the structure holds is handed over as not known (below).
      let forgetting = false;
      const read = (): (readonly [V | null, V])[] => x.entries.map(([key, e], j) => {
        if (e instanceof Lazy && !e.done && !e.busy && !finals?.has(e)) {
          collectors.push(new Map());
          try {
            run(evaluate(e, scope));
          } finally {
            collectors.pop();
          }
        }
        const y = seen(e);
        if (y instanceof Sym && through(e) instanceof Quoted) {
          knownEntries++;
          return [key, through(e)] as const;
        }
        const isKnown =
          !(y instanceof Refuted || y instanceof Lazy || y instanceof Expr || y instanceof NameRef || y instanceof Param || y instanceof Sym || y instanceof CellV) &&
          known(y) &&
          !(typeof y === "object" && y !== null && p.anew.has(y)) &&
          !holdsAnUnknown(y, thereAt(i, j)) &&
          !(forgetting && y instanceof Bits);
        if (isKnown) {
          knownEntries++;
          return [key, y] as const;
        }
        const hole = new Param(`${fn.params[i].name}.${key instanceof Sym ? key.fqn : unknown.length}`);
        // A field of it may be known by a fact in force too: the fact the instance whose body this is was made
        // knowing of its own parameter. The fact is not carried again: what applies at the call is read of the
        // facts in force as they are (`knowing`).
        if (fieldsOf(e).length > 0 || p.facts.some((f) => f.field !== undefined && fieldKey(p, e, f.field) === f.key)) fieldedEntries++;
        unknown.push(e);
        holes.push(hole);
        return [key, hole as V] as const;
      });
      let entries = read();
      // A structure written out with every entry known is not handed over as known: what a call works out of known
      // data is data made anew, and a loop that counts would be opened once for every number it reaches. Nor is
      // it handed over as not known, which it was until 2026-12-14: the method `i + 1` finds was then applied to a
      // list of which nothing was known, the type of its answer was not found, and a loop that counts from a
      // number written was made knowing no type of its counter (194 steps a turn, where it now takes 15). It is known by
      // its shape: the data it holds is handed over as not known, each with the fields it carries, as it will be
      // at the loop's next turn.
      if (unknown.length === 0 && writtenOut.has(x) && x.entries.some(([, e]) => seen(e) instanceof Bits)) {
        [unknown, holes, knownEntries, fieldedEntries, forgetting] = [[], [], 0, 0, true];
        entries = read();
      }
      if ((knownEntries === 0 && fieldedEntries === 0 && !(writtenOut.has(x) && x.entries.length > 0)) || unknown.length === 0) return undefined;
      const template = new Struct(entries);
      templates.set(template, holes);
      // Met inside a call of the same function, the structure is known in part only as it was there: the
      // same entries, the same ones known. A structure that grows from call to call would otherwise make
      // an instance for every size it reaches.
      // A structure written out has the keys written, whatever call it is met in, and is not held to this:
      // every call of the standard language goes through one function, so a call written inside another
      // with another count of arguments was known in no part.
      const was = open === undefined ? undefined : seen(open[i]);
      const sameKeys = (o: Struct): boolean => o.entries.length === x.entries.length && o.entries.every(([k], j) => k === x.entries[j][0] || (k !== null && x.entries[j][0] !== null && sameInformation(k, x.entries[j][0] as V)));
      if (open !== undefined && !writtenOut.has(x) && !(was instanceof Struct && sameKeys(was))) return undefined;
      built.add(template);
      p.anew.add(template);
      templates.set(template, holes);
      partsGiven.set(i, unknown);
      return template;
    };
    const args = met.map((l, i): V | undefined => {
      const x = seen(l);
      // A symbol that is data is known. It is handed over quoted: put into the body bare, it would be read as a name.
      if (x instanceof Sym && through(l) instanceof Quoted) return through(l);
      if (x instanceof Refuted || x instanceof Lazy || x instanceof Expr || x instanceof NameRef || x instanceof Param || x instanceof Sym || x instanceof CellV || !known(x)) return undefined;
      if (typeof x === "object" && x !== null && (p.anew.has(x) || holdsAnUnknown(x, open?.[i])) && !(open !== undefined && sameInformation(open[i], x) && contained(p, x, new Set()))) return inPart(x, i);
      return x;
    });
    const rest = given.flatMap((l, i) => (args[i] === undefined ? [l] : (partsGiven.get(i) ?? [])));
    // With nothing known of the arguments and nothing known around the call, the call stays a call of the function as written.
    // What is handed over and not known may still carry a field that is: an argument, or an entry of a
    // structure known in part. That is a field fact of it, in force at this call and no further: the
    // instance made for the call knows the field of its unknown.
    const carried: Fact[] = [];
    for (const l of rest)
      for (const f of fieldsOf(l)) {
        const key = fieldKey(p, l, f.field);
        if (key !== undefined) carried.push({ key, value: f.held, about: l, field: f.field });
      }
    if (observed()) {
      const told = given.map((l, i): ArgumentTold => {
        const handed = args[i] === undefined ? [l] : (partsGiven.get(i) ?? []);
        return { known: args[i] === undefined ? "none" : partsGiven.has(i) ? "part" : "all", unknowns: handed.length, fields: handed.flatMap((h) => fieldsOf(h).map((f) => f.field.fqn)) };
      });
      did(site, { what: "met", function: out(fn), conditions: unsure, arguments: told });
    }
    if (p.facts.length === 0 && carried.length === 0 && args.every((a) => a === undefined)) {
      if (observed()) did(site, { what: "left", function: out(fn), why: "nothing known" });
      return new Expr(asWritten, given);
    }
    const places = rest.map((a) => keyOf(p, a));
    // A specialized instance written out, met in another specialization: its body is what was left knowing
    // what it was made to know. Where the call knows no argument and nothing more of what the body
    // looks up, evaluating the body again would leave it as it is: the call stays a call of the instance.
    const more = writtenAsks.get(writtenOf(fn));
    if (more !== undefined && args.every((a) => a === undefined) && knowing(p, places, more, carried).text === "") {
      if (observed()) did(site, { what: "left", function: out(fn), why: "knows nothing more" });
      return new Expr(asWritten, given);
    }
    const sent = (to: Specialized, how: "made" | "made before" | "open", applies: readonly Fact[]): Step => {
      // A known answer is the value (docs/records/book-pass/what-is-known.md, section 15.2): where the instance's
      // body left a value that is known and was there before the specialization, a call of it is that value, and
      // whoever reads it can decide more. The body left it needing none of what the call hands over.
      const answer = to.whole && to.left !== undefined ? leftOf(to.left) : undefined;
      // A structure with an entry left unevaluated is not a known answer: the entry is an expression over what
      // this instance was handed, and another call hands over something else
      // (docs/records/book-pass/what-is-known.md, section 24).
      const answered = answer !== undefined && (answer instanceof Bits || answer instanceof Struct || answer instanceof Fn) && settledBefore(p, answer) && knownInFull(answer);
      if (observed()) did(site, { what: "sent", function: out(fn), instance: numberOfInstance(to), how, applies: applies.map(factTold), answered });
      if (answered) return answer as V;
      // An answer that is a structure made of what is known and of what the instance was handed, each as it was
      // handed: a call of it is that structure, written with what this call hands over. Whoever is handed it
      // then knows its shape and the entries that are known.
      if (answer instanceof Struct && to.whole && to.split === undefined) {
        const entries: (readonly [V | null, V])[] = [];
        for (const [k, e] of answer.entries) {
          const y = seen(e);
          const at = y instanceof Param ? to.params.indexOf(y) : -1;
          if (at >= 0 && at < rest.length) entries.push([k, rest[at]]);
          else if (settledBefore(p, y) && knownInFull(y)) entries.push([k, y]);
          else break;
        }
        const carried = [...(answer.fields ?? [])];
        if (entries.length === answer.entries.length && carried.every(([, f]) => settledBefore(p, seen(f)))) {
          const written = carrying(new Struct(entries), answer.fields) as Struct;
          built.add(written);
          p.anew.add(written);
          writtenOut.add(written);
          return written;
        }
      }
      // Called from another body while its own is open, the instance reaches itself through others: it is not split.
      if (!to.whole && p.current !== to) to.calledElsewhere = true;
      const call = new Expr(to.ref, rest);
      return to.whole && to.split !== undefined ? finished(p, to, call, scope) : call;
    };
    const sameArguments = (c: Specialized): boolean => c.args.every((a, i) => (a === undefined ? args[i] === undefined : args[i] !== undefined && sameArgument(a, args[i] as V)));
    const argsFound = args;
    // Evaluates the body of a new instance, knowing the facts given and no others.
    const made = (knowingText: string, facts: Fact[], general: boolean, then: (instance: Specialized) => Step, of?: Specialized, knows: readonly string[] = []): Step => {
      const found = argsFound;
      // Each instance has unknowns of its own: a structure known in part is written again for it, with new ones.
      const args = found.map((a) => {
        const holes = a instanceof Struct ? templates.get(a) : undefined;
        if (!(a instanceof Struct) || holes === undefined) return a;
        const own: Param[] = [];
        const again = new Struct(
          a.entries.map(([k, e]) => {
            if (!(e instanceof Param && holes.includes(e))) return [k, e] as const;
            own.push(new Param(e.name));
            return [k, own[own.length - 1] as V] as const;
          }),
        );
        built.add(again);
        p.anew.add(again);
        templates.set(again, own);
        return again;
      });
      const instance: Specialized = { fn, args, knowing: knowingText, params: fn.params.flatMap((q, i) => (args[i] === undefined ? [new Param(q.name)] : args[i] instanceof Struct ? (templates.get(args[i] as Struct) ?? []) : [])), ref: new Param(`kernel.specialized.${p.made.length + 1}`), asks: new Set(), questions: [], places, whole: false, general: of, knows };
      // What an unknown stands for is set once, here, where the unknown is made: so it was evaluated before the
      // unknown existed, and following `standsFor` leads down and never round (`keyOf`, `saidIn`).
      instance.params.forEach((q, i) => {
        unknownOf.set(q, instance);
        if (p.standsFor.has(q)) throw new KernelFault("a specialized instance's unknown was given what it stands for twice");
        p.standsFor.set(q, rest[i]);
      });
      p.instancesMade.set(fn, [...(p.instancesMade.get(fn) ?? []), instance]);
      p.made.push(instance);
      instancesNamed.set(instance.ref, { instance, within: p });
      if (observed()) did(site, { what: "instance", function: out(fn), instance: p.made.length, knows: facts.map(factTold), ...(of === undefined ? {} : { beside: numberOfInstance(of) }) });
      let next = 0;
      const env = new Map(
        fn.params.map((q, i) => {
          const a = args[i];
          if (a === undefined) return [q, instance.params[next++]] as const;
          if (a instanceof Struct) next += templates.get(a)?.length ?? 0;
          return [q, a] as const;
        }),
      );
      // The instance's body is a body: what it does first, it does whenever it is called. So the
      // conditions that enclose this call do not enclose it. And it knows what it was made
      // to know and nothing else of the branch that reached it: it is called from elsewhere.
      const body = (again: boolean): Step => {
        const [was, wasCurrent, wasForcing, wasFacts] = [unsure, p.current, forcing, p.facts];
        unsure = 0;
        p.current = instance;
        forcing = false;
        p.facts = facts;
        if (general) p.asking.push(instance);
        return after(new Call(openingGen(fn, () => evaluate(substitute(fn.body, env, new Map()), scope), fn.params.map((_, i) => args[i] ?? UNKNOWN_ARGUMENT)), undefined), (left) => {
          // An instance handed nothing that is not known leaves an answer that hangs on nothing a call hands over.
          // Where that answer is a structure, an entry nothing read yet is still to evaluate, and a call of the
          // instance would be told nothing of the structure (`sent`: a known answer is the value only where it is
          // known in full). So each such entry is evaluated ahead now, in the instance's own body and knowing what
          // the instance knows: a run may not need it, so it performs nothing and a refutation it comes to is held.
          const answer = leftOf(left);
          // And what an answer puts in a structure is asked for where a call of the instance is asked what every
          // entry of its answer carries (`entriesCarry`): each thing put that nothing read yet is evaluated ahead too.
          const ahead: V[] = answer instanceof Struct ? [...answer.entries.map(([, x]) => x), ...(answer.fields?.values() ?? [])] : [];
          {
            const [stack, met]: [V[], Set<V>] = [[left], new Set()];
            while (stack.length > 0 && met.size < 256) {
              const x = leftOf(stack.pop() as V);
              if (!(x instanceof Expr) || met.has(x)) continue;
              met.add(x);
              const f = leftOf(x.fn);
              if (f instanceof Writer && x.args.length === 2) stack.push(x.args[0]);
              else if (f instanceof KernelPrim && f.name === "if" && x.args.length === 3) stack.push(x.args[1], x.args[2]);
              else if (f instanceof KernelPrim && f.name === "then" && x.args.length === 2) stack.push(x.args[1]);
              else if (f instanceof KernelPrim && f.name === "put" && x.args.length === 3) (stack.push(x.args[0]), ahead.push(x.args[2]));
              else if (instanceNamed(p, f) !== undefined) stack.push(...x.args);
            }
          }
          for (const e of ahead) {
            if (!(e instanceof Lazy) || e.done || e.busy || finals?.has(e)) continue;
            const wasUnsure = unsure;
            unsure = 1;
            forcing = true;
            collectors.push(new Map());
            try {
              run(evaluate(e, e.scope));
            } finally {
              collectors.pop();
              unsure = wasUnsure;
              forcing = false;
            }
          }
          unsure = was;
          p.current = wasCurrent;
          forcing = wasForcing;
          p.facts = wasFacts;
          if (general) p.asking.splice(p.asking.lastIndexOf(instance), 1);
          const gives = givesOf(p, left, instance, facts) ?? NOTHING_GIVEN;
          // What the body was found to give, every call of the instance gives: a call of itself inside it too.
          // Where the body asked that of such a call and was told nothing, it is evaluated once more, now told
          // (docs/records/book-pass/what-is-known.md, section 14). What is found is proved and not supposed, so
          // nothing is checked after, and once more is enough: the second evaluation asks nothing the first did not.
          if (!again && instance.askedOpen === true && gives.size > 0 && !(left instanceof Refuted)) {
            instance.gives = gives;
            if (observed()) did(site, { what: "again", function: out(fn), instance: numberOfInstance(instance), gives: givenTold(gives, left), left: out(leftOf(left) ?? left) });
            return body(true);
          }
          // What the first evaluation proved stands, whatever shape the second left.
          instance.gives = again ? new Map([...gives, ...(instance.gives ?? NOTHING_GIVEN)]) : gives;
          // Every body that calls its own instance is read for its form. The loop is split from the paths that end it
          // only where those paths give a set of values in some field: a loop whose answer is known as one thing gains
          // nothing by it, and each call from outside would build a structure and read it (measured: conforming-type.md, section 24.3).
          const form = splitOf(p, instance, left);
          const split = form !== undefined && [...instance.gives.values()].some((g) => g.values.length > 1) ? form : undefined;
          // Ruled 2026-12-11: what is handled is held strictly. A loop that is to be split and has a path that cannot
          // be written in another body is a case not handled, said at once (section 24.9).
          if (split !== undefined && !split.fixed) throw new KernelFault("specializing, a loop whose paths give a set has a path that cannot be written where the loop is called: a case not handled");
          instance.left = split?.loop() ?? left;
          instance.split = split?.split;
          instance.whole = true;
          if (observed()) did(site, { what: "done", function: out(fn), instance: numberOfInstance(instance), gives: givenTold(instance.gives, left), left: out(leftOf(instance.left) ?? instance.left) });
          // The loop gives its structure, of which nothing is known; what the paths give is read where each call is finished.
          if (split !== undefined) instance.gives = NOTHING_GIVEN;
          return then(instance);
        });
      };
      return body(false);
    };
    // A function is specialized first knowing nothing but its known arguments, and what its
    // body looks up is noted. Then, where knowledge applies to a call, an instance is made
    // for that knowledge. An instance made with one knowledge is never called where another applies.
    const chosen = (general: Specialized): Step => {
      // What the body asked of every entry of something it was handed is asked of what this call hands over, and
      // what is found is a fact of that in force at this call, as a field the argument carries is.
      for (const ask of general.asks) {
        const cut = ask.lastIndexOf("@p");
        const e = cut < 0 ? undefined : eachFields.get(ask.slice(0, cut));
        const at = e === undefined ? -1 : Number(ask.slice(cut + 2));
        if (e === undefined || !Number.isInteger(at) || at < 0 || at >= rest.length) continue;
        const key = fieldKey(p, rest[at], e.each);
        if (key === undefined || carried.some((c) => c.key === key) || p.facts.some((c) => c.key === key)) continue;
        const a = asked(p, { of: rest[at], field: e.each });
        const value = a === undefined ? undefined : seen(a.value);
        if (value !== undefined && value !== NO_ENTRY && settledBefore(p, value)) carried.push({ key, value, about: rest[at], field: e.each });
      }
      // What the body called asked is asked by the body that calls it, of what this call hands over: a fact a
      // caller of that body holds reaches the instance inside only where the body between is made knowing it.
      const outer = p.asking[p.asking.length - 1];
      if (outer !== undefined && outer !== general && general.questions.length > 0) {
        const handed = new Map(general.params.flatMap((q, i) => (i < rest.length ? [[q, rest[i]] as const] : [])));
        for (const q of general.questions) {
          const of = substitute(q.of, handed, new Map());
          const text = saidIn(p, [], of, outer.params)[0];
          const ask = text === undefined ? undefined : q.field === undefined ? text : `${q.field.fqn}@${text}`;
          if (ask === undefined || outer.asks.has(ask)) continue;
          outer.asks.add(ask);
          outer.questions.push({ of, field: q.field });
        }
      }
      const applies = knowing(p, places, general.asks, carried);
      if (applies.text === "") return sent(general, wasMade === general ? "made" : "made before", []);
      const found = (p.instancesMade.get(fn) ?? []).find((c) => c.knowing === applies.text && sameArguments(c));
      if (found !== undefined) return sent(found, "made before", applies.facts);
      return made(applies.text, applies.facts, false, (instance) => sent(instance, "made", applies.facts), general, applies.about);
    };
    let wasMade: Specialized | undefined;
    const general = (p.instancesMade.get(fn) ?? []).find((c) => c.knowing === "" && sameArguments(c));
    if (general === undefined)
      return made("", [], true, (instance) => {
        wasMade = instance;
        return chosen(instance);
      });
    // Met while its own body is still being evaluated, the instance that knows nothing serves: it is right anywhere.
    return general.whole ? chosen(general) : sent(general, "open", []);
  };
  /**
   * True of a value made anew that holds nothing unknown: bits, or a structure whose every
   * entry is worked out and is such a value or a value that was there before. A specialized instance is
   * bound outside every other specialized instance, and is called from anywhere. A value it is made for
   * must not hold what only one place knows: an unknown of the specialized instance in whose body it was
   * made, or a function written there, which may read one.
   */
  const containedWalk = function* (p: NonNullable<typeof programs>, v: V, visiting: Set<V>): Walk<boolean> {
    const x = seen(v);
    if (x instanceof Bits || x instanceof Prim || x instanceof KernelPrim || x instanceof Quoted || x instanceof Key) return true;
    if (x instanceof Lazy || x instanceof Expr || x instanceof NameRef || x instanceof Param || x instanceof Sym || x instanceof CellV || x instanceof Refuted || x instanceof Decided) return false;
    if (!p.anew.has(x)) return true; // a structure or a function that was there before
    if (!(x instanceof Struct)) return false; // a function written during the specialization
    if (visiting.has(x)) return true;
    visiting.add(x);
    for (const [, e] of x.entries) if (!(yield* answer(containedWalk(p, e, visiting)))) return false;
    return true;
  };
  const contained = (p: NonNullable<typeof programs>, v: V, visiting: Set<V>): boolean => walked(containedWalk(p, v, visiting));
  /** True of a function as written that holds something put into it: an argument, or a parameter that is not its own. */
  const capturing = new WeakMap<Fn, boolean>();
  /**
   * `own` counts the parameters of the functions the walk is inside, one list shared by every level: a
   * function's parameters are added on entering it and taken off on leaving, so the work for a depth is
   * its own and not the depth of every level before it. The walk has no set of what it has visited. A
   * program can make a structure that holds itself, through a name of a block (`ones = [1, ones]`). This
   * walk meets such a structure as it is written, where the way round is a name, or as it was evaluated,
   * where the way round is a value put off: it stops at both, and at a cell. An expression, a structure
   * as written and a function are built from parts that already exist and do not change after, so through
   * those alone there is no way round. No program was found that brings this walk round (2026-12-03).
   */
  const capturesWalk = function* (v: V, own: Map<Param, number>): Walk<boolean> {
    if (v instanceof Lazy) return true;
    if (v instanceof Param) return !own.has(v);
    if (v instanceof Expr) {
      if (yield* answer(capturesWalk(v.fn, own))) return true;
      for (const a of v.args) if (yield* answer(capturesWalk(a, own))) return true;
      return false;
    }
    if (v instanceof Struct) {
      if (settled.has(v)) return false;
      for (const [, e] of v.entries) if (yield* answer(capturesWalk(e, own))) return true;
      return false;
    }
    if (!(v instanceof Fn)) return false;
    if (own.size === 0) {
      let r = capturing.get(v);
      if (r === undefined) capturing.set(v, (r = yield* answer(capturesWalk(v.body, withParams(new Map(), v.params, 1)))));
      return r;
    }
    withParams(own, v.params, 1);
    const r = yield* answer(capturesWalk(v.body, own));
    withParams(own, v.params, -1);
    return r;
  };
  const withParams = (own: Map<Param, number>, params: readonly Param[], by: 1 | -1): Map<Param, number> => {
    for (const q of params) {
      const n = (own.get(q) ?? 0) + by;
      if (n === 0) own.delete(q);
      else own.set(q, n);
    }
    return own;
  };
  const captures = (v: V, own: readonly Param[]): boolean => walked(capturesWalk(v, withParams(new Map(), own, 1)));
  /** The kernel's primitives whose value is a value made anew. */
  const ANEW = new Set(["join", "slice", "put", "build", "length", "count", "same", "kind", "key", "symbol", "spelling"]);
  /** In what an opened function was given, an argument of a specialized instance that is not known: the same as no value. */
  const UNKNOWN_ARGUMENT = new Param("kernel.unknown");

  /**
   * A function's body evaluated with its parameters unknown, under a budget. Nothing is
   * performed: an effect stays in what is left. A call to a function being opened is opened
   * under decided conditions, as a run would open it, and under a condition not decided goes
   * to a specialized instance made for the arguments that are known: see `specializedFor`. The answer is a function
   * of the same parameters whose body is what is left, with the specialized instances bound by name in a
   * block around it, of the module that made the original. A budget that does not cover the
   * whole gives no function.
   */
  /** The expressions left in what a specialization made, each counted once: a measure of its size. */
  const partsLeft = (bodies: readonly V[]): number => {
    const seen = new Set<V>();
    let n = 0;
    const walk = function* (v: V): Walk<void> {
      if (!(v instanceof Lazy || v instanceof Expr || v instanceof Struct || v instanceof Fn) || seen.has(v)) return;
      seen.add(v);
      // A value evaluated ahead and left unfinished holds what is left of it, as one that is done does.
      if (v instanceof Lazy) yield walk(v.value);
      else if (v instanceof Expr) {
        n += 1;
        // A loop that was split gives its structure. Only its own turns and the reading of a call from outside may call it.
        if (v.fn instanceof Param && instancesNamed.get(v.fn)?.instance.split !== undefined && !loopCalls.has(v)) throw new KernelFault("specializing, a loop that was split is called where its answer is wanted");
        for (const x of [v.fn, ...v.args]) yield walk(x);
      } else if (v instanceof Struct) {
        if (!settled.has(v)) for (const [, e] of v.entries) yield walk(e);
      } else yield walk(v.body);
    };
    for (const b of bodies) walked(walk(b));
    return n;
  };
  const specialized = (f: Fn, allowed: number, scope: ScopeV): Step => {
    const [outer, wasAhead, wasSpeculative, wasFinals, wasUnsure, wasForcing] = [budget, ahead, speculative, finals, unsure, forcing];
    unsure = 0;
    forcing = false;
    budget = Math.min(outer, spent + allowed);
    ahead = true;
    speculative = true;
    const mineFinals = (finals = new Set());
    const spentBefore = spent;
    const wasPrograms = programs;
    const mine: Programs = (programs = { before: Lazy.made, ranges: [], within: 0, anew: new WeakSet(), scopes: new Map(), current: undefined, facts: [], standsFor: new Map(), asking: [], using: [], answers: new WeakMap(), keys: new WeakMap(), unkeyed: new WeakSet(), said: new WeakMap(), instancesMade: new Map(), made: [], finals: mineFinals });
    // The body is evaluated with parameters of its own. What is left may hold the original
    // function, as a call to itself that was not opened, and the two must not share theirs.
    const params = f.params.map((p) => new Param(p.name));
    const body = substitute(f.body, new Map(f.params.map((p, i) => [p, params[i]] as const)), new Map());
    const openedBefore = opened;
    opened = { fn: f, given: undefined, up: openedBefore, unsure, within: programs, body: programs?.current };
    if (observed()) did(f, { what: "begun", function: out(f), allowed });
    let outcome: "made" | "limit" | "as written" | "refuted" | undefined;
    /** The steps the specialization took, as its end tells them. */
    let took = 0;
    let left: V;
    try {
      left = run(evaluate(body, scope));
      // What is left unevaluated is specialized too. An entry of a structure that nothing
      // needed here, or an argument nothing read, is still as it was written: a call in it is
      // a call of the function as written. A run may need it. So each is evaluated ahead now,
      // as under a condition not decided, since a run may also not need it: a call in it to a
      // function being opened goes to a specialized instance. Evaluating one may leave more, in what it
      // leaves or in a specialized instance it makes; they are taken in turn until none is left. It performs
      // nothing, and a refutation it comes to is held until something needs the value.
      const taken = new Set<Lazy>();
      const seenParts = new Set<V>();
      const leftUnevaluated = (v: V, found: Lazy[]): void => walked(leftWalk(v, found));
      const leftWalk = function* (v: V, found: Lazy[]): Walk<void> {
        if (v instanceof NameRef) {
          const b = bindingOf(v);
          if (b !== undefined && mine.scopes.has(b.scope) && !seenParts.has(b.binding.value as V)) yield leftWalk(b.binding.value as V, found);
          return;
        }
        if (!(v instanceof Lazy || v instanceof Expr || v instanceof Struct || v instanceof Fn)) return;
        if (v instanceof Lazy) {
          if (ownerOf(mine, v) !== mine) return;
          if (!v.done && !v.busy && !finals?.has(v)) {
            if (!taken.has(v)) found.push(v);
            return;
          }
          if (seenParts.has(v)) return;
          seenParts.add(v);
          yield leftWalk(v.value, found);
          return;
        }
        if (seenParts.has(v)) return;
        seenParts.add(v);
        if (v instanceof Expr) for (const x of [v.fn, ...v.args]) yield leftWalk(x, found);
        else if (v instanceof Struct) {
          if (!settled.has(v)) for (const [, e] of v.entries) yield leftWalk(e, found);
        } else yield leftWalk(v.body, found);
      };
      for (;;) {
        // The top function's first, then each specialized instance's, in the order they were made.
        const bodies: V[] = [left, ...mine.made.filter((c) => c.left !== undefined).map((c) => c.left as V)];
        let any = false;
        for (const part of bodies) {
          const found: Lazy[] = [];
          seenParts.clear();
          leftUnevaluated(part, found);
          for (const l of found) {
            if (taken.has(l)) continue;
            taken.add(l);
            any = true;
            const wasUnsureHere = unsure;
            unsure = 1;
            forcing = true;
            collectors.push(new Map());
            try {
              run(evaluate(l, l.scope));
            } finally {
              collectors.pop();
              unsure = wasUnsureHere;
              forcing = false;
            }
          }
        }
        if (!any) break;
      }
      outcome = !(left instanceof Refuted) ? "made" : "refuted";
    } catch (e) {
      // The budget of the specialization ran out: the answer is "limit", as an attempt's is.
      if ((e instanceof LimitReached && spent < outer) || e instanceof RangeError) {
        outcome = "limit";
        rest({ kind: "limit" });
        return failure("limit");
      }
      throw e;
    } finally {
      budget = outer;
      ahead = wasAhead;
      speculative = wasSpeculative;
      finals = wasFinals;
      unsure = wasUnsure;
      programs = wasPrograms;
      forcing = wasForcing;
      opened = openedBefore;
      // Counted whether it ended or not: a specialization that ran out of budget spent its steps too.
      specializing.instances += mine.made.length;
      took = spent - spentBefore;
      // Where a function is made, the end is told once it is written, with it (below).
      if (outcome !== undefined && outcome !== "made" && observed()) did(f, { what: "ended", function: out(f), outcome, spent: took, instances: mine.made.length });
      if (wasPrograms === undefined) {
        specializing.calls += 1;
        specializing.steps += spent - spentBefore;
      }
    }
    // A body refuted whatever its parameters is a refutation of the whole.
    if (left instanceof Refuted) return left;
    const around = (v: Lazy): boolean => ownerOf(mine, v) !== mine;
    // What is left may read a name of a block that was evaluated here: a function written in
    // the block, or a value that reads itself by its name. The scope the name is read in was
    // made while specializing; its unknowns are this specialization's own, and no call puts
    // a value in their place. So the name is written out: bound, under a name of its own, in
    // a block around the body in which its block was evaluated, to what is left of what it
    // was bound to. (From 2026-11-21 to 2026-12-07 the name was left as it stood and the
    // function made gave no value; from then to 2026-12-08 the function as written was given back.)
    const writtenIn = (body: Specialized | undefined) => ({
      refuted: (r: Refuted) => refutedFrom.get(r),
      of: (ref: NameRef) => {
        const found = bindingOf(ref);
        const made = found === undefined ? undefined : mine.scopes.get(found.scope);
        if (found === undefined || made === undefined) return undefined; // a name of the program
        // A name of the body asked for may be read from a specialized instance: the instance read a
        // value of the body that holds a function made there, which calls a function of the body's
        // block by its name. The instance is bound inside the function made of the whole, in reach
        // of all the body's block can read, so the name is written out in the instance as well.
        // A name of one instance read from another body cannot be written out in either: a call of a
        // written instance whose block is a body's stays a call (`specializedFor`). Any other case
        // is a fault of the specializer, and is said, not passed over.
        if (made.owner !== body && made.owner !== undefined) throw new KernelFault(`specializing, the name ${ref.sym.fqn} of a block evaluated in one body is read from another`);
        const value = found.binding.value;
        const closed = value instanceof Fn ? close(value, found.scope) : undefined;
        // A value nothing has needed is still as the block wrote it. Tied here, it means the same, and what is written out names no free name.
        if (value instanceof Lazy && !value.done && !value.busy) value.value = tie(value.value, value.scope, new Map());
        return { id: found.binding, name: intern(`kernel.scope.${made.n}.${ref.sym.fqn}`), value: closed ?? value };
      },
    });
    specializing.parts += partsLeft([left, ...mine.made.filter((c) => c.left !== undefined).map((c) => c.left as V)]);
    let whole = asBody(left, around, writtenIn(undefined));
    if (mine.made.length > 0) {
      // The specialized instances are bound in a block around the body, each to a name, and each call to a
      // specialized instance, which held a stand-in until now, reads that name.
      const names = new Map(mine.made.map((c) => [c.ref, intern(c.ref.name)] as const));
      const memo = new Map<V, V>();
      const written = new Map(mine.made.map((c) => [c.ref, { params: c.params, body: asBody(c.left as V, around, writtenIn(c)), owner: c.fn.owner }] as const));
      const [top, kept] = inlinedInstances(whole, written);
      const bound = [...kept].map(([ref, c]) => {
        const instance = new Fn(c.params, substitute(c.body, names, memo));
        instance.owner = c.owner;
        writtenInstances.add(instance);
        const from = mine.made.find((m) => m.ref === ref);
        if (from !== undefined) writtenAsks.set(instance, new Set([...(from.general ?? from).asks].filter((a) => !from.knows.includes(a))));
        return [names.get(ref) as V, instance as V] as const;
      });
      whole = bound.length === 0 ? top : new Expr(kernelPrims.get("block") as V, [new Struct(bound), substitute(top, names, memo)]);
    }
    // What is written out is counted beside what was left: an instance put in place of its call, or dropped, is not written.
    specializing.written += partsLeft([whole]);
    const made = new Fn(params, whole);
    made.owner = f.owner;
    const closed = close(made, scope);
    if (observed()) did(f, { what: "ended", function: out(f), outcome: "made", spent: took, instances: mine.made.length, made: out(closed) });
    return closed;
  };
  /** A written body's parts, where it has any to walk: a settled structure and a restored expression are whole. */
  const writtenParts = (v: V): V[] | undefined =>
    v instanceof Expr ? (restored.has(v) ? undefined : [v.fn, ...v.args]) : v instanceof Fn ? [v.body] : v instanceof Struct && !settled.has(v) ? v.entries.map(([, e]) => e) : undefined;
  /** One answer for each part of a written body, the parts' answers first. A part met again has the answer it had. */
  const folded = <T>(root: V, memo: Map<V, T>, leaf: (v: V) => T, join: (v: Expr | Struct | Fn, parts: T[]) => T): T => {
    const at = (v: V): T | undefined => (writtenParts(v) === undefined ? leaf(v) : memo.get(v));
    const first = at(root);
    if (first !== undefined) return first;
    const nodes: V[] = [root];
    const next: number[] = [0];
    const made: T[][] = [[]];
    for (;;) {
      const top = nodes.length - 1;
      const v = nodes[top] as Expr | Struct | Fn;
      const parts = writtenParts(v) as V[];
      if (next[top] < parts.length) {
        const c = parts[next[top]];
        const r = at(c);
        if (r === undefined) {
          nodes.push(c);
          next.push(0);
          made.push([]);
        } else {
          made[top].push(r);
          next[top]++;
        }
        continue;
      }
      const r = join(v, made[top]);
      memo.set(v, r);
      nodes.pop();
      next.pop();
      made.pop();
      if (top === 0) return r;
      made[top - 1].push(r);
      next[top - 1]++;
    }
  };
  /** A written part made again of the parts given, or itself where none differs. */
  const remade = (v: Expr | Struct | Fn, parts: V[]): V => {
    let r: V = v;
    if (v instanceof Expr) {
      if (parts.some((x, i) => x !== (i === 0 ? v.fn : v.args[i - 1]))) r = new Expr(parts[0], parts.slice(1));
    } else if (v instanceof Struct) {
      if (parts.some((x, i) => x !== v.entries[i][1])) r = new Struct(v.entries.map(([k], i) => [k, parts[i]] as const));
    } else if (parts[0] !== v.body) r = new Fn(v.params, parts[0]);
    return keep(v, r);
  };
  /** A pure primitive over bits is its value: an argument written in where a parameter stood can make it so. A refutation stays as written. */
  const folded1 = (v: V): V => {
    if (!(v instanceof Expr && v.fn instanceof Prim && v.fn.declaration.purity === "pure" && v.args.length > 0 && v.args.every((a) => a instanceof Bits))) return v;
    try {
      const r = run(evaluate(v, new ScopeV(undefined)));
      return r instanceof Bits ? r : v;
    } catch (e) {
      if (e instanceof LimitReached) throw e;
      return v;
    }
  };
  /** The most parts an instance called from more than one place may have and still be written in at each. */
  const SMALL_INSTANCE = 8;
  type Written = { readonly params: Param[]; readonly body: V; readonly owner: Fn["owner"] };
  /**
   * The specialized instances written in where they are called. An instance that does not come
   * to call itself, and is only ever called, is written in at a call: its body with each
   * parameter replaced by the argument. It is written in where it is called from one place, or
   * is small. An argument is evaluated when needed, and once, and stays so: a call whose
   * argument is an expression is written in only where the body uses that parameter at most
   * once, and not inside a function. The answer is the body with the calls written in, and the
   * instances still called by name, with the calls in them written in as well.
   */
  const inlinedInstances = (whole: V, written: Map<Param, Written>): [V, Map<Param, Written>] => {
    // What each body uses of the instances: which it calls, from how many places, and which it uses any other way.
    // Only the bodies the whole comes to count: an instance nothing calls is not written, and its calls are none.
    type Uses = { readonly uses: Set<Param>; readonly calls: Map<Param, number>; readonly held: Set<Param> };
    const usesOf = (body: V): Uses => {
      const [uses, calls, held] = [new Set<Param>(), new Map<Param, number>(), new Set<Param>()];
      const seen = new Set<V>();
      const stack: V[] = [body];
      if (body instanceof Param && written.has(body)) held.add(body), uses.add(body);
      while (stack.length > 0) {
        const v = stack.pop() as V;
        const parts = writtenParts(v);
        if (parts === undefined || seen.has(v)) continue;
        seen.add(v);
        parts.forEach((x, i) => {
          if (x instanceof Param && written.has(x)) {
            uses.add(x);
            if (v instanceof Expr && i === 0) calls.set(x, (calls.get(x) ?? 0) + 1);
            else held.add(x);
          } else stack.push(x);
        });
      }
      return { uses, calls, held };
    };
    const used = new Map<Param, Uses>();
    const sizes = new Map<Param, number>();
    const edges = new Map<Param, Set<Param>>();
    for (const [ref, c] of written) {
      used.set(ref, usesOf(c.body));
      edges.set(ref, (used.get(ref) as Uses).uses);
      const seen = new Set<V>();
      const stack: V[] = [c.body];
      while (stack.length > 0 && seen.size <= SMALL_INSTANCE) {
        const v = stack.pop() as V;
        if (seen.has(v)) continue;
        seen.add(v);
        for (const x of writtenParts(v) ?? []) stack.push(x);
      }
      sizes.set(ref, seen.size);
    }
    const calls = new Map<Param, number>();
    const held = new Set<Param>();
    const reached = new Set<Param>();
    const from: Uses[] = [usesOf(whole)];
    while (from.length > 0) {
      const u = from.pop() as Uses;
      for (const [ref, n] of u.calls) calls.set(ref, (calls.get(ref) ?? 0) + n);
      for (const ref of u.held) held.add(ref);
      for (const ref of u.uses) {
        if (reached.has(ref)) continue;
        reached.add(ref);
        from.push(used.get(ref) as Uses);
      }
    }
    const reaches = (from: Param, to: Param): boolean => {
      const seen = new Set<Param>();
      const stack = [...(edges.get(from) ?? [])];
      while (stack.length > 0) {
        const r = stack.pop() as Param;
        if (r === to) return true;
        if (seen.has(r)) continue;
        seen.add(r);
        stack.push(...(edges.get(r) ?? []));
      }
      return false;
    };
    const open = new Set<Param>();
    for (const ref of written.keys())
      if (!held.has(ref) && !reaches(ref, ref) && ((calls.get(ref) ?? 0) <= 1 || (sizes.get(ref) as number) <= SMALL_INSTANCE)) open.add(ref);
    if (open.size === 0) return [whole, written];
    // How often a body uses each of its parameters: twice stands for more than once, and for a use inside a function.
    const counts = new Map<Param, number[]>();
    const countsOf = (ref: Param): number[] => {
      const had = counts.get(ref);
      if (had !== undefined) return had;
      const c = written.get(ref) as Written;
      const n = c.params.length;
      const none = new Array<number>(n).fill(0);
      const r = folded<number[]>(done(ref), new Map(), (v) => (v instanceof Param && c.params.includes(v) ? none.map((_, i) => (c.params[i] === v ? 1 : 0)) : none), (v, parts) =>
        none.map((_, i) => Math.min(2, parts.reduce((sum, part) => sum + part[i], 0) * (v instanceof Fn ? 2 : 1))),
      );
      counts.set(ref, r);
      return r;
    };
    const plain = (v: V): boolean => !(v instanceof Expr || v instanceof Fn || (v instanceof Struct && !settled.has(v)));
    const within = (body: V): V =>
      folded<V>(body, new Map(), (v) => v, (v, parts) => {
        const r = folded1(remade(v, parts));
        if (!(r instanceof Expr && r.fn instanceof Param && open.has(r.fn))) return r;
        const c = written.get(r.fn) as Written;
        if (c.params.length !== r.args.length) return r;
        const uses = countsOf(r.fn);
        if (r.args.some((a, i) => uses[i] > 1 && !plain(a))) return r;
        // What the arguments make known in the body is worked out: a primitive over numbers now known.
        // A call in it whose argument is now a number may be written in where it could not be before.
        return within(folded<V>(substitute(done(r.fn), new Map(c.params.map((p, i) => [p, r.args[i]] as const)), new Map()), new Map(), (x) => x, (x, xs) => folded1(remade(x, xs))));
      });
    const finished = new Map<Param, V>();
    const done = (ref: Param): V => {
      let r = finished.get(ref);
      if (r === undefined) finished.set(ref, (r = within((written.get(ref) as Written).body)));
      return r;
    };
    const top = within(whole);
    // An instance still called by name is kept, with all it calls by name.
    const kept = new Map<Param, Written>();
    const keepFrom = (body: V): void => {
      const seen = new Set<V>();
      const stack: V[] = [body];
      while (stack.length > 0) {
        const v = stack.pop() as V;
        if (v instanceof Param && written.has(v) && !kept.has(v)) {
          const c = written.get(v) as Written;
          kept.set(v, { ...c, body: done(v) });
          stack.push(done(v));
          continue;
        }
        if (seen.has(v)) continue;
        seen.add(v);
        for (const x of writtenParts(v) ?? []) stack.push(x);
      }
    };
    keepFrom(top);
    return [top, new Map([...written.keys()].filter((ref) => kept.has(ref)).map((ref) => [ref, kept.get(ref) as Written] as const))];
  };
  /**
   * The specialized instances as they are written out, bound in the block around a function made. Each is what a
   * specialization made already: its body was evaluated knowing what it was made to know. Where the block is
   * evaluated again, in the specialization around the one that wrote it, such a function is not specialized
   * where it is made. Before, it was: its call to itself, met under its own conditions, made a new instance
   * there, which was written out and specialized in its turn, knowing two facts more each time, with no end
   * (docs/records/book-pass/claim-knowledge.md section 9).
   */
  const writtenInstances = new WeakSet<Fn>();
  /**
   * True of a written instance and of each copy made of it: tied to the block that binds it, or written out
   * again, under a name, by a specialization that left a call of it. A copy is what the instance was.
   */
  const isWrittenInstance = (f: Fn): boolean => writtenInstances.has(writtenOf(f));
  /** What a written instance's body looks up that it was not made knowing: only of these can a call know more. */
  const writtenAsks = new WeakMap<Fn, ReadonlySet<string>>();
  /**
   * True of a scope whose names can be written out where the body now being evaluated is written:
   * a block made during the specialization, or during one around it, in that same body or in the
   * body asked for. A block of one specialized instance is not in reach of another body.
   */
  const nameable = (p: Programs, scope: ScopeV): boolean => {
    const made = p.scopes.get(scope);
    return made !== undefined ? made.owner === p.current || made.owner === undefined : false;
  };
  /** The functions that have been values: see `evaluated` of a function. */
  const met = new WeakSet<Fn>();
  /** True of a scope a block made during the specialization, or during one around it. */
  const madeHere = (p: Programs, scope: ScopeV): boolean => p.scopes.has(scope);
  /**
   * A claim evaluated on the cases it is given. True of each, it is sampled: the kernel
   * evaluated it, and not in full. A case it is not true of refutes it, and is the
   * counterexample.
   */
  const sampleGen = function* (v: Expr, fn: KernelPrim, args: V[], cases: Struct, scope: ScopeV): Gen {
    const mine = new Map<string, Rest>();
    const open = cases.entries.filter(([k]) => !hidden(k));
    const each = function* (): Gen {
      for (const [, one] of open) {
        const s = needStep(evaluate(new Expr(args[0], [one]), scope), scope);
        const r: V = s instanceof Call ? yield s : s;
        if (r instanceof Refuted) return r;
        if (truthOf(r) === true) continue;
        if (known(r)) return new Refuted("a claim that is not true of a case it was sampled on", one);
        // It rests on something no answer will come for: the sample is left as an expression.
        return new Expr(fn, args);
      }
      return TRUE;
    };
    const c = framed(each(), undefined);
    c.collector = mine;
    const verdict: V = yield c;
    const rests = [...mine.values()];
    rests.forEach(rest);
    if (verdict !== TRUE) return tallied(v, verdict, rests);
    const sample: Rest = { kind: "kernel", variant: VARIANT, sampled: open.length };
    rest(sample);
    return tallied(v, new Decided(TRUE, [sample, ...rests], "sampled"), rests);
  };
  const firstGen = function* (v: Expr, fn: KernelPrim, scope: ScopeV, ctl: Ctl): Gen {
    // Both are started, and the value is that of whichever is known first; where both are
    // known at once, the first written. Neither waits for the other.
    const slots: Lazy[] = [];
    const values: V[] = [];
    // An argument that is a value with a name, or an entry, which only waits for its
    // answer: losing, its answer is kept, because something else may read it.
    const named = new Map<Lazy, Lazy>();
    const lose = (slot: Lazy): void => cancel(slot, named.get(slot));
    for (const arg of v.args) {
      const s = evaluate(arg, scope);
      const x: V = s instanceof Call ? yield s : s;
      // Known at once: it is the value, and what the other had begun is dropped.
      if (x instanceof Refuted || known(x)) {
        ctl.boundary = false;
        slots.forEach(lose);
        ctl.holds = undefined;
        return x;
      }
      // It waits for an answer that will come: it is a task. One that rests on something no
      // answer will come for is left as it is.
      const slot = ahead ? undefined : x instanceof Lazy && taskOf.get(x)?.slot === x ? x : awaited(x) !== undefined ? spawn(x, scope) : undefined;
      if (slot !== undefined) slots.push(slot);
      if (slot !== undefined && slot !== x && x instanceof Lazy) named.set(slot, x);
      values.push(slot ?? x);
      ctl.holds = [...slots];
    }
    ctl.boundary = false;
    for (;;) {
      // In the order written, the first that is over gives the value.
      for (const slot of slots) {
        if (taskOf.has(slot) || !slot.done) continue;
        const x = slot.value;
        slots.filter((other) => other !== slot).forEach(lose);
        ctl.holds = ctl.either = undefined;
        return x;
      }
      const going = slots.filter((slot) => taskOf.has(slot));
      if (going.length === 0) break;
      ctl.either = going.slice(1);
      yield waitFor(going[0]);
    }
    // Neither will be known: what is left is an expression.
    ctl.holds = ctl.either = undefined;
    return new Expr(fn, values.map((x) => (x instanceof Lazy || !(x instanceof Expr || x instanceof NameRef) ? x : later(x, scope, "kept"))));
  };
  const attemptGen = function* (v: Expr, fn: KernelPrim, steps: V, allowed: number, scope: ScopeV): Gen {
    let r: V;
    try {
      // What is attempted is needed inside the attempt: where it waits, the attempt waits, and its budget with it.
      const c = framed(passGen(() => needStep(evaluate(v.args[0], scope), scope)), undefined);
      c.cap = allowed;
      r = yield c;
    } catch (e) {
      // The attempt's own budget ran out, or the host's own limit was reached inside it:
      // either way the answer is "limit", and what goes on from it rests on a limit.
      if ((e instanceof LimitReached && spent < budget) || e instanceof RangeError) {
        rest({ kind: "limit" });
        return failure("limit");
      }
      throw e;
    }
    if (r instanceof Refuted) return failure("refuted", text(r.reason));
    if (known(r)) return r;
    // It rests on something no answer will come for. What is left is attempted again.
    return new Expr(fn, [r, steps]);
  };
  const openingGen = function* (fn: Fn, body: () => Step, given?: readonly V[]): Gen {
    const openedBefore = opened;
    opened = { fn, given, up: openedBefore, unsure, within: programs, body: programs?.current };
    try {
      const s = body();
      return s instanceof Call ? yield s : s;
    } finally {
      opened = openedBefore;
    }
  };

  /** One of the kernel's primitives that only computes, once its arguments are evaluated. */
  const computed = (v: Expr, fn: KernelPrim, args: V[], scope: ScopeV): Step => {
    const waits = (): V => new Expr(fn, args);
    if (fn.name === "register") return known(args[0]) && known(args[1]) ? registered(v.owner?.module ?? "", args[0], args[1]) : waits();
    if (fn.name === "describe") {
      const [right, f] = [seen(args[0]), args[1]];
      if (!known(right) || !known(f)) return waits();
      if (!(right instanceof Key)) return new Refuted("describing a function needs a key or the inspection right", right);
      if (!(f instanceof Fn)) return new Refuted("only a function can be described", f);
      const all = right.module === INSPECT;
      if (!all && f.owner?.module !== right.module)
        return new Refuted("describing a function needs a key of the module that made it, or the inspection right", undefined);
      return describeWhole(f, all ? undefined : right.module);
    }
    if (fn.name === "same") {
      if (!known(args[0]) || !known(args[1])) return waits();
      const [a, b] = [seen(args[0]), seen(args[1])];
      if (a instanceof Bits && b instanceof Bits) {
        if (a.bitLength !== b.bitLength) return FALSE;
        charge(a.bitLength);
        if (whole(a) && whole(b)) return a.bytes.every((x, i) => x === b.bytes[i]) ? TRUE : FALSE;
        return sameBits(a, b) ? TRUE : FALSE;
      }
      if (a instanceof Sym && b instanceof Sym) return a === b ? TRUE : FALSE;
      return new Refuted("only two bits values or two symbols can be told apart", undefined);
    }
    if (fn.name === "join") {
      if (!known(args[0]) || !known(args[1])) return waits();
      const [a, b] = [seen(args[0]), seen(args[1])];
      if (!(a instanceof Bits && b instanceof Bits)) return new Refuted("only two bits values can be joined", undefined);
      // Two values of whole bytes are kept as the two: nothing is copied here. They are
      // laid out once, when something reads the bytes, and the work is charged then.
      if (whole(a) && whole(b)) return a.bitLength === 0 ? b : b.bitLength === 0 ? a : Bits.joined(a, b, laidOutFor(account));
      charge(a.bitLength + b.bitLength);
      return packed([...bitList(a), ...bitList(b)]);
    }
    if (fn.name === "length") {
      if (!known(args[0])) return waits();
      const a = seen(args[0]);
      return a instanceof Bits ? count64(a.bitLength) : new Refuted("only a bits value has a length", args[0]);
    }
    if (fn.name === "slice") {
      if (!args.every(known)) return waits();
      const [a, from, n] = [seen(args[0]), countOf(args[1]), countOf(args[2])];
      if (!(a instanceof Bits)) return new Refuted("only a bits value can be taken apart", args[0]);
      if (from === undefined || n === undefined) return new Refuted("a place and a count are whole numbers, as bits", undefined);
      if (from + n > a.bitLength) return new Refuted(`${n} bit(s) from place ${from} is outside a value of ${a.bitLength} bit(s)`, undefined);
      // A part of whole bytes is a view of the value it is taken from: nothing is copied,
      // whatever the size of the part.
      if (whole(a) && from % 8 === 0 && n % 8 === 0) return new Bits(a.bytes.subarray(from / 8, (from + n) / 8), n);
      charge(a.bitLength);
      return partOf(a, from, n);
    }
    if (fn.name === "undecided") {
      if (!known(args[0])) return waits();
      const reason = seen(args[0]);
      if (!(reason instanceof Bits) || reason.bitLength % 8 !== 0) return new Refuted("the reason nothing could tell is a text", args[0]);
      return new Decided(new Bits(new Uint8Array(0), 0), [], "undecided", textOf(reason));
    }
    if (fn.name === "refuse") {
      if (!known(args[0])) return waits();
      const reason = seen(args[0]);
      return reason instanceof Bits && reason.bitLength % 8 === 0 ? new Refuted(textOf(reason), undefined) : new Refuted("a refusal's reason is a text", args[0]);
    }
    if (fn.name === "key") {
      const s = seen(args[0]);
      if (!(s instanceof Struct)) return known(args[0]) ? new Refuted("only a structure has entries with keys", args[0]) : waits();
      if (!known(args[1])) return waits();
      const place = countOf(args[1]);
      if (place === undefined) return new Refuted("a place is a whole number, as bits", args[1]);
      const open = openEntries(s);
      if (place >= open.count) return new Refuted(`place ${place} is outside a structure of ${open.count} entr${open.count === 1 ? "y" : "ies"}`, undefined);
      const k = open.at(place)[0];
      return k === null ? list([]) : new Quoted(seen(k) as Sym);
    }
    if (fn.name === "kind") {
      if (!known(args[0])) return waits();
      const x = seen(args[0]);
      const name = x instanceof Bits ? "bits" : x instanceof Sym ? "symbol" : x instanceof Struct ? "structure" : x instanceof Key ? "key" : x instanceof Fn || x instanceof Prim || x instanceof KernelPrim ? "function" : undefined;
      return name === undefined ? new Refuted("a value of no kind a program can hold", args[0]) : new Quoted(intern(name));
    }
    if (fn.name === "symbol") {
      if (!known(args[0])) return waits();
      const t = seen(args[0]);
      if (!(t instanceof Bits) || !whole(t) || t.bitLength === 0) return new Refuted("a symbol is made from a text that is not empty", args[0]);
      return new Quoted(intern(textOf(t)));
    }
    if (fn.name === "made") {
      // The module function this kernel recorded under an identity. Making one is the host's act (`module`); this only finds it.
      if (!known(args[0])) return waits();
      const t = seen(args[0]);
      if (!(t instanceof Bits) || !whole(t)) return new Refuted("the identity of a module is a text", args[0]);
      return modulesById.get(textOf(t)) ?? new Refuted("no module of that identity was made in this kernel", args[0]);
    }
    if (fn.name === "spelling") {
      if (!known(args[0])) return waits();
      const x = seen(args[0]);
      return x instanceof Sym ? text(x.fqn) : new Refuted("only a symbol has a spelling", args[0]);
    }
    if (fn.name === "count") {
      const s = seen(args[0]);
      // An entry keyed by a key has no place and is not counted.
      if (s instanceof Struct) return count64(openEntries(s).count);
      return known(args[0]) ? new Refuted("only a structure has a number of entries", args[0]) : waits();
    }
    if (fn.name === "get") {
      const s = seen(args[0]);
      if (!(s instanceof Struct)) return known(args[0]) ? new Refuted("only a structure has entries to read", args[0]) : waits();
      if (!known(args[1])) return waits();
      const key = seen(args[1]);
      const view = viewOf(s);
      if (key instanceof Sym) {
        const at = placeOfKey(view.items, view.length, key);
        return at >= 0 ? evaluate(view.items[at][1], scope) : new Refuted(`the structure has no entry keyed ${key.fqn}`, undefined);
      }
      if (key instanceof Key) {
        // A private entry: only this key reads it, and without it nothing tells that it is there.
        const at = placeOfKey(view.items, view.length, key);
        return at >= 0 ? evaluate(view.items[at][1], scope) : new Refuted("the structure has no entry under that key", undefined);
      }
      const place = key instanceof Bits ? countOf(key) : undefined;
      if (place === undefined) return new Refuted("an entry is read by a symbol, by a place or by a key", args[1]);
      const open = openEntries(s);
      return place < open.count ? evaluate(open.at(place)[1], scope) : new Refuted(`place ${place} is outside a structure of ${open.count} entr${open.count === 1 ? "y" : "ies"}`, undefined);
    }
    if (fn.name === "apply") {
      // The application a text writes with its arguments in a row, made from a list of them. An argument is an
      // entry with no key; it is evaluated only where the function needs it, as any argument is.
      const s = seen(args[1]);
      if (!(s instanceof Struct)) return known(args[1]) ? new Refuted("a function is applied to a structure of arguments", args[1]) : waits();
      const view = viewOf(s);
      const given: V[] = [];
      for (let i = 0; i < view.length; i++) if (view.items[i][0] === null) given.push(view.items[i][1]);
      return evaluate(new Expr(args[0], given), scope);
    }
    throw new KernelFault(`the kernel primitive "${fn.name}" has no evaluation`);
  };

  /** A value with every entry of every structure in it evaluated, in order. A refutation inside is the whole's. */
  const inFull = (v: V, scope: ScopeV): Step =>
    after(evaluate(v, scope), (r) => {
      if (r instanceof Refuted) return r;
      const s = seen(r);
      if (s instanceof Struct && !settled.has(s)) {
        const ctl: Ctl = { boundary: true, scope };
        return framed(entriesGen(s, r, scope, ctl), ctl);
      }
      return r;
    });
  /** The entries are started in order, and none waits for one before it. Then each is needed. */
  const entriesGen = function* (s: Struct, r: V, scope: ScopeV, ctl: Ctl): Gen {
    const waits: V[] = [];
    const open = s.entries.filter(([k]) => !hidden(k));
    try {
      for (let i = 0; i < open.length; i++) {
        step(); // a structure handed over whole costs a step for each entry
        if (i === open.length - 1) {
          ctl.boundary = false;
          ctl.watch = ctl.holds;
        }
        const st = inFull(open[i][1], scope);
        const x: V = st instanceof Call ? yield st : st;
        if (x instanceof Refuted) return x;
        if (!ahead && behind(x)) waits.push(x);
      }
    } catch (e) {
      if (e instanceof Signal) return e.value;
      throw e;
    }
    const holds = ctl.holds;
    ctl.boundary = false;
    ctl.holds = ctl.watch = undefined;
    return waits.length === 0 ? r : all(waits, scope, inFull, () => r, holds);
  };

  /**
   * After a refutation, what was written after it is still evaluated, ahead of what is done
   * and with no effect, so that a further refutation in it is found and counted now. What it
   * comes to is dropped, and the refutation is the value. A refutation outranks a limit:
   * where the steps run out while looking, the looking stops and the refutation stands.
   */
  const lookAheadGen = function* (rest: V, scope: ScopeV, refutation: V): Gen {
    const before = ahead;
    ahead = true;
    try {
      const s = evaluate(rest, scope);
      if (s instanceof Call) yield s;
    } catch (e) {
      if (!(e instanceof LimitReached || e instanceof RangeError)) throw e;
      cut = true;
    } finally {
      ahead = before;
    }
    return refutation;
  };

  // `why` says what the part is, for the list of what a speculative evaluation left untouched.
  // "kept" is a part of what is left of `then`, `also` or `first`: it was looked at ahead
  // already, and is not listed.
  const tying = (v: V, scope: ScopeV): V => tie(v, scope, new Map());
  const later = (a: V, scope: ScopeV, why: "argument" | "entry" | "kept" = "argument"): V => {
    if (a instanceof Param) {
      const given = scope.params?.get(a);
      if (given !== undefined) return given;
    }
    if (a instanceof Fn) a = capturedIn(a, scope);
    else if (scope.params !== undefined && (ahead || programs !== undefined) && (a instanceof Expr || a instanceof Struct)) a = substitute(a, scope.params, new Map());
    else if (scope.params !== undefined && a instanceof Struct && built.has(a)) a = substitute(a, scope.params, new Map());
    // An expression put off is held as written: evaluated in this scope it needs no tying, and
    // whoever reads it unevaluated gets it tied (`Lazy.untied`).
    const tied = a instanceof Expr ? a : tie(a, scope, new Map());
    if (!(tied instanceof Expr || tied instanceof NameRef || (tied instanceof Struct && !settled.has(tied) && !built.has(tied)))) {
      // A function written as an argument or an entry is a function met, though nothing may call it or read it.
      if (tied instanceof Fn && reaching !== undefined) {
        const met = putOff(new Lazy(tied, scope));
        reaching.lazies.push(met);
        reaching.why.set(met, "function");
      }
      // Written while a function is specialized, it is a function made there: see `evaluated` of a function.
      if (tied instanceof Fn && a instanceof Fn && programs !== undefined && programs.within === 0) return evaluated(a, scope) as V;
      if (tied instanceof Fn) met.add(tied);
      return tied;
    }
    const made = putOff(new Lazy(tied, scope));
    if (tied === a && a instanceof Expr) made.untied = tying;
    if (programs !== undefined && programs.facts.length > 0) madeKnowing.set(made, programs.facts);
    if (reaching !== undefined) {
      reaching.lazies.push(made);
      if (why !== "kept") reaching.why.set(made, why);
    }
    return made;
  };

  /** Runs one piece of evaluation under a budget. A stack that runs out is a limit too. */
  const within = <T>(limits: Limits | undefined, body: () => T): { value: T | undefined; ended: "complete" | "limit"; steps: number } => {
    spent = 0;
    standing = 0;
    deepest = 0;
    specializing = { calls: 0, steps: 0, instances: 0, parts: 0, written: 0 };
    budget = limits?.steps ?? Infinity;
    attempts = withoutEffects = wasted = 0;
    const was = evaluating;
    evaluating = true;
    try {
      return { value: body(), ended: "complete", steps: spent };
    } catch (e) {
      if (e instanceof LimitReached || e instanceof RangeError) return { value: undefined, ended: "limit", steps: spent };
      throw e;
    } finally {
      evaluating = was;
    }
  };

  /** The unfilled cells a task waits for now. A cell nothing can reach any more, or filled, leaves the list. */
  const waitedNow = (): CellV[] => {
    const found: CellV[] = [];
    for (let i = waitedCells.length - 1; i >= 0; i--) {
      const c = waitedCells[i].deref();
      if (c === undefined || c.filled) {
        if (c !== undefined) waitedFor.delete(c);
        waitedCells.splice(i, 1);
      } else if ((waitersOf.get(c) ?? []).some(live) || (interestOf.get(c) ?? []).some(live)) found.unshift(c);
    }
    return found;
  };

  /**
   * What a speculative evaluation met and did not go into. A function a block binds, or one
   * written where a value is handed on, is closed here so that it can be called; its body
   * is not evaluated.
   */
  const leftBy = (reach: Reaching): Untouched[] => {
    for (const l of [...reach.lazies]) if (reach.why.get(l) === "function" && !l.done && !l.busy) found(run(evaluate(l, l.scope)), l.value);
    const list: Untouched[] = [];
    // A function is one function however often it was closed or copied: it is listed once, and
    // it was called where any of those was.
    const called = new Set<Fn>([...reach.opened].map(writtenOf));
    const listed = new Set<Fn>();
    for (const f of reach.fns) {
      const written = writtenOf(f);
      if (listed.has(written)) continue;
      listed.add(written);
      list.push({ kind: "function", value: out(f), parameters: f.params.length, called: called.has(written), ...(f.at === undefined ? {} : { at: f.at }) });
    }
    for (const l of reach.lazies) {
      const why = reach.why.get(l);
      if (why === undefined || why === "function" || l.done || l.busy) continue;
      const written = l.value;
      const at = written instanceof Expr || written instanceof Struct ? written.at : undefined;
      list.push({ kind: why, value: out(l), ...(at === undefined ? {} : { at }) });
    }
    return list;
  };
  /**
   * An evaluation ahead of what is done: nothing performed, both branches of what cannot be
   * decided. What it left untouched is listed, for whoever asked to choose from.
   */
  const speculated = (expression: Value, limits: Limits | undefined): Result => {
      const e = into(expression, "the expression");
      // In the scope of a pause: the names are read in one open call's scope, and nothing it evaluates is kept.
      const inside = limits?.within === undefined ? undefined : scopeWithin(limits.within);
      if (inside !== undefined) scratch = { from: Lazy.made, undo: [] };
      tallies.clear();
      cut = false;
      const reach: Reaching = { lazies: [], why: new Map(), instances: [], fns: [], opened: new Set<Fn>(), found: [], noted: new Set<Refuted>() };
      reaching = reach;
      let untouched: Untouched[] | undefined;
      unsure = 0;
      // It performs nothing and what it evaluated is dropped when it ends, so a claim it
      // left waiting waits for nothing afterwards: the count of waiting claims is put back.
      const waitingBefore = new Map(waitingAt);
      const [wasAhead, wasSpeculative] = [ahead, speculative];
      ahead = true;
      speculative = true;
      collectors = [];
      groups = [];
      account = { left: limits?.steps ?? Infinity, dead: false, handle: undefined };
      pauseAt = Infinity;
      askForgotten();
      try {
        const r = within(limits, (): V => {
          const scope = inside ?? new ScopeV(undefined);
          const value = run(evaluate(e, scope));
          // What the evaluation left untouched is listed: whoever asked goes over it, part by part.
          untouched = leftBy(reach);
          return value;
        });
        const value = r.value ?? e;
        return { value: out(value), ended: r.ended, steps: r.steps, depth: deepest, refuted: value instanceof Refuted, claims: claimRecords(), ...specializingSaid(), refutations: reach.found, ...(untouched === undefined ? {} : { untouched }), ...(cut ? { cutShort: true as const } : {}) };
      } finally {
        if (inside !== undefined) {
          const undo = (scratch as { undo: (() => void)[] }).undo;
          scratch = undefined;
          for (let i = undo.length - 1; i >= 0; i--) undo[i]();
        }
        ahead = wasAhead;
        speculative = wasSpeculative;
        reaching = undefined;
        unsure = 0;
        waitingAt.clear();
        for (const [site, n] of waitingBefore) waitingAt.set(site, n);
        for (const { fn, instance } of reach.instances) instancesOf.set(fn, (instancesOf.get(fn) ?? []).filter((x) => x !== instance));
      }
      };
  // The observer asked for a pause: the call now running stops at the first point a spent slice would stop it.
  pauseIs(() => {
    pauseAt = 0;
  });
  /** The calls open now: those of the stacks being run, or of the evaluation a pause stopped. */
  /** The calls kept open now, innermost first: those of the stacks being run, or of the evaluation a pause stopped. */
  const openRecords = (): { paused: boolean; records: OpenRecord[]; part: V | undefined; scope: ScopeV | undefined } | undefined => {
    const paused = evaluating ? undefined : ready.find((t) => t.paused !== undefined);
    if (!evaluating && paused === undefined) return undefined;
    const stacks = paused === undefined ? stacksRun.map((S) => S.frames) : [paused.frames];
    const records: OpenRecord[] = [];
    // A pause may stand just before the frame of a call told is begun: that call is open too, and is the part begun last.
    const about = paused?.paused?.item;
    const begun = about instanceof Call ? about.ctl?.open : undefined;
    if (begun !== undefined) records.push(begun);
    const [part, scope] = paused?.paused === undefined ? [nowPart, nowScope] : begun !== undefined ? [begun.call, begun.inner] : [paused.paused.part, paused.paused.scope];
    for (let i = stacks.length - 1; i >= 0; i--)
      for (let j = stacks[i].length - 1; j >= 0; j--) {
        const record = stacks[i][j].ctl?.open;
        if (record !== undefined) records.push(record);
      }
    return { paused: paused !== undefined, records, part, scope };
  };
  /**
   * Where the evaluation now is within an open call: the scope the next call inward was met in, or the scope of
   * the part begun last. Either is this call's only where its nearest call is this one: an argument is evaluated
   * when it is needed, in the scope it was written in.
   */
  const whereIn = (records: readonly OpenRecord[], i: number, scope: ScopeV | undefined): ScopeV | undefined => {
    const r = records[i];
    const below = i === 0 ? scope : records[i - 1].site;
    return r.inner === undefined ? undefined : below !== undefined && below.call === r.inner ? below : r.inner;
  };
  const openNow = (all: boolean): Open => {
    const now = openRecords();
    if (now === undefined) return { calls: [] };
    const { records, part } = now;
    const calls = records.map((r, i): OpenCall => {
      const names: { name: string; value: Value }[] = [];
      const listed = new Set<string>();
      const name = (n: string, value: V): void => {
        if (listed.has(n)) return;
        listed.add(n);
        names.push({ name: n, value: out(through(value)) });
      };
      r.fn.params.forEach((p, j) => name(p.name, r.given[j]));
      for (let s = whereIn(records, i, now.scope); s !== undefined && (all || s !== r.inner?.parent); s = s.parent) for (const [sym, b] of s.bindings) name(sym.fqn, b.memo ?? b.value);
      return { function: out(r.fn), call: out(r.call), ...(r.call.at === undefined ? {} : { at: r.call.at }), given: r.given.map((g) => out(through(g))), names };
    });
    if (!now.paused || part === undefined) return { calls };
    const at = part instanceof Expr ? part.at : undefined;
    return { calls, part: out(part), ...(at === undefined ? {} : { at }) };
  };
  /**
   * The scope an expression is evaluated in at a pause, within one open call: the names that call can read where
   * the evaluation now is, and each of its parameters under its name.
   */
  const scopeWithin = (n: unknown): ScopeV => {
    const now = evaluating ? undefined : openRecords();
    if (now === undefined || !now.paused) throw new InterfaceError("evaluate: `within` is read only at a pause");
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n >= now.records.length) throw new InterfaceError(`evaluate: \`within\` names no open call: there are ${now.records.length}`);
    const r = now.records[n];
    const scope = new ScopeV(whereIn(now.records, n, now.scope) ?? r.site);
    r.fn.params.forEach((p, j) => {
      const sym = intern(p.name);
      if (!scope.bindings.has(sym)) scope.bindings.set(sym, { value: r.given[j], memo: undefined, rests: [] });
    });
    return scope;
  };
  const kernel: Kernel = {
    interfaceVersion: INTERFACE_VERSION,
    variant: VARIANT,
    ...shared,
    open: (how) => openNow(how?.all === true),

    fill: (cell, value, how): Advance => {
      const c = into(cell, "the cell");
      if (!(c instanceof CellV)) throw new InterfaceError("fill: not a cell");
      if (c.filled) throw new InterfaceError("fill: the cell is already filled");
      c.value = asData(into(value, "the value"), "what a cell is filled with");
      c.filled = true;
      // What waits for this cell is taken up by the next `advance`, in the order it came to
      // wait, after what waits for cells filled before it.
      for (const r of waitersOf.get(c) ?? []) if (live(r)) enqueue(r.task, false);
      // Held, the value is only recorded.
      return how?.hold === true ? { ended: "complete", steps: 0, refuted: [], claims: [] } : kernel.advance(how);
    },
    waiting: () => {
      return waitedNow().map((c) => out(c) as Cell);
    },
    kept: () => {
      const waited = new Set(waitedNow());
      keptCells = keptCells.filter((k) => k.holder.deref() !== undefined && k.cell.deref()?.filled === false);
      const found: CellV[] = [];
      for (const k of keptCells) {
        const c = k.cell.deref() as CellV;
        if (!waited.has(c) && !found.includes(c)) found.push(c);
      }
      return found.map((c) => out(c) as Cell);
    },

    evaluate: (expression, limits): Result => {
      if (limits?.within !== undefined && limits.speculative !== true) throw new InterfaceError("evaluate: `within` is read only with `speculative`");
      if (limits?.speculative === true) return speculated(expression, limits);
      const e = into(expression, "the expression");
      const s = new ScopeV(undefined);
      tallies.clear();
      cut = false;
      collectors = [];
      groups = [];
      // The budget is the evaluation's: what `advance` later does for it counts against what is left.
      const mine: Account = (account = { left: limits?.steps ?? Infinity, dead: false, handle: undefined });
      pauseAt = limits?.slice === undefined ? Infinity : Math.max(1, limits.slice);
      pausedNow = false;
      askForgotten();
      const r = within(limits, (): V => {
        const S: Stack = { frames: [], task: undefined, nested: false };
        const x = runStack(S, needStep(evaluate(e, s), s), undefined);
        if (x !== SUSPENDED) return x;
        // It waits. What is given stands for its value, which `current` reads once it is known.
        const t = S.task as Task;
        // A claim that waits reads as a claim not yet decided.
        const slot = new Lazy(claimWaits(t) ? new Expr(CLAIM as V, [PENDING]) : PENDING, s);
        slot.busy = true;
        t.slot = slot;
        taskOf.set(slot, t);
        mine.handle = slot;
        return slot;
      });
      mine.left -= r.steps;
      mine.handle ??= r.value;
      // A spent budget drops what the evaluation had waiting: an answer that comes for it later is ignored.
      if (r.ended === "limit") mine.dead = true;
      const value = r.value ?? e;
      return {
        value: out(value),
        ended: r.ended === "limit" ? "limit" : pausedNow ? "paused" : "complete",
        ...(r.ended !== "limit" && pausedNow && toldSinceAsked() !== undefined ? { toldSince: toldSinceAsked() as number } : {}),
        steps: r.steps,
        depth: deepest,
        refuted: value instanceof Refuted,
        claims: claimRecords(), ...specializingSaid(),
        ...(cut ? { cutShort: true as const } : {}),
      };
    },
    advance: (limits): Advance => {
      if (ready.length === 0) return { ended: "complete", steps: 0, refuted: [], claims: [] };
      tallies.clear();
      cut = false;
      refutedNow = [];
      pauseAt = limits?.slice === undefined ? Infinity : Math.max(1, limits.slice);
      pausedNow = false;
      askForgotten();
      const limited: Value[] = [];
      // Each task is taken up in the order its answer arrived, and what it wakes straight
      // after it. Once a root comes out refuted, no further effect is performed in this
      // call: only a task that the refutation woke is taken up, to hand it on, and the
      // others stay in line for a later call. Whether there is one is the launcher's to say.
      const r = within(limits, () => {
        for (;;) {
          const i = refutedNow.length === 0 ? 0 : ready.findIndex((t) => t.carries);
          if (i < 0 || i >= ready.length) break;
          if (pausedNow) break;
          const t = ready.splice(i, 1)[0];
          t.queued = false;
          if (t.account.dead) continue;
          cursor = 0;
          // The task runs under what is left of its evaluation's budget, and of this call's.
          const [mine, before, callBudget] = [(account = t.account), spent, budget];
          budget = Math.min(callBudget, spent + mine.left);
          try {
            resume(t);
          } catch (e) {
            // A spent budget ends the evaluation: what it had paused or waiting is dropped.
            mine.dead = true;
            // Where the call's own budget is spent too, the call has ended at its limit.
            if (!(e instanceof LimitReached) || spent - before < mine.left || spent >= callBudget) throw e;
            if (mine.handle !== undefined) limited.push(out(mine.handle));
          } finally {
            mine.left -= spent - before;
            budget = callBudget;
          }
        }
      });
      const refuted: Value[] = [];
      for (const x of refutedNow) if (!refuted.includes(out(x))) refuted.push(out(x));
      return {
        ended: r.ended === "limit" ? "limit" : pausedNow ? "paused" : "complete",
        ...(r.ended !== "limit" && pausedNow && toldSinceAsked() !== undefined ? { toldSince: toldSinceAsked() as number } : {}),
        steps: r.steps,
        refuted,
        claims: claimRecords(), ...specializingSaid(),
        ...(cut ? { cutShort: true as const } : {}),
        ...(limited.length > 0 ? { limited } : {}),
      };
    },
    current: (value) => {
      const v = into(value, "the value");
      if (v instanceof Lazy && taskOf.has(v)) return value;
      const now = through(v);
      return now === v ? value : out(now);
    },
  };
  enter = entering?.(kernel, {
    writtenOf,
    steps: () => (wasted < budget ? budget - spent : 0),
    wasted: (steps) => void (wasted += steps),
    spent: () => {
      spent = budget;
      throw new LimitReached();
    },
    answered: (claims, rests, steps) => {
      spent += steps;
      rests.forEach(rest);
      for (const [claim, times] of claims) decidedElsewhere(claim, times, [{ kind: "kernel", variant: VARIANT }, ...rests]);
    },
    structure: (entries) => {
      const s = new Struct(entries);
      built.add(s);
      return s;
    },
  });
  return kernel;
};
