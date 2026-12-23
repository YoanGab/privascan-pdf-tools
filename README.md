# Privascan PDF tools

The client-side PDF engine, destructive rasterizing redaction library, and browser tool code built by 89P13 in Paris for the [Privascan PDF tools](https://privascan.app/tools/).

## Quickstart

Use Node.js 22.13+ (22.x) or Node.js 24+ with npm.

```sh
npm ci && npm test
npm run lint
npm run generate:samples
```

The sample generator and tests load PDF.js, pdf-lib, and a native canvas adapter from npm. The browser code expects this repository's root to be served at `/tools/`, with the third-party engines under `/tools/vendor/`:

| Vendor path | Source package |
| --- | --- |
| `pdf.min.mjs`, `pdf.worker.min.mjs` | `pdfjs-dist/legacy/build/` |
| `cmaps/`, `standard_fonts/`, `wasm/`, `iccs/` | `pdfjs-dist/` |
| `pdf-lib.min.js` | `pdf-lib/dist/` |
| `qpdf/` (`qpdf.mjs`, `qpdf.js`, `browser.js`, `qpdf.wasm`) | `@jspawn/qpdf-wasm` 0.0.2 (not installed by this repository) |

A host page provides `<body data-lang="en">` and `<div id="tool-mount" data-tool="redact">`, then loads `tool-page.js` as a module. The site's HTML and stylesheet are not included.

The redaction functions accept the PDF.js document and rendering adapters directly.

## Verify the sample PDFs

Run these commands with Poppler installed.

```sh
for pdf in samples/privascan-sample-{original,fake-black-box,truly-redacted}.pdf; do
  printf '\n%s\n' "$pdf"
  pdftotext -layout "$pdf" -
  pdfinfo "$pdf"
  pdfdetach -list "$pdf"
done
```

Text extraction recovers the fictional name, IBAN, and reference from both the original and the black-box overlay. Both files also retain the author and subject metadata and the embedded `demo-note.txt` attachment. The destructively redacted PDF has no extractable text or attachments, and its document metadata fields are empty. The tests also check annotations, raw bytes, and rendered pixels.

Try the files in the browser with the [redaction tool](https://privascan.app/tools/redact-pdf/) and the [redaction verification guide](https://privascan.app/verify-pdf-redaction/).

## Architecture

The page scripts and `tools/` are the browser code that receives a user's file. `lib/` is the engine they call. The layout mirrors `public/tools/` on the site, so `public/tools/` in a source header means the root of this repository.

| Browser module | Responsibility |
| --- | --- |
| `tool-page.js` | Loads pdf-lib and the one tool module a page names, then mounts it. |
| `home.js` | Takes a file dropped on the home page and hands it to the chosen tool in memory. |
| `legacy-hash.js` | Redirects old fragment links to the tool pages. |
| `tools/redact.js` | Opens the PDF, previews pages, records the boxes drawn, exports the redacted copy, and verifies it before download. |
| `tools/protect.js` | Adds or removes a password and optimizes losslessly through qpdf. |
| `tools/convert.js` | Compresses PDFs, converts to and from images, and extracts text. |
| `tools/edit.js` | Adds watermarks and page numbers, and edits text in place. |
| `tools/editor.js` | Runs the full editor for text, drawing, signatures, images, and shapes. |
| `tools/pages.js` | Merges, organizes, extracts, and splits pages. |

| `lib/` module | Responsibility |
| --- | --- |
| `redact-core.js` | Renders pages to flat pixels, including filled form values but excluding notes and popups, burns masks into those pixels, and builds a fresh image-only PDF. Verification checks the masks at export resolution and fails on extractable text, a mask that is not opaque black, or any remaining annotation or attachment. |
| `surgery.js` | Tokenizes PDF content streams, finds text runs, and replaces text operands at their byte offsets. |
| `pagetree.js` | Reorders and removes pages while updating PDF structures that refer to them. |
| `content.js` | Walks page and Form XObject content streams and writes modified streams. |
| `core.js` | Loads and validates documents, renders pages and thumbnails, and manages browser downloads. |
| `catalogue.js` | Defines the tool catalogue and localized routes. |
| `fonts.js` | Resolves font encodings and checks graphics state for safe text replacement. |
| `handoff.js` | Shows the app handoff and reports file limits in the browser. |
| `i18n.js` | Holds English and French strings used by the tools. |
| `objects.js` | Tracks editable overlay geometry and draws overlays into a PDF. |
| `qpdf.js` | Loads qpdf WebAssembly, runs qpdf commands, and probes for encryption. |
| `quota.js` | Tracks browser usage and checks file count and size limits. |
| `ui.js` | Provides shared controls, file drop zones, and status messages. |
| `zip.js` | Packages files into uncompressed ZIP archives. |

## Why AGPL rather than MIT

The engine source is available for inspection so people can check how their PDFs are handled. MIT permits a modified fork to keep its changes private. Section 13 of the AGPL requires a modified version that supports remote network interaction to offer its corresponding source to the users who interact with it over the network.

Copyright © 2026 89P13. Licensed under the GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE).

## What is covered

The AGPL covers everything in `lib/` and `tools/`, the page scripts beside them (`tool-page.js`, `home.js`, `legacy-hash.js`), and this repository's tests, scripts, and sample PDFs.

## What is not covered

- Third-party dependencies retain their own licenses, including pdf-lib (MIT), PDF.js with its image decoders and color profile (Apache-2.0), qpdf compiled to WebAssembly (Apache-2.0), and `@napi-rs/canvas` (MIT, used in tests and sample generation).
- The privascan.app site's copy, design, pages, images, and branding are outside this license.
- The iPhone app is a separate, closed codebase. It shares no code with this repository.
