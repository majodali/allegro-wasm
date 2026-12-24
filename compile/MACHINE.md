# The machine calling compiled code

**Status, 2026-12-24:** the user accepted the design. All five steps
are built: `enter.ts`, `enter.test.ts`, and the hook in `next/kernel/machine.ts`.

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
   keeps the argument's value. After 200 restarts, or once they no longer pay, the machine takes the call over.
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
   and places stay exact. The function is then left alone for a while: see below.

## When to compile and enter

Measured on 2026-12-24 (step 4). Times are of whole programs through the launcher.

**What crosses is kept.** The largest cost was no matter of policy: each call, and each new start of one, made the structures it was handed
again. Now a structure and a long text are made once, and kept with the kernel's (`Kept` in
`index.ts`). With it is kept what its entries rest on, whichever call read them, so a later claim may be said to rest on more
than its own call read. An entry that rests on an assumption, a sample or a limit is never kept.

**The policy** (`enter.ts`):

1. **A function that may call itself, directly or through others, is compiled at its first call.** Entering late is bad: the outermost call
   is then on the machine, and thousands of small ones cross. A parser of 16 terms entered at the ninth call took 700 ms,
   and 80 ms entered at the first. Before structures were kept it was 3.4 s.
2. **Any other is compiled at its ninth call.** Compiling takes 0.3 to 2 ms, and about 5 ms for the first in a process, which a few calls
   do not earn back. On the corpus this compiles 29 functions and not 172, in 31 ms and not 101. From 4 to 32 calls made no
   difference that shows.
3. **A function whose call comes to nothing is left alone for a while:** for 1 call, then 2, 4 and so on, until one is
   answered. Before, it was left for good after three.
4. **Where the host's stack ran out, for no longer than a sixteenth of the steps that fitted.** Each call the machine goes on to make needs
   less of the stack, so one of the next fits, and answers all the rest at once.
5. **A pause holds for calls already open.** In a deep recursion thousands of calls wait for an argument when the first of
   them comes to nothing. They are not started again.
6. **A call starts again only while that pays:** while the steps done for nothing in it are no more than 200, and 8 times those of its last start. An endless
   stream restarted 600 times before.

Tried and left out: a rule for functions whose answers take next to no work (about 5% on two programs, nothing on
the others), and handing over entries that are worked out as they are, not put off (nothing that shows).

**What is left:**

- A program in which compiled code can only answer small calls is somewhat slower than on the machine: up to 40% for letters in a
  new process, where the host has not settled (in the bench, which leaves out the first run, it is faster), and
  up to 17% for 3,000 functions made and handed over that each add once.
- A short program in a new process may take 2 to 13 ms longer, for compiling.

### Functions made in a body

A function made in a body is a new one at each call of that body. Before, four of each as written were compiled when the
machine called them, and 16 when they were handed over, and all after them went to the machine. Now the first is
compiled by itself, and all after it as one (`instances.ts`):

- The machine makes one by putting the call's arguments in place of its parameters, and tying its names to the call's scope.
  So it differs from the function as written in those places alone. What stands there becomes more parameters of one function,
  which is compiled once. Each is handed its own, still put off where they are. The kernel is not changed for this.
- What its own values rest on is kept with each, as with a structure. A claim in it is counted as the one written, as the machine does.
- The first is compiled by itself, as many are made only once, and what is known of its values makes better code.
- **Compiled each by itself, with the old limits:** one with a primitive among its own values, as compiled code takes none as a value.
- **What it costs:** one of the block that calls itself by its name, or another function of the block, calls what it was handed, and not
  a function known when it was compiled. That is slower than in the first, and far faster than the machine.

## Steps

On the variant `compiled` a budget of steps ends compiled code too. Compiled code counts a step for each function
entered and each turn of a loop, and the machine adds them to its own when the call is answered.

- **Fewer than on the machine**, which counts each operation: the loop of 100,000 turns takes 100,017 steps, and 500,019 on
  the machine. So a program that fits its budget there fits it here. The tests check that no program and no function they
  run takes more. The exception is a call that is refuted: it may take a step or two more, as compiled
  code may ask for an argument that the machine, met by the refutation first, leaves.
- **When the steps run out, the evaluation ends at its limit.** The machine does not try the call again. So a program
  in which one part refuses and another does not end may end at its limit where the machine finds the refutation.
- **Work that is not answered is not charged**, as the machine does it again and counts it: a call started again for an
  argument, or given up. Once such steps are as many as the whole budget, compiled code is asked no more in that
  evaluation. So the work done is at most about three times the budget.
- **Work on bits.** Comparing texts of one length costs a step for each 64 bits, and copying a list one for each 64 entries, as on the
  machine. The machine charges a joined text when it is read, which compiled code cannot see. So a text of more
  than 1,024 bytes is charged when it is joined, a step for each 64 bytes of the shorter part. A long text that is
  grown and read at each turn costs less than the work it is.
- **What it costs in time:** about 5% on the bare loop, and nothing that shows for the parser, halving or whole programs.

A host that calls compiled code itself may give it a budget too.

## Claims

A result lists how often each claim was decided, and what it rests on. The variant `compiled` lists the same claims
with the same counts, outcomes and reasons as the machine. The tests compare them on every corpus program, on every program of
`enter.test.ts`, and on the functions of the other tests called through `same` (`claimsDiffer` in `support.ts`).

- **Counts.** Compiled code counts each claim that holds, by where it is written. The machine adds the counts
  only when the call is answered: a call that starts again, or is given up, leaves none.
- **A value of the program that decides a claim is not evaluated in compiled code.** It is evaluated once for all, so its
  claims would be lost with a call that is given up, or counted twice where the machine reads it too. The
  machine works it out, as it does an argument. One written inside a function is evaluated at each call.
- **What a claim rests on** is one list for the whole call, of what it *may* rest on (decision 3): every primitive in
  the functions compiled together and in those handed over, and what the values read rested on. The answer rests on
  the same list, for the machine's own claims.
- **A call goes to the machine if that list holds an assumption, a sample or a limit.** Those make a claim weaker
  than decided, or keep its evidence from being stored, and the list does not say which claims they reach. A program that takes much on
  trust gains less from compiled code.

## Steps to build it

1. **Done:** the hand-over with rules 1 to 5, as a kernel variant of its own, `compiled`.
2. **Done:** claims: counts, what they may rest on, and a corpus comparison that includes them.
3. **Done:** steps and the budget.
4. **Done:** a measured policy for when to enter, including short programs.
5. **Done** with each step (`README.md`, under what is checked): checks: planted faults for the new parts, and `m4` with claims compared.

Not included: deep recursion (typed letters and squares), effects or cells inside compiled code, compiling
specialized functions during a run, and Wasm.

## Decided by the user, 2026-12-23

1. Compiled code may count fewer steps than the machine: a budget is a safety measure, not a precise one.
   Inside an `attempt` the machine evaluates alone.
2. Compiled functions evaluate arguments lazily, as in rules 1 and 2. To be reviewed if it proves slow.
3. A list of the primitives a claim may rest on is enough.
4. This is a third kernel variant. What proves good goes to Allegro as proposals; nothing is merged back directly.
5. For now a function is entered at its first call. When to enter needs measuring. (Since measured: "When to compile and enter".)
