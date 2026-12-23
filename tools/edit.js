/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/** Editing tools: watermark & page numbers, and in-place text editing. */

import { baseName, download, formatSize, loadDocument, openDocument, readFile } from "../lib/core.js";
import { collectContent, writeStream } from "../lib/content.js";
import { encodeSimple, encodeWithFont, fontEncoding, graphicsStateUnsafe, simpleEncoding } from "../lib/fonts.js";
import { findTextRuns, hexOperand, literalOperand, replaceOperand } from "../lib/surgery.js";
import { appLink, button, busy, clear, describeError, dropzone, el, field, inlineEditor, select, slider, statusLine } from "../lib/ui.js";

// ------------------------------------------------------- watermark & numbers

export const stamp = {
  mount(root, { t }) {
    const s = t.stamp;
    const status = statusLine();
    let source = null;
    let watermark = "";
    let opacity = 0.15;
    let fontSize = 60;
    let numbers = "bottom-center";
    let numberFormat = "{n}";

    const act = button(s.act, () =>
      busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        const { degrees, StandardFonts, rgb } = window.PDFLib;
        const doc = await loadDocument(source.bytes);
        const font = await doc.embedFont(StandardFonts.Helvetica);
        const pages = doc.getPages();

        pages.forEach((page, i) => {
          const { width, height } = page.getSize();

          if (watermark) {
            const w = font.widthOfTextAtSize(watermark, fontSize);
            page.drawText(watermark, {
              x: (width - w * Math.SQRT1_2) / 2,
              y: (height - fontSize) / 2,
              size: fontSize,
              font,
              color: rgb(0.35, 0.35, 0.4),
              opacity,
              rotate: degrees(45),
            });
          }

          if (numbers !== "none") {
            const label = numberFormat.replace("{n}", String(i + 1)).replace("{total}", String(pages.length));
            const size = 10;
            const w = font.widthOfTextAtSize(label, size);
            const [vertical, horizontal] = numbers.split("-");
            const x = horizontal === "left" ? 40 : horizontal === "right" ? width - 40 - w : (width - w) / 2;
            const y = vertical === "top" ? height - 34 : 26;
            page.drawText(label, { x, y, size, font, color: rgb(0.25, 0.25, 0.3) });
          }
        });

        const bytes = await doc.save();
        download(bytes, `${baseName(source.name)}-${t.suffix.stamped}.pdf`);
        status.set(`${t.downloadReady} ${formatSize(bytes.length)}`, "good");
      }),
    );

    const positions = [
      { value: "none", label: s.none },
      { value: "bottom-center", label: "↓ ·" },
      { value: "bottom-right", label: "↓ →" },
      { value: "bottom-left", label: "↓ ←" },
      { value: "top-right", label: "↑ →" },
    ];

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
      field(s.wm, el("input", { class: "t-input", type: "text", placeholder: "CONFIDENTIEL", oninput: (e) => (watermark = e.target.value) })),
      field(s.wmSize, slider({ min: 20, max: 120, step: 2, value: fontSize, format: (v) => `${v} pt`, onInput: (v) => (fontSize = v) })),
      field(s.wmOpacity, slider({ min: 5, max: 60, step: 5, value: opacity * 100, format: (v) => `${v} %`, onInput: (v) => (opacity = v / 100) })),
      field(s.position, select(positions, numbers, (v) => (numbers = v))),
      field(s.format, select([{ value: "{n}", label: "1" }, { value: "{n} / {total}", label: "1 / 10" }, { value: "— {n} —", label: "— 1 —" }], numberFormat, (v) => (numberFormat = v))),
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    act.disabled = true;
  },
};

// ----------------------------------------------------------- in-place text

/**
 * Turns a run's raw bytes into readable text using the font's CMap. Codes are one
 * or two bytes wide depending on the font's codespace.
 */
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

export const editText = {
  mount(root, { t }) {
    const s = t.editText;
    const status = statusLine();
    const stage = el("div", { class: "t-stage" });
    const legend = el("p", { class: "t-hint", text: s.legend });
    let source = null;
    let bytes = null;
    let edits = 0;
    // Set once a rewritten line had per-glyph spacing, which a rewrite cannot keep.
    let kerningNote = false;

    /**
     * The scale that fits the page in the width available, capped at 1.35.
     *
     * Run boxes are positioned in CSS pixels over this canvas, so the page has to
     * be rendered at its displayed size — CSS-scaling it would put every clickable
     * box somewhere other than the words it belongs to.
     */
    const fitScale = (pageWidth) => {
      const available = (stage.parentElement?.clientWidth ?? 0) - 2;
      return available > 0 ? Math.min(1.35, Math.max(0.2, available / pageWidth)) : 1.35;
    };

    async function show(buffer) {
      bytes = buffer;
      clear(stage);

      const task = await openDocument(buffer);
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const viewport = page.getViewport({ scale: fitScale(page.getViewport({ scale: 1 }).width) });
      const canvas = el("canvas", { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
      stage.style.width = `${Math.ceil(viewport.width)}px`;
      stage.style.height = `${Math.ceil(viewport.height)}px`;
      stage.append(canvas);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport, canvas }).promise;
      await task.destroy();

      const pdf = await loadDocument(buffer);
      const pdfPage = pdf.getPage(0);
      // Text often lives in a Form XObject rather than the page stream; each unit
      // knows the transform it was invoked under, so runs come back in page space.
      const units = collectContent(pdf, pdfPage);
      const runs = units.flatMap((unit, unitIndex) =>
        findTextRuns(unit.bytes, unit.ctm).map((run) => ({ ...run, unitIndex })));

      // A subsetted font stores glyph indices, so its bytes cannot be rewritten
      // directly — but its /ToUnicode maps codes to characters, and inverting that
      // lets any character already present on the page be written back. Loaded once
      // per font, not per run.
      const encodings = new Map();
      const encodingFor = (fontName, unitIndex) => {
        if (!fontName) return null;
        const key = `${unitIndex}:${fontName}`;
        if (!encodings.has(key)) {
          encodings.set(key, fontEncoding(pdf, units[unitIndex].resources, fontName));
        }
        return encodings.get(key);
      };

      let direct = 0;
      let limited = 0;
      let shown = 0;
      let ocrLayer = 0;
      runs.forEach((run, index) => {
        // Whitespace-only runs are never drawn, so counting them would report
        // dozens of "blocked" lines the reader cannot see anywhere on the page.
        if (!run.text.trim()) return;
        shown++;
        // Only runs whose raw bytes ARE their characters can be rewritten byte for
        // byte. Subsetted fonts store glyph indices that often look like ASCII, so
        // the bytes alone cannot answer this — cross-check the decoded text.
        // An OCR layer is real, searchable text painted invisibly over a scan.
        // Rewriting it would change the file and nothing on screen, because the
        // words a reader sees belong to the image below.
        // Alone in its block (its width change would otherwise move its neighbours),
        // not in a stream shared by several places, and not a clipping text mode.
        // …and not under an /ExtGState that redefines the font or hides the text.
        // …and not under a graphics state — its own or one applied at the `Do` that
        // brought its stream into the page — that hides it or replaces its font.
        const unit = units[run.unitIndex];
        const writable = run.solo && !unit.shared && !run.clipping &&
          !graphicsStateUnsafe(pdf, run, unit);
        // Two proofs, no guesses. A declared /ToUnicode is answered by its own CMap.
        // Otherwise the font dictionary must show a plain encoding — asking whether
        // the bytes happen to appear in the page's text proved nothing, and a font
        // whose /Differences swaps two letters satisfied it while rendering the wrong
        // one.
        const declared = writable && !run.invisible ? encodingFor(run.font, run.unitIndex) : null;
        // The encoding is named, not merely approved: MacRoman and WinAnsi disagree
        // above ASCII, and writing one as the other changes the letter silently.
        const simple = writable && !run.invisible && !declared
          ? simpleEncoding(pdf, units[run.unitIndex].resources, run.font)
          : null;
        const isDirect = Boolean(simple);
        if (run.invisible) ocrLayer++;

        // Second chance for a subsetted font: rewritable, but only with characters
        // whose glyphs the subset already carries.
        const encoding = declared;
        const restricted = writable && !isDirect && !run.invisible && encoding?.charToCode.size > 0;
        const safe = isDirect || restricted;

        const [x, y] = viewport.convertToViewportPoint(run.x, run.y);
        const scale = viewport.scale * Math.hypot(run.matrix[0], run.matrix[1]);
        const height = Math.max(6, run.size * scale);
        const decoded = restricted ? decodeRun(run.bytes, encoding) : run.text;
        // A button, not a div: the line has to be reachable by Tab and announced
        // for what it is, and the label has to carry the text — a screen reader
        // has no access to the pixels underneath.
        const box = el("button", {
          type: "button",
          "aria-label": `${decoded || run.text}${safe ? "" : " — " + (run.invisible ? s.ocrLayer : !writable ? s.unsafeRun : s.legend)}`,
          "aria-disabled": safe ? undefined : "true",
          class: `t-run${isDirect ? "" : restricted ? " limited" : " blocked"}`,
          style: {
            left: `${x}px`,
            top: `${y - height}px`,
            height: `${height * 1.25}px`,
            width: `${Math.max(16, run.text.length * height * 0.5)}px`,
          },
          title: isDirect ? `/${run.font} ${run.size}pt` : restricted ? s.limitedHint : s.legend,
        });
        if (safe) {
          if (isDirect) direct++; else limited++;
          box.addEventListener("click", () => openEditor(index, run, box, height, restricted ? { encoding, decoded } : null, simple));
        } else {
          // Clicking a blocked line used to do nothing at all, which reads as a
          // broken tool rather than a documented limit.
          box.addEventListener("click", () => status.set(run.invisible ? s.ocrLayer : !writable ? s.unsafeRun : s.legend, "bad"));
        }
        stage.append(box);
      });

      status.set(
        shown === 0
          ? (units.truncated ? s.tooDeep : s.noTextAtAll)
          : ocrLayer === shown
          ? s.ocrLayer
          : direct + limited === 0
          ? s.noneEditable
          : `${shown} · ${direct} ${s.editable} · ${limited} ${s.limited} · ${shown - direct - limited} ${s.blocked}` +
            (edits ? ` — ${edits} ${s.edits}` : "") +
            (kerningNote ? ` — ${s.kerningLost}` : ""),
        direct + limited === 0 ? "bad" : edits ? "good" : "",
        shown === 0 ? appLink() : null,
      );
      act.disabled = edits === 0;
    }

    function openEditor(index, run, box, height, limited, simple) {
      const value = limited ? limited.decoded : run.text;
      inlineEditor({
        parent: stage,
        left: parseFloat(box.style.left),
        top: parseFloat(box.style.top),
        fontPx: height,
        width: Math.max(90, value.length * height * 0.62),
        value,
        labels: { apply: s.apply, cancel: s.cancel, field: s.editLine },
        onCommit: async (next) => {
          // With a subsetted font the glyphs are fixed: refuse before touching the
          // document, and name the characters that are missing rather than writing
          // something that would render as the wrong letters.
          let hex = null;
          let plain = null;
          if (limited) {
            const encoded = encodeWithFont(next, limited.encoding);
            if (encoded.missing) {
              status.set(`${s.missingGlyphs} ${encoded.missing.join(" ")}`, "bad");
              return;
            }
            hex = encoded.hex;
          } else {
            // MacRoman and StandardEncoding are only written where they agree with
            // ASCII; the characters they do not cover are named rather than guessed.
            const encoded = encodeSimple(next, simple);
            if (encoded.missing) {
              status.set(`${s.missingGlyphs} ${encoded.missing.join(" ")}`, "bad");
              return;
            }
            plain = encoded.bytes;
          }
          status.set(t.working);
          try {
            bytes = await applyEdit(bytes, index, plain, hex);
            edits++;
            kerningNote = kerningNote || Boolean(run.kerned);
            await show(bytes);
          } catch (err) {
            console.error(err);
            status.set(describeError(err, t), "bad");
          }
        },
      });
    }

    async function applyEdit(buffer, index, plainBytes, hex = null) {
      const doc = await loadDocument(buffer);
      const page = doc.getPage(0);
      const units = collectContent(doc, page);
      const runs = units.flatMap((unit, unitIndex) =>
        findTextRuns(unit.bytes, unit.ctm).map((r) => ({ ...r, unitIndex })));
      const run = runs[index];
      const unit = units[run.unitIndex];

      // The operand is overwritten where it sits, so the operator, the text state
      // around it and every other byte of the stream are untouched. The rewritten
      // stream is assigned onto the ORIGINAL object number: registering a new one
      // would leave the replaced text in the file, invisible but readable.
      const operand = hex ? hexOperand(hex) : literalOperand(plainBytes);
      const rewritten = replaceOperand(unit.bytes, run, operand);
      writeStream(doc, unit.refs[0], rewritten);
      return (await doc.save()).buffer;
    }

    const act = button(s.act, () => {
      download(bytes, `${baseName(source.name)}-${t.suffix.edited}.pdf`);
      status.set(t.downloadReady, "good");
    });

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          status.set(t.working);
          edits = 0;
          kerningNote = false;
          source = { name: file.name };
          try {
            await show(await readFile(file));
          } catch (err) {
            console.error(err);
            status.set(describeError(err, t), "bad");
          }
        },
      }),
      el("p", { class: "t-hint", text: s.clickHint }),
      stage,
      legend,
      el("div", { class: "t-actions" }, act),
      status.node,
    );
    act.disabled = true;
  },
};
