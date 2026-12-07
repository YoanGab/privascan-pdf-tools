import { createCanvas } from "@napi-rs/canvas";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { renderRedactionPage } from "../lib/redact-core.js";
import { check, group } from "./harness.mjs";

const standardFontDataUrl = fileURLToPath(new URL("./standard_fonts/", import.meta.resolve("pdfjs-dist/package.json")));
const sentinel = "SENTINEL-DEMO-4821";
const sensitive = ["Jane Doe", "IBAN FR76 3000 6000 0112 3456 7890 189", sentinel];
globalThis.window.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.window.cancelAnimationFrame = clearImmediate;

group("published PDF samples demonstrate and verify destructive redaction");
for (const sample of ["original", "fake-black-box", "truly-redacted"]) {
  const name = `privascan-sample-${sample}.pdf`;
  const source = new URL(`../samples/${name}`, import.meta.url);
  check(`${name} exists in samples/`, existsSync(source), true);
  if (!existsSync(source)) continue;

  const bytes = readFileSync(source);
  const task = getDocument({ data: new Uint8Array(bytes), standardFontDataUrl });
  try {
    const doc = await task.promise;
    check(`${sample} has one page`, doc.numPages, 1);
    const page = await doc.getPage(1);
    const { items } = await page.getTextContent();
    const text = items.map((item) => item.str ?? "");
    const annotations = await page.getAnnotations();
    const attachments = await doc.getAttachments();
    const { info, metadata } = await doc.getMetadata();

    if (sample === "truly-redacted") {
      check("redacted copy has zero extractable characters", text.join("").length, 0);
      check("redacted copy has zero annotations", annotations.length, 0);
      check("redacted copy has zero attachments", attachments, null);
      const fields = ["Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"];
      check("redacted copy has empty document metadata", [fields.filter((key) => info[key]), metadata], [[], null]);
      check("redacted bytes contain neither sentinel, IBAN prefix, nor name",
        [sentinel, "FR76", "Jane Doe"].filter((value) => bytes.includes(value)), []);
    } else {
      check(`${sample} still exposes all three sensitive text values`,
        sensitive.filter((value) => text.join(" ").includes(value)), sensitive);
      check(`${sample} retains the sentinel in author and subject`,
        [info.Author, info.Subject].map((value) => value?.includes(sentinel)), [true, true]);
      check(`${sample} retains the sentinel annotation`,
        annotations.map((note) => note.contentsObj?.str), [sentinel]);
      check(`${sample} retains its attachment`, attachments?.size, 1);
    }

    const canvas = await renderRedactionPage(doc, 1, 72, () => createCanvas(1, 1));
    const pixels = canvas.getContext("2d").getImageData(55, 183, 420, 92).data;
    check(`${sample} has the expected opaque black pixels across the mask interior`,
      pixels.every((value, i) => value === (i % 4 === 3 ? 255 : 0)), sample !== "original");
  } finally {
    await task.destroy();
  }
}
