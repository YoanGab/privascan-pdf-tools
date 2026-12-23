/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

import { renderPageCanvas } from "./core.js";

/**
 * Notes are private comments, so neither they nor their popups are painted, even
 * with an appearance of their own. A filled field saved without one still gets its value.
 */
function annotationOverride({ subtype, fieldType, fieldValue, hasAppearance }) {
  if (subtype === "Text" || subtype === "Popup") return { noView: true };
  if (["Tx", "Ch"].includes(fieldType) && !hasAppearance && fieldValue?.length) return { value: fieldValue };
}

/** The visible state of a button widget, or undefined when the file does not settle it. */
function buttonState(widget, value, { PDFName, PDFDict, PDFArray }) {
  const stateOf = (dict) => dict.lookupMaybe(PDFName.of("AS"), PDFName);
  if (stateOf(widget)) return stateOf(widget);
  const kids = widget.lookupMaybe(PDFName.of("Parent"), PDFDict)?.lookupMaybe(PDFName.of("Kids"), PDFArray);
  if (!kids || kids.size() === 1) return value;
  const siblingHoldsValue = kids.asArray().some((_, i) => value && stateOf(kids.lookup(i, PDFDict)) === value);
  return siblingHoldsValue ? PDFName.of("Off") : undefined;
}

/** A dot for a radio button, a cross for a checkbox: both read the same on a rotated page. */
function buttonMark(isRadio, width, height) {
  const size = Math.min(width, height);
  const [x, y, r] = [width / 2, height / 2, size * 0.3];
  const k = r * 0.5523; // Bezier approximation of a quarter circle.
  return isRadio
    ? `0 g ${x + r} ${y} m ${x + r} ${y + k} ${x + k} ${y + r} ${x} ${y + r} c `
      + `${x - k} ${y + r} ${x - r} ${y + k} ${x - r} ${y} c ${x - r} ${y - k} ${x - k} ${y - r} ${x} ${y - r} c `
      + `${x + k} ${y - r} ${x + r} ${y - k} ${x + r} ${y} c f`
    : `0 G ${size * 0.12} w ${x - r} ${y - r} m ${x + r} ${y + r} l ${x - r} ${y + r} m ${x + r} ${y - r} l S`;
}

/** Gives one checkbox or radio widget saved without an appearance the one it needs. */
function addButtonAppearance(widget, context, PDFLib) {
  const { PDFName, PDFDict, PDFNumber, PDFArray } = PDFLib;
  const inherited = (key) => {
    for (let dict = widget, depth = 0; dict && depth < 32; depth++) {
      const value = dict.lookup(PDFName.of(key));
      if (value) return value;
      dict = dict.lookupMaybe(PDFName.of("Parent"), PDFDict);
    }
  };
  if (widget.lookup(PDFName.of("Subtype")) !== PDFName.of("Widget") || inherited("FT") !== PDFName.of("Btn")) return false;
  if (widget.lookupMaybe(PDFName.of("AP"), PDFDict)?.lookup(PDFName.of("N"))) return false;
  const flags = inherited("Ff");
  const has = (bit) => flags instanceof PDFNumber && (flags.asNumber() & (1 << (bit - 1))) !== 0;
  if (has(17)) return false; // Push buttons hold no value.
  const value = inherited("V");
  const state = buttonState(widget, value instanceof PDFName ? value : undefined, PDFLib);
  if (!state) return false;

  const [x0, y0, x1, y1] = widget.lookup(PDFName.of("Rect"), PDFArray)
    .asArray().map((number) => context.lookup(number, PDFNumber).asNumber());
  const [width, height] = [Math.abs(x1 - x0), Math.abs(y1 - y0)];
  const form = (content) => context.register(context.stream(content, { Type: "XObject", Subtype: "Form", BBox: [0, 0, width, height] }));
  const off = PDFName.of("Off");
  const normal = context.obj({});
  normal.set(off, form(""));
  // PDF.js reads the option from the key, so an unselected widget needs one that matches no value.
  normal.set(state === off ? PDFName.of("PrivascanUnselected") : state, form(buttonMark(has(16), width, height)));
  widget.set(PDFName.of("AP"), context.obj({ N: normal }));
  widget.set(PDFName.of("AS"), state);
  return true;
}

/**
 * PDF.js drops a selected radio button saved without an appearance, so this adds one.
 * A file that needs nothing, or that pdf-lib cannot rewrite, comes back untouched:
 * renderRedactionPage then refuses any selection it would lose.
 */
export async function prepareRedactionBytes(pdfBytes, PDFLib) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, ParseSpeeds } = PDFLib;
  try {
    const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false, parseSpeed: ParseSpeeds.Fast });
    let changed = false;
    for (const page of doc.getPages()) {
      const annotations = page.node.lookupMaybe(PDFName.of("Annots"), PDFArray);
      for (let i = 0; i < (annotations?.size() ?? 0); i++) {
        const widget = annotations.lookup(i);
        if (widget instanceof PDFDict && addButtonAppearance(widget, doc.context, PDFLib)) changed = true;
      }
    }
    return changed ? await doc.save({ updateFieldAppearances: false }) : pdfBytes;
  } catch {
    return pdfBytes;
  }
}

export async function renderRedactionPage(doc, pageNumber, dpi, createCanvas, signal) {
  const page = await doc.getPage(pageNumber);
  for (const annotation of await page.getAnnotations({ intent: "any" })) {
    const { fieldType, pushButton, fieldValue, buttonValue } = annotation;
    if (fieldType === "Btn" && !pushButton && fieldValue && fieldValue !== "Off" && buttonValue === null) {
      throw new Error("Unsupported filled form button without appearance");
    }
    const override = annotationOverride(annotation);
    if (override) doc.annotationStorage.setValue(annotation.id, override);
  }
  // AnnotationMode.ENABLE_STORAGE paints annotations with the overrides above.
  return renderPageCanvas(doc, pageNumber, dpi, { createCanvas, fitViewport: true, annotationMode: 3, signal });
}

export function clampDpi(widthPt, heightPt, targetDpi = 200, maxSidePx = 2600) {
  return Math.min(targetDpi, (maxSidePx / Math.max(widthPt, heightPt)) * 72);
}

/** The pixels a mask touches, rounded outwards, or null when it touches none. */
function pixelRect({ x, y, w, h }, widthPx, heightPx) {
  const clamp = (n) => Math.min(1, Math.max(0, n));
  const left = Math.floor(clamp(x) * widthPx);
  const top = Math.floor(clamp(y) * heightPx);
  const width = Math.ceil(clamp(x + w) * widthPx) - left;
  const height = Math.ceil(clamp(y + h) * heightPx) - top;
  return w > 0 && h > 0 && width > 0 && height > 0 ? { left, top, width, height } : null;
}

export function applyPixelMasks(ctx, widthPx, heightPx, normalizedRects) {
  ctx.save();
  try {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#000000";
    for (const mask of normalizedRects) {
      const rect = pixelRect(mask, widthPx, heightPx);
      if (rect) ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
    }
  } finally {
    ctx.restore();
  }
}

/** Accepts an array or async iterable of already masked raster pages. */
export async function buildRedactedPdf({ PDFLib, pages }) {
  const output = await PDFLib.PDFDocument.create({ updateMetadata: false });
  output.setTitle("");
  output.setAuthor("");
  output.setSubject("");
  output.setKeywords([]);
  output.setCreator("");
  output.setProducer("");
  for await (const { bytes, widthPt, heightPt } of pages) {
    const data = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    const isPng = data[0] === 0x89;
    const image = await (isPng ? output.embedPng(bytes) : output.embedJpg(bytes));
    // Embed now so pdf-lib can release the decoded PNG before the next page.
    await image.embed();
    const page = output.addPage([widthPt, heightPt]);
    page.drawImage(image, { x: 0, y: 0, width: widthPt, height: heightPt });
  }
  return output.save();
}

/** Render and discard one canvas at a time. The adapter supplies the encoder. */
export async function* rasterizeRedactedPages(doc, masks, { createCanvas, encode, onPage }) {
  for (let number = 1; number <= doc.numPages; number++) {
    onPage?.(number);
    const page = await doc.getPage(number);
    const { width: widthPt, height: heightPt } = page.getViewport({ scale: 1 });
    const canvas = await renderRedactionPage(doc, number, clampDpi(widthPt, heightPt), createCanvas);
    let bytes;
    try {
      applyPixelMasks(canvas.getContext("2d"), canvas.width, canvas.height, masks.get(number) ?? []);
      bytes = await encode(canvas);
    } finally {
      canvas.width = canvas.height = 1;
    }
    yield { bytes, widthPt, heightPt };
  }
}

const BLACK_LIMIT = 16; // Room for JPEG noise, below the 26 of a 90% opaque box on white.

/**
 * Reads the exported boxes back at the export resolution, so pixels line up one to one.
 * A browser that blocks canvas access can export something else than what it shows.
 */
async function boxesAreOpaque(doc, pageNumber, boxes, createCanvas) {
  const page = await doc.getPage(pageNumber);
  const { width, height } = page.getViewport({ scale: 1 });
  const canvas = await renderRedactionPage(doc, pageNumber, clampDpi(width, height), createCanvas);
  const ctx = canvas.getContext("2d");
  try {
    return boxes.every((box) => {
      const rect = pixelRect(box, canvas.width, canvas.height);
      if (!rect) return box.w === 0 || box.h === 0; // An empty box hides nothing. Any other must be checkable.
      const inset = Math.min(2, Math.floor(Math.min(rect.width, rect.height) / 4));
      const { data } = ctx.getImageData(
        rect.left + inset, rect.top + inset, rect.width - 2 * inset, rect.height - 2 * inset,
      );
      return data.every((value, i) => i % 4 === 3 ? value === 255 : value <= BLACK_LIMIT);
    });
  } finally {
    canvas.width = canvas.height = 1;
  }
}

/** Counts what PDF.js leaves out, such as an annotation it fails to parse. Throws on a malformed file. */
async function inspectStructure(pdfBytes, { PDFDocument, PDFName, PDFDict, PDFArray }) {
  const doc = await PDFDocument.load(pdfBytes, { throwOnInvalidObject: true, updateMetadata: false });
  let annotationCount = 0;
  for (const { node } of doc.getPages()) {
    annotationCount += node.lookupMaybe(PDFName.of("Annots"), PDFArray)?.size() ?? 0;
  }
  const names = doc.catalog.lookupMaybe(PDFName.of("Names"), PDFDict);
  return {
    annotationCount,
    attachmentCount: names?.has(PDFName.of("EmbeddedFiles")) ? 1 : 0,
    sound: !doc.catalog.has(PDFName.of("AcroForm")),
  };
}

/**
 * The adapter returns a PDF.js loading task and owns how the bytes are opened.
 * With PDFLib, a second parser checks the raw structure and adds its own counts.
 */
export async function verifyNoExtractableText(pdfBytes, openDocFn, { masks, createCanvas, PDFLib } = {}) {
  let structure = { annotationCount: 0, attachmentCount: 0, sound: true };
  if (PDFLib) {
    try {
      structure = await inspectStructure(pdfBytes, PDFLib);
    } catch {
      structure.sound = false;
    }
  }
  const task = await openDocFn(pdfBytes);
  try {
    const doc = await task.promise;
    const attachments = await doc.getAttachments() ?? {};
    const attachmentCount = structure.attachmentCount
      + (attachments instanceof Map ? attachments.size : Object.keys(attachments).length);
    let charCount = 0;
    let annotationCount = structure.annotationCount;
    // Boxes on a page that does not exist hide nothing.
    let masksOpaque = [...masks ?? []].every(([page, boxes]) =>
      !boxes?.length || (Number.isInteger(page) && page >= 1 && page <= doc.numPages));
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      for (const item of items) charCount += item.str?.length ?? 0;
      annotationCount += (await page.getAnnotations({ intent: "any" })).length;
      page.cleanup();
      const boxes = masks?.get(i) ?? [];
      if (masksOpaque && boxes.length) masksOpaque = await boxesAreOpaque(doc, i, boxes, createCanvas);
    }
    return {
      pageCount: doc.numPages, charCount, attachmentCount, annotationCount, masksOpaque,
      passed: structure.sound && charCount === 0 && attachmentCount === 0 && annotationCount === 0 && masksOpaque,
    };
  } finally {
    await task.destroy();
  }
}
