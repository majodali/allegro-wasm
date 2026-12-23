# The machine calling compiled code

**Status, 2026-12-23:** the user accepted the design. Step 1, the hand-over, is built (`enter.ts`, `enter.test.ts`,
and the hook in `next/kernel/machine.ts`). Steps 2 to 5 are not.

## Aim

When the machine evaluates a call of a composed function, it may let compiled code answer. Before,
only a host could, and no program got faster. Lines printed, refutations and the order of
effects must stay as they are.

Timings of whole programs are in `README.md`, under "Measured".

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
   keeps the argument's value. After 200 restarts the machine takes the call over.
2. **Working out that argument may perform nothing and wait for nothing.** Compiled code asks for one argument at
   a time, where the machine starts all that a primitive takes: `m3/wait-all.alg` came out in another order.
   - First `enter.ts` looks whether an effect or an unfilled cell can be reached from the argument. If so, the
     machine evaluates the call at once.
   - What that misses, the machine stops at the effect or the wait, and evaluates the call itself. This
     repeats work, and did so for whole programs before there was a look first: a line
     `output.write(show(...))` is itself an argument, and was worked out twice.
3. **An answer with an entry that is still put off, and was made there, goes to the machine.** The entry may never
   end, or be refuted: `box(n) => {a: n, b: spin(n)}` hung. Later it could go back still put off. That needs a
   way to fall back after the answer was given.
4. **What was handed in goes back as the same value**, still put off if it was. Without this, halving was no
   faster than on the machine.
5. **A refutation, a stack that runs out, or anything not compiled:** the machine evaluates the call, so reasons
   and places stay exact. A function whose calls failed three times, and more often than they were answered, is
   left to the machine.

## When to compile and enter

Every function is compiled and entered at its first call. The user chose this for now; a measured policy comes
later, and there may be no simple one. What is known:

- Entering late is bad. In the prototype, a parser of 16 terms entered after 20 calls took about 3 s, and one of
  64 terms entered at once took 0.1 s: the outermost call was then on the machine, and thousands of small ones crossed over.
- A function made in a body is a new one at each call of that body. Four of each as written are compiled when the
  machine calls them, and 16 when they are handed over. Without that limit, 3,000 of them took 2.5 times as long
  as the machine. Compiling it once, with what it reads as parameters, would be better.
- Arguments that are asked for one after another restart the call each time, which costs most where much was done before.

## Steps

Compiled code would count one step for each function entered and each turn of a loop, plus one for each 64 bits
a text primitive handles, as the machine charges. When the budget is spent the evaluation ends at its limit.

- A count slowed the loop by 8%, 9% and 26% in three runs. For the parser and halving the change was within
  the noise. The charge for texts was not measured.
- The count is lower than the machine's, as the machine also counts each operation. A program that fits its
  budget should still fit, provided no work is repeated. `enter.test.ts` checks this on every program it runs.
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

1. **Done:** the hand-over with rules 1 to 5, as a kernel variant of its own, `compiled`.
2. Claims: counts, what they rest on, and a corpus comparison that includes them.
3. Steps and the budget. Until then a program that does not end runs on, whatever budget it is given.
4. A measured policy for when to enter, including short programs.
5. Checks: planted faults for the new parts, and `m4` with claims compared.

Not included: deep recursion (typed letters and squares), effects or cells inside compiled code, compiling
specialized functions during a run, and Wasm.

## Decided by the user, 2026-12-23

1. Compiled code may count fewer steps than the machine: a budget is a safety measure, not a precise one.
   Inside an `attempt` the machine evaluates alone.
2. Compiled functions evaluate arguments lazily, as in rules 1 and 2. To be reviewed if it proves slow.
3. A list of the primitives a claim may rest on is enough.
4. This is a third kernel variant. What proves good goes to Allegro as proposals; nothing is merged back directly.
5. For now a function is entered at its first call. When to enter needs measuring.
