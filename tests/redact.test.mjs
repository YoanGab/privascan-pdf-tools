import { createCanvas } from "@napi-rs/canvas";
import { fileURLToPath } from "node:url";
import * as PDFLib from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { check, group } from "./harness.mjs";
import {
  applyPixelMasks, buildRedactedPdf, clampDpi, rasterizeRedactedPages, renderRedactionPage,
  verifyNoExtractableText,
} from "../lib/redact-core.js";

const { PDFDocument, PDFName, PDFString, StandardFonts, degrees, rgb } = PDFLib;
// The shared harness installs window for pdf-lib. Schedule PDF.js frames in Node.
globalThis.window.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.window.cancelAnimationFrame = clearImmediate;
const standardFontDataUrl = fileURLToPath(new URL("./standard_fonts/", import.meta.resolve("pdfjs-dist/package.json")));
const open = (bytes) => getDocument({ data: new Uint8Array(bytes), standardFontDataUrl });
const makeCanvas = () => createCanvas(1, 1);
const [visible, hidden, annotation, rotated, meta, attachment] = [
  "SECRET_SENTINEL_9942",
  "HIDDEN_OCR_9942",
  "ANNOT_SECRET_9942",
  "ROTATED_SECRET_9942",
  "META_SECRET_9942",
  "ATTACH_SECRET_9942",
];
const tokens = [visible, hidden, annotation, rotated, meta, attachment];

async function sentinel() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const first = doc.addPage([612, 792]);
  first.drawText(visible, { x: 50, y: 650, font, size: 20 });
  first.drawText(hidden, { x: 50, y: 620, font, size: 20, color: rgb(1, 1, 1) });
  const note = doc.context.obj({
    Type: "Annot", Subtype: "Text", Rect: [400, 400, 425, 425], Contents: PDFString.of(annotation),
  });
  first.node.addAnnot(doc.context.register(note));
  const second = doc.addPage([612, 792]);
  second.setRotation(degrees(90));
  second.drawText(rotated, { x: 50, y: 410, font, size: 20 });
  doc.setTitle(meta);
  doc.setAuthor(meta);
  doc.setSubject(meta);
  doc.setKeywords([meta]);
  await doc.attach(new TextEncoder().encode(attachment), "sentinel.txt", { mimeType: "text/plain" });
  return doc.save();
}

function normalizedBox(viewport, pdfRect) {
  const [left, bottom, right, top] = pdfRect;
  const [x0, y0] = viewport.convertToViewportPoint(left, bottom);
  const [x1, y1] = viewport.convertToViewportPoint(right, top);
  return {
    x: Math.min(x0, x1) / viewport.width,
    y: Math.min(y0, y1) / viewport.height,
    w: Math.abs(x1 - x0) / viewport.width,
    h: Math.abs(y1 - y0) / viewport.height,
  };
}

function pixelsIn(canvas, { x, y, w, h }, inset = 0) {
  const left = Math.ceil(x * canvas.width) + inset;
  const top = Math.ceil(y * canvas.height) + inset;
  return canvas.getContext("2d").getImageData(
    left, top, Math.floor((x + w) * canvas.width) - left - inset, Math.floor((y + h) * canvas.height) - top - inset,
  ).data;
}

group("destructive redaction strips a real PDF to masked raster pages");
{
  const original = await sentinel();
  const before = await verifyNoExtractableText(original, open);
  check("the input fails text verification", before, {
    pageCount: 2, charCount: visible.length + hidden.length + rotated.length, passed: false,
  });

  const sourceTask = open(original);
  const source = await sourceTask.promise;
  let output;
  const masks = new Map();
  try {
    const first = await source.getPage(1);
    check("the input annotation is present", (await first.getAnnotations())[0]?.contentsObj?.str, annotation);
    const files = await source.getAttachments();
    const attached = await source.getAttachmentContent(files.keys().next().value);
    check("the input attachment is present", new TextDecoder().decode(attached), attachment);
    check("the input metadata is present", (await source.getMetadata()).info.Title, meta);

    for (const [number, box] of [[1, [45, 645, 325, 680]], [2, [45, 405, 325, 440]]]) {
      const viewport = (await source.getPage(number)).getViewport({ scale: 1 });
      const mask = normalizedBox(viewport, box);
      masks.set(number, [mask]);
      const canvas = await renderRedactionPage(source, number, 72, makeCanvas);
      check("input page " + number + " has ink inside the selected area",
        pixelsIn(canvas, mask).some((value, i) => i % 4 !== 3 && value < 32), true);
    }
    const pages = rasterizeRedactedPages(source, masks, {
      createCanvas: makeCanvas,
      encode: (canvas) => canvas.toBuffer("image/png"),
    });
    output = await buildRedactedPdf({ PDFLib, pages });
  } finally {
    await sourceTask.destroy();
  }

  const raw = Buffer.from(output);
  check("no source sentinel appears in the raw bytes", tokens.filter((token) => raw.includes(token)), []);
  check("real PDF.js extraction finds zero characters", await verifyNoExtractableText(output, open), {
    pageCount: 2, charCount: 0, passed: true,
  });

  const result = await PDFDocument.load(output, { updateMetadata: false });
  check("preserves both page sizes and bakes rotation into landscape geometry",
    result.getPages().map((page) => [page.getWidth(), page.getHeight(), page.getRotation().angle]),
    [[612, 792, 0], [792, 612, 0]]);
  check("no annotations on either page",
    result.getPages().map((page) => page.node.Annots()?.size() ?? 0), [0, 0]);
  check("no names, embedded files, forms, or metadata stream in the catalog",
    ["Names", "EmbeddedFiles", "AcroForm", "Metadata"].filter((key) => result.catalog.has(PDFName.of(key))), []);
  const info = result.context.lookup(result.context.trailerInfo.Info);
  check("only the six cleared metadata keys exist", info.keys().map(String).sort(),
    ["/Author", "/Creator", "/Keywords", "/Producer", "/Subject", "/Title"]);
  check("all six metadata values are empty", info.values().map((value) => value.decodeText()), Array(6).fill(""));

  const outputTask = open(output);
  try {
    const doc = await outputTask.promise;
    check("PDF.js also sees no attachments", await doc.getAttachments(), null);
    for (const [number, mask] of masks) {
      const canvas = await renderRedactionPage(doc, number, 72, makeCanvas);
      const pixels = pixelsIn(canvas, mask[0], 2);
      check("downloaded page " + number + " has an opaque black mask over the original text",
        pixels.every((value, i) => value === (i % 4 === 3 ? 255 : 0)), true);
      check("downloaded page " + number + " still has white outside the mask",
        [...canvas.getContext("2d").getImageData(0, 0, 1, 1).data], [255, 255, 255, 255]);
    }
  } finally {
    await outputTask.destroy();
  }
}

group("mask edges and raster resolution");
{
  const canvas = createCanvas(8, 8);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 8, 8);
  ctx.translate(4, 4);
  ctx.globalAlpha = 0.3;
  applyPixelMasks(ctx, 8, 8, [
    { x: -0.5, y: -0.25, w: 0.74, h: 0.5 },
    { x: 0.8, y: 0.85, w: 5, h: 1 },
    { x: 2, y: 2, w: 5, h: 5 },
    { x: 0.5, y: 0.5, w: 0, h: 0.3 },
  ]);
  const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
  const black = [0, 0, 0, 255];
  const white = [255, 255, 255, 255];
  check("exact opaque black even with a transformed and translucent context",
    [pixel(0, 0), pixel(1, 1), pixel(7, 7)], [black, black, black]);
  check("only the rounded and clipped area changes", [pixel(2, 1), pixel(1, 2), pixel(4, 4)], [white, white, white]);
  check("normal pages render at 200 DPI", clampDpi(612, 792), 200);
  check("giant pages are capped on the longest side in either orientation",
    [clampDpi(80000, 12000), clampDpi(12000, 80000)].map((dpi) => Math.round(80000 * (dpi / 72))),
    [2600, 2600]);
}
