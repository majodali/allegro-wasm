# allegro-wasm

An experimental offshoot of Allegro (`majodali/allegro`), by its designer: Allegro's kernel made much
faster by compiling Allegretto functions, specialized or as written, to JavaScript first, and to Wasm
later only where that pays.

Read `PLAN.md` for the decisions and steps, `compile/README.md` for how the compiler works and what is
checked, `survey/README.md` for what `specialize` leaves, and `UPSTREAM.md` for what is copied.

## Commands

Node 22, after `npm ci`.

- `npm run typecheck`
- `npm test`: the whole suite, about 20 s
- `bash compile/m4.sh [Allegro path or URL]`: the check on the standard language's programs (`m4`), about
  20 s, and 3 minutes the first time, for records it then keeps in `dist/`. It clones Allegro at the pinned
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
- For now a function is compiled and entered at its first call. When to enter needs measuring.
- So far the user has approved each step, and each commit, before it was made.

## Where it stands (2026-12-24)

Sessions in the cloud work on a branch `claude/...`, not on `main`; look there for what is newest. Steps
1 to 4 of the plan are done. The machine can now call compiled code itself, as the kernel variant `compiled`
(`compile/enter.ts`); `machine` stays the default. 96 of 96 tests pass, and every corpus and `m4` program does
what it states on the new variant. Whole programs run about 20 to 200 times faster where compiled code can answer
the outermost calls, and no faster where recursion is too deep for the host's stack.

Claims are counted there as on the machine, and a budget of steps ends compiled code too. The tests compare both.
Without a budget, a program that does not end runs on.

**Agreed next** (`compile/MACHINE.md`): a measured policy for when to enter.

**Proposed after that, not yet agreed:**

1. An entry of an answer that nothing has read, given back still put off.
2. A primitive handed over as a value, and a function made in compiled code given back in an answer.
   Both go to the machine now.
3. The 14 `m4` functions that are too large (`LARGEST` in `compile/lower.ts`): why has not been looked at.
   Six more handle a primitive, a key or a cell as a value, and two call a module. The reason given for a
   function is only the first one met, so what is behind it shows only once that is compiled.
4. Later: deep recursion, and the Wasm decision (step 5 of the plan).

**Open:**

- Programs with fields or functions handed over have no timing. Otherwise speed has not changed since
  step 3 (`compile/README.md`). Figures from two computers do not compare.
- A few specialized random programs over fields, and one over data, are refused with "it reads a parameter
  of a function that is not in it". That is safe, as the machine answers, but the cause is not known.
- `specialize` may lose a refutation, in Allegro too (`survey/refusal.ts`).

## Worth knowing

- A field must be registered before a function that writes it is compiled.
- A new feature is checked against both kernels, on the corpus, and by planting faults in the compiler to
  see that a test catches each. Start that from a passing suite: from a failing one every fault looks
  caught. Give each run a time limit, as a fault may make compiled code run for ever. The runner was a
  throwaway script and is not kept. Run an unfaulted copy beside them, and end the whole process group of a run
  that is stopped: test processes left behind slowed the rest until everything timed out, and so looked caught.
- Do not print a corpus argument in full: some are endless streams.
- In Allegretto, a lambda cannot have an indented body, and `use`, `none` and `is` cannot be names.
