# The survey: what `specialize` leaves to compile

Step 1 of the plan, run on 2026-12-19 on the kernel copied from Allegro (`UPSTREAM.md`).
`npm run survey` prints the inventory and writes the functions made to `survey/made/`.
`npm run survey -- --time` prints times; run it with nothing beside it.

## Results

Times are medians of five runs on the machine, Node 22, with `b225.patch` applied.

| Function | Input | Written: ms, steps | Made: ms, steps | Specializing |
|---|---|---|---|---|
| loop | 100,000 turns | 1,352, 500,004 | 1,330, 500,002 | 8 ms |
| typed squares | 4,096 | 420, 155,660 | 197, 53,256 | 6 ms |
| typed letters | 4,096 | 280, 117,431 | 284, 117,405 | 7 ms |
| typed halving | 16,384 | 1,796, 770,034 | 1,736, 770,014 | 2 ms |
| parser | 64 terms | 1,288, 619,465 | 1,526, 542,910 | 66 ms |

Every function made gave the same answers as the one written, on every input tried.

## Findings

1. **The parser does not specialize on Allegro's kernel without the patch.** It spent every budget tried
   up to 200,000 steps. The cause is Allegro's backlog item B-225, filed there as reached by no case.
   `b225.ts` reaches it in a few lines. With the patch the parser is made in 1,807 steps.
2. **Nothing made holds an effect, a cell, a key or a field.** The parser has no unknown callee.
   The typed programs still read a few methods from a value's type at run time.
3. **Eager evaluation alone is not safe.** In the parser made, 120 of 186 block bindings may
   call a function and are not surely needed. One is a repetition's call to itself, bound
   before the test that ends it: evaluated eagerly, it never ends. The compiler must place a
   binding where it is needed, and put off what is left.
4. **Specializing alone gains little.** Only typed squares got faster (about 2x). The parser
   made takes 12% fewer steps and 18% more time. The gain has to come from compiling.

## The patch, applied here since 2026-12-19

`b225.patch` keeps the count of undecided conditions with a value put off, and evaluates the
value under at least that count. Using exactly that count also works and leaves more code
(2,264 steps, 1,206 parts against 1,031). On Allegro's own tests at the pinned commit, both
gave the unpatched kernel's results in `kernel.test.ts`, `fields.test.ts`,
`specialize.test.ts` and `experiments.test.ts`. `standard/specialized.test.ts` did not finish
in 330 seconds on any of the three, the unpatched one included, so it shows nothing yet.

## Found later: `specialize` may lose a refutation

`npx tsx survey/refusal.ts`. For `f(x) => (if x + 1 == 5 then 1 else 2) == 9`, `f("no")` is
refuted as written and answers false once specialized: whichever way the condition comes out
the whole is false, so the condition is dropped, and its refutation with it. Allegro at the pin
does the same, without our patch. The compiler answers as the function it is given.
