# The compiler

Step 2 of the plan: a pure function over integers, floats and truths, compiled to JavaScript.

```ts
const c = compile(kernel, f);        // a composed function, as written or as `specialize` made it
if (c.ok) c.call([a, b]);            // the answer, and which way it was worked out
else c.reason;                       // why it stays on the machine
```

| File | What it does |
|---|---|
| `ir.ts` | the form compiled from: names resolved, callees known, each value an integer, a float or a truth |
| `lower.ts` | from the kernel's function to that form, or the reason it is out of scope |
| `emit-js.ts` | from that form to JavaScript; another emitter may read the same form |
| `index.ts` | compiles and calls |

## How a call is answered

1. On JavaScript numbers. Each integer operation checks that its answer is held exactly.
2. Where one is not, again on BigInt, wrapped to 64 bits.
3. Where the function refuses, or the host's stack runs out, on the machine, whose answer stands.

## What is evaluated when

A block's binding is worked out where it is first needed, at most once a turn. An argument is
worked out before its call; where it may not be needed and calls a function, the function is
not compiled. A call of itself as a function's value is a loop.

## Not yet

- **No budget.** Compiled code counts no steps. A function that does not end runs on.
- **Not called by the machine.** A host calls what is compiled; a program does not yet reach it.
- **No texts, structures, symbols, claims or functions as values.** So the typed programs and the parser are not compiled.

## Checked

`npm test`: operations at their edges, and 400 programs made at random, compiled as written and
specialized, against the machine and the reference kernel. Of the 800, 665 are compiled.
Nine faults put into the compiler on purpose were each caught.

## Measured

`npm run bench`, 2026-12-19, Node 22: the loop of 100,000 turns, specialized.

| Way | Compiled | Machine, beside it |
|---|---|---|
| numbers | 0.63 ms | 2,600 to 2,900 ms |
| BigInt | 1.9 ms | 2,600 to 2,700 ms |

Other programs were using most of the processor during these runs. On the survey's runs the
machine took about 1,350 ms, so take the gain as about 2,000 times on numbers and 700 on BigInt
until it is measured again on a quiet computer. Specializing and compiling took about 20 ms the
first time.
