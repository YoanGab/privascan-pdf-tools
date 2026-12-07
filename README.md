# Privascan PDF tools

A client-side PDF engine and destructive rasterizing redaction library built by 89P13 in Paris for the [Privascan PDF tools](https://privascan.app/tools/).

## Quickstart

Use Node.js 22.13+ (22.x) or Node.js 24+ with npm.

```sh
npm ci && npm test
npm run lint
npm run generate:samples
```

The sample generator and tests load PDF.js, pdf-lib, and a native canvas adapter from npm. Browser integrations that use the loaders in `core.js` or `qpdf.js` need to supply their assets at the expected `/tools/vendor/` URLs. The redaction functions accept the PDF.js document and rendering adapters directly.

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

Try the files in the browser with the [redaction tool](https://privascan.app/tools/redact-pdf/) and the [redaction verifier](https://privascan.app/verify-pdf-redaction/).

## Architecture

| Module | Responsibility |
| --- | --- |
| `redact-core.js` | Renders pages without annotation appearances, burns masks into pixels, builds a fresh image-only PDF, and checks for extractable text. |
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

Copyright © 2026 89P13. The engine is licensed under the GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE).

## What is not covered

- Third-party dependencies retain their own licenses, including pdf-lib (MIT), PDF.js (Apache-2.0), qpdf (Apache-2.0), and `@napi-rs/canvas` (MIT, used in tests and sample generation).
- The privascan.app site's copy, design, pages, images, and branding are outside this license.
- The iPhone app is a separate, closed codebase.
