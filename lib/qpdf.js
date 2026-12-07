/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * qpdf (Apache 2.0), compiled to WebAssembly, as a promise-returning CLI.
 *
 * It is the only engine here that can encrypt, decrypt and restructure a PDF
 * without rasterising it — pdf-lib can read an encrypted file but cannot write
 * one. Loaded on demand: the 1.2 MB module is only fetched when a tool that
 * needs it is opened.
 */

const BASE = "/tools/vendor/qpdf/";
let factory = null;

async function load() {
  if (!factory) factory = (await import(`${BASE}qpdf.mjs`)).default;
  return factory;
}

/**
 * Runs qpdf over an in-memory file.
 *
 * @param {Uint8Array|ArrayBuffer} input
 * @param {(names: {input: string, output: string}) => string[]} argv
 * @returns {Promise<{ok: boolean, output: Uint8Array|null, code: number, log: string}>}
 */
export async function qpdf(input, argv) {
  const createModule = await load();
  const log = [];
  const mod = await createModule({
    noInitialRun: true,
    locateFile: (file) => BASE + file,
    print: (line) => log.push(line),
    printErr: (line) => log.push(line),
  });

  const names = { input: "input.pdf", output: "output.pdf" };
  mod.FS.writeFile(names.input, input instanceof Uint8Array ? input : new Uint8Array(input));

  let code = 0;
  try {
    code = mod.callMain(argv(names)) ?? 0;
  } catch (err) {
    // Emscripten signals a non-zero exit by throwing ExitStatus.
    code = err?.status ?? -1;
    if (err?.message && code === -1) log.push(err.message);
  }

  let output = null;
  // qpdf treats some conditions as warnings (exit 3) yet still writes a valid file.
  if (code === 0 || code === 3) {
    try {
      output = mod.FS.readFile(names.output);
    } catch {
      output = null;
    }
  }
  return { ok: output !== null, output, code, log: log.join("\n") };
}

/** True when the document needs a password to open. */
export async function isEncrypted(bytes) {
  const { code, log } = await qpdf(bytes, () => ["--show-encryption", "input.pdf"]);
  return code !== 0 || /encrypted/i.test(log) === false ? /invalid password|is encrypted/i.test(log) : true;
}
