// The setting `language` (B-196 (the rebuild's acceptance side), chunk
// Q11 (a text in the standard language, read by the engine)): which
// reader reads a text before it is launched.
//
//   allegretto   the bootstrap's driver (next/bootstrap/driver.ts), as
//                before the setting existed
//   standard     the kernel stream's engine and loader, in the usual
//                configuration of the standard language
//                (next/launch/engine-reader.ts)
//
// `DEFAULT_LANGUAGE` is the launcher's default, the language a command
// reads where no source names one. It is stated here and nowhere else.
// It is `standard` by the maintainer's ruling of 2026-12-10, built on
// 2026-12-17 once a check no longer went into the modules shipped with
// the platform (next/launch/checks.ts). `npm run allegretto`
// (next/launch/allegretto.ts) is the command named after the other
// language, and reads Allegretto where no source names one
// (`ALLEGRETTO`).
// `languageFinding` is the refusal of a name that is no language, which
// each command gives before anything is read, as `variantFinding` of
// next/launch/kernel-variant.ts does for `--kernel`.
//
// The setting's sources are those of every setting
// (next/tools/configuration.ts): the command line's `--language <name>`,
// the project's file's `"language"`, and this default.

/** The languages a command reads, by the name the setting uses. */
export const LANGUAGES = ["allegretto", "standard"] as const;
export type Language = (typeof LANGUAGES)[number];

/** The launcher's default language: the one a command reads where no source names one. */
export const DEFAULT_LANGUAGE: Language = "standard";

/** The language `npm run allegretto` reads where no source names one. */
export const ALLEGRETTO: Language = "allegretto";

/** The refusal of a name that is no language, listing the languages; undefined where the name is one. */
export function languageFinding(name: string): string | undefined {
  if ((LANGUAGES as readonly string[]).includes(name)) return undefined;
  return `the setting language is ${JSON.stringify(name)}, which names no language: the languages are ${LANGUAGES.join(" and ")}`;
}
