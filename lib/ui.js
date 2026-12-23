/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/** Tiny DOM helpers. Deliberately not a framework — these tools are one page. */

import { engineReady } from "./core.js";

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export const clear = (node) => {
  while (node.firstChild) node.firstChild.remove();
  return node;
};

/**
 * File picker plus drop target. Files are read straight from the File object —
 * they are never posted anywhere.
 */
export function dropzone({ label, hint, multiple = false, accept = "application/pdf", onFiles, status, t }) {
  const input = el("input", { type: "file", accept, multiple: multiple || undefined, class: "t-file" });
  // The label is not focusable: it and its input were two tab stops onto the
  // same control, so reaching the picker took two presses and leaving it took
  // two more. The input keeps the focus, and the label shows it.
  const zone = el(
    "label",
    { class: "t-drop" },
    input,
    el("span", { class: "t-drop-label", text: label }),
    hint && el("span", { class: "t-drop-hint", text: hint }),
  );

  /**
   * Every file entering these tools passes through here, so this is where a
   * refusal gets reported. Left to the call sites, a rejected `readFile` was an
   * unhandled promise: the file simply never appeared, with nothing said.
   */
  const send = async (list) => {
    const files = [...list].filter((f) => f.size > 0);
    if (!files.length) return;
    try {
      await onFiles(multiple ? files : [files[0]]);
    } catch (err) {
      console.error(err);
      if (!status || !t) throw err;
      status.set(describeError(err, t), "bad");
    }
  };

  input.addEventListener("change", () => {
    send(input.files);
    input.value = "";
  });
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      input.click();
    }
  });
  for (const type of ["dragenter", "dragover"]) {
    zone.addEventListener(type, (e) => {
      e.preventDefault();
      zone.classList.add("over");
    });
  }
  for (const type of ["dragleave", "drop"]) {
    zone.addEventListener(type, () => zone.classList.remove("over"));
  }
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    send(e.dataTransfer.files);
  });

  return zone;
}

/** A labelled form control row. */
export const field = (label, control) => el("label", { class: "t-field" }, el("span", { text: label }), control);

export function select(options, value, onChange) {
  const node = el("select", { class: "t-input", onchange: (e) => onChange(e.target.value) });
  for (const o of options) {
    node.append(el("option", { value: o.value, selected: o.value === value || undefined }, o.label));
  }
  return node;
}

export function slider({ min, max, step = 1, value, format, onInput }) {
  const out = el("output", { text: format(value) });
  const input = el("input", {
    type: "range", min, max, step, value, class: "t-range",
    oninput: (e) => {
      out.textContent = format(Number(e.target.value));
      onInput(Number(e.target.value));
    },
  });
  return el("span", { class: "t-slider" }, input, out);
}

/** `name` overrides the accessible name where the glyph is not one — a row of
 *  identical "×" buttons says nothing about which file each one removes. */
export const button = (label, onClick, kind = "primary", name) =>
  el(
    "button",
    { class: `t-btn ${kind}`, type: "button", onclick: onClick, title: name, "aria-label": name },
    label,
  );

/** A glyph-only button. Same rule: the glyph is decoration, `name` is the name. */
export const iconBtn = (glyph, name, onClick, move) =>
  el(
    "button",
    { class: "t-icon", type: "button", title: name, "aria-label": name, onclick: onClick, "data-move": move },
    glyph,
  );

/**
 * A floating single-line editor, anchored over the thing being edited.
 *
 * Commits on Enter, on ✓, and **on blur** — clicking somewhere else is what
 * people do instead of pressing Enter, and discarding their typing there makes
 * the whole feature look broken. Only Escape and ✕ throw the edit away, and both
 * say so. The buttons cancel their own pointerdown so pressing them never blurs
 * the field out from under the click.
 *
 * @returns {() => void} a function that closes the editor without committing
 */
export function inlineEditor({ parent, left, top, fontPx, width, value, onCommit, labels }) {
  parent.querySelector(".t-inline")?.remove();

  // Named: in the accessibility tree this was a textbox with no label at all,
  // which for somebody using a screen reader is a field appearing from nowhere
  // with no indication of what it edits.
  const input = el("input", {
    id: "t-edit", class: "t-inline-input", type: "text", value,
    "aria-label": labels.field,
    style: { fontSize: `${fontPx}px`, width: `${width}px` },
  });
  const wrap = el("div", { class: "t-inline", style: { left: `${left}px`, top: `${top}px` } }, input);

  /**
   * Kept inside the page it is editing.
   *
   * The field is as wide as the line it replaces, which on a phone is often
   * wider than what is left to the right of where that line starts: the editor
   * ran to 532 px on a 390 px screen and took its ✓ and ✕ with it, off the edge.
   * It is narrowed to the room available, and pulled back if it still overruns.
   */
  const fit = () => {
    const room = parent.clientWidth;
    const max = Math.max(80, room - 16);
    if (wrap.offsetWidth > max) input.style.width = `${max - (wrap.offsetWidth - input.offsetWidth)}px`;
    const overrun = left + wrap.offsetWidth - room;
    if (overrun > 0) wrap.style.left = `${Math.max(0, left - overrun)}px`;
  };

  let done = false;
  const finish = (commit) => {
    if (done) return;
    done = true;
    const next = input.value;
    wrap.remove();
    if (commit && next !== value) onCommit(next);
  };

  const action = (glyph, title, commit) => {
    // The glyph is decoration; the name is the name. Without this the two
    // buttons beside the field announce themselves as "✓" and "✕".
    const b = el("button", { class: "t-inline-btn", type: "button", title, "aria-label": title, onclick: () => finish(commit) }, glyph);
    // Keep focus on the input: a blur here would commit before the click lands.
    b.addEventListener("pointerdown", (e) => e.preventDefault());
    return b;
  };
  wrap.append(action("✓", labels.apply, true), action("✕", labels.cancel, false));

  parent.append(wrap);
  fit();
  input.focus();
  input.select();

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    if (e.key === "Escape") finish(false);
  });
  // Wired a frame later: the pointerdown that opened this field has not finished,
  // and the browser moves focus as its default action once the handler returns.
  requestAnimationFrame(() => input.addEventListener("blur", () => finish(true)));

  return () => finish(false);
}

/**
 * A link to the iPhone app, offered only where the browser genuinely cannot do
 * the job — a scan has no text layer to read, and the app's OCR runs on-device.
 * Anywhere else this would be an advert; here it is the answer to the question
 * the reader just ran into.
 */
export function appLink() {
  const host = document.querySelector("[data-app-link]");
  if (!host) return null;
  const link = JSON.parse(host.dataset.appLink);
  return el("a", { class: "t-status-cta", href: link.href, target: "_blank", rel: "noopener" }, `→ ${link.label}`);
}

/** Status line: one place for progress, errors and success. */
export function statusLine() {
  const node = el("p", { class: "t-status", role: "status", "aria-live": "polite" });
  return {
    node,
    /** `action` is an optional element appended after the message (e.g. a link). */
    set(text, kind = "", action = null) {
      clear(node);
      if (text) node.append(text);
      if (action) node.append(action);
      node.className = `t-status ${kind}`;
    },
    clear() {
      this.set("");
    },
  };
}

/**
 * Turns a thrown thing into the sentence that names what actually went wrong.
 *
 * pdf.js reports through `err.name`, pdf-lib through a message, and core.js
 * through a `ToolError` code; all three arrive here. Anything unrecognised keeps
 * the old catch-all rather than guessing, because a confident wrong diagnosis
 * costs the reader more time than an honest vague one.
 */
export function describeError(err, t) {
  const byCode = {
    notPdf: t.errNotPdf,
    notImage: t.errNotImage,
    needsPassword: t.errNeedsPassword,
    tooBig: t.errTooBig,
    tooManyPages: t.errTooManyPages,
    outOfMemory: t.errOutOfMemory,
    cannotDeletePage: t.errCannotDeletePage,
    brokenPageTree: t.errBrokenPageTree,
  };
  if (err?.code && byCode[err.code]) return byCode[err.code];
  if (err?.name === "PasswordException") return t.errNeedsPassword;
  if (err?.name === "InvalidPDFException") return t.errNotPdf;
  // Chrome's allocation failure surfaces as a RangeError with this text.
  if (err instanceof RangeError && /array length|allocation/i.test(err.message)) return t.errOutOfMemory;
  return t.failed;
}

/**
 * Runs `work`, disabling `btn` and reporting failures on `status`.
 *
 * `labels.t` carries the full dictionary so a failure can be named precisely;
 * `labels.failed` stays the fallback for anything unrecognised.
 */
export async function busy(btn, status, labels, work) {
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = labels.working;
  status.set("");
  try {
    // Every action a tool offers runs through here, which makes it the one place
    // that has to know the PDF engine is loaded. It is fetched while the tool is
    // already on screen; by the time somebody has chosen a file and pressed a
    // button it has arrived, and if it has not, this waits instead of throwing.
    await engineReady();
    await work();
  } catch (err) {
    console.error(err);
    status.set(labels.t ? describeError(err, labels.t) : labels.failed, "bad");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}
