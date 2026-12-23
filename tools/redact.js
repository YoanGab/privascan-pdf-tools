/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

import {
  afterPaintIdle, canvasBytes, checkPageCount, download, engineReady, lib, openDocument, readFile,
} from "../lib/core.js";
import {
  applyPixelMasks, buildRedactedPdf, clampDpi, prepareRedactionBytes, rasterizeRedactedPages, renderRedactionPage,
  verifyNoExtractableText,
} from "../lib/redact-core.js";
import { button, describeError, dropzone, el, statusLine } from "../lib/ui.js";

export const redact = {
  mount(root, { t }) {
    const s = t.redact;
    const status = statusLine();
    const masks = new Map();
    const overlay = el("canvas", { class: "r-mask", "aria-hidden": "true" });
    const ctx = overlay.getContext("2d");
    const stage = el("div", { class: "r-stage", role: "img", "aria-label": s.preview });
    const done = document.getElementById("redact-done");
    const showDone = (visible) => { if (done) done.hidden = !visible; };
    const indicator = el("span", { "aria-live": "polite", class: "r-count" });
    const count = el("span", { "aria-live": "polite", class: "r-count" });
    let task;
    let doc;
    let pageNumber = 1;
    let locked = false;
    let drag;
    let preview;
    let prefetched;

    const prev = button(s.prev, () => navigate(-1), "quiet");
    const next = button(s.next, () => navigate(1), "quiet");
    const undo = button(s.undo, () => changeMasks(() => pageMasks().pop()), "quiet");
    const clearPage = button(s.clearPage, () => changeMasks(() => masks.delete(pageNumber)), "quiet");
    const clearAll = button(s.clearAll, () => changeMasks(() => masks.clear()), "quiet");
    const act = button(s.act, () => run(exportPdf));
    const controls = el("div", { class: "r-controls", hidden: true },
      el("p", { class: "t-warn", text: s.hint }),
      el("div", { class: "t-actions" }, prev, indicator, next),
      el("div", { class: "t-actions" }, undo, clearPage, clearAll, count),
      el("div", { class: "t-actions" }, act),
    );
    const picker = dropzone({
      t, status, label: t.pickOne, hint: s.drop,
      onFiles: ([file]) => run(() => load(file)),
    });
    const input = picker.querySelector("input");

    function pageMasks() {
      return masks.get(pageNumber) ?? [];
    }

    function update() {
      const total = [...masks.values()].reduce((sum, boxes) => sum + boxes.length, 0);
      controls.hidden = !preview;
      stage.hidden = !preview;
      input.disabled = locked;
      prev.disabled = locked || pageNumber <= 1;
      next.disabled = locked || pageNumber >= (doc?.numPages ?? 0);
      undo.disabled = clearPage.disabled = locked || !pageMasks().length;
      clearAll.disabled = act.disabled = locked || total === 0;
      act.textContent = s.act;
      indicator.textContent = doc ? t.page + " " + pageNumber + " / " + doc.numPages : "";
      count.textContent = s.boxCount(total);
    }

    function paint(draft) {
      ctx.clearRect(0, 0, overlay.width, overlay.height);
      const boxes = draft ? [...pageMasks(), draft] : pageMasks();
      applyPixelMasks(ctx, overlay.width, overlay.height, boxes);
    }

    function changeMasks(change) {
      if (locked) return;
      showDone(false);
      change();
      paint();
      update();
      status.clear();
    }

    async function run(work) {
      if (locked) return;
      locked = true;
      drag = null;
      paint();
      update();
      status.set(t.working);
      try {
        await work();
      } catch (error) {
        console.error(error);
        status.set(describeError(error, t), "bad");
      } finally {
        locked = false;
        update();
      }
    }

    async function renderPreview(pdf, number, signal) {
      const page = await pdf.getPage(number);
      const { width, height } = page.getViewport({ scale: 1 });
      return renderRedactionPage(pdf, number, clampDpi(width, height, 110, 1500), undefined, signal);
    }

    function prefetchNext() {
      const number = pageNumber + 1;
      if (number > doc.numPages) return;
      const pdf = doc;
      const controller = new AbortController();
      const slot = { number, controller };
      prefetched = slot;
      slot.cancel = afterPaintIdle(() => {
        slot.pending = renderPreview(pdf, number, controller.signal).catch(() => null);
      });
    }

    async function discardPrefetch() {
      const slot = prefetched;
      if (!slot) return;
      prefetched = undefined;
      slot.cancel();
      slot.controller.abort();
      const raster = await slot.pending;
      if (raster) raster.width = raster.height = 1;
    }

    async function showPage(number) {
      let raster;
      if (prefetched?.number === number) {
        const slot = prefetched;
        prefetched = undefined;
        slot.cancel();
        raster = await slot.pending;
      } else {
        await discardPrefetch();
      }
      raster ??= await renderPreview(doc, number);
      if (preview) preview.width = preview.height = 1;
      preview = raster;
      pageNumber = number;
      overlay.width = raster.width;
      overlay.height = raster.height;
      stage.style.width = Math.round(raster.width * Math.min(1, 850 / raster.height)) + "px";
      stage.replaceChildren(raster, overlay);
      paint();
      prefetchNext();
    }

    function navigate(step) {
      return run(async () => {
        await showPage(pageNumber + step);
        status.clear();
      });
    }

    async function load(file) {
      showDone(false);
      const bytes = await readFile(file);
      await discardPrefetch();
      if (task) await task.destroy();
      task = doc = null;
      if (preview) preview.width = preview.height = 1;
      preview = null;
      stage.replaceChildren();
      masks.clear();
      update();
      await engineReady();
      task = await openDocument(await prepareRedactionBytes(bytes, lib()));
      try {
        doc = await task.promise;
        checkPageCount(doc.numPages);
        await showPage(1);
      } catch (error) {
        await task.destroy();
        task = doc = null;
        throw error;
      }
      status.set(file.name);
    }

    function point(event) {
      const { left, top, width, height } = overlay.getBoundingClientRect();
      const clip = (value) => Math.max(0, Math.min(1, value));
      return { x: clip((event.clientX - left) / width), y: clip((event.clientY - top) / height) };
    }

    function draftRect(event) {
      const end = point(event);
      return {
        x: Math.min(drag.x, end.x), y: Math.min(drag.y, end.y),
        w: Math.abs(drag.x - end.x), h: Math.abs(drag.y - end.y),
      };
    }

    overlay.addEventListener("pointerdown", (event) => {
      if (locked || drag || event.button !== 0) return;
      overlay.setPointerCapture(event.pointerId);
      drag = { ...point(event), id: event.pointerId };
    });
    overlay.addEventListener("pointermove", (event) => {
      if (drag?.id === event.pointerId) paint(draftRect(event));
    });
    function snapToPreviewGrid(rect) {
      if (!overlay.width || !overlay.height) return rect;
      const x0 = Math.floor(rect.x * overlay.width) / overlay.width;
      const y0 = Math.floor(rect.y * overlay.height) / overlay.height;
      const x1 = Math.ceil((rect.x + rect.w) * overlay.width) / overlay.width;
      const y1 = Math.ceil((rect.y + rect.h) * overlay.height) / overlay.height;
      return { x: x0, y: y0, w: Math.min(1, x1) - x0, h: Math.min(1, y1) - y0 };
    }

    overlay.addEventListener("pointerup", (event) => {
      if (drag?.id !== event.pointerId) return;
      const rect = draftRect(event);
      drag = null;
      changeMasks(() => {
        if (!rect.w || !rect.h) return;
        const boxes = pageMasks();
        boxes.push(snapToPreviewGrid(rect));
        masks.set(pageNumber, boxes);
      });
    });
    overlay.addEventListener("lostpointercapture", (event) => {
      if (drag?.id !== event.pointerId) return;
      drag = null;
      paint();
    });

    async function exportPdf() {
      await engineReady();
      await discardPrefetch();
      const pages = rasterizeRedactedPages(doc, masks, {
        encode: (canvas) => canvasBytes(canvas, "image/jpeg", 0.92),
        onPage: (number) => status.set(t.working + " " + number + "/" + doc.numPages),
      });
      const bytes = await buildRedactedPdf({ PDFLib: lib(), pages });
      const result = await verifyNoExtractableText(bytes, openDocument, { masks, PDFLib: lib() });
      if (!result.passed || result.pageCount !== doc.numPages) {
        status.set(s.verificationFailed, "bad");
        return;
      }
      // The original name often carries the very detail being removed.
      download(bytes, s.filename);
      status.set(s.verified, "good");
      showDone(true);
    }

    root.append(picker, controls, status.node, stage);
    if (done) stage.before(done);
    window.addEventListener("pagehide", discardPrefetch);
    update();
  },
};
