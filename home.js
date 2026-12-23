/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * The home page's drop zone: a file first, the question second.
 *
 * Choosing a tile means reading, clicking, loading a page and choosing a picker
 * — four steps before anything happens. Dropping a file here asks what to do
 * with it and then runs that tool on this page, with the file already in memory.
 *
 * Three things this deliberately does not do. It does not write the file
 * anywhere: no storage, no cache, no worker — leaving the page loses it, which
 * is the correct behaviour for a document somebody has not chosen to keep. It
 * does not fetch the PDF engine until a tool is picked, so the home page stays
 * at nothing for everyone who never picks one. And it does not touch the tiles
 * below, which remain what a crawler reads and what works without JavaScript.
 */
import { CATALOGUE } from "./lib/catalogue.js";
import { strings } from "./lib/i18n.js";
import { clear, el } from "./lib/ui.js";
import { checkFiles, watchQuota } from "./lib/handoff.js";

const host = document.querySelector("[data-home-tools]");
const lang = document.body.dataset.lang === "fr" ? "fr" : "en";
const t = strings(lang);

const WORDS = {
  en: {
    question: (name) => `What do you want to do with ${name}?`,
    several: (n) => `What do you want to do with these ${n} files?`,
    another: "Choose another file",
    loading: "Loading the tool…",
  },
  fr: {
    question: (name) => `Que voulez-vous faire de ${name} ?`,
    several: (n) => `Que voulez-vous faire de ces ${n} fichiers ?`,
    another: "Choisir un autre fichier",
    loading: "Chargement de l’outil…",
  },
}[lang];

/** pdf-lib attaches itself to `window`; fetched only once a tool is chosen. */
function loadEngine() {
  if (window.PDFLib) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("./vendor/pdf-lib.min.js", import.meta.url).href;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("engine"));
    document.head.append(script);
  });
}

/**
 * Hands the already-chosen files to the tool's own picker.
 *
 * Every tool builds its own drop zone and reads files from it, so rather than
 * teaching eleven tools a second way in, the files are put into that picker and
 * it is told they arrived. One path in, and it is the path already tested.
 */
function handOver(root, files) {
  const input = root.querySelector("input.t-file");
  if (!input) return;
  const carry = new DataTransfer();
  for (const file of files) {
    if (input.multiple || carry.items.length === 0) carry.items.add(file);
  }
  input.files = carry.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

watchQuota(lang);

if (host) {
  const picker = host.querySelector("input.t-file");
  const zone = host.querySelector(".t-drop");

  const run = async (tool, files) => {
    const panel = el("div", { class: "home-panel" });
    const status = el("p", { class: "t-hint", text: WORDS.loading });
    clear(host).append(panel);
    panel.append(status);
    try {
      const [, module] = await Promise.all([loadEngine(), import(`./tools/${tool.module}`)]);
      status.remove();
      panel.append(el("h2", { class: "home-running", text: t[tool.key].title }));
      const mount = el("div");
      panel.append(mount);
      module[tool.exported].mount(mount, { t, lang });
      handOver(mount, files);
      panel.append(el("button", {
        class: "t-btn quiet", type: "button", text: WORDS.another,
        onclick: () => window.location.reload(),
      }));
    } catch {
      status.className = "t-status bad";
      status.textContent = t.failed;
    }
  };

  const offer = (files) => {
    const heading = files.length > 1 ? WORDS.several(files.length) : WORDS.question(files[0].name);
    const list = el("div", { class: "t-cards home-actions" });
    for (const tool of CATALOGUE) {
      list.append(el("button", { class: "t-card", type: "button", onclick: () => run(tool, files) },
        el("h2", { text: t[tool.key].title }),
        el("p", { text: t[tool.key].blurb })));
    }
    clear(host).append(el("h2", { class: "home-question", text: heading }), list);
    // The picker that had focus is gone; closing the dialog lands on the first tool.
    checkFiles(files, lang, list.querySelector("button"));
    // The question replaces the drop zone in place, so the answer to it is the
    // next thing under the reader's eye rather than somewhere further down.
    host.scrollIntoView({ block: "nearest", behavior: "auto" });
  };

  picker?.addEventListener("change", () => {
    const files = [...picker.files].filter((f) => f.size > 0);
    if (files.length) offer(files);
  });

  for (const type of ["dragenter", "dragover"]) {
    zone?.addEventListener(type, (e) => { e.preventDefault(); zone.classList.add("over"); });
  }
  for (const type of ["dragleave", "drop"]) {
    zone?.addEventListener(type, () => zone.classList.remove("over"));
  }
  zone?.addEventListener("drop", (e) => {
    e.preventDefault();
    const files = [...e.dataTransfer.files].filter((f) => f.size > 0);
    if (files.length) offer(files);
  });
}
