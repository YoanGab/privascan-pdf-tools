/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * What tools exist, in the order they are shown.
 *
 * Kept apart from the tools themselves, and free of imports, so that the site's
 * pages can read it at build time: each tool is a real page, built from this
 * list, and the home page renders the same tiles into its HTML where a crawler
 * and a reader without JavaScript can see them. The tool modules reach for the
 * PDF engine through absolute browser paths, which no bundler can resolve —
 * hence a data module rather than an import of the real thing.
 *
 * `key` names the entry in the i18n dictionaries. `slug` is the last segment of
 * the tool's URL in each language: someone looking for "fusionner PDF" should
 * land on a page whose address says so. `module` and `exported` say where the
 * mount function lives, so a page loads that file and nothing else.
 */
export const CATALOGUE = [
  {
    id: "editor",
    key: "editor",
    icon: "M4 20h16M6 16l9-9 3 3-9 9H6z",
    // The editor opens on a bare picker, with none of the controls the other
    // tools show straight away, so the page reserves less room for it.
    reserve: "9rem",
    slug: { en: "pdf-editor", fr: "editeur-pdf" },
    module: "editor.js",
    exported: "editor",
  },
  {
    id: "merge",
    key: "merge",
    icon: "M4 5h9l3 3v11H4zM20 3H9v2h9v12h2z",
    slug: { en: "merge-pdf", fr: "fusionner-pdf" },
    module: "pages.js",
    exported: "merge",
  },
  {
    id: "organise",
    key: "organise",
    icon: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
    slug: { en: "organise-pdf-pages", fr: "organiser-pages-pdf" },
    module: "pages.js",
    exported: "organise",
  },
  {
    id: "extract",
    key: "extract",
    icon: "M9 3h6l5 5v13H9zM4 7v14h11",
    slug: { en: "split-pdf", fr: "diviser-pdf" },
    module: "pages.js",
    exported: "extract",
  },
  {
    id: "compress",
    key: "compress",
    icon: "M12 3v7m0 0 3-3m-3 3L9 7M12 21v-7m0 0 3 3m-3-3-3 3M4 12h16",
    slug: { en: "compress-pdf", fr: "compresser-pdf" },
    module: "convert.js",
    exported: "compress",
  },
  {
    id: "images-to-pdf",
    key: "toPdf",
    icon: "M3 5h18v14H3zm3 10 4-5 3 4 2-2 4 5",
    slug: { en: "images-to-pdf", fr: "images-en-pdf" },
    module: "convert.js",
    exported: "toPdf",
  },
  {
    id: "pdf-to-images",
    key: "toImages",
    icon: "M4 4h10v10H4zm6 6h10v10H10",
    slug: { en: "pdf-to-images", fr: "pdf-en-images" },
    module: "convert.js",
    exported: "toImages",
  },
  {
    // An I-beam, not the editor's pencil: the two were the same drawing, so two
    // of the eleven tiles were indistinguishable at a glance.
    id: "edit-text",
    key: "editText",
    icon: "M8 4h8M12 4v16M8 20h8",
    slug: { en: "edit-pdf-text", fr: "modifier-texte-pdf" },
    module: "edit.js",
    exported: "editText",
  },
  {
    id: "redact",
    key: "redact",
    icon: "M5 3h10l4 4v14H5zM8 11h8v4H8z",
    reserve: "9rem",
    slug: { en: "redact-pdf", fr: "caviarder-pdf" },
    module: "redact.js",
    exported: "redact",
  },
  {
    id: "watermark",
    key: "stamp",
    icon: "M12 3 4 8v8l8 5 8-5V8zM8 12h8",
    slug: { en: "watermark-pdf", fr: "filigrane-pdf" },
    module: "edit.js",
    exported: "stamp",
  },
  {
    id: "protect",
    key: "protect",
    icon: "M6 11V8a6 6 0 1 1 12 0v3M5 11h14v10H5z",
    slug: { en: "protect-pdf", fr: "proteger-pdf" },
    module: "protect.js",
    exported: "protect",
  },
  {
    id: "extract-text",
    key: "text",
    icon: "M5 4h14M5 9h14M5 14h9M5 19h6",
    slug: { en: "pdf-to-text", fr: "pdf-en-texte" },
    module: "convert.js",
    exported: "text",
  },
];

/** Where a tool lives, in one language. Used by the pages and by the redirect. */
export const toolPath = (tool, lang) =>
  lang === "fr" ? `/fr/outils/${tool.slug.fr}` : `/tools/${tool.slug.en}`;
