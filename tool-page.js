/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Mounts the one tool a page is about.
 *
 * Each tool has its own URL, so a page loads its own module and nothing else:
 * before this, opening any tool pulled all five tool files, the editor's 36 kB
 * included, plus the PDF engine, whether or not a document was ever chosen.
 *
 * The tool appears as soon as its own module arrives — a few kilobytes — rather
 * than waiting for half a megabyte of engine that nothing can need until a file
 * has been chosen. pdf-lib is fetched alongside and awaited inside the actions
 * that use it. Tools that need PDF.js start it after the interface paints.
 */
import { CATALOGUE } from "./lib/catalogue.js";
import { afterPaintIdle, prewarmPdfjs } from "./lib/core.js";
import { strings } from "./lib/i18n.js";
import { el } from "./lib/ui.js";
import { checkFiles, watchQuota } from "./lib/handoff.js";

const root = document.getElementById("tool-mount");
const tool = CATALOGUE.find((entry) => entry.id === root?.dataset.tool);
const lang = document.body.dataset.lang === "fr" ? "fr" : "en";
const t = strings(lang);
const PDFJS_TOOLS = new Set(["editor", "organise", "compress", "pdf-to-images", "extract-text", "redact"]);

/** pdf-lib attaches itself to `window`, which is how every tool reaches it. */
function loadEngine() {
  if (window.PDFLib) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vendor/pdf-lib.min.js", import.meta.url).href;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("the PDF engine could not be loaded"));
    document.head.append(script);
  });
}

if (root && tool) {
  // The free web quota: counted on export, checked when files arrive. It never
  // stops the tool; it offers the app. Redaction has its own limits and app link.
  if (tool.id !== "redact") {
    watchQuota(lang);
    root.addEventListener("change", (e) => {
      if (e.target.matches?.("input.t-file") && e.target.files?.length) checkFiles(e.target.files, lang);
    }, true);
    root.addEventListener("drop", (e) => {
      if (e.dataTransfer?.files?.length) checkFiles(e.dataTransfer.files, lang);
    }, true);
  }

  // Started now, awaited later: `engineReady` in core.js is what the tools' own
  // actions wait on, so nothing here has to block the interface.
  window.__engine = loadEngine();
  window.__engine.catch(() => {});

  import(`./tools/${tool.module}`)
    .then((module) => {
      module[tool.exported].mount(root, { t, lang });
      if (PDFJS_TOOLS.has(tool.id)) afterPaintIdle(prewarmPdfjs);
    })
    .catch(() => {
      // A tool that cannot load says so where the tool would have been, rather
      // than leaving a heading with nothing under it.
      root.append(el("p", { class: "t-status bad", text: t.failed }));
    });
}
