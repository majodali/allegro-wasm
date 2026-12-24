# Copied from Allegro

These files are copied unchanged from `majodali/allegro` at commit
`e3f8088e31de304732ae7d1f92b304212858e356`, in the same layout. Copy more only when a step needs it,
from the same commit, and list it here. Note here any copied file we change.

**Changed here:** `next/kernel/machine.ts`, by `survey/b225.patch`: a value put off keeps the
count of undecided conditions it was written under (Allegro's backlog item B-225). `machine.ts` can also hand
a call to compiled code (`machineWith`, `Enter`, `entered`) and count the claims that decides (`Lent.answered`,
and `decidedElsewhere` in `core.ts`) and its steps, and `next/kernel/create.ts` gives that as a third variant, `compiled`.
The variant `machine` is still the default and never hands a call over.
`next/kernel/values.ts` and `next/kernel/core.ts`: the rule each metadata field is registered with is kept
in `RULES`, for the compiler to read. The kernel itself does not use it.
`next/corpus/allegretto.ts`: `readStandard` throws, because the engine that reads the standard
language is not copied. So the programs of milestone 4 (`m4/`) are not copied either.

The files under `src/` are there because the reader of Allegretto texts
loads Allegro's grammar engine.

- `LICENSE`
- `next/bootstrap/allegretto-grammar.ts`
- `next/bootstrap/driver.ts`
- `next/bootstrap/emit.ts`
- `next/bootstrap/literal.ts`
- `next/bootstrap/reader.ts`
- `next/corpus/allegretto.ts`
- `next/corpus/allegretto/README.md`, and the programs under `m1/`, `m2/` and `m3/`
- `next/corpus/speed/parser.alg`
- `next/corpus/speed/programs.ts`
- `next/corpus/speed/typed.alg`
- `next/kernel/core.ts`
- `next/kernel/create.ts`
- `next/kernel/hash.ts`
- `next/kernel/interface.ts`
- `next/kernel/kernel.ts`
- `next/kernel/machine.ts`
- `next/kernel/saved-program.ts`
- `next/kernel/values.ts`
- `next/kernel/walk.ts`
- `next/launch/checks.ts`
- `next/launch/clock.ts`
- `next/launch/files.ts`
- `next/launch/http.ts`
- `next/launch/kernel-variant.ts`
- `next/launch/language.ts`
- `next/launch/launcher.ts`
- `next/launch/node-files.ts`
- `next/launch/output.ts`
- `next/launch/report.ts`
- `next/launch/scripted-transport.ts`
- `next/launch/timer.ts`
- `next/prims/hashes.ts`
- `next/prims/index.ts`
- `next/tools/configuration.ts`
- `src/grammar2/base-grammar.ts`
- `src/grammar2/engine.ts`
- `src/grammar2/fragments.ts`
- `src/grammar2/types.ts`
- `src/slot-accessors.ts`
- `src/structure.ts`
- `src/types.ts`
