/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Sends `#/merge` to the page that merge now lives on.
 *
 * The tools were fragments of the index for exactly as long as it took to
 * realise that a fragment is not a page — but those links were published, and
 * someone's bookmark should not land on a list with no explanation.
 */
import { CATALOGUE, toolPath } from "./lib/catalogue.js";

const lang = document.body.dataset.lang === "fr" ? "fr" : "en";

function follow() {
  const id = location.hash.replace(/^#\/?/, "");
  const tool = CATALOGUE.find((entry) => entry.id === id);
  if (tool) location.replace(`${toolPath(tool, lang)}/`);
}

window.addEventListener("hashchange", follow);
follow();
