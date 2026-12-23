import { createCanvas } from "@napi-rs/canvas";
import { fileURLToPath } from "node:url";
import * as PDFLib from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { check, group, LIB } from "./harness.mjs";
import {
  applyPixelMasks, buildRedactedPdf, clampDpi, prepareRedactionBytes, rasterizeRedactedPages, renderRedactionPage,
  verifyNoExtractableText,
} from "../lib/redact-core.js";

const { PDFDocument, PDFName, PDFString, StandardFonts, degrees, rgb } = PDFLib;
// The shared harness installs window for pdf-lib. Schedule PDF.js frames in Node.
globalThis.window.requestAnimationFrame = (callback) => setImmediate(callback);
globalThis.window.cancelAnimationFrame = clearImmediate;
const pdfjsAsset = (directory) => fileURLToPath(new URL(`./${directory}/`, import.meta.resolve("pdfjs-dist/package.json")));
const engine = { standardFontDataUrl: pdfjsAsset("standard_fonts"), wasmUrl: pdfjsAsset("wasm"), iccUrl: pdfjsAsset("iccs") };
const open = (bytes, options = engine) => getDocument({ data: new Uint8Array(bytes), ...options });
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
    pageCount: 2, charCount: visible.length + hidden.length + rotated.length, attachmentCount: 1, annotationCount: 1, masksOpaque: true, passed: false,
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
  check("real PDF.js extraction finds zero characters", await verifyNoExtractableText(output, open, { masks, createCanvas: makeCanvas, PDFLib }), {
    pageCount: 2, charCount: 0, attachmentCount: 0, annotationCount: 0, masksOpaque: true, passed: true,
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

/** Exports `bytes` the way the tool does, with an optional step that corrupts the canvas first. */
async function redactBytes(bytes, masks, tamper = () => {}) {
  const task = open(bytes);
  try {
    const pages = rasterizeRedactedPages(await task.promise, masks, {
      createCanvas: makeCanvas,
      encode: (canvas) => {
        tamper(canvas);
        return canvas.toBuffer("image/jpeg", 92);
      },
    });
    return await buildRedactedPdf({ PDFLib, pages });
  } finally {
    await task.destroy();
  }
}

/** Runs `inspect` on a 72 DPI render of page 1, so one pixel is one point. */
async function inspectPage(bytes, inspect, options) {
  const task = open(bytes, options);
  try {
    const doc = await task.promise;
    const canvas = await renderRedactionPage(doc, 1, 72, makeCanvas);
    return await inspect(canvas, await doc.getPage(1));
  } finally {
    await task.destroy();
  }
}

const hasInk = (pixels) => pixels.some((value, i) => i % 4 !== 3 && value < 128);
const whole = { x: 0, y: 0, w: 1, h: 1 };

group("scans in formats that PDF.js decodes with WebAssembly");
for (const [name, dictionary, base64] of [
  ["CCITT Group 4", { BitsPerComponent: 1, Filter: "CCITTFaxDecode", DecodeParms: { K: -1, Columns: 64, Rows: 64, BlackIs1: true } },
    "JqB4b//8ijf///////////////////////////////j//wAQAQ=="],
  ["JPEG 2000", { BitsPerComponent: 8, Filter: "JPXDecode" },
    "AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAQAAAAEAAAQcHAAAAAAAPY29scgEAAAAAABEAAAJBanAyY/9P/1EAKQAAAAAAQAAAAEAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAAAAAQcBAf9SAAwAAAABAAUEBAAB/1wAE0BASEhQSEhQSEhQSEhQSEhQ/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAABwAAB/5PfgCgP3gsyKd+YNPwBY/AHD1jBNl3vDls9IokNHuMJgv9/x9ojPwEoPqDQC5KUS8k6HgvTZ05jKo7V2e8Zsz/VUHq+h6ms1AOVa5NM/38Dhh1LopvwwBoPn3FHz8CCfgPw+0WACQEZN6C5bLXyjOQQnR/O+fIlfo/TTt8KSysffF2b/28dPOdw8NWUjJ0+c187SMDm+S/EYq6hE55McxbzMojHEncb2T/TTyDrkdbvW1WEhyB2lGX158/Ayn4FMPtFwBnQMaBhp9rR/29EREiOxvfjTbWEMRmrtLIEvj8LHw/g2Tb+u/HN+evlFBGWGS1Eyk0/IN34f9c5Nn7eBqy1jjr3B0++TC2Bj0ZO9Ze170kOzMpDXJJpBtJHmX8V+PE32LOJUivGykG4rB9ZjIlRDBITR8/A+n4FcPtDAI9OALq9XwI08az7bUgAJEBgJUU40kB/RGWGLWzyT2O2DYbDYa2dybd5vm+b5wCo1IK26+b5v7X0grbr5vm/LkM41Ko7jFBLN9LGVME2RZOkitUhF/T9hwOVCOhUKpqjxgK3dVd2eXuquyTW12LbS6zIPgxdJ//Z"],
]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([64, 64]);
  const image = doc.context.stream(Buffer.from(base64, "base64"), {
    Type: "XObject", Subtype: "Image", Width: 64, Height: 64, ColorSpace: "DeviceGray", ...dictionary,
  });
  page.node.setXObject(PDFName.of("Scan"), doc.context.register(image));
  page.pushOperators(PDFLib.pushGraphicsState(), PDFLib.concatTransformationMatrix(64, 0, 0, 64, 0, 0),
    PDFLib.drawObject("Scan"), PDFLib.popGraphicsState());
  const bytes = await doc.save();
  const shades = (canvas) => [[24, 32], [56, 32]].map(([x, y]) => canvas.getContext("2d").getImageData(x, y, 1, 1).data[0] < 128);
  check(name + " paints the black block on white paper", await inspectPage(bytes, shades), [true, false]);
}

group("filled forms are painted, then redacted like any other pixels");
for (const withAppearance of [true, false]) {
  const label = withAppearance ? "with /AP: " : "without /AP: ";
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const form = doc.getForm();
  const field = form.createTextField("name");
  field.setText("FORM_SECRET_9942");
  field.addToPage(page, { x: 50, y: 100, width: 200, height: 30, borderWidth: 0 });
  const choice = form.createDropdown("city");
  choice.setOptions(["CHOICE_SECRET_9942"]);
  choice.select("CHOICE_SECRET_9942");
  choice.addToPage(page, { x: 50, y: 40, width: 200, height: 30, borderWidth: 0 });
  form.updateFieldAppearances();
  if (!withAppearance) {
    for (const { acroField } of [field, choice]) for (const widget of acroField.getWidgets()) widget.dict.delete(PDFName.of("AP"));
  }
  const bytes = await doc.save({ updateFieldAppearances: false });
  const boxes = [60, 120].map((top) => ({ x: 40 / 300, y: top / 200, w: 220 / 300, h: 50 / 200 }));
  const masks = new Map([[1, boxes]]);
  const ink = (canvas) => boxes.map((box) => hasInk(pixelsIn(canvas, box)));
  check(label + "both values are visible in the preview", await inspectPage(bytes, ink), [true, true]);
  check(label + "both values stay visible without a box", await inspectPage(await redactBytes(bytes, new Map()), ink), [true, true]);
  const output = await redactBytes(bytes, masks);
  check(label + "only black remains under the boxes", await inspectPage(output, (canvas) =>
    boxes.every((box) => pixelsIn(canvas, box, 2).every((value, i) => i % 4 === 3 || value <= 16))), true);
  check(label + "the masked copy passes verification",
    (await verifyNoExtractableText(output, open, { masks, createCanvas: makeCanvas })).passed, true);
}

group("selected buttons saved without an appearance");
for (const [label, dropUnselectedState] of [["", false], ["(unselected option without /AS) ", true]]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const form = doc.getForm();
  const radio = form.createRadioGroup("plan");
  radio.addOptionToPage("secret", page, { x: 40, y: 140, width: 20, height: 20 });
  radio.addOptionToPage("public", page, { x: 140, y: 140, width: 20, height: 20 });
  radio.select("secret");
  const box = form.createCheckBox("agree");
  box.addToPage(page, { x: 40, y: 40, width: 20, height: 20 });
  box.check();
  for (const { acroField } of [radio, box]) for (const { dict } of acroField.getWidgets()) dict.delete(PDFName.of("AP"));
  if (dropUnselectedState) radio.acroField.getWidgets()[1].dict.delete(PDFName.of("AS"));
  form.acroForm.dict.set(PDFName.of("NeedAppearances"), PDFLib.PDFBool.True);
  const raw = await doc.save({ updateFieldAppearances: false });
  const areas = [[40, 40], [140, 40], [40, 140]].map(([x, y]) => ({ x: x / 300, y: y / 200, w: 20 / 300, h: 20 / 200 }));
  const ink = (canvas) => areas.map((area) => hasInk(pixelsIn(canvas, area)));
  const refused = await inspectPage(raw, ink).then(() => null, (error) => error.message);
  check(label + "an unprepared selection is refused", refused, "Unsupported filled form button without appearance");

  const bytes = await prepareRedactionBytes(raw, PDFLib);
  check(label + "the preview shows the selected radio and checkbox only", await inspectPage(bytes, ink), [true, false, true]);
  check(label + "the copy shows the same", await inspectPage(await redactBytes(bytes, new Map()), ink), [true, false, true]);
  const masks = new Map([[1, areas]]);
  const output = await redactBytes(bytes, masks);
  check(label + "boxes leave only black", await inspectPage(output, (canvas) =>
    areas.every((area) => pixelsIn(canvas, area, 2).every((value, i) => i % 4 === 3 || value <= 16))), true);
  check(label + "the masked copy passes verification",
    (await verifyNoExtractableText(output, open, { masks, createCanvas: makeCanvas, PDFLib })).passed, true);
  check(label + "a prepared file is left alone the second time", await prepareRedactionBytes(bytes, PDFLib) === bytes, true);
}
{
  const garbage = new Uint8Array([1, 2, 3]);
  check("a file pdf-lib cannot read comes back untouched", await prepareRedactionBytes(garbage, PDFLib) === garbage, true);
}

group("a box that is not fully black fails verification");
{
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]);
  const bytes = await doc.save();
  const verdict = async (box, tamper) => {
    const masks = new Map([[1, [box]]]);
    const output = await redactBytes(bytes, masks, tamper);
    return (await verifyNoExtractableText(output, open, { masks, createCanvas: makeCanvas })).masksOpaque;
  };
  // A blank canvas with every box repainted at the given opacity.
  const repaint = (box, opacity) => (canvas) => {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = `rgba(0, 0, 0, ${opacity})`;
    ctx.fillRect(box.x * canvas.width - 1, box.y * canvas.height - 1, box.w * canvas.width + 2, box.h * canvas.height + 2);
  };
  for (const [name, w, h] of [["large", 150, 50], ["150 x 4 pt", 150, 4], ["1 pt high", 150, 1], ["0.5 pt square", 0.5, 0.5]]) {
    const box = { x: 40.3 / 300, y: 60.3 / 200, w: w / 300, h: h / 200 };
    check(name + ": the real export passes", await verdict(box), true);
    check(name + ": missing black fails", await verdict(box, repaint(box, 0)), false);
    check(name + ": 90% black fails", await verdict(box, repaint(box, 0.9)), false);
  }
  const outside = { x: 2, y: 2, w: 0.1, h: 0.1 };
  const missingPage = new Map([[1, [{ x: 0.2, y: 0.2, w: 0.5, h: 0.5 }]], [2, [{ x: 0.2, y: 0.2, w: 0.5 / 300, h: 0.5 / 200 }]]]);
  const { masksOpaque, passed } = await verifyNoExtractableText(await redactBytes(bytes, missingPage), open,
    { masks: missingPage, createCanvas: makeCanvas, PDFLib });
  check("a box on a page that does not exist fails closed", [masksOpaque, passed], [false, false]);
  check("a box with no pixel to check fails closed", await verdict(outside), false);
  const box = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  check("a hole in a box fails", await verdict(box, (canvas) => {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(canvas.width / 2, canvas.height * 0.4, 20, 20);
  }), false);
}

group("notes and popups never reach the copy, whatever they draw");
for (const Open of [false, true]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const Font = { F: await doc.embedFont(StandardFonts.Helvetica) };
  const painted = (width) => doc.context.register(doc.context.stream(`BT /F 12 Tf 2 5 Td (${annotation}) Tj ET 0 0 8 4 re f`, {
    Type: "XObject", Subtype: "Form", BBox: [0, 0, width, 20], Resources: { Font: { F: Font.F.ref } },
  }));
  const annotate = (entries) => {
    const ref = doc.context.register(doc.context.obj({ Type: "Annot", Contents: PDFString.of(annotation), ...entries }));
    page.node.addAnnot(ref);
    return ref;
  };
  const note = annotate({ Subtype: "Text", Rect: [20, 100, 140, 120], Open, AP: { N: painted(120) } });
  annotate({ Subtype: "Popup", Rect: [160, 100, 280, 120], Open, Parent: note, AP: { N: painted(120) } });
  annotate({ Subtype: "Stamp", Rect: [20, 20, 140, 40], AP: { N: painted(120) } });
  const bytes = await doc.save();
  const areas = [[20, 80], [160, 80], [20, 160]].map(([x, y]) => ({ x: x / 300, y: y / 200, w: 120 / 300, h: 20 / 200 }));
  const ink = (canvas) => areas.map((area) => hasInk(pixelsIn(canvas, area)));
  const label = (Open ? "open" : "closed") + " note, popup and stamp: only the stamp is painted ";
  check(label + "in the preview", await inspectPage(bytes, ink), [false, false, true]);
  const output = await redactBytes(bytes, new Map());
  check(label + "in the copy", await inspectPage(output, ink), [false, false, true]);
  check("the note text is absent from the bytes", Buffer.from(output).includes(annotation), false);
}

group("verification rejects a file attached to a page");
{
  const doc = await PDFDocument.load(await redactBytes(await sentinel(), new Map()));
  const file = doc.context.register(doc.context.stream(attachment, { Type: "EmbeddedFile" }));
  doc.getPage(1).node.addAnnot(doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "FileAttachment", Rect: [10, 10, 30, 30],
    FS: { Type: "Filespec", F: PDFString.of("secret.txt"), EF: { F: file } },
  })));
  const { charCount, annotationCount, passed } = await verifyNoExtractableText(await doc.save(), open);
  check("the attachment annotation fails verification", [charCount, annotationCount, passed], [0, 1, false]);
}
{
  const clean = await redactBytes(await sentinel(), new Map());
  const verdict = async (tamper) => {
    const doc = await PDFDocument.load(clean, { updateMetadata: false });
    await tamper(doc);
    return verifyNoExtractableText(await doc.save({ updateFieldAppearances: false }), open, { PDFLib });
  };
  check("the untouched copy passes both parsers", (await verdict(() => {})).passed, true);
  const hidden = await verdict((doc) => {
    const file = doc.context.register(doc.context.stream(attachment, { Type: "EmbeddedFile" }));
    doc.getPage(0).node.addAnnot(doc.context.register(doc.context.obj({
      Type: "Annot", Subtype: "FileAttachment", Rect: [10, 10, 30, 30], RT: "Group", IRT: PDFLib.PDFRef.of(9999),
      FS: { Type: "Filespec", F: PDFString.of("secret.txt"), EF: { F: file } },
    })));
  });
  check("a file attachment replying to a missing note fails", [hidden.annotationCount >= 1, hidden.passed], [true, false]);
  const embedded = await verdict((doc) => doc.attach(new TextEncoder().encode(attachment), "secret.txt"));
  check("an embedded file fails", [embedded.attachmentCount >= 1, embedded.passed], [true, false]);
  check("a leftover form fails", (await verdict((doc) => { doc.getForm(); })).passed, false);
  const malformed = Buffer.from(Buffer.from(clean).toString("latin1").replace(/endobj/, "endobj\n99 0 obj\n<< /Broken ( >>\nendobj"), "latin1");
  check("a file the second parser rejects fails", (await verifyNoExtractableText(malformed, open, { PDFLib })).passed, false);
}

group("boxes stay aligned on rotated pages with an offset crop box");
for (const angle of [90, 180, 270]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([500, 600]);
  page.setCropBox(70, 90, 300, 400);
  page.setRotation(degrees(angle));
  page.drawText(rotated, { x: 100, y: 200, size: 14 });
  const bytes = await doc.save();
  const mask = await inspectPage(bytes, (canvas, source) => normalizedBox(source.getViewport({ scale: 1 }), [95, 193, 330, 217]));
  check(angle + "° has ink under the box", await inspectPage(bytes, (canvas) => hasInk(pixelsIn(canvas, mask))), true);
  const masks = new Map([[1, [mask]]]);
  const output = await redactBytes(bytes, masks);
  check(angle + "° export passes verification", (await verifyNoExtractableText(output, open, { masks, createCanvas: makeCanvas })).passed, true);
  check(angle + "° leaves no ink outside the box", await inspectPage(output, (canvas) => {
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(mask.x * canvas.width - 2, mask.y * canvas.height - 2, mask.w * canvas.width + 4, mask.h * canvas.height + 4);
    return [canvas.width, canvas.height, hasInk(pixelsIn(canvas, whole))];
  }), angle === 180 ? [300, 400, false] : [400, 300, false]);
}

group("protected PDFs get their own owner password");
{
  const { randomOwnerPassword } = await import(LIB + "/../tools/protect.js");
  const passwords = [randomOwnerPassword(), randomOwnerPassword()];
  check("32 ASCII characters that qpdf cannot read as an option",
    passwords.every((password) => /^[A-Za-z0-9._]{32}$/.test(password)), true);
  check("a new one each time", passwords[0] === passwords[1], false);
}
