# The compiler

Steps 2 and 3 of the plan: a pure function over integers, floats, truths, texts, symbols,
structures and functions, compiled to JavaScript.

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

## Left to the machine

- **Deep recursion.** The host's stack is about 1 MB. `spell` over 4,096 letters does not fit.
- **What refuses**, so that the machine gives the reason.
- **An answer that holds a function**, and a part of a text that is not whole bytes.

## Not compiled

Effects, `then` and the other primitives that order them, cells, modules and keys, fields, the outcome
of a claim used as a value, `apply`, `symbol`, `carried`, a binding that reads itself other than through a
function, and primitives on texts other than `int.text` and the kernel's own.

A function handed in from outside, or in the answer, is not taken yet: such a call goes to the machine.

## Not yet

- **No budget.** Compiled code counts no steps. A function that does not end runs on. So may one
  the machine refuses: where one part refuses and another does not end, the order may differ.
- **Not called by the machine.** A host calls what is compiled; a program does not yet reach it.
- **No observer** is told of the claims compiled code decides, and the answer does not record them.

## Checked

`npm test`, against the machine and the reference kernel: operations at their edges, the surveyed
programs, 400 random programs over numbers and 300 over data, as written and specialized. The
larger surveyed inputs, and the specialized random programs, are compared with the machine only.

`corpus.test.ts` uses Allegro's corpus, the 145 programs of `m1`, `m2` and `m3`:

- Every program is run with its calls recorded, and each function called is compiled and called again
  with what it was given (the first 20 calls of each). Of 314 functions, 244 are compiled. The other
  70 perform effects or order them, use a claim's outcome as a value, or hold a private key.
- A call answered by the machine must have a known reason: it refuses, or an argument or the answer
  holds a function, waits, or carries the outcome of a claim.
- 35 programs that only write lines are compiled whole, and give the lines they state.

The three programs of `m4` are in the standard language, whose engine is not copied. They were run
once in a copy of Allegro, against both kernels: every answer agreed. Most calls there go to the
machine, because typed values carry fields and many functions are handed or give back functions.

Thirty-one faults were put into the compiler on purpose. Nine got past the tests at first. Tests were
added for seven, and each is now caught. The other two change which scope is looked in first for what
was put off in a call before: in the tests and the corpus the two scopes never hold the same thing.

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
