# Allegro-Wasm: compile specialized Allegretto functions, JavaScript first

**Baseline:** Allegro's new tree (`next/`) at `e3f8088e`. The kernel to speed up is `next/kernel/machine.ts`.

## What I measured (Node 22, this machine)
- 100,000-turn integer loop: machine 1,167 ms; JavaScript BigInt 2.5 ms; JavaScript numbers 0.08 ms; Wasm i64 0.033 ms. The JavaScript loops had no overflow handling or step budget.
- Toy parser, 64 terms: machine 1,215 ms; TypeScript parser for the same grammar about 2.2 ms. Its tree differs slightly, so this is a rough ceiling.

## Decided
- **Code base:** copy only what we need from Allegro, pinned at `e3f8088e`. Start from `next/kernel` and `next/prims`. Allegro stays untouched.
- **First scope:** pure functions, no cells, arguments that can be fully evaluated eagerly.
- **Goals:** the specialized parser and typed programs.
- **Step counts:** ignored until the system worked. Compiled code now keeps to a budget, counting fewer steps than the machine (`compile/MACHINE.md`).
- **Worker:** later, for large functions only.

## Proposed: JavaScript first, Wasm where it pays
1. Compile what `specialize` leaves into a small typed intermediate form, then emit JavaScript. A Wasm emitter can later read the same form.
2. Integers use JavaScript numbers with a check. If a result leaves the exact range, rerun with wrapping 64-bit BigInt code.
3. Self tail calls become loops. Stack overflow or a refutation discards the result and reruns on the machine, which is safe for pure code.
4. Functions outside the scope stay on the machine, with the reason reported.

## Steps
1. **Survey (done; results in `survey/README.md`):**
   - Everything left is pure. The loop and typed programs specialize in milliseconds.
   - The parser never finishes specializing: Allegro's B-225. A small trial patch fixes it.
   - Eager evaluation alone is not safe for the parser: a repetition's call to itself is bound before the test that ends it.
   - Specializing alone gains little, except about 2x on typed squares.
   - **Agreed:** the patch is applied to our copy, and the parser now specializes.
2. **Numbers (done; details in `compile/README.md`):** integers, floats, comparisons, `if`, calls and block bindings evaluated where needed. The loop runs about 3,000x faster. A host calls compiled code; the machine does not yet.
3. **Data (done; details in `compile/README.md`):** texts, structures, symbols, claims and functions as values. What may not be needed is put off in a memoized thunk.
   - The parser runs 337x faster as written and 278x specialized, so specializing first does not pay there. Compiling it takes about 5 ms as written; specializing and compiling takes about 135 ms.
   - Typed squares needs specializing to fit the host's stack. Typed letters does not fit either way, and stays on the machine.
   - Found: `specialize` may lose a refutation (`survey/refusal.ts`), in Allegro too.
4. **Check (done; details in `compile/README.md`):** answers agree with the machine and the reference kernel on both programs, the corpus and random programs.
   - Corpus `m1` to `m3`: 244 of the 314 functions called are compiled. The other 70 perform or order effects, use a claim's outcome as a value, or hold a private key.
   - Added on the way: `key`, `put` and `spelling`, so `is_failure` and `handle` compile.
   - Standard language (`m4`, run once in a copy of Allegro): answers agree, but most calls go to the machine. Missing then: functions as arguments and answers, functions that read the one around them, and values that carry fields.
   - **Functions that read the one around them (done):** what they read is handed over as more parameters. This alone moves no `m4` call off the machine; fields and functions as arguments and answers are still in the way.
   - **Values that carry fields (done):** for fields no primitive hands on, as the standard language's two are. `m4` now has 446 of 838 calls answered by compiled code. In all the other 392 an argument holds a function that is read, so functions as arguments come next.
   - **Functions handed over (done):** a function given as an argument or in a structure is compiled when first called, on one runtime shared by all code compiled for the kernel, and goes back as itself. `m4`: all 838 calls answered by compiled code. Not yet: a primitive handed over, and a function made in compiled code given back.
   - **The machine calls compiled code (done; design in `compile/MACHINE.md`):** the hand-over is built, as a kernel variant of its own, counts claims as the machine does, and keeps to a step budget. When to enter follows a measured policy.
5. **Wasm decision:** profile the result; add Wasm only for functions where integer or byte work dominates.

## To discuss later: lazy arguments, effects and cells
- **Lazy arguments:** pass a memoized thunk where eager evaluation is not safe.
- **Effects:** first let the machine perform them and call compiled pure parts between them. That is so now; what may come next is drafted in `compile/EFFECTS.md`.
- **Cells:** where compiled code must wait, emit a generator that yields the cell. The machine's frames are already generators, so this may fit; it costs speed, so only for functions that can wait.
- **Also later:** observers, and caching so short programs do not get slower.
