import { createCanvas } from "@napi-rs/canvas";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as PDFLib from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { buildRedactedPdf, rasterizeRedactedPages } from "../lib/redact-core.js";

const { PDFDocument, PDFString, StandardFonts, rgb } = PDFLib;
const standardFontDataUrl = fileURLToPath(new URL("./standard_fonts/", import.meta.resolve("pdfjs-dist/package.json")));
// Match the PDF.js frame scheduler and canvas adapter in tests/redact.test.mjs.
globalThis.window ??= {};
globalThis.window.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.window.cancelAnimationFrame = clearImmediate;

const width = 612;
const height = 792;
const mask = { x: 48, y: 510, width: 436, height: 106 };
const sentinel = "SENTINEL-DEMO-4821";
const black = rgb(0, 0, 0);
const navy = rgb(0.10, 0.16, 0.25);

const doc = await PDFDocument.create({ updateMetadata: false });
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const page = doc.addPage([width, height]);
const label = (text, y, size = 14, face = font) =>
  page.drawText(text, { x: 60, y, size, font: face, color: navy });

label("PRIVASCAN REDACTION TEST SHEET", 727, 14, bold);
label("Sample invoice", 676, 36, bold);
label("Fictional data for redaction practice. Do not pay.", 648);
page.drawLine({ start: { x: 60, y: 630 }, end: { x: 552, y: 630 }, color: navy });
label("Customer: Jane Doe", 588);
label("IBAN FR76 3000 6000 0112 3456 7890 189", 561);
label(`Reference: ${sentinel}`, 534);
label("INVOICE DEMO-104", 463, 14, bold);
label("1 x Document preparation", 430);
label("Demo total: EUR 42.00", 403);
label("Public invoice details remain visible after redaction.", 100, 12);

doc.setTitle("Privascan redaction test sheet");
doc.setAuthor(`89P13 test fixture ${sentinel}`);
doc.setSubject(`Fictional invoice ${sentinel}`);
const note = doc.context.obj({
  Type: "Annot", Subtype: "Text", Rect: [516, 581, 538, 603], Contents: PDFString.of(sentinel),
});
page.node.addAnnot(doc.context.register(note));
await doc.attach(new TextEncoder().encode(sentinel), "demo-note.txt", { mimeType: "text/plain" });
const original = await doc.save();

const fake = await PDFDocument.load(original, { updateMetadata: false });
fake.getPage(0).drawRectangle({ ...mask, color: black, opacity: 1 });
const fakeBytes = await fake.save();

const task = getDocument({ data: new Uint8Array(original), standardFontDataUrl });
let redacted;
try {
  const source = await task.promise;
  const masks = new Map([[1, [{
    x: mask.x / width,
    y: (height - mask.y - mask.height) / height,
    w: mask.width / width,
    h: mask.height / height,
  }]]]);
  const pages = rasterizeRedactedPages(source, masks, {
    createCanvas: () => createCanvas(1, 1),
    // Same encoding as tools/redact.js; this canvas takes quality from 0 to 100.
    encode: (canvas) => canvas.toBuffer("image/jpeg", 92),
  });
  redacted = await buildRedactedPdf({ PDFLib, pages });
} finally {
  await task.destroy();
}

const output = new URL("../samples/", import.meta.url);
await mkdir(output, { recursive: true });
await Promise.all([
  writeFile(new URL("privascan-sample-original.pdf", output), original),
  writeFile(new URL("privascan-sample-fake-black-box.pdf", output), fakeBytes),
  writeFile(new URL("privascan-sample-truly-redacted.pdf", output), redacted),
]);
