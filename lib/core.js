/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Shared plumbing for the PDF tools: engine setup, file in, file out, and the
 * page-thumbnail grid every page-level tool reuses.
 *
 * Everything here runs in the browser. No fetch, no XHR, no FormData — the only
 * network requests the page ever makes are for its own static assets. There used
 * to be a live counter proving that on every page; it was removed for taking the
 * whole first screen to say it. The claim is unchanged and still checkable, now
 * from the network tab or by turning the Wi-Fi off, which is what /technology/
 * walks through.
 */

const ENGINE = {
  cMapUrl: "/tools/vendor/cmaps/",
  cMapPacked: true,
  standardFontDataUrl: "/tools/vendor/standard_fonts/",
  wasmUrl: "/tools/vendor/wasm/",
  iccUrl: "/tools/vendor/iccs/",
};

let pdfjsReady = null;
let warmWorker;
let warmWorkerTimer;
const pdfjs = () => {
  if (!pdfjsReady) {
    const version = document.body?.dataset.pdfjsVersion;
    const suffix = version ? "?v=" + encodeURIComponent(version) : "";
    pdfjsReady = import("/tools/vendor/pdf.min.mjs" + suffix).then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = "/tools/vendor/pdf.worker.min.mjs" + suffix;
      return mod;
    }).catch((error) => {
      pdfjsReady = null;
      throw error;
    });
  }
  return pdfjsReady;
};

/** Schedules optional work after paint, including on browsers without idle callbacks. */
export function afterPaintIdle(work) {
  let cancelIdle;
  const frame = requestAnimationFrame(() => {
    if (typeof requestIdleCallback === "function") {
      const idle = requestIdleCallback(work);
      cancelIdle = () => cancelIdleCallback(idle);
    } else {
      const timer = setTimeout(work, 0);
      cancelIdle = () => clearTimeout(timer);
    }
  });
  return () => {
    cancelAnimationFrame(frame);
    cancelIdle?.();
  };
}

/** Starts one worker in idle time. The first document to claim it owns it. */
export function prewarmPdfjs() {
  if (pdfjsReady) return;
  warmWorker = pdfjs().then(async (mod) => {
    const worker = mod.PDFWorker.create();
    try {
      await worker.promise;
      return worker;
    } catch (error) {
      worker.destroy();
      throw error;
    }
  }).catch(() => undefined);
  warmWorkerTimer = setTimeout(() => {
    const pending = warmWorker;
    warmWorker = undefined;
    pending?.then((worker) => worker?.destroy());
  }, 60_000);
}

/**
 * pdf-lib ships as UMD and attaches itself to `window`; the page fetches it in
 * the background while the tool is already on screen. Anything that touches it
 * waits here first — which is nothing a reader can reach before the file picker
 * has been used, and by then it has long arrived.
 */
export const lib = () => window.PDFLib;
export const engineReady = () => window.__engine ?? Promise.resolve();

/**
 * A failure the reader can act on.
 *
 * Every tool used to end at the same sentence — "damaged or password-protected" —
 * whatever went wrong, which leaves someone holding a perfectly good 300 MB file
 * with no idea that size was the problem. The code says which of those it was;
 * ui.js turns it into a sentence in the reader's language.
 */
export class ToolError extends Error {
  constructor(code, detail) {
    super(code);
    this.name = "ToolError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Refused rather than attempted.
 *
 * These tools hold the whole document in memory, and a phone browser killed
 * mid-render says nothing at all — the tab simply dies. A stated limit is a worse
 * experience than no limit only if the work would have succeeded, and past this
 * point it reliably does not.
 */
export const LIMITS = { bytes: 100 * 1024 ** 2, pages: 2000 };

export function checkFileSize(file) {
  if (file.size > LIMITS.bytes) throw new ToolError("tooBig", formatSize(file.size));
}

/** Opens `bytes` with pdf.js. Callers own the returned task and must destroy it. */
export async function openDocument(bytes) {
  const mod = await pdfjs();
  const pending = warmWorker;
  warmWorker = undefined;
  clearTimeout(warmWorkerTimer);
  const data = new Uint8Array(bytes.slice(0));
  const worker = await pending;
  if (!worker) return mod.getDocument({ data, ...ENGINE });
  try {
    const task = mod.getDocument({ data, worker, ...ENGINE });
    // PDF.js only destroys workers that it created itself.
    return {
      promise: task.promise,
      async destroy() {
        try {
          await task.destroy();
        } finally {
          worker.destroy();
        }
      },
    };
  } catch (error) {
    worker.destroy();
    throw error;
  }
}

/**
 * The same page ceiling as `loadDocument`, for the tools that walk a document
 * through pdf.js instead.
 *
 * Rendering every page is the slowest thing here, and those tools never went
 * through pdf-lib — so the limit that protects the rest of the suite did not
 * apply to exactly the operations most likely to hit it.
 */
export function checkPageCount(count) {
  if (count > LIMITS.pages) throw new ToolError("tooManyPages");
  return count;
}

/**
 * Loads `bytes` with pdf-lib.
 *
 * Encryption is ignored on the way in — many files carry an empty owner password
 * and open fine — but a document that actually needs a password is refused here
 * rather than half-read: its streams would decode to noise, and every tool
 * downstream would report something misleading about the content.
 */
export async function loadDocument(bytes) {
  await engineReady();
  let doc;
  try {
    doc = await lib().PDFDocument.load(bytes.slice(0), { ignoreEncryption: true });
  } catch (err) {
    throw new ToolError(/encrypt|password/i.test(String(err?.message)) ? "needsPassword" : "damaged", err);
  }
  if (doc.isEncrypted) throw new ToolError("needsPassword");
  if (doc.getPageCount() > LIMITS.pages) throw new ToolError("tooManyPages");
  return doc;
}

// ------------------------------------------------------------------- file I/O

/**
 * Reads a picked file, refusing what the tools cannot honestly process.
 *
 * The type check reads the file's own bytes rather than its name or MIME type:
 * a `.pdf` that is really a Word document is the common case, and letting the
 * parser discover that produces "damaged", which sends the reader looking for a
 * problem with a file that is fine.
 */
export async function readFile(file, { expect = "pdf" } = {}) {
  checkFileSize(file);
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer, 0, Math.min(1024, buffer.byteLength));
  if (expect === "pdf") {
    // %PDF- need not sit at offset 0; the spec tolerates leading junk.
    if (!String.fromCharCode(...head).includes("%PDF-")) throw new ToolError("notPdf");
  }
  if (expect === "image") {
    if (!embeddedImageType(head)) throw new ToolError("notImage");
  }
  return buffer;
}

export function embeddedImageType(head) {
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return "png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
}

/**
 * Triggers a browser download; the file goes to the reader's own disk. Each
 * one is announced as `privascan:export` so the page can count it against the
 * free daily web quota (lib/handoff.js) without the tools knowing about it.
 */
export function download(data, filename, type = "application/pdf") {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  // Announced after the click, so a quota dialog never pre-empts the file.
  globalThis.dispatchEvent?.(new CustomEvent("privascan:export", { detail: { filename, type } }));
}

/**
 * Object URLs kept alive for the page (image previews, placed pictures) pin their
 * whole blob in memory until revoked, and a tool that is left and re-entered would
 * otherwise leak one per picked file. Tools register theirs here; the shell drops
 * them when the panel changes.
 */
const liveUrls = new Set();

export function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  liveUrls.add(url);
  return url;
}

export function releaseObjectUrls() {
  for (const url of liveUrls) URL.revokeObjectURL(url);
  liveUrls.clear();
}

export const baseName = (name) => name.replace(/\.[^.]+$/, "");
/**
 * The page's language, for numbers and units.
 *
 * Read from the document rather than passed to every call site: a page is in one
 * language, and threading it through fifteen status messages bought nothing. It
 * used to say "73 ko" in English, which is neither a unit nor a word there.
 */
const uiLang = () =>
  (typeof document !== "undefined" && document.body?.dataset.lang === "fr" ? "fr" : "en");

const UNITS = { en: ["B", "kB", "MB"], fr: ["o", "ko", "Mo"] };
const LOCALE = { en: "en-GB", fr: "fr-FR" };

const number = (value, digits = 0) =>
  new Intl.NumberFormat(LOCALE[uiLang()], {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);

export const formatSize = (n) => {
  const [b, k, m] = UNITS[uiLang()];
  if (n < 1024) return `${number(n)} ${b}`;
  if (n < 1024 ** 2) return `${number(n / 1024)} ${k}`;
  return `${number(n / 1024 ** 2, 1)} ${m}`;
};

/** "1 page" or "2 000 pages" — extracting a single page is common enough to notice. */
export const countPages = (n, t) => `${number(n)} ${n === 1 ? t.pageOne : t.pages}`;

// ---------------------------------------------------------------- thumbnails

/** Streams JPEG thumbnail URLs while reusing one raster for the entire grid. */
export async function renderThumbnails(bytes, { scale = 0.35, signal, onThumbnail } = {}) {
  signal?.throwIfAborted();
  const task = await openDocument(bytes);
  const out = [];
  const canvas = document.createElement("canvas");
  let abortLoading;
  try {
    const doc = await (signal ? Promise.race([
      task.promise,
      new Promise((resolve, reject) => {
        abortLoading = () => reject(signal.reason);
        if (signal.aborted) abortLoading();
        else signal.addEventListener("abort", abortLoading, { once: true });
      }),
    ]) : task.promise);
    signal?.removeEventListener("abort", abortLoading);
    checkPageCount(doc.numPages);
    for (let i = 1; i <= doc.numPages; i++) {
      await renderPageCanvas(doc, i, scale * 72, { createCanvas: () => canvas, signal });
      const blob = typeof canvas.toBlob === "function" ? await canvasBlob(canvas, "image/jpeg", 0.7) : null;
      signal?.throwIfAborted();
      const url = blob ? objectUrl(blob) : canvas.toDataURL("image/jpeg", 0.7);
      const thumb = { index: i - 1, url, width: canvas.width, height: canvas.height };
      out.push(thumb);
      onThumbnail?.(thumb, doc.numPages);
      signal?.throwIfAborted();
    }
    return out;
  } catch (error) {
    for (const { url } of out) {
      if (liveUrls.delete(url)) URL.revokeObjectURL(url);
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abortLoading);
    canvas.width = canvas.height = 1;
    await task.destroy();
  }
}

/** Renders one page to a canvas at a target pixel density (72 dpi = scale 1). */
export async function renderPageCanvas(doc, pageNumber, dpi, {
  createCanvas = () => document.createElement("canvas"),
  fitViewport = false,
  annotationMode,
  signal,
} = {}) {
  signal?.throwIfAborted();
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: dpi / 72 });
  const canvas = createCanvas();
  const round = fitViewport ? Math.round : Math.ceil;
  canvas.width = Math.max(1, round(viewport.width));
  canvas.height = Math.max(1, round(viewport.height));
  // Fill the raster exactly so normalized masks align at different DPI.
  const transform = fitViewport
    ? [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0]
    : undefined;
  let cancel;
  try {
    signal?.throwIfAborted();
    const render = page.render({ canvasContext: canvas.getContext("2d"), viewport, canvas, transform, annotationMode });
    cancel = () => render.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    await render.promise;
    return canvas;
  } catch (error) {
    canvas.width = canvas.height = 1;
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    page.cleanup();
  }
}

const canvasBlob = (canvas, type, quality) =>
  new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(blob);
    else reject(new Error("Could not encode the canvas"));
  }, type, quality));

export const canvasBytes = async (canvas, type, quality) => (await canvasBlob(canvas, type, quality)).arrayBuffer();

// -------------------------------------------------------------- page ranges

/**
 * Parses "1-3, 7, 12-" against a document of `total` pages into zero-based
 * indices. Invalid fragments are ignored rather than throwing, so typing a
 * half-finished range never blanks the selection mid-keystroke.
 */
export function parseRanges(spec, total) {
  const out = new Set();
  for (const part of spec.split(/[,\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)?(?:(-)(\d+)?)?$/);
    if (!m) continue;
    const [, a, dash, b] = m;
    if (!dash) {
      const n = Number(a);
      if (n >= 1 && n <= total) out.add(n - 1);
      continue;
    }
    const from = a ? Number(a) : 1;
    const to = b ? Number(b) : total;
    for (let n = Math.max(1, from); n <= Math.min(total, to); n++) out.add(n - 1);
  }
  return [...out].sort((x, y) => x - y);
}
