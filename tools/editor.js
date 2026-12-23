/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * The full editor: add text, rewrite existing text, whiteout, highlight, draw,
 * sign, place images and shapes — then apply everything to the PDF.
 *
 * Two kinds of change live side by side:
 *
 *  - **Overlay objects** are held in a model (in PDF points) and only touch the
 *    document on export, so they stay movable and undoable until then.
 *  - **Existing-text edits** rewrite the page content stream immediately, because
 *    removing a text object is a change to the document itself, not a decoration
 *    on top of it. The bytes are replaced and the page re-rendered.
 */

import { baseName, download, formatSize, loadDocument, objectUrl, openDocument, readFile } from "../lib/core.js";
import { applyObjects, boundsOf, nextId, translate } from "../lib/objects.js";
import { CATALOGUE, toolPath } from "../lib/catalogue.js";
import { collectContent, writeStream } from "../lib/content.js";
import { encodeSimple, encodeWithFont, fontEncoding, graphicsStateUnsafe, simpleEncoding } from "../lib/fonts.js";
import { findTextRuns, hexOperand, literalOperand, replaceOperand } from "../lib/surgery.js";
import { appLink, button, clear, describeError, dropzone, el, inlineEditor, statusLine } from "../lib/ui.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, v);
  return node;
};

/** Decodes a run's raw bytes through the font's CMap. Codes are 1 or 2 bytes wide. */
function decodeRun(raw, encoding) {
  const width = encoding.bytes;
  let out = "";
  for (let i = 0; i + width <= raw.length; i += width) {
    let code = 0;
    for (let b = 0; b < width; b++) code = (code << 8) | raw[i + b];
    out += encoding.codeToChar.get(code) ?? "";
  }
  return out;
}

export const editor = {
  mount(root, { t, lang }) {
    const s = t.editor;
    const status = statusLine();

    // ---- state ----------------------------------------------------------
    let source = null;      // { name }
    let bytes = null;       // current document bytes
    let pageIndex = 0;
    let pageCount = 0;
    let viewport = null;
    let objects = [];       // overlay objects, in PDF points
    let history = [];       // snapshots for undo
    let tool = "select";
    let selectedId = null;
    let style = { color: "#d0342c", size: 14, strokeWidth: 2, fill: "#ffe14d" };
    let textRuns = [];      // editable existing-text runs on the current page
    let textTruncated = false;  // set when text exists deeper than collectContent reads
    let signature = null;   // the drawn signature, normalised and reusable

    // ---- layout ---------------------------------------------------------
    const toolbar = el("div", { class: "e-toolbar" });
    const stage = el("div", { class: "e-stage" });
    const layer = svg("svg", { class: "e-layer" });
    const menu = el("div", { class: "e-menu", hidden: true });
    const pager = el("div", { class: "e-pager" });
    const canvasHolder = el("div", { class: "e-canvas" });
    const bar = el("div", { class: "e-bar" });

    stage.append(canvasHolder, layer, menu);

    // ---- history --------------------------------------------------------
    const snapshot = () => {
      history.push(JSON.stringify(objects.map((o) => ({ ...o, bytes: undefined }))));
      if (history.length > 60) history.shift();
    };
    const undo = () => {
      const last = history.pop();
      if (!last) return;
      const images = new Map(objects.filter((o) => o.type === "image").map((o) => [o.id, o.bytes]));
      objects = JSON.parse(last).map((o) => (o.type === "image" ? { ...o, bytes: images.get(o.id) } : o));
      selectedId = null;
      paint();
    };

    // ---- coordinate helpers --------------------------------------------
    const toPdf = (vx, vy) => viewport.convertToPdfPoint(vx, vy);
    const toView = (px, py) => viewport.convertToViewportPoint(px, py);
    /** A PDF-space box → a viewport-space box, correct under page rotation. */
    const viewBox = (b) => {
      const [ax, ay] = toView(b.x, b.y + b.h);
      const [bx, by] = toView(b.x + b.w, b.y);
      return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
    };
    const scale = () => viewport.scale;

    // ---- rendering ------------------------------------------------------

    /**
     * The render scale that makes the page fit the width available to it.
     *
     * Pointer positions are read as CSS pixels off the layer's bounding box and
     * used directly as viewport units, so the page must never be scaled by CSS —
     * it has to be *rendered* at the size it is shown. A fixed 1.35 put an A4 page
     * at ~800 px, which on a phone meant a document sticking out of the screen with
     * no way to reach its right-hand half.
     */
    function fitScale(pageWidth) {
      const available = (stage.parentElement?.clientWidth ?? 0) - 2;
      if (available <= 0) return 1.35;
      return Math.min(1.35, Math.max(0.2, available / pageWidth));
    }

    async function showPage() {
      const task = await openDocument(bytes);
      const doc = await task.promise;
      pageCount = doc.numPages;
      const page = await doc.getPage(pageIndex + 1);
      viewport = page.getViewport({ scale: fitScale(page.getViewport({ scale: 1 }).width) });

      const canvas = el("canvas", { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
      clear(canvasHolder).append(canvas);
      stage.style.width = `${Math.ceil(viewport.width)}px`;
      stage.style.height = `${Math.ceil(viewport.height)}px`;
      layer.setAttribute("viewBox", `0 0 ${Math.ceil(viewport.width)} ${Math.ceil(viewport.height)}`);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport, canvas }).promise;
      await task.destroy();

      const pdf = await loadDocument(bytes);
      const pdfPage = pdf.getPage(pageIndex);
      const units = collectContent(pdf, pdfPage);
      textTruncated = Boolean(units.truncated);
      const raw = units.flatMap((unit, unitIndex) =>
        findTextRuns(unit.bytes, unit.ctm).map((r) => ({
          ...r,
          unitIndex,
          // An /ExtGState may carry /Font or a zero alpha; either makes what this
          // rewriter believes about the run untrue. See fonts.js.
          writable: r.solo && !unit.shared && !r.clipping && !graphicsStateUnsafe(pdf, r, unit),
        })));

      // Subsetted fonts get a second chance: their /ToUnicode inverts into a
      // character→code map, so anything already used in the document can be
      // written back. Resolved once per font.
      const encodings = new Map();
      const encodingFor = (name, unitIndex = 0) => {
        if (!name) return null;
        const key = `${unitIndex}:${name}`;
        if (!encodings.has(key)) encodings.set(key, fontEncoding(pdf, units[unitIndex].resources, name));
        return encodings.get(key);
      };

      textRuns = raw.map((run, index) => {
        // A declared /ToUnicode wins; otherwise the encoding must be proven from the
        // font dictionary. See edit.js for why the page-text heuristic was dropped.
        const encoding = run.writable && !run.invisible ? encodingFor(run.font, run.unitIndex) : null;
        // Named rather than merely approved: see fonts.js — a MacRoman font written
        // out as Latin-1 renders a different letter and says nothing.
        const simple = run.writable && !run.invisible && !encoding
          ? simpleEncoding(pdf, units[run.unitIndex].resources, run.font)
          : null;
        const direct = Boolean(simple);
        const restricted = run.writable && !direct && !run.invisible && encoding?.charToCode.size > 0;
        return {
          ...run, index, direct, restricted, encoding, simple,
          safe: direct || restricted,
          decoded: restricted ? decodeRun(run.bytes, encoding) : run.text,
        };
      });

      paintPager();
      paint();
    }

    function paintPager() {
      clear(pager).append(
        el("button", { class: "e-page-btn", type: "button", title: s.prevPage, "aria-label": s.prevPage, disabled: pageIndex === 0 || undefined, onclick: () => { pageIndex--; showPage(); } }, "‹"),
        el("span", { text: `${t.page} ${pageIndex + 1} / ${pageCount}` }),
        el("button", { class: "e-page-btn", type: "button", title: s.nextPage, "aria-label": s.nextPage, disabled: pageIndex >= pageCount - 1 || undefined, onclick: () => { pageIndex++; showPage(); } }, "›"),
      );
    }

    /** Redraws the overlay from the model. */
    function paint() {
      clear(layer);

      // An <svg> root only receives pointer events over painted areas, so a click
      // on blank page space would fall through and no tool could ever start a
      // drag. This transparent backdrop is what makes the empty canvas clickable.
      layer.append(svg("rect", { class: "e-backdrop", x: 0, y: 0, width: "100%", height: "100%" }));

      // Existing text: only shown as targets while the text tool is active.
      if (tool === "text-existing") {
        for (const run of textRuns) {
          if (!run.text.trim()) continue;
          const height = Math.max(6, run.size * scale() * Math.hypot(run.matrix[0], run.matrix[1]));
          const [vx, vy] = toView(run.x, run.y);
          layer.append(
            // Focusable and labelled: an SVG rect is invisible to both the Tab key
            // and a screen reader, which made every editable line mouse-only.
            svg("rect", {
              class: `e-run${run.direct ? "" : run.restricted ? " limited" : " blocked"}`,
              x: vx, y: vy - height, height: height * 1.25,
              width: Math.max(16, run.text.length * height * 0.5),
              "data-run": run.index,
              tabindex: "0",
              role: "button",
              "aria-label": run.decoded || run.text,
              "aria-disabled": run.safe ? undefined : "true",
            }),
          );
        }
      }

      for (const o of objects.filter((x) => x.page === pageIndex)) {
        const node = renderObject(o);
        if (!node) continue;
        node.setAttribute("data-id", o.id);
        node.setAttribute("tabindex", "0");
        node.setAttribute("role", "button");
        node.setAttribute("aria-label", `${s[o.type] ?? o.type}${o.text ? `: ${o.text}` : ""}`);
        node.classList.add("e-obj");
        layer.append(node);
      }

      if (selectedId) {
        const o = objects.find((x) => x.id === selectedId);
        if (o && o.page === pageIndex) {
          const b = viewBox(boundsOf(o));
          layer.append(svg("rect", { class: "e-sel", x: b.x - 3, y: b.y - 3, width: b.w + 6, height: b.h + 6 }));
          layer.append(svg("rect", { class: "e-handle", x: b.x + b.w - 4, y: b.y + b.h - 4, width: 10, height: 10, "data-handle": "se" }));
          showMenu(o, b);
        } else hideMenu();
      } else hideMenu();
    }

    function renderObject(o) {
      switch (o.type) {
        case "text": {
          const [vx, vy] = toView(o.x, o.y);
          const node = svg("text", {
            x: vx, y: vy, fill: o.color,
            "font-size": o.size * scale(),
            "font-family": "Helvetica, Arial, sans-serif",
            "font-weight": o.bold ? "700" : "400",
          });
          node.textContent = o.text;
          return node;
        }
        case "whiteout":
        case "highlight":
        case "rect": {
          const b = viewBox(o);
          return svg("rect", {
            x: b.x, y: b.y, width: b.w, height: b.h,
            fill: o.type === "rect" ? (o.fill || "none") : o.fill,
            "fill-opacity": o.type === "highlight" ? (o.opacity ?? 0.4) : 1,
            stroke: o.type === "rect" ? o.stroke : "none",
            "stroke-width": o.strokeWidth * scale(),
          });
        }
        case "ellipse": {
          const b = viewBox(o);
          return svg("ellipse", {
            cx: b.x + b.w / 2, cy: b.y + b.h / 2, rx: b.w / 2, ry: b.h / 2,
            fill: o.fill || "none", stroke: o.stroke, "stroke-width": o.strokeWidth * scale(),
          });
        }
        case "line": {
          const [x1, y1] = toView(o.x1, o.y1);
          const [x2, y2] = toView(o.x2, o.y2);
          return svg("line", { x1, y1, x2, y2, stroke: o.stroke, "stroke-width": o.strokeWidth * scale(), "stroke-linecap": "round" });
        }
        case "ink": {
          const d = o.points.map(([x, y], i) => {
            const [vx, vy] = toView(x, y);
            return `${i ? "L" : "M"}${vx.toFixed(1)} ${vy.toFixed(1)}`;
          }).join(" ");
          return svg("path", { d, fill: "none", stroke: o.stroke, "stroke-width": o.strokeWidth * scale(), "stroke-linecap": "round", "stroke-linejoin": "round" });
        }
        case "image": {
          const b = viewBox(o);
          return svg("image", { x: b.x, y: b.y, width: b.w, height: b.h, href: o.url, preserveAspectRatio: "none" });
        }
        default:
          return null;
      }
    }

    // ---- contextual menu, mirroring the pattern the tool is judged against
    function showMenu(o, b) {
      clear(menu);
      menu.hidden = false;
      menu.style.left = `${Math.max(0, b.x)}px`;
      menu.style.top = `${Math.max(0, b.y - 40)}px`;
      // Placed, then pulled back inside — horizontally and vertically. On a
      // narrow screen the menu is wider than the space beside the object it
      // belongs to, so its last button fell off the edge; wrapped onto several
      // rows it also grew tall enough to run off the bottom. Measured after the
      // buttons are in, because until then it has no size.
      // Measured from the left edge, not from where it will end up: a menu laid
      // out near the right corner shrinks to the few pixels left there and comes
      // back as a single column 462 px tall. Given the whole width first, it
      // wraps to its natural shape, and only then is it moved into place.
      menu.style.left = "0px";
      requestAnimationFrame(() => {
        const room = stage.clientWidth - menu.offsetWidth;
        menu.style.left = `${Math.max(0, Math.min(b.x, room))}px`;
        const above = b.y - menu.offsetHeight - 8;
        const below = b.y + (b.h ?? 0) + 8;
        // Above the object if it fits, below if it does not, and never past the
        // end of the page either way.
        const top = above >= 0 ? above : below;
        menu.style.top = `${Math.max(0, Math.min(top, stage.clientHeight - menu.offsetHeight))}px`;
      });

      // Named, not just coloured: "#e11d48" tells a screen reader nothing, and
      // tells most sighted people very little either.
      const swatch = (value, key) =>
        el("button", {
          class: "e-swatch", type: "button", title: s.colours[value] ?? value,
          "aria-label": s.colours[value] ?? value, style: { background: value },
          onclick: () => { snapshot(); o[key] = value; paint(); },
        });

      if (o.type === "text") {
        menu.append(
          el("button", { class: `e-mbtn${o.bold ? " on" : ""}`, type: "button", title: s.bold, onclick: () => { snapshot(); o.bold = !o.bold; paint(); } }, "B"),
          el("button", { class: "e-mbtn", type: "button", title: s.smaller, onclick: () => { snapshot(); o.size = Math.max(6, o.size - 2); paint(); } }, "A−"),
          el("button", { class: "e-mbtn", type: "button", title: s.bigger, onclick: () => { snapshot(); o.size += 2; paint(); } }, "A+"),
        );
      }
      if (o.type === "rect" || o.type === "ellipse" || o.type === "line" || o.type === "ink") {
        menu.append(
          el("button", { class: "e-mbtn", type: "button", title: s.thinner, onclick: () => { snapshot(); o.strokeWidth = Math.max(0.5, o.strokeWidth - 1); paint(); } }, "−"),
          el("button", { class: "e-mbtn", type: "button", title: s.thicker, onclick: () => { snapshot(); o.strokeWidth += 1; paint(); } }, "+"),
        );
      }
      const colourKey = o.type === "text" ? "color" : o.type === "highlight" || o.type === "whiteout" ? "fill" : "stroke";
      for (const c of ["#d0342c", "#1f57e6", "#14663a", "#111111", "#ffe14d", "#ffffff"]) menu.append(swatch(c, colourKey));

      menu.append(
        el("button", { class: "e-mbtn", type: "button", title: s.duplicate, onclick: () => {
          snapshot();
          const copy = { ...o, id: nextId() };
          translate(copy, 12, -12);
          objects.push(copy);
          selectedId = copy.id;
          paint();
        } }, "⧉"),
        el("button", { class: "e-mbtn danger", type: "button", title: s.delete, onclick: () => {
          snapshot();
          objects = objects.filter((x) => x.id !== o.id);
          selectedId = null;
          paint();
        } }, "🗑"),
      );
    }
    const hideMenu = () => { menu.hidden = true; };

    // ---- pointer interaction -------------------------------------------
    let drag = null;

    const localPoint = (e) => {
      const r = layer.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };

    /** Opening a line for rewriting, or saying why it cannot be. Shared by click and Enter. */
    const activateRun = (index) => {
      const run = textRuns[Number(index)];
      if (run?.safe) openRunEditor(run);
      else status.set(run?.invisible ? s.ocrLayer : !run?.writable ? s.unsafeRun : s.blockedRun, "bad");
    };

    /**
     * The keyboard half of the same interactions.
     *
     * Everything on the page was driven by pointer events alone, so a reader
     * working without a mouse could open the editor and then do nothing in it.
     */
    layer.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const runIndex = e.target.getAttribute?.("data-run");
      const id = e.target.closest?.("[data-id]")?.getAttribute("data-id");
      if (runIndex !== null && runIndex !== undefined) {
        e.preventDefault();
        activateRun(runIndex);
      } else if (id) {
        e.preventDefault();
        selectedId = id;
        paint();
      }
    });

    layer.addEventListener("pointerdown", (e) => {
      // All interaction on the page is handled here, and the default action would
      // otherwise steal focus from any input this handler opens.
      e.preventDefault();
      const [vx, vy] = localPoint(e);
      const [px, py] = toPdf(vx, vy);
      const hit = e.target.closest?.("[data-id]");
      const handle = e.target.getAttribute?.("data-handle");
      const runIndex = e.target.getAttribute?.("data-run");

      if (tool === "text-existing" && runIndex !== null && runIndex !== undefined) {
        activateRun(runIndex);
        return;
      }

      if (tool === "select" || hit || handle) {
        if (handle && selectedId) {
          drag = { mode: "resize", start: [px, py], object: objects.find((o) => o.id === selectedId) };
          snapshot();
        } else if (hit) {
          selectedId = hit.getAttribute("data-id");
          drag = { mode: "move", start: [px, py], object: objects.find((o) => o.id === selectedId) };
          snapshot();
          paint();
        } else {
          selectedId = null;
          paint();
        }
        layer.setPointerCapture(e.pointerId);
        return;
      }

      // Creation tools
      snapshot();
      if (tool === "text") {
        openTextEditor(vx, vy, px, py);
        return;
      }
      // A saved signature is stamped, not redrawn: drawing your name legibly with
      // a mouse once is hard enough, and doing it again on every page is what
      // makes a "sign" tool that is merely a pen preset useless.
      if (tool === "sign" && signature) {
        objects.push(stampSignature(px, py));
        selectedId = objects[objects.length - 1].id;
        setTool("select");
        status.set(s.signaturePlaced);
        return;
      }
      if (tool === "ink" || tool === "sign") {
        const o = {
          id: nextId(), page: pageIndex, type: "ink", points: [[px, py]],
          stroke: tool === "sign" ? "#111111" : style.color,
          strokeWidth: tool === "sign" ? 1.6 : style.strokeWidth,
          signature: tool === "sign" || undefined,
        };
        objects.push(o);
        drag = { mode: "ink", object: o };
        layer.setPointerCapture(e.pointerId);
        paint();
        return;
      }
      if (["whiteout", "highlight", "rect", "ellipse", "line", "replace"].includes(tool)) {
        const o = tool === "line"
          ? { id: nextId(), page: pageIndex, type: "line", x1: px, y1: py, x2: px, y2: py, stroke: style.color, strokeWidth: style.strokeWidth }
          : {
              id: nextId(), page: pageIndex, type: tool === "replace" ? "whiteout" : tool, x: px, y: py, w: 1, h: 1,
              fill: tool === "whiteout" || tool === "replace" ? "#ffffff" : tool === "highlight" ? style.fill : null,
              stroke: style.color, strokeWidth: style.strokeWidth, opacity: tool === "highlight" ? 0.4 : 1,
            };
        objects.push(o);
        drag = { mode: "create", origin: [px, py], object: o };
        layer.setPointerCapture(e.pointerId);
      }
    });

    layer.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const [vx, vy] = localPoint(e);
      const [px, py] = toPdf(vx, vy);
      const o = drag.object;

      if (drag.mode === "move") {
        translate(o, px - drag.start[0], py - drag.start[1]);
        drag.start = [px, py];
      } else if (drag.mode === "resize") {
        if (o.type === "text") o.size = Math.max(6, o.size + (py - drag.start[1]) * -1);
        else if (o.w !== undefined) {
          o.w = Math.max(2, px - o.x);
          o.h = Math.max(2, o.y + o.h - py);
          o.y = py;
        }
        drag.start = [px, py];
      } else if (drag.mode === "ink") {
        o.points.push([px, py]);
      } else if (drag.mode === "create") {
        if (o.type === "line") {
          o.x2 = px; o.y2 = py;
        } else {
          o.x = Math.min(drag.origin[0], px);
          o.y = Math.min(drag.origin[1], py);
          o.w = Math.max(1, Math.abs(px - drag.origin[0]));
          o.h = Math.max(1, Math.abs(py - drag.origin[1]));
        }
      }
      paint();
    });

    const endDrag = () => {
      if (drag?.mode === "create" && tool === "replace") {
        const o = drag.object;
        objects = objects.filter((x) => x.id !== o.id);   // drop the preview box
        const box = viewBox(o);
        drag = null;
        if (box.w > 4 && box.h > 4) coverAndRetype(box);
        else paint();
        return;
      }
      if (drag?.mode === "ink" && drag.object.signature && drag.object.points.length > 4) {
        rememberSignature(drag.object);
      }
      if (drag?.mode === "create" || drag?.mode === "ink") {
        selectedId = drag.object.id;
        setTool("select");
      }
      drag = null;
      paint();
    };
    layer.addEventListener("pointerup", endDrag);
    layer.addEventListener("pointercancel", endDrag);

    // ---- cover and retype ------------------------------------------------

    /**
     * Samples the page background just outside a box.
     *
     * Covering a scanned word with pure white leaves a visible patch on anything
     * that is not pure white — an off-white scan, a tinted form, a table cell. The
     * median of a ring of pixels around the area is a good enough estimate of what
     * the paper actually looks like there, and the median rather than the mean so
     * a few dark pixels of neighbouring glyphs do not drag the colour down.
     */
    function sampleBackground(box) {
      const canvas = canvasHolder.querySelector("canvas");
      if (!canvas) return "#ffffff";
      // The rendering pass already created this context, so no attribute passed here
      // would take effect: a second getContext returns the first one. Asking for
      // `willReadFrequently` at render time would move every page render off the GPU
      // to speed up the few dozen pixels read here, which is the wrong trade — hence
      // the console hint Chrome prints on the first whiteout, which is left alone.
      const ctx = canvas.getContext("2d");
      const pad = 3;
      const samples = [];
      const push = (x, y) => {
        if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return;
        const [r, g, b] = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
        samples.push([r, g, b]);
      };
      for (let i = 0; i <= 10; i++) {
        const x = box.x + (box.w * i) / 10;
        push(x, box.y - pad);
        push(x, box.y + box.h + pad);
      }
      for (let i = 0; i <= 6; i++) {
        const y = box.y + (box.h * i) / 6;
        push(box.x - pad, y);
        push(box.x + box.w + pad, y);
      }
      if (!samples.length) return "#ffffff";
      const channel = (k) => {
        const sorted = samples.map((s) => s[k]).sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
      };
      const hex = (n) => n.toString(16).padStart(2, "0");
      return `#${hex(channel(0))}${hex(channel(1))}${hex(channel(2))}`;
    }

    /**
     * Covers an area with the sampled background and opens a field to retype it.
     * This is the only way to change what a scan *displays*: its words are pixels,
     * so they can be hidden and redrawn, never rewritten.
     */
    function coverAndRetype(viewportBox) {
      const fill = sampleBackground(viewportBox);
      const [x1, y1] = toPdf(viewportBox.x, viewportBox.y + viewportBox.h);
      const [x2, y2] = toPdf(viewportBox.x + viewportBox.w, viewportBox.y);
      const cover = {
        id: nextId(), page: pageIndex, type: "whiteout",
        x: Math.min(x1, x2), y: Math.min(y1, y2),
        w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), fill,
      };
      objects.push(cover);
      paint();

      const fontPx = Math.max(8, viewportBox.h * 0.78);
      floatingInput(viewportBox.x, viewportBox.y + viewportBox.h, "", fontPx, (value) => {
        if (!value.trim()) {
          status.set(s.covered);
          return;
        }
        const [tx, ty] = toPdf(viewportBox.x + 1, viewportBox.y + viewportBox.h - viewportBox.h * 0.18);
        objects.push({
          id: nextId(), page: pageIndex, type: "text",
          x: tx, y: ty, text: value,
          size: fontPx / scale(), color: "#111111", bold: false,
        });
        setTool("select");
        status.set(s.replaced, "good");
        paint();
      });
    }

    // ---- reusable signature ---------------------------------------------

    /**
     * Stores the stroke normalised to a unit box, so it can be stamped again at
     * any size on any page. Kept in memory only — a signature is about the last
     * thing to leave lying around in storage.
     */
    function rememberSignature(o) {
      const xs = o.points.map((p) => p[0]);
      const ys = o.points.map((p) => p[1]);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const w = Math.max(1, Math.max(...xs) - minX);
      const h = Math.max(1, Math.max(...ys) - minY);
      signature = {
        points: o.points.map(([x, y]) => [(x - minX) / w, (y - minY) / w]),
        ratio: h / w,
        strokeWidth: o.strokeWidth,
      };
      renderSignatureControls();
      status.set(s.signatureSaved, "good");
    }

    /** Builds a fresh ink object from the saved signature, anchored at a click. */
    function stampSignature(px, py) {
      const width = 130;
      return {
        id: nextId(), page: pageIndex, type: "ink", signature: true,
        stroke: "#111111", strokeWidth: signature.strokeWidth,
        points: signature.points.map(([x, y]) => [px + x * width, py + y * width]),
      };
    }

    /** Once a signature exists the tool stamps it, so offer a way back to drawing. */
    function renderSignatureControls() {
      resetSignature.hidden = !signature;
    }

    // ---- text entry -----------------------------------------------------
    function floatingInput(vx, vy, value, fontPx, onCommit) {
      inlineEditor({
        parent: stage,
        left: vx,
        top: vy - fontPx,
        fontPx,
        width: Math.max(120, value.length * fontPx * 0.62),
        value,
        labels: { apply: s.applyEdit, cancel: s.cancelEdit, field: s.editLine },
        onCommit,
      });
    }

    function openTextEditor(vx, vy, px, py) {
      floatingInput(vx, vy, "", style.size * scale(), (value) => {
        if (!value.trim()) return;
        objects.push({ id: nextId(), page: pageIndex, type: "text", x: px, y: py, text: value, size: style.size, color: style.color, bold: false });
        setTool("select");
        paint();
      });
    }

    function openRunEditor(run) {
      // The page can change while the field is open; the commit must go back to the
      // page the run was read from, not to whatever is on screen when Enter lands.
      const boundPage = pageIndex;
      const height = Math.max(8, run.size * scale() * Math.hypot(run.matrix[0], run.matrix[1]));
      const [vx, vy] = toView(run.x, run.y);
      const current = run.restricted ? run.decoded : run.text;
      floatingInput(vx, vy, current, height, async (value) => {
        if (value === current) return;
        // With a subsetted font the available glyphs are fixed. Refuse before
        // touching the document and name what is missing, rather than writing
        // bytes that would render as the wrong letters.
        let hex = null;
        let plain = null;
        if (run.restricted) {
          const encoded = encodeWithFont(value, run.encoding);
          if (encoded.missing) {
            status.set(`${s.missingGlyphs} ${encoded.missing.join(" ")}`, "bad");
            return;
          }
          hex = encoded.hex;
        } else {
          const encoded = encodeSimple(value, run.simple);
          if (encoded.missing) {
            status.set(`${s.missingGlyphs} ${encoded.missing.join(" ")}`, "bad");
            return;
          }
          plain = encoded.bytes;
        }
        status.set(t.working);
        try {
          bytes = await rewriteRun(bytes, run.index, plain, hex, boundPage);
          await showPage();
          // Kerning is stated, not hidden: the line reads correctly but its letter
          // spacing is no longer the one the generator chose glyph by glyph.
          status.set(run.kerned ? `${s.textRewritten} ${s.kerningLost}` : s.textRewritten, "good");
        } catch (err) {
          console.error(err);
          status.set(describeError(err, t), "bad");
        }
      });
    }

    /** Removes an existing text object and appends its replacement. */
    async function rewriteRun(buffer, index, plainBytes, hex = null, onPage = pageIndex) {
      const doc = await loadDocument(buffer);
      const page = doc.getPage(onPage);
      const units = collectContent(doc, page);
      const runs = units.flatMap((unit, unitIndex) =>
        findTextRuns(unit.bytes, unit.ctm).map((r) => ({ ...r, unitIndex })));
      const run = runs[index];
      const unit = units[run.unitIndex];

      // Overwritten in place, onto the original object number — see edit.js.
      const operand = hex ? hexOperand(hex) : literalOperand(plainBytes);
      writeStream(doc, unit.refs[0], replaceOperand(unit.bytes, run, operand));
      return (await doc.save()).buffer;
    }

    // ---- toolbar --------------------------------------------------------
    function setTool(next) {
      tool = next;
      if (next === "text-existing") {
        const usable = textRuns.filter((r) => r.text.trim() && r.safe).length;
        const restricted = textRuns.filter((r) => r.text.trim() && r.restricted).length;
        const anyText = textRuns.some((r) => r.text.trim());
        // Selecting nothing on a scan is not a failure of the tool, but saying
        // nothing about it is: the page looks broken until someone explains that
        // there is no text in the file to begin with.
        const onlyOcr = anyText && textRuns.filter((r) => r.text.trim()).every((r) => r.invisible);
        if (!anyText && textTruncated) status.set(s.tooDeep, "bad");
        else if (!anyText) status.set(s.noTextAtAll + " ", "bad", appLink());
        else if (onlyOcr) status.set(s.ocrLayer, "bad");
        else if (!usable) status.set(s.noneEditable, "bad");
        else status.set(restricted ? `${s.pickLine} ${restricted} ${s.limitedNote}` : s.pickLine);
      } else if (next === "replace") {
        status.set(s.replaceHint);
      } else if (next === "sign") {
        status.set(signature ? s.clickToPlace : s.drawSignature);
      } else if (next === "whiteout") {
        const redact = CATALOGUE.find(({ id }) => id === "redact");
        status.set(s.whiteoutWarning + " ", "", el("a", { href: toolPath(redact, lang) + "/", text: t.redact.title }));
      } else if (next !== "select") {
        status.clear();
      }
      if (next !== "select") selectedId = null;
      for (const b of toolbar.querySelectorAll("[data-tool]")) b.classList.toggle("on", b.dataset.tool === next);
      stage.dataset.tool = next;
      paint();
    }

    // Out of the tab order and out of the accessibility tree: it is driven by the
    // Image button beside it, and on its own it was a stop announcing "Choose
    // File" with nothing saying what the file was for.
    const imageInput = el("input", { type: "file", accept: "image/png,image/jpeg", class: "t-file", tabindex: "-1", "aria-hidden": "true" });
    imageInput.addEventListener("change", async () => {
      const file = imageInput.files[0];
      imageInput.value = "";
      if (!file) return;
      const raw = await readFile(file, { expect: "image" });
      const url = objectUrl(new Blob([raw], { type: file.type }));
      const img = new Image();
      img.onload = () => {
        snapshot();
        const maxWidth = 200;
        const ratio = Math.min(1, maxWidth / img.width);
        const [px, py] = toPdf(40, 120);
        objects.push({
          id: nextId(), page: pageIndex, type: "image", url, bytes: raw,
          kind: /png$/i.test(file.type) ? "png" : "jpg",
          x: px, y: py - img.height * ratio, w: img.width * ratio, h: img.height * ratio,
        });
        setTool("select");
      };
      img.src = url;
    });

    const resetSignature = el("button", { class: "e-tool", type: "button", hidden: true, title: s.newSignature, "aria-label": s.newSignature,
      onclick: () => { signature = null; resetSignature.hidden = true; setTool("sign"); status.set(s.drawSignature); } },
      el("span", { class: "e-glyph", "aria-hidden": "true", text: "✍" }), el("span", { class: "e-label", text: s.newSignature }));

    const TOOLS = [
      ["select", s.select, "⌖"],
      ["text", s.addText, "T+"],
      ["text-existing", s.editExisting, "T✎"],
      ["replace", s.replace, "⇄"],
      ["whiteout", s.whiteout, "▭"],
      ["highlight", s.highlight, "▤"],
      ["ink", s.draw, "✎"],
      ["sign", s.sign, "✍"],
      ["rect", s.rect, "□"],
      ["ellipse", s.ellipse, "○"],
      ["line", s.line, "╲"],
    ];
    for (const [id, label, glyph] of TOOLS) {
      toolbar.append(
        // `aria-label`, not the visible text: the label beside the glyph is
        // hidden on a narrow screen, and without this the button announces
        // itself as "T✎" or "▭" — the glyph, which names nothing.
        el("button", { class: "e-tool", type: "button", "data-tool": id, title: label, "aria-label": label, onclick: () => setTool(id) },
          el("span", { class: "e-glyph", "aria-hidden": "true", text: glyph }), el("span", { class: "e-label", text: label })),
      );
    }
    toolbar.append(
      el("button", { class: "e-tool", type: "button", title: s.image, "aria-label": s.image, onclick: () => imageInput.click() },
        el("span", { class: "e-glyph", "aria-hidden": "true", text: "🖼" }), el("span", { class: "e-label", text: s.image })),
      resetSignature,
      el("span", { class: "e-sep" }),
      el("button", { class: "e-tool", type: "button", title: s.undo, "aria-label": s.undo, onclick: undo },
        el("span", { class: "e-glyph", "aria-hidden": "true", text: "↶" }), el("span", { class: "e-label", text: s.undo })),
      imageInput,
    );

    // ---- export ---------------------------------------------------------
    const apply = button(s.apply, async () => {
      apply.disabled = true;
      const label = apply.textContent;
      apply.textContent = t.working;
      try {
        const doc = await loadDocument(bytes);
        await applyObjects(doc, objects, window.PDFLib);
        const out = await doc.save();
        download(out, `${baseName(source.name)}-${t.suffix.edited}.pdf`);
        status.set(`${t.downloadReady} ${formatSize(out.length)}`, "good");
      } catch (err) {
        console.error(err);
        status.set(describeError(err, t), "bad");
      } finally {
        apply.disabled = false;
        apply.textContent = label;
      }
    });
    bar.append(apply, pager, status.node);

    document.addEventListener("keydown", (e) => {
      if (!bytes) return;
      if ((e.key === "Delete" || e.key === "Backspace") && selectedId && !/input/i.test(document.activeElement?.tagName)) {
        snapshot();
        objects = objects.filter((o) => o.id !== selectedId);
        selectedId = null;
        paint();
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "z") {
        e.preventDefault();
        undo();
      }
      // Arrows nudge the selection: placing something was possible without a mouse,
      // but adjusting it was not, and a stamp landing a few points off is the norm.
      const nudge = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
      if (nudge && selectedId && !/input|textarea/i.test(document.activeElement?.tagName)) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const object = objects.find((o) => o.id === selectedId);
        if (!object) return;
        snapshot();
        translate(object, nudge[0] * step, nudge[1] * step);
        paint();
      }
    });

    // ---- mount ----------------------------------------------------------
    const picker = dropzone({
      status,
      t,
      label: t.pickOne,
      hint: t.drop,
      onFiles: async ([file]) => {
        status.set(t.working);
        source = { name: file.name };
        bytes = await readFile(file);
        objects = [];
        history = [];
        pageIndex = 0;
        // Shown before rendering: the render scale is measured off the container,
        // and a hidden container measures zero — which put every page back at the
        // fixed scale this was meant to replace.
        picker.hidden = true;
        workspace.hidden = false;
        // A tool picked while the page renders would be reset by the end of the load.
        workspace.inert = true;
        try {
          await showPage();
        } catch (err) {
          picker.hidden = false;
          workspace.hidden = true;
          throw err;  // the dropzone names the real cause; swallowing it here said "damaged"
        } finally {
          workspace.inert = false;
        }
        setTool("select");
        status.set(s.ready);
      },
    });

    const workspace = el("div", { class: "e-workspace", hidden: true }, toolbar, stage, bar);

    // A rotated phone changes the width available, and the scale is baked into the
    // canvas — without this the page would stay at the size of the old orientation.
    let lastWidth = 0;
    let resizeTimer = 0;
    new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      if (width === lastWidth) return;
      lastWidth = width;
      if (!bytes || workspace.hidden) return;
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => showPage().catch(console.error), 150);
    }).observe(workspace);

    root.append(picker, workspace);
  },
};
