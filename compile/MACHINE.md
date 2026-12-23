# The machine calling compiled code: a draft design

**Status:** draft of 2026-12-23, for review. Nothing here is built. The figures come from a throwaway
prototype outside the repository. There are five decisions to make, listed at the end.

## Aim

When the machine evaluates a call of a composed function, it may let compiled code answer. Today only a
host can call compiled code, so no program gets faster. Lines printed, refutations and the order of
effects must stay as they are.

## What the prototype showed

Whole programs through the launcher, in ms, best policy found, on one noisy cloud computer (third of three
runs; other runs of the same program differed by up to 2x):

| Program | Machine | With compiled code | |
|---|---|---|---|
| Loop, 100,000 turns | 1,035 | 6 | |
| Parser, 64 terms | 1,697 | 83 | |
| Typed halving, 8,192 | 1,021 | 62 | |
| Typed squares, 2,048 | 334 | 566 | **slower** |
| A program of four short lines | 4.7 | 5.5 | |

All 145 corpus programs passed, but only after two rules were added for faults it had at first:

- **It hung.** `box(n) => {a: n, b: spin(n)}`, with `spin` endless and `b` never read, ends on the machine.
  Handing the answer back worked out every entry (rule 3).
- **It changed the order of effects.** `m3/wait-all.alg` printed "waited 30" first. Compiled code asks for one
  argument at a time; the machine starts them all, then waits (rule 2).

Squares is slower because its recursion is too deep for the host's stack: compiled code fails three times,
and the machine then calls it for small parts only. Steps rose from 77,987 to 123,030 and some claims were
decided twice, so work is being repeated. I have not found where.

## Where the machine hands over

One place: `machine.ts`, where a call of a composed function opens its body in a run
(`if (fn instanceof Fn)`, then `if (!ahead)`). The machine evaluates the call itself, as now, when:

- it evaluates ahead of a run: a check, or `specialize`;
- an observer listens, since compiled code tells it nothing;
- the call has a slice, since compiled code cannot pause. The launcher uses none;
- it is inside an `attempt` (decision 1);
- the function is a module, or is not compiled.

## Rules for one call

1. **An argument put off is handed over as it is.** If compiled code needs it, it stops and names it, the
   machine works it out, and the call starts again. That is safe because the code is pure and the machine
   keeps the argument's value. After a set number of restarts (200 in the prototype) the machine takes over.
2. **Working out that argument may perform nothing and wait for nothing.** On reaching an effect or an unfilled
   cell, the machine drops the attempt and evaluates the call itself, in its own order.
3. **An answer with an entry that is still put off goes to the machine.** Later such an entry could go back
   still put off. That needs a way to fall back after the answer was given, so it is not in the first version.
4. **What was handed in goes back as the same value**, not a copy. Without this, halving took 1,091 ms, no
   better than the machine.
5. **A refutation, a stack that runs out, or anything not compiled:** the machine evaluates the call, so reasons
   and places stay exact. After three such failures a function is left to the machine.

## When to compile and enter

Entering late is worse than not entering. With compiled code used only after a function's 20th call, a parser
of 16 terms took about 3 s, against 0.1 s for 64 terms when entered at the first call. The outermost call is
then already on the machine, and thousands of small calls cross over and restart.

Proposed: enter at the **first** call of a function that is in a ring of calls, or that reaches one; leave the
others to the machine. Compiling took 1 to 11 ms a program. If a function's calls keep restarting or failing,
stop entering it. This policy itself was not tried: the prototype entered every function.

## Steps

Compiled code would count one step for each function entered and each turn of a loop, plus one for each 64 bits
a text primitive handles, as the machine charges. When the budget is spent the evaluation ends at its limit.

- A count slowed the loop by 8%, 9% and 26% in three runs. For the parser and halving the change was within
  the noise. The charge for texts was not measured.
- The count is lower than the machine's, as the machine also counts each operation. A program that fits its
  budget should still fit, provided no work is repeated. Squares shows that this does not hold yet.
- `Result.steps` would no longer match the machine's.
- With no budget, an endless program runs for ever, as it does now.

## Claims

A result lists how often each claim was decided, and what it rests on. The prototype loses this: halving
reports 1 decided claim where the machine reports 8,193. The corpus did not notice, so its comparison must
be extended to claims first.

Proposed: compiled code counts each claim it decides, and the machine adds the counts only if the call is
answered. What a claim rests on would list every primitive the function *may* use, which can be more than it
did use.

## Steps to build it

1. The hand-over with rules 1 to 5, as a kernel variant of its own. Find the repeated work in squares.
2. Claims: counts, what they rest on, and a corpus comparison that includes them.
3. Steps and the budget.
4. The policy for when to enter, with timings, including short programs.
5. Checks: both kernels on the corpus and `m4` as whole programs, effects and waiting in put-off arguments,
   planted faults.

Not included: deep recursion (typed letters and squares), effects or cells inside compiled code, compiling
specialized functions during a run, and Wasm.

## Decisions for you

1. **Steps.** May compiled code count fewer steps than the machine? *Recommended: yes*, but not inside
   `attempt`, where the program sees the answer "limit". There the machine evaluates alone.
2. **Arguments put off.** You asked to discuss these first. May they cross as in rules 1 and 2? *Recommended:
   yes.* With only finished arguments allowed, the loop still gained, but the parser and the typed programs
   did not.
3. **Claims.** Is a list of primitives a claim *may* rest on good enough? *Recommended: yes*, with the counts
   exact. The exact list would need a mark at each use of a primitive.
4. **A third kernel variant.** *Recommended: yes*, named apart from `machine`, which stays the default. A claim
   then records that compiled code may have decided it, and the two can be compared. It changes our copies of
   `machine.ts` and `create.ts`, to be listed in `UPSTREAM.md`.
5. **When to enter.** At the first call of a function that can loop, as above? *Recommended: yes*, to be
   confirmed by timings in step 4.
