// `specialize` may answer where the text refuses: a refutation in a condition is lost where
// both answers of that condition come out alike. Found by the compiler's tests on programs
// made at random (compile/data.test.ts). It is the same in Allegro at the pin.
//
//   npx tsx survey/refusal.ts

import { createKernelOf } from "../next/kernel/create.js";
import { evaluated, exported, specialize } from "../compile/support.js";

const k = createKernelOf("machine");
const written = exported(k, "export f(x) => (if x + 1 == 5 then 1 else 2) == 9\n").get("f")!;
const made = specialize(k, written)!;
// A text is no integer, so x + 1 is refuted, and so is the whole.
for (const x of [4n, "no"]) console.log(`f(${JSON.stringify(String(x))}): as written ${evaluated(k, written, [x])}, specialized ${evaluated(k, made, [x])}`);
