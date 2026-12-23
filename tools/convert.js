/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/** Conversion tools: compress, images→PDF, PDF→images, extract text. */

import {
  baseName, canvasBytes, checkFileSize, checkPageCount, countPages, download, embeddedImageType,
  formatSize, objectUrl, openDocument, readFile, renderPageCanvas, ToolError,
} from "../lib/core.js";
import { appLink, button, busy, describeError, dropzone, el, field, select, slider, statusLine } from "../lib/ui.js";
import { zip } from "../lib/zip.js";

// ------------------------------------------------------------------ compress

export const compress = {
  mount(root, { t }) {
    const s = t.compress;
    const status = statusLine();
    let source = null;
    let quality = 0.6;
    let dpi = 110;

    const act = button(s.act, () =>
      busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const input = source;
        const resolution = dpi;
        const jpegQuality = quality;
        const out = await window.PDFLib.PDFDocument.create();
        const task = await openDocument(input.bytes);
        try {
          const doc = await task.promise;
          checkPageCount(doc.numPages);
          for (let i = 1; i <= doc.numPages; i++) {
            status.set(`${t.working} ${i}/${doc.numPages}`);
            const canvas = await renderPageCanvas(doc, i, resolution);
            const width = (canvas.width * 72) / resolution;
            const height = (canvas.height * 72) / resolution;
            let jpeg;
            try {
              jpeg = await canvasBytes(canvas, "image/jpeg", jpegQuality);
            } finally {
              canvas.width = canvas.height = 1;
            }
            const image = await out.embedJpg(jpeg);
            await image.embed();
            out.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
          }
        } finally {
          await task.destroy();
        }
        const bytes = await out.save();
        download(bytes, `${baseName(input.name)}-${t.suffix.compressed}.pdf`);
        const ratio = Math.round((1 - bytes.length / input.size) * 100);
        status.set(
          `${formatSize(input.size)} → ${formatSize(bytes.length)}` + (ratio > 0 ? ` (−${ratio} %)` : ""),
          ratio > 0 ? "good" : "",
        );
      }),
    );

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          source = { name: file.name, bytes: await readFile(file), size: file.size };
          status.set(`${file.name} — ${formatSize(file.size)}`);
          act.disabled = false;
        },
      }),
      el("p", { class: "t-warn", text: s.warn }),
      field(s.dpi, slider({ min: 72, max: 200, step: 1, value: dpi, format: (v) => `${v} dpi`, onInput: (v) => (dpi = v) })),
      field(s.quality, slider({ min: 30, max: 95, step: 5, value: quality * 100, format: (v) => `${v} %`, onInput: (v) => (quality = v / 100) })),
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    act.disabled = true;
  },
};

// --------------------------------------------------------------- images→PDF

async function encodeBitmap(bitmap) {
  const canvas = document.createElement("canvas");
  try {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    return await canvasBytes(canvas, "image/jpeg", 0.92);
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 1;
  }
}

async function prepareImage(file) {
  checkFileSize(file);
  const kind = embeddedImageType(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
  if (kind) return { kind, file, bytes: await file.arrayBuffer() };
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (error) {
    throw new ToolError("notImage", error);
  }
  return { kind: "jpeg", bytes: await encodeBitmap(bitmap) };
}

async function embedPreparedImage(out, { kind, file, bytes }) {
  if (kind === "jpeg") return out.embedJpg(bytes);
  try {
    return await out.embedPng(bytes);
  } catch {
    // The browser can decode PNG variants such as APNG that pdf-lib cannot embed.
    return out.embedJpg(await encodeBitmap(await createImageBitmap(file)));
  }
}

export const toPdf = {
  mount(root, { t }) {
    const s = t.toPdf;
    const imageErrors = { ...t, errNotImage: s.invalidImage };
    const status = statusLine();
    const strip = el("div", { class: "t-strip" });
    const images = [];
    let size = "fit";
    let margin = 0;
    let exporting = false;

    const SIZES = { a4: [595.28, 841.89], letter: [612, 792] };

    const act = button(s.act, async () => {
      const batch = [...images];
      const pageSize = SIZES[size];
      const inset = margin;
      exporting = true;
      await busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const out = await window.PDFLib.PDFDocument.create();
        for (const image of batch) {
          const embed = await embedPreparedImage(out, image);
          if (!pageSize) {
            const page = out.addPage([embed.width + inset * 2, embed.height + inset * 2]);
            page.drawImage(embed, { x: inset, y: inset, width: embed.width, height: embed.height });
          } else {
            const [w, h] = pageSize;
            const page = out.addPage([w, h]);
            const box = { w: w - inset * 2, h: h - inset * 2 };
            const scale = Math.min(box.w / embed.width, box.h / embed.height);
            const dw = embed.width * scale;
            const dh = embed.height * scale;
            page.drawImage(embed, { x: (w - dw) / 2, y: (h - dh) / 2, width: dw, height: dh });
          }
        }
        const bytes = await out.save();
        download(bytes, "images.pdf");
        status.set(`${t.downloadReady} ${countPages(batch.length, t)}, ${formatSize(bytes.length)}`, "good");
      });
      exporting = false;
    });

    root.append(
      dropzone({
        status,
        t,
        label: t.pick,
        hint: t.drop,
        multiple: true,
        accept: "image/jpeg,image/png,image/webp,image/gif,image/bmp,.bmp",
        onFiles: async (files) => {
          let invalid;
          for (const file of files) {
            try {
              const image = await prepareImage(file);
              images.push(image);
              strip.append(el("img", { src: objectUrl(file), alt: file.name, class: "t-thumb" }));
            } catch (error) {
              invalid = `${file.name} · ${describeError(error, imageErrors)}`;
            }
          }
          act.disabled = exporting || images.length === 0;
          if (invalid) status.set(invalid, "bad");
          else status.set(`${images.length} ${images.length > 1 ? t.files : t.file}`);
        },
      }),
      strip,
      field(s.size, select([{ value: "fit", label: s.fit }, { value: "a4", label: s.a4 }, { value: "letter", label: s.letter }], size, (v) => (size = v))),
      field(s.margin, slider({ min: 0, max: 72, step: 4, value: 0, format: (v) => `${v} pt`, onInput: (v) => (margin = v) })),
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    act.disabled = true;
  },
};

// --------------------------------------------------------------- PDF→images

export const toImages = {
  mount(root, { t }) {
    const s = t.toImages;
    const status = statusLine();
    let source = null;
    let format = "image/jpeg";
    let dpi = 150;

    const act = button(s.act, () =>
      busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const input = source;
        const mime = format;
        const resolution = dpi;
        const name = baseName(input.name);
        const ext = mime === "image/png" ? "png" : "jpg";
        const entries = [];
        const task = await openDocument(input.bytes);
        try {
          const doc = await task.promise;
          checkPageCount(doc.numPages);
          for (let i = 1; i <= doc.numPages; i++) {
            status.set(`${t.working} ${i}/${doc.numPages}`);
            const canvas = await renderPageCanvas(doc, i, resolution);
            try {
              entries.push({
                name: `${name}-${String(i).padStart(3, "0")}.${ext}`,
                data: await canvasBytes(canvas, mime, 0.9),
              });
            } finally {
              canvas.width = canvas.height = 1;
            }
          }
        } finally {
          await task.destroy();
        }
        if (entries.length === 1) {
          download(entries[0].data, entries[0].name, mime);
        } else {
          download(zip(entries), `${name}-${t.suffix.images}.zip`, "application/zip");
        }
        status.set(`${t.downloadReady} ${entries.length} ${entries.length > 1 ? t.files : t.file}`, "good");
      }),
    );

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          source = { name: file.name, bytes: await readFile(file) };
          status.set(file.name);
          act.disabled = false;
        },
      }),
      field(s.format, select([{ value: "image/jpeg", label: "JPEG" }, { value: "image/png", label: "PNG" }], format, (v) => (format = v))),
      field(s.dpi, slider({ min: 72, max: 300, step: 1, value: dpi, format: (v) => `${v} dpi`, onInput: (v) => (dpi = v) })),
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    act.disabled = true;
  },
};

// ------------------------------------------------------------- extract text

export const text = {
  mount(root, { t }) {
    const s = t.text;
    const status = statusLine();
    const preview = el("pre", { class: "t-preview" });
    let source = null;

    const act = button(s.act, () =>
      busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const task = await openDocument(source.bytes);
        const doc = await task.promise;
        checkPageCount(doc.numPages);
        const chunks = [];
        try {
          for (let i = 1; i <= doc.numPages; i++) {
            const page = await doc.getPage(i);
            const content = await page.getTextContent();
            let line = "";
            const lines = [];
            for (const item of content.items) {
              line += item.str;
              if (item.hasEOL) {
                lines.push(line);
                line = "";
              }
            }
            if (line) lines.push(line);
            chunks.push(`--- ${t.page} ${i} ---\n${lines.join("\n")}`);
            page.cleanup();
          }
        } finally {
          await task.destroy();
        }
        const full = chunks.join("\n\n");
        if (!full.replace(/---.*---/g, "").trim()) {
          status.set(s.empty + " ", "bad", appLink());
          return;
        }
        preview.textContent = full.slice(0, 4000);
        download(new TextEncoder().encode(full), `${baseName(source.name)}.txt`, "text/plain");
        status.set(t.downloadReady, "good");
      }),
    );

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          source = { name: file.name, bytes: await readFile(file) };
          preview.textContent = "";
          status.set(file.name);
          act.disabled = false;
        },
      }),
      el("div", { class: "t-actions" }, act),
      status.node,
      preview,
    );
    act.disabled = true;
  },
};
