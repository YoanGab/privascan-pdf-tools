/**
 * Runs every `*.test.mjs` in this directory against the engine the site serves.
 *
 *   npm test
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { results } from "./harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort();

for (const file of files) await import(pathToFileURL(join(here, file)).href);

console.log(`\n${results.passed} passed, ${results.failed} failed`);
process.exit(results.failed ? 1 : 0);
