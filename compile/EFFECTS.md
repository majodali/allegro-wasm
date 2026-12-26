# Effects and compiled code

**Status, 2026-12-26: a draft for the user to decide on.** Nothing of it is built. The decisions asked for are at the end.

## Aim

A function that may perform an effect is not compiled at all now, even where most of its turns are pure. It should run
compiled up to the effect. Lines printed, their order, refutations and waits must stay as on the machine.

## What is at stake

Measured on a cloud computer through the launcher, median of three runs after one, except `m4`: one run after three.

| Program | Machine | Compiled code, today |
|---|---|---|
| 500 turns, each 100 pure steps in a function of its own, then a line | 450 ms | 22 ms |
| 50,000 turns in a function that writes at 1 turn in 1,000 | 561 ms | 580 ms |
| The same, its pure turns split off by hand | 613 ms | 674 ms |
| 5,000 turns, each only writes a line | 136 ms | 111 ms |

- **Where the pure work stands in a function of its own, nothing is missing.** What `PLAN.md` says comes first, the machine
  performing effects and calling compiled pure parts between them, is what happens now.
- **What is missing is the pure part inside a function that also writes**: the second row.
- **Splitting it by hand does not help today.** The pure part then gives a structure with an entry nothing has read,
  which goes to the machine (`MACHINE.md`, rule 3; item 1 of what `CLAUDE.md` proposes).
- **`m4` gains nothing from effects.** Of the 1.5 s `types.alg` takes, the machine evaluates for 15 ms; for `logical.alg` it is 14 ms of
  2.6 s. The rest is reading the program and making modules. Compiled code makes that part slower: 216 and 147 ms, mostly
  compiling. That is a matter of when to compile, not of effects.

## The proposal: give back what is left

Compiled code never performs an effect. It runs the pure part of a call, and where it comes to something that may
perform, it answers with **the part of the body that is left**, with the values it has come to put in. The machine evaluates
that in place of the call, as it does any answer.

```
go(i, acc) => if i == 0 then output.write(int.text(acc))
              else if i % 1000 == 0 then tell(i, acc)
              else go(i - 1, acc + i)
```

Compiled, `go(49999, 0)` goes round in JavaScript until `i` is 49,000, and answers `tell(49000, ...)`. The machine writes the line, and
calls `go(48999, ...)`, which is compiled again.

**Tried** with a stand-in written by hand for these programs, on the kernel as it is:

| Program | Machine | Stand-in |
|---|---|---|
| writes at 1 turn in 1,000 | 576 ms | 12 ms |
| each turn writes | 118 ms | 150 ms |

Lines and ends were the same, also where what was given back was refuted by a division or a claim, and where other lines followed. Not
tried: waits (`timer`, `http`), fields, and functions with names of their own.

### Why this way

- **Starting again stays safe.** Compiled code may start a call again, on whole integers, for fields, or for an argument, and may leave it to
  the machine. All that rests on nothing having been performed, which stays true.
- **Order and waits stay the machine's.** `also`, `then` and `<-`, tasks, and an answer that comes later are all in the part given
  back. The three `m4` functions with `then` need no case of their own.
- **The kernel need not change** for the programs tried. Names of a body may need the scope of the call, which `Enter` is not told: a small change, if so.

## Rules

1. **Where it stops.** The body is followed along what is its value: the branch taken, a claim that holds, a call as the value, the
   body of a block. The first part there that may perform is given back whole. In `1 + go(i - 1)` that is all of it.
2. **What may perform** is found when compiling: an effectful primitive, `then`, an unfilled cell, or a call of a function that comes to one before
   its value. A function handed over is known only at a run: where a call of one is the value and it may perform, that call is given back.
   Elsewhere the whole call goes to the machine, as now.
3. **An effect is a barrier.** What is needed only after it must not be worked out before it. Today what is surely needed is worked out first: an
   endless sum needed after a line would keep the line from being written. A refutation is harmless, as the machine then does the call from its start.
4. **Values put in.** What was handed over goes back as it was. What was worked out goes in as its value. If anything put in is
   made in compiled code and still put off, the machine evaluates the call: nothing was performed yet.
5. **Claims and steps** of the pure part are told to the machine as for any answer. Those of the rest are counted by the machine.
6. **When to enter.** Each part given back costs a crossing. A function whose pure parts turn out short is left alone for a while, as one whose
   calls come to nothing is. Which length pays is to be measured. The table above says one step does not.

## Not chosen

- **Performing effects in compiled code.** It would help where nearly every turn writes. But after the first effect nothing may start again, so
  integers that grow too large, a refutation, the host's stack running out and arguments that must be asked for would each need a way to go on from the middle.
  Order against tasks that wait would have to be built a second time.
- **Generators that yield at an effect or a cell** (`PLAN.md`, "Cells"). They have the same trouble, and slow the pure turns too.

## Steps

1. The rest of a body given back, where the function is a plain loop: branches, claims, calls as the value, `also`. Rules 1 to 5, with a budget
   and claims compared.
2. Blocks with names, `then`, functions handed over, waits. All corpus programs with `timer` and `http` in the same order.
3. When to enter, measured, with programs that write at each turn no more than 5% slower.
4. Values still put off, given back as such. This also answers rule 3 of `MACHINE.md`, and so the row "split off by hand".

Each with random programs that write, compared line by line with both kernels, and with planted faults. Rule 3 above needs tests of its own.

## To decide

1. **Is giving back what is left the right way**, with no effect ever performed in compiled code? Proposed: yes.
2. **Is it worth doing now?** It helps programs with long pure stretches in a function that also writes, and neither `m4` nor the corpus gains: the machine
   evaluates the 145 corpus programs outside `m4` for 128 ms together, and none for more than 6.3 ms.
   Proposed: only if you expect such programs. Otherwise first stop compiling where it does not pay, which costs `m4` 130 to 200 ms a program.
3. **May a program that does not end write fewer lines than on the machine**, where the endless part is pure and comes after the line? Proposed: no,
   hence rule 3. Allowing it would make some loops faster.
4. **Are effect-dense loops**, a line at each turn, fine at the machine's speed? Proposed: yes.
