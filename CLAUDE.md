# allegro-wasm

An experimental offshoot of Allegro (`majodali/allegro`), by its designer: Allegro's kernel made much
faster by compiling Allegretto functions, specialized or as written, to JavaScript first, and to Wasm
later only where that pays.

Read `PLAN.md` for the decisions and steps, `compile/README.md` for how the compiler works and what is
checked, `survey/README.md` for what `specialize` leaves, and `UPSTREAM.md` for what is copied.

## Commands

Node 22, after `npm ci`.

- `npm run typecheck`
- `npm test`: the whole suite, about 40 s
- `bash compile/m4.sh [Allegro path or URL]`: the check on the standard language's programs (`m4`), about
  35 s, and 3 minutes the first time, for records it then keeps in `dist/`. It clones Allegro at the pinned
  commit (from GitHub if no path is given) and only reads it.
- `npm run bench`: timings. Only valid on a quiet computer.
- `npm run survey`: writes to `survey/made/`, which git ignores

## Decided by the user

- Copy from Allegro only what is needed, always from the pinned commit `e3f8088e`, and list it in
  `UPSTREAM.md` with any change made to it.
- Allegro itself stays untouched: work here has only read it.
- First scope: pure functions, no cells, arguments that can be evaluated eagerly. Lazy arguments,
  effects and cells are to be discussed before work on them starts (lazy arguments since were: see below).
- The first goals are the specialized parser and typed programs.
- Step counts were ignored until the system worked. A worker thread comes later, for large functions only.
- Compiled code may count fewer steps than the machine, and evaluates arguments lazily. It is a third kernel
  variant. What proves good goes to Allegro as proposals; nothing is merged back directly.
- When to compile and enter a function was to be measured, with the first call for a start. It since was
  (`compile/MACHINE.md`, "When to compile and enter").
- So far the user has approved each step, and each commit, before it was made.

## Where it stands (2026-12-26)

Sessions in the cloud work on a branch `claude/...`, not on `main`; look there for what is newest. Steps
1 to 4 of the plan are done. The machine can now call compiled code itself, as the kernel variant `compiled`
(`compile/enter.ts`); `machine` stays the default. 117 of 117 tests pass, and every corpus and `m4` program does
what it states on the new variant. Whole programs run about 20 to 200 times faster where compiled code can answer
the outermost calls, and 1.3 to 4 times where recursion is too deep for the host's stack. Where it can only answer small
calls they may be up to 40% slower.

Claims are counted there as on the machine, and a budget of steps ends compiled code too. The tests compare both.
Without a budget, a program that does not end runs on.

All steps of `compile/MACHINE.md` are done. Functions made in a body are compiled once for all that are made of one as
written (`compile/instances.ts`).

**Proposed next, not yet agreed:**

1. An entry of an answer that nothing has read, given back still put off.
2. A function made in compiled code given back in an answer. It goes to the machine now.
3. Effects: a design is drafted in `compile/EFFECTS.md`, with four decisions for the user. Nothing of it is built. Of 148 `m4` functions 8 are not compiled. Three write output, three use `then`,
   and two call a module. All `m4` calls that are handed what is not compiled are handed a function that writes output.
4. Work done early (`now`, `compile/README.md`, "Functions handed over") for a function that is made in compiled code and reads
   one around it. In a long fold its calls still pile up, until the machine takes over.
5. Compile less where it does not pay: of the 1.5 to 2.6 s an `m4` program takes, the machine evaluates for about 15 ms, and
   the variant `compiled` for 150 to 220 ms, mostly compiling.
6. Later: deep recursion, and the Wasm decision (step 5 of the plan).

**Open:**

- Programs with fields have no timing. Figures from two computers do not compare.
- A few specialized random programs over fields, and one over data, are refused with "it reads a parameter
  of a function that is not in it". That is safe, as the machine answers, but the cause is not known.
- Where a program is refuted, compiled code may count another claim as the one the refutation reached, or miss one.
  Lines and reasons are the same. Seen in 3 of 1,544 random programs.
- `specialize` may lose a refutation, in Allegro too (`survey/refusal.ts`).

## Worth knowing

- A field must be registered before a function that writes it is compiled.
- A new feature is checked against both kernels, on the corpus, and by planting faults in the compiler to
  see that a test catches each. Start that from a passing suite: from a failing one every fault looks
  caught. Give each run a time limit, as a fault may make compiled code run for ever. The runner was a
  throwaway script and is not kept. Run an unfaulted copy beside them, and end the whole process group of a run
  that is stopped: test processes left behind slowed the rest until everything timed out, and so looked caught.
- `createCompiling(0)` compiles every function at its first call. The tests use it, to try the hand-over in as many places
  as may be; the default waits (`compile/enter.ts`).
- Do not print a corpus argument in full: some are endless streams.
- In Allegretto, a lambda cannot have an indented body, and `use`, `none` and `is` cannot be names.
