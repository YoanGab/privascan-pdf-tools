/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

import { renderPageCanvas } from "./core.js";

export function renderRedactionPage(doc, pageNumber, dpi, createCanvas, signal) {
  // PDF.js AnnotationMode.DISABLE keeps annotation and widget appearances out.
  return renderPageCanvas(doc, pageNumber, dpi, { createCanvas, fitViewport: true, annotationMode: 0, signal });
}

export function clampDpi(widthPt, heightPt, targetDpi = 200, maxSidePx = 2600) {
  return Math.min(targetDpi, (maxSidePx / Math.max(widthPt, heightPt)) * 72);
}

/** Rounds outwards so every pixel touched by a mask is replaced. */
export function applyPixelMasks(ctx, widthPx, heightPx, normalizedRects) {
  const clamp = (n) => Math.min(1, Math.max(0, n));
  ctx.save();
  try {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#000000";
    for (const { x, y, w, h } of normalizedRects) {
      const left = clamp(x);
      const top = clamp(y);
      const right = clamp(x + w);
      const bottom = clamp(y + h);
      if (!(right > left && bottom > top)) continue;
      const x0 = Math.floor(left * widthPx);
      const y0 = Math.floor(top * heightPx);
      ctx.fillRect(x0, y0, Math.ceil(right * widthPx) - x0, Math.ceil(bottom * heightPx) - y0);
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

/** The adapter returns a PDF.js loading task and owns how the bytes are opened. */
export async function verifyNoExtractableText(pdfBytes, openDocFn) {
  const task = await openDocFn(pdfBytes);
  try {
    const doc = await task.promise;
    let charCount = 0;
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const { items } = await page.getTextContent();
      for (const item of items) charCount += item.str?.length ?? 0;
      page.cleanup();
    }
    return { pageCount: doc.numPages, charCount, passed: charCount === 0 };
  } finally {
    await task.destroy();
  }
}
