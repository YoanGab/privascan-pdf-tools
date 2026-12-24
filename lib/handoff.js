/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * The visible side of quota.js: displays the unlimited local processing banner
 * on every [data-quota] bar and only shows a non-blocking iPhone app tip when a
 * file exceeds 50 MB or a batch exceeds 20 files (browser RAM guardrail).
 */
import { overLimits } from "./quota.js";
import { el } from "./ui.js";

const WORDS = {
  en: {
    status: "Free & unlimited in your browser · 100 MB max per file · best under 50 MB and 20 files",
    title: {
      size: "Large file (over 50 MB) · Faster on Privascan iOS",
      count: "Large batch (over 20 files) · No browser RAM limit on Privascan iOS",
    },
    sub: "You can still continue in this tab, though very large files can slow down a mobile browser.",
    list: [
      "Native on-device processing with no browser tab memory ceiling",
      "Offline HD scanning, on-device OCR, and destructive Redacted Copy with Pro",
      "Works in airplane mode, no account",
      "Processed on your device. Never sent to a Privascan server.",
    ],
    qr: "QR code to Privascan on the App Store",
    open: "Open on the App Store",
    stay: "Continue in the browser",
    close: "Close",
  },
  fr: {
    status: "Gratuit et illimité dans votre navigateur · 100 Mo max par fichier · conseillé : moins de 50 Mo et 20 fichiers",
    title: {
      size: "Fichier volumineux (plus de 50 Mo) · Plus rapide sur Privascan iOS",
      count: "Gros lot (plus de 20 fichiers) · Sans limite de RAM navigateur sur Privascan iOS",
    },
    sub: "Vous pouvez quand même continuer dans cet onglet, mais les très gros fichiers peuvent ralentir un navigateur mobile.",
    list: [
      "Traitement natif sur iPhone sans plafond mémoire d’onglet navigateur",
      "Scan HD hors ligne, OCR local gratuit, et Copie caviardée définitive avec Pro",
      "Fonctionne en mode avion, sans compte",
      "Traité sur votre appareil. Jamais envoyé à un serveur Privascan.",
    ],
    qr: "QR code vers Privascan sur l’App Store",
    open: "Ouvrir sur l’App Store",
    stay: "Continuer dans le navigateur",
    close: "Fermer",
  },
};

const words = (lang) => WORDS[lang === "fr" ? "fr" : "en"];

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "ic");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

/** Keeps every [data-quota] banner aligned with the unlimited local status. */
export function renderQuota(lang) {
  for (const bar of document.querySelectorAll("[data-quota]")) {
    const text = bar.querySelector("[data-quota-text]");
    if (text) text.textContent = words(lang).status;
  }
}

let dialog = null;

/**
 * Offers the app when a pick crosses the soft browser memory guardrail ("size"
 * or "count"). Never blocking: closing lets the browser tool continue.
 */
export function showHandoff(lang, reason = "size", returnFocus = null) {
  const w = words(lang);
  dialog?.remove();
  const node = el("dialog", { class: "handoff", "aria-labelledby": "handoff-t" });
  const close = () => {
    if (typeof node.close === "function") node.close();
    else {
      node.removeAttribute("open");
      node.dispatchEvent(new Event("close"));
    }
  };
  node.append(
    el("div", { class: "dlg" },
      el("button", { type: "button", class: "dlg-x", "aria-label": w.close, onclick: close }, icon("x")),
      el("h2", { id: "handoff-t", text: w.title[reason] ?? w.title.size }),
      el("p", { class: "sub", text: w.sub }),
      el("div", { class: "hand" },
        el("div", { class: "qrbox" },
          el("img", { class: "qr", src: "/appstore-qr.svg", alt: w.qr, width: "152", height: "152" })),
        el("div", {},
          el("ul", {}, w.list.map((item, i) => el("li", {}, icon(i === 3 ? "shield" : "check"), el("span", { text: item })))),
          el("div", { class: "dlg-act" },
            el("a", { class: "btn store sm", href: document.body.dataset?.appStore, target: "_blank", rel: "noopener" }, icon("down"), el("span", { text: w.open })),
            el("button", { type: "button", class: "btn ghost sm", onclick: close, text: w.stay }))))));
  node.addEventListener("click", (e) => { if (e.target === node) close(); });
  node.addEventListener("close", () => {
    node.remove();
    if (dialog === node) dialog = null;
    if (returnFocus?.isConnected) returnFocus.focus();
  });
  dialog = node;
  document.body.append(node);
  if (node.showModal) node.showModal();
  else node.setAttribute("open", "");
}

/** Called when files are picked: only advises on very large files or batches. */
export function checkFiles(files, lang, returnFocus = null) {
  const reason = overLimits(files);
  if (reason) showHandoff(lang, reason, returnFocus);
  return reason;
}

/** Renders the banner once; daily exports are unlimited so exports never nag. */
export function watchQuota(lang) {
  renderQuota(lang);
}
