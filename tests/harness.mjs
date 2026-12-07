/**
 * Assertions and the path to the engine under test.
 *
 * Kept apart from the runner so a test file can import it without the runner
 * importing the test file back — a cycle that deadlocks on top-level await.
 *
 * The engine modules are the very files the site serves; only `fonts.js` reaches
 * for `window.PDFLib`, and only for pdf-lib's lookup helpers, so a stub suffices
 * to exercise its CMap parser.
 */
import { dirname, join } from "node:path";
import * as PDFLib from "pdf-lib";
import { fileURLToPath, pathToFileURL } from "node:url";

globalThis.window = globalThis.window ?? {};
// The engine reaches for pdf-lib through window, as it does in the browser.
globalThis.window.PDFLib = globalThis.window.PDFLib ?? PDFLib;

const here = dirname(fileURLToPath(import.meta.url));
export const LIB = pathToFileURL(join(here, "..", "lib")).href;

export const results = { passed: 0, failed: 0 };

export function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}`);
  if (!ok) {
    console.log(`        expected ${JSON.stringify(want)}`);
    console.log(`        got      ${JSON.stringify(got)}`);
  }
  ok ? results.passed++ : results.failed++;
}

export const group = (title) => console.log(`\n${title}`);
