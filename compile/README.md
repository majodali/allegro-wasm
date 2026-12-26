# The compiler

Steps 2 and 3 of the plan: a pure function over integers, floats, truths, texts, symbols,
structures and functions, and over values that carry metadata fields, compiled to JavaScript.

```ts
const c = compile(kernel, f);        // a composed function, as written or as `specialize` made it
if (c.ok) c.call([a, b]);            // the answer, and which way it was worked out
else c.reason;                       // why it stays on the machine
```

| File | What it does |
|---|---|
| `ir.ts` | the form compiled from, every name resolved |
| `lower.ts` | from the kernel's function to that form, or the reason it is out of scope |
| `infer.ts` | what each function surely needs, what is put off, and how each value is held |
| `emit-js.ts` | from that form to JavaScript |
| `runtime-js.ts` | what the JavaScript stands on, and how values are held |
| `index.ts` | compiles and calls |
| `instances.ts` | what the functions made in one body differ in, so that they are compiled once |
| `enter.ts` | the kernel variant `compiled`: the machine, with compiled code answering the calls it can (`MACHINE.md`) |

## How a call is answered

1. On JavaScript numbers. Each integer operation checks that its answer is held exactly.
2. Where one is not, again on BigInt, wrapped to 64 bits.
3. Where the function refuses, or the host's stack runs out, on the machine, whose answer stands.

## What is evaluated when

- What an expression surely needs is worked out first.
- Any other argument, binding or entry is put off and worked out at most once, when first needed.
  Where its parts are already at hand it is worked out at once, so that what is put off does not pile up.
- What follows a claim is not started before the claim holds.
- A call of itself as a function's value is a loop.
- What a function reads of the functions around it, their parameters and names, is handed to it as more
  parameters. So an inner function that is called by name is called as any other, and an inner loop is a
  loop. One used as a value reads them when it is called.
- A function made by a call before holds what that call was given. What of that is still put off is read
  in the scope it was written in, and worked out at most once.

- `apply` with its list written out is the call it stands for. With a list worked out at a run, the entries
  with no key are handed over as they are, evaluated or not.

## Values that carry fields

- Where its kind is open, a value that carries fields is held as a `Carrying`: the value, and what it
  carries. What is held as a plain number, float, truth or text carries nothing.
- So a parameter is held plainly only where that loses nothing: either all that is done with it is work
  by primitives, which hand no field on, or nothing handed to it can carry a field.
- What a field holds is put off, and worked out at most once, when first read.
- A function that neither writes nor reads fields is compiled as if there were none. Handed a value that
  carries some, it is compiled once more, for such values.
- What was handed over and is answered as it was goes back as the kernel's own value. So does a type
  bound to a name. A typed answer may therefore hold a type with functions in it.
- Only a field whose rule gives nothing is compiled. Both fields of the standard language, `type` and
  `error`, have that rule. Any other is the machine's. The kernel copy keeps each field's rule where the
  compiler can read it.
- A field must be registered before a function that writes it is compiled: its writer is found by its name.

## Left to the machine

- **Deep recursion.** The host's stack is about 1 MB. `spell` over 4,096 letters does not fit. On the variant `compiled`
  the machine makes the first calls, and compiled code answers one that does fit.
- **What refuses**, so that the machine gives the reason.
- **An answer that holds a function made in compiled code**, and a part of a text that is not whole bytes.
  A function that was handed over goes back as itself.

## Not compiled

Effects, `then` and the other primitives that order them, cells, modules and keys, fields with another rule, the outcome
of a claim used as a value, a binding that reads itself other than through a
function, and the primitive `bits.int`. Nor a function nested too deep for the
compiler, which goes through it on the host's stack: a sum of 1,500 terms written out is.

## Functions handed over

A function given as an argument, or in a structure, is compiled when it is first called, and called as
it is: all the code compiled for one kernel stands on one runtime for each way of holding an integer
(`runtime-js.ts`), and numbers symbols alike, so values pass between functions compiled apart without
being changed. Each function is compiled once for code that meets fields and once for code that does not.

- It is compiled as a function used as a value: an argument it may not need is handed over unevaluated.
- Where it meets fields and what called it does not, the call is compiled again for fields.
- Where it is not compiled, the call goes to the machine, which is told why (`what it was handed is not compiled: ...`).
- Answered as it was, it goes back as the kernel's own function.
- **A primitive is a value too**, handed over or written: it is compiled as a function that calls it (`callingOf` in
  `lower.ts`), and goes back as the primitive. The machine refutes a field written on one, and so compiled code refuses it.
  One that is not compiled, that performs an effect or orders effects, is not called in compiled code.
- **What a call of one gives does not pile up.** In `fold(f, i - 1, f(acc, i))`, `f` may not need what it is given, so
  its call is put off, and after some thousand turns the host's stack ran out. A function that only does a little work that can
  neither refuse nor go on for long also has `now` (`runtime-js.ts`): it gives its value from arguments that
  are at hand, and otherwise the call is put off as before. What the machine hands over counts as at hand where it is worked
  out and is bits, a symbol or a function without fields. A function that reads one around it, and is made in compiled code, has no `now` yet.

## Not yet

- **Without a budget a function that does not end runs on**, and so may one the machine refuses: where one part refuses
  and another does not end, the order may differ. With one, that ends at its limit (`MACHINE.md`).
- **Claims may be said to rest on more than they do.** On the variant `compiled` they are counted as the machine counts
  them, but what they rest on is one list for the whole call (`MACHINE.md`).
- **No observer** is told of the claims compiled code decides, and the answer does not record them.

## Checked

`npm test`, against the machine and the reference kernel: operations at their edges, the surveyed
programs, 400 random programs over numbers, 300 over data and 600 functions over fields, as written and specialized,
and functions handed over (`functions.test.ts`). The
larger surveyed inputs, and the specialized random programs, are compared with the machine only.

`corpus.test.ts` uses Allegro's corpus, the 145 programs of `m1`, `m2` and `m3`:

- Every program is run with its calls recorded, and each function called is compiled and called again
  with what it was given (the first 20 calls of each). Of 314 functions, 244 are compiled. The other
  70 perform effects or order them, use a claim's outcome as a value, or hold a private key.
- A call answered by the machine must have a known reason: it refuses, it was handed what is not
  compiled, the answer holds a function, or an argument waits or carries the outcome of a claim. 10 calls
  are handed what is not compiled: a function that writes output.
- 33 programs that only write lines are compiled whole, before the machine has run them, and give the lines
  they state.

The three programs of `m4` are in the standard language, whose engine is not copied. `m4.sh` runs them
in a copy of Allegro, each in a process of its own, against both kernels: every answer agreed. Of 148 functions, 140 are compiled.
Compiled code answers 1,916 of the calls made on the machine kernel and 2,048 of those on the reference
kernel. The machine answers 294 and 109: some refuse, some give a function made in
them, and some are handed what is not compiled (140 and 105 of them). Of the 8
not compiled, three write output, three use `then`, which orders effects, and 2 call a module. All of the 140 and 105 are
handed a function that writes output.
The reason given for a function is only the first one met.

14 more were refused as too large until it was asked why. They were not: a type of the standard language holds methods that
read types, itself among them, and `equal(Int)`, once worked out, was compiled again at each place it was
met from, over 300 times. A function, or a value put off, that leaves no parameter and no name open is the same
wherever it stands, and is now compiled once (`openIn` in `lower.ts`). Those 14 have about 5,000 parts, where 20,000 is the limit.
Which constants may decide a claim is now worked out once for all of them too. Together that took the compiling done by
the variant `compiled` in `types.alg` from 1.0 to 0.3 s in a process just started. Run again in the same process, the program takes
1.8 to 2.2 s where it took 2.5 to 2.9. The machine alone takes 1.6 to 2.0: these programs are still too short to gain.

88 faults were put into the compiler on purpose, 45 of them in what handles fields and 12 in what
handles functions handed over. Tests were added for those that got past at first, and all but five are
now caught; the 12 were caught at once. Those five change what happens in
cases that neither the tests nor the corpus were found to reach: which of two scopes is looked in first
for what was put off (two), a value whose field reads a parameter around it, a structure inside something
put off, and a name hidden by another of the same name.

17 more were put into what handles `symbol`, `apply` and `text.starts`. Five got past at first; tests were
added, and all are caught. Of 21 in what handles the other primitives on texts, one got past and was then
caught, and one changes no answer.

The machine calling compiled code (`enter.test.ts`): every corpus program and the three of `m4` do what they
state on the variant `compiled`, and so does each function, written by hand or at random, that the other tests
compare. Of 29 faults put into the hand-over, 23 are caught. The other six change no answer that was found: five
only cost time, and one leaves a name to be looked up later.

Claims are compared too, with their counts, outcomes, reasons and what they rest on. Of 38 faults put into what
counts them, 30 are caught. The other eight change no answer and no claim that was found: they are in safeguards, or in
what other code does as well, or make the list of what a claim may rest on longer.

Steps are compared as well: none of these programs or functions takes more than on the machine, unless it is refuted. Of 31
faults put into what counts them, 28 are caught. The other three matter to budgets above 2^30 steps, to
when compiled code is given up after calls that rest on a sample, and to a step for each constant.

Of 27 faults put into what tells whether a part reads anything around it, and which constants may decide a claim, 17 are caught, two of
them by tests added for it. Of the other ten, five only cost time or lift a limit. The other five matter only to a value
put off, or one that carries a field, with a parameter around it still open. Over all the tests that was met 6 times, and
none of them told the fault.

When a function is entered, and what is kept from one call to the next: of 32 faults, 25 are caught. The other seven change no
answer and no claim that was found: three only cost time or make a list longer, and four are in safeguards, for what
is known in another way as well.

Functions made in a body and compiled as one: of 27 faults, 15 are caught. Six of the others only cost time or change nothing, and six are in
safeguards for what was not found to happen. Beside the tests, a throwaway script made 719 programs at random that make
functions in a body and hand them about: compiled code answered about 50,000 of their calls, with the same lines and claims as the
machine alone. 1,544 others, most of which refute, had the same lines and refutations too. In three of those, a claim that a refutation
ended was counted another way: which one it reaches first may differ. That was so before.

Primitives as values, and what is worked out early because it is at hand: of 26 faults, 16 are caught, six of them by tests added for
it. The other ten change no answer: they cost time, or leave more to the machine. 450 programs made at random hand small functions and
primitives about, with arguments that refuse and are not all needed; 4,500 more, by a throwaway script, agreed too.

## Measured

`npm run bench`, 2026-12-20, Node 22, with nothing beside it: the second of two runs, which agree
within about 20%. Measured before `key`, `put`, `spelling` and
functions that read those around them were compiled. Of the code for these programs, only the parser's
has changed since: 16 values are now kept as constants.

| Program | Machine | Compiled as written | Compiled specialized |
|---|---|---|---|
| loop, 100,000 turns | 1,231 ms | 0.41 ms, 2,989x | 0.41 ms, 2,984x |
| parser, 64 terms | 1,230 ms | 3.6 ms, 337x | 4.4 ms, 278x |
| typed squares, 4,096 | 369 ms | stack runs out | 0.14 ms, 2,617x |
| typed letters, 4,096 | 251 ms | stack runs out | stack runs out |
| typed halving, 16,384 | 1,583 ms | 2.4 ms, 656x | 2.4 ms, 661x |

These are times once the host has settled, and leave out compiling. Compiling the parser took
about 5 ms as written; specializing and compiling it took about 135 ms.

Again on 2026-12-22, on another computer (a cloud one, its machine kernel about 1.5 times slower), at
`16ccc1a`, `a18b708` and `062dba0`: functions that read those around them, fields and the shared runtime
cost nothing that shows. The loop stayed about 3,000x, and the parser, in four rounds of 400 calls at each,
took 7.3, 7.4 and 7.8 ms, less than one round differs from the next. With `symbol`, `apply`
and the primitives on texts added, the parser took the same time as at `062dba0`.

Whole programs through the launcher, from making the kernel to the last line, compiling included. `npm run bench`
on a cloud computer, 2026-12-24, before the policy for when to enter (`MACHINE.md`) and with it, the last of two runs:

| Program | Machine | Compiled code, before | Compiled code, now |
|---|---|---|---|
| loop, 100,000 turns | 1,340 ms | 5.5 ms | 6.4 ms |
| parser, 64 terms | 1,516 ms | 61 ms | 67 ms |
| typed halving, 8,192 | 1,147 ms | 64 ms | 52 ms |
| typed squares, 2,048 | 261 ms | 409 ms | 60 ms |
| typed letters, 2,048 | 180 ms | 235 ms | 140 ms |
| a sum 30,000 calls deep | 410 ms | 456 ms | 320 ms |
| 3,000 terms of an endless stream | 67 ms | 325 ms | 76 ms |
| four short lines | 4.8 ms | 7.6 ms | 5.6 ms |
| 3,000 functions made and handed over | 99 ms | 134 ms | 125 ms |

The two runs differ by up to a quarter, and squares by half (117 and 60 ms). The machine took 5 to 30% longer in the run
beside the column "before". Squares, letters and the sum are too deep for the host's stack: the machine makes the first
calls, and how many decides the time.

The same day, before functions made in a body were compiled as one (`MACHINE.md`) and after, the first of two runs, on programs that
make them where the machine evaluates:

| Program | Machine | Compiled code, before | Compiled code, now |
|---|---|---|---|
| 300 functions made, each called 200 times | 1,223 ms | 1,282 ms | 33 ms |
| 300 functions made that call themselves 200 times | 689 ms | 796 ms | 55 ms |
| 3,000 functions made and handed over | 110 ms | 133 ms | 123 ms |

The machine's times are from the run beside the column "before". The other programs did not change by more than two runs differ.

On 2026-12-26, before primitives were values and what is at hand was worked out early, and after:

| Program | Machine | Compiled code, before | Compiled code, now |
|---|---|---|---|
| `fold(int.add, 100000, 0)` | 1,930 ms | 2,255 ms | 18 ms |
| `fold((a, b) => a + b, 100000, 0)` | 2,514 ms | 3,890 ms | 18 ms |

The other programs did not change by more than two runs differ.
