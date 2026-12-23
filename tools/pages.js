/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/** Page-level tools: merge, organise, extract & split. */

import { baseName, countPages, download, formatSize, loadDocument, parseRanges, readFile, releaseObjectUrls, renderThumbnails } from "../lib/core.js";
import { carriedFeatures, rearrangePages } from "../lib/pagetree.js";
import { button, busy, clear, describeError, dropzone, el, field, iconBtn, statusLine } from "../lib/ui.js";
import { zip } from "../lib/zip.js";

// --------------------------------------------------------------------- merge

export const merge = {
  mount(root, { t }) {
    const s = t.merge;
    const status = statusLine();
    const list = el("ul", { class: "t-list" });
    const items = [];
    let merging = false;

    /**
     * Moves a file and keeps the keyboard on it.
     *
     * On the button that moved it where that still makes sense — but with two
     * files, moving the first one down makes that same button the last row's,
     * which is disabled, and the focus fell all the way back to the document.
     * The opposite button is the one that still points at somewhere to go.
     */
    const move = (from, to) => {
      if (to < 0 || to >= items.length) return;
      items.splice(to, 0, items.splice(from, 1)[0]);
      redraw();
      const row = list.children[to];
      const same = to > from ? "down" : "up";
      const other = to > from ? "up" : "down";
      const target = row?.querySelector(`[data-move="${same}"]:not(:disabled)`)
        ?? row?.querySelector(`[data-move="${other}"]:not(:disabled)`);
      target?.focus();
    };

    const redraw = () => {
      clear(list);
      items.forEach((item, i) => {
        // Dragging is the quick way and the only way it used to be. It is also
        // unusable with a keyboard and awkward on a phone, so the same move is
        // offered as two buttons that say where the file will land.
        const up = iconBtn("↑", `${s.moveUp}: ${item.name}`, () => move(i, i - 1), "up");
        const down = iconBtn("↓", `${s.moveDown}: ${item.name}`, () => move(i, i + 1), "down");
        up.disabled = i === 0;
        down.disabled = i === items.length - 1;
        const row = el(
          "li",
          { class: "t-row", draggable: "true" },
          el("span", { class: "t-grip", "aria-hidden": "true", text: "⠿" }),
          el("span", { class: "t-row-name", text: item.name }),
          el("span", { class: "t-row-meta", text: `${countPages(item.pages, t)} · ${formatSize(item.size)}` }),
          el("span", { class: "t-row-tools" }, up, down),
          // Named with the file it removes: eleven identical "×" buttons tell a
          // screen reader nothing about which one is which.
          button("×", () => { items.splice(i, 1); redraw(); }, "quiet", `${s.remove}: ${item.name}`),
        );
        row.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", String(i)));
        row.addEventListener("dragover", (e) => e.preventDefault());
        row.addEventListener("drop", (e) => {
          e.preventDefault();
          const from = Number(e.dataTransfer.getData("text/plain"));
          if (Number.isNaN(from) || from === i) return;
          items.splice(i, 0, items.splice(from, 1)[0]);
          redraw();
        });
        list.append(row);
      });
      act.disabled = merging || items.length < 2;
    };

    const act = button(s.act, async () => {
      const batch = [...items];
      merging = true;
      await busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const out = await window.PDFLib.PDFDocument.create();
        // Merging two documents means building a third, and a third document cannot
        // hold both their form definitions or bookmark trees. What is lost is named
        // rather than left for the reader to discover in the output.
        const lost = new Set();
        for (const { doc: src } of batch) {
          for (const key of carriedFeatures(src)) lost.add(key);
          const copied = await out.copyPages(src, src.getPageIndices());
          copied.forEach((p) => out.addPage(p));
        }
        const bytes = await out.save();
        download(bytes, `${baseName(batch[0].name)}-${t.suffix.merged}.pdf`);
        status.set(
          `${t.downloadReady} ${countPages(out.getPageCount(), t)}, ${formatSize(bytes.length)}` +
            (lost.size ? ` — ${t.copyDrops} ${[...lost].map((k) => t[k]).join(", ")}.` : ""),
          "good",
        );
      });
      merging = false;
      act.disabled = items.length < 2;
    });

    root.append(
      dropzone({
        status,
        t,
        label: t.pick,
        hint: t.drop,
        multiple: true,
        onFiles: async (files) => {
          for (const file of files) {
            try {
              const bytes = await readFile(file);
              const doc = await loadDocument(bytes);
              items.push({ name: file.name, size: file.size, doc, pages: doc.getPageCount() });
            } catch (err) {
              // Named, not swallowed. Dropping a photo in here used to answer
              // "damaged or password-protected" when the file was simply a JPEG,
              // and the tool knew that all along.
              status.set(`${file.name} — ${describeError(err, t)}`, "bad");
            }
          }
          redraw();
        },
      }),
      el("p", { class: "t-hint", text: s.hint }),
      list,
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    redraw();
  },
};

// ------------------------------------------------------------------ organise

export const organise = {
  mount(root, { t }) {
    const s = t.organise;
    const status = statusLine();
    const grid = el("div", { class: "t-grid" });
    let source = null; // { name, bytes }
    let pages = []; // { index, url, rotation, deleted }
    let thumbnails;
    let saving = false;

    const appendThumbnail = (p) => {
      const img = el("img", { src: p.url, alt: `${t.page} ${p.index + 1}`, style: { transform: `rotate(${p.rotation}deg)` } });
      grid.append(
        el(
          "figure",
          { class: `t-page${p.deleted ? " gone" : ""}` },
          el("div", { class: "t-page-img" }, img),
          el("figcaption", {}, `${p.index + 1}`),
          el(
            "div",
            { class: "t-page-tools" },
            iconBtn("↺", s.rotL, () => { p.rotation = (p.rotation + 270) % 360; redraw(); }),
            iconBtn("↻", s.rotR, () => { p.rotation = (p.rotation + 90) % 360; redraw(); }),
            iconBtn("←", s.left, () => move(pages.indexOf(p), -1)),
            iconBtn("→", s.right, () => move(pages.indexOf(p), 1)),
            iconBtn(p.deleted ? "⟲" : "🗑", p.deleted ? s.restore : s.del, () => { p.deleted = !p.deleted; redraw(); }),
          ),
        ),
      );
    };

    const updateAction = () => {
      act.disabled = saving || !!thumbnails || !source || pages.every((p) => p.deleted);
    };

    const redraw = () => {
      clear(grid);
      pages.forEach(appendThumbnail);
      updateAction();
    };

    const move = (from, delta) => {
      const to = from + delta;
      if (to < 0 || to >= pages.length) return;
      [pages[from], pages[to]] = [pages[to], pages[from]];
      redraw();
    };

    const act = button(s.act, async () => {
      const input = source;
      const keep = pages.filter((p) => !p.deleted).map((p) => ({ ...p }));
      saving = true;
      await busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        // Rearranged in place, not rebuilt: see pagetree.js for what copying loses.
        const doc = await loadDocument(input.bytes);
        // Nothing here can preserve a signature — it covers the bytes of the file —
        // so the reader is told rather than handed a document that looks signed.
        const wasSigned = carriedFeatures(doc).includes("signatures");
        rearrangePages(doc, keep);

        const bytes = await doc.save();
        download(bytes, `${baseName(input.name)}-${t.suffix.organised}.pdf`);
        if (source === input) status.set(
          `${t.downloadReady} ${countPages(keep.length, t)}, ${formatSize(bytes.length)}` +
            (wasSigned ? ` — ${t.signatureWarning}` : ""),
          "good",
        );
      });
      saving = false;
      updateAction();
    });

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          thumbnails?.abort();
          const controller = new AbortController();
          thumbnails = controller;
          source = null;
          pages = [];
          clear(grid);
          releaseObjectUrls();
          updateAction();
          status.set(t.working);
          try {
            const bytes = await readFile(file);
            await renderThumbnails(bytes, {
              signal: controller.signal,
              onThumbnail: (thumb) => {
                const page = { ...thumb, rotation: 0, deleted: false };
                pages.push(page);
                appendThumbnail(page);
              },
            });
            controller.signal.throwIfAborted();
            source = { name: file.name, bytes };
            status.clear();
          } catch (err) {
            if (controller.signal.aborted) return;
            pages = [];
            clear(grid);
            releaseObjectUrls();
            status.set(describeError(err, t), "bad");
          } finally {
            if (thumbnails === controller) {
              thumbnails = undefined;
              updateAction();
            }
          }
        },
      }),
      // Said on every document rather than guessed per file: what a page shared with
      // the ones you keep stays behind, and no amount of inspection tells reliably
      // which document that is. See the note at the top of pagetree.js.
      el("p", { class: "t-hint", text: s.note }),
      grid,
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    redraw();
  },
};

// ------------------------------------------------------------------- extract

export const extract = {
  mount(root, { t }) {
    const s = t.extract;
    const status = statusLine();
    const grid = el("div", { class: "t-grid small" });
    let source = null;
    let thumbs = [];
    let thumbnails;
    let extracting = false;
    let splitting = false;
    const chosen = new Set();

    const rangeInput = el("input", {
      class: "t-input", type: "text", placeholder: s.rangeHint,
      oninput: (e) => {
        chosen.clear();
        for (const i of parseRanges(e.target.value, thumbs.length)) chosen.add(i);
        paint();
      },
    });

    const paint = () => {
      [...grid.children].forEach((node, i) => node.classList.toggle("on", chosen.has(i)));
      count.textContent = `${chosen.size} ${t.selected}`;
      act.disabled = extracting || chosen.size === 0;
    };

    const redraw = () => {
      clear(grid);
      thumbs.forEach((p) => {
        grid.append(
          el(
            "button",
            {
              class: "t-page pick", type: "button",
              onclick: () => {
                chosen.has(p.index) ? chosen.delete(p.index) : chosen.add(p.index);
                rangeInput.value = "";
                paint();
              },
            },
            el("div", { class: "t-page-img" }, el("img", { src: p.url, alt: `${t.page} ${p.index + 1}` })),
            el("figcaption", {}, `${p.index + 1}`),
          ),
        );
      });
      paint();
    };

    const count = el("span", { class: "t-count" });

    const act = button(s.act, async () => {
      const input = source;
      const indices = [...chosen].sort((a, b) => a - b);
      extracting = true;
      await busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const src = await loadDocument(input.bytes);
        const out = await window.PDFLib.PDFDocument.create();
        const lost = carriedFeatures(src);
        const copied = await out.copyPages(src, indices);
        copied.forEach((p) => out.addPage(p));
        const bytes = await out.save();
        download(bytes, `${baseName(input.name)}-${t.suffix.extracted}.pdf`);
        if (source === input) status.set(
          `${t.downloadReady} ${countPages(indices.length, t)}, ${formatSize(bytes.length)}` +
            (lost.length ? ` — ${t.copyDrops} ${lost.map((k) => t[k]).join(", ")}.` : ""),
          "good",
        );
      });
      extracting = false;
      paint();
    });

    const splitBtn = button(
      s.split,
      async () => {
        const input = source;
        const name = baseName(input.name);
        splitting = true;
        await busy(splitBtn, status, { working: t.working, failed: t.failed, t }, async () => {
          const src = await loadDocument(input.bytes);
          const lost = carriedFeatures(src);
          const entries = [];
          for (let i = 0; i < src.getPageCount(); i++) {
            const out = await window.PDFLib.PDFDocument.create();
            const [page] = await out.copyPages(src, [i]);
            out.addPage(page);
            entries.push({ name: `${name}-${String(i + 1).padStart(3, "0")}.pdf`, data: await out.save() });
          }
          const blob = zip(entries);
          download(blob, `${name}-${t.suffix.split}.zip`, "application/zip");
          if (source === input) status.set(
            `${t.downloadReady} ${entries.length} ${t.files}, ${formatSize(blob.size)}` +
              (lost.length ? ` — ${t.copyDrops} ${lost.map((k) => t[k]).join(", ")}.` : ""),
            "good",
          );
        });
        splitting = false;
        splitBtn.disabled = !source;
      },
      "quiet",
    );

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          thumbnails?.abort();
          const controller = new AbortController();
          thumbnails = controller;
          source = null;
          thumbs = [];
          chosen.clear();
          redraw();
          releaseObjectUrls();
          splitBtn.disabled = true;
          status.set(t.working);
          try {
            const bytes = await readFile(file);
            const rendered = await renderThumbnails(bytes, { scale: 0.28, signal: controller.signal });
            controller.signal.throwIfAborted();
            source = { name: file.name, bytes };
            thumbs = rendered;
            status.clear();
          } catch (err) {
            if (controller.signal.aborted) return;
            status.set(describeError(err, t), "bad");
          }
          redraw();
          splitBtn.disabled = splitting || !source;
        },
      }),
      field(s.range, rangeInput),
      grid,
      el("div", { class: "t-actions" }, act, splitBtn, count),
      status.node,
    );
    splitBtn.disabled = true;
    paint();
  },
};
