// The programs surveyed: the plain loop, and the speed tests copied from Allegro with their
// effects taken out and the functions to specialize exported.

import { flatInput, read, SPEED_DIR } from "../next/corpus/speed/programs.js";

export interface Subject {
  readonly name: string;
  readonly text: string;
  /** The exported functions to specialize, each of one argument; what it is tried on; and a larger input to time, where one is timed. */
  readonly functions: readonly { readonly name: string; readonly tries: readonly (bigint | string)[]; readonly timed?: bigint | string }[];
}

/** A text without its output, with these lines added. */
const pure = (text: string, lines: readonly string[]): string =>
  [...text.split("\n").filter((l) => !/^(capability output|output\.write)/.test(l)), ...lines, ""].join("\n");

const numbers = [0n, 1n, 2n, 10n, 100n];
const texts = ["", "7", "2 + 3 * 4 - (8 - 2) / 3", "1 + * 2", "((1))", flatInput(1), flatInput(3)];

export const subjects: readonly Subject[] = [
  {
    name: "loop",
    text: "sum(i, n, acc) => if i > n then acc else sum(i + 1, n, acc + i)\nexport total(n) => sum(1, n, 0)\n",
    functions: [{ name: "total", tries: numbers, timed: 100_000n }],
  },
  {
    name: "typed",
    text: pure(read(`${SPEED_DIR}/typed.alg`), [
      "export squaresOf(n) => show(sumSquares(1, n))",
      "export lettersOf(n) => show(spell(1, n))",
      "export halvingOf(n) => show(sumHalving(n))",
    ]),
    functions: [
      { name: "squaresOf", tries: numbers, timed: 4096n },
      { name: "lettersOf", tries: numbers, timed: 4096n },
      { name: "halvingOf", tries: numbers, timed: 16_384n },
    ],
  },
  {
    name: "parser",
    text: pure(read(`${SPEED_DIR}/parser.alg`), [
      "export parsed(text) => count(parse(arithmetic, arithmetic.start, text, 0))",
      "export whole(text) => run(text)",
    ]),
    functions: [
      { name: "parsed", tries: texts },
      { name: "whole", tries: texts, timed: flatInput(64) },
    ],
  },
];
