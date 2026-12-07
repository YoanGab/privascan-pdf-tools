/**
 * End-to-end: build a real PDF, run the real edit pipeline over it, save, reopen,
 * and check both that the target changed and that nothing else did.
 *
 * Every test so far worked on synthetic content streams. That is exactly how a
 * whole class of damage stayed invisible — a Form XObject losing its dictionary,
 * an edit reaching a second page — because none of it shows up until the document
 * is written out and read back.
 */
import { check, group, LIB } from "./harness.mjs";
import * as PDFLib from "pdf-lib";
import {
  PDFDocument, PDFName, PDFRawStream, StandardFonts, decodePDFRawStream,
} from "pdf-lib";

const { collectContent, writeStream } = await import(`${LIB}/content.js`);
const { findTextRuns, literalOperand, replaceOperand } = await import(`${LIB}/surgery.js`);

const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

/**
 * The whole of a page, resolved to values and rendered as one comparable string:
 * its dictionary, its resources, the fonts and images they name, its annotations
 * and their appearance streams, and the bytes of every stream it reaches.
 *
 * The earlier "byte for byte" test compared only the *extracted text* of the
 * untouched page, which is close to comparing nothing: an edit could have dropped
 * that page's images, rewritten its annotations or scrambled its resource
 * dictionary and the assertion would still have passed. Object numbers are never
 * printed — pdf-lib renumbers on save — so this compares content, not layout.
 */
function snapshot(doc, index) {
  const { PDFRef, PDFRawStream, PDFDict, PDFArray, decodePDFRawStream } = PDFLib;
  const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

  const walk = (value, seen, depth) => {
    // Throwing, not truncating. A silent "…" made every subgraph past this depth
    // compare equal to every other, so a chain of forms whose last link had been
    // rewritten still matched its own snapshot — the oracle passed on real damage.
    if (depth > 64) throw new Error(`snapshot: page ${index} nests deeper than 64`);
    if (value instanceof PDFRef) {
      const key = String(value);
      // A ref met twice in one branch is a cycle; met twice across branches it is
      // genuine sharing, and printing it again is what proves the sharing survived.
      if (seen.has(key)) return "↺";
      return walk(doc.context.lookup(value), new Set([...seen, key]), depth + 1);
    }
    if (value instanceof PDFRawStream) {
      let body;
      try {
        body = hex(decodePDFRawStream(value).decode());
      } catch {
        body = `raw:${hex(value.contents)}`;
      }
      return `stream(${walk(value.dict, seen, depth + 1)}){${body}}`;
    }
    if (value instanceof PDFArray) {
      return `[${value.asArray().map((v) => walk(v, seen, depth + 1)).join(" ")}]`;
    }
    if (value instanceof PDFDict) {
      const entries = [...value.entries()]
        // /Parent points back up the page tree; following it would walk the whole
        // document from every page and compare the edited one against itself.
        .filter(([key]) => key.asString() !== "/Parent")
        .map(([key, v]) => `${key.asString()} ${walk(v, seen, depth + 1)}`)
        .sort();
      return `<<${entries.join(" ")}>>`;
    }
    return value === undefined ? "null" : String(value);
  };

  const page = doc.getPage(index).node;

  /**
   * /Parent is skipped above, and four attributes are legally inherited from it —
   * a page that declares no /MediaBox takes its ancestor's. Skipping the parent
   * therefore also skipped the page size, its resources and its rotation whenever
   * they were inherited, which is the common shape for a document written by one
   * generator. They are resolved and compared explicitly instead.
   */
  const inherited = ["Resources", "MediaBox", "CropBox", "Rotate"].map((key) => {
    let node = page;
    for (let depth = 0; node && depth < 32; depth++) {
      const own = node.get(PDFLib.PDFName.of(key));
      if (own !== undefined) return `${key}=${walk(own, new Set(), 0)}`;
      const parent = node.get(PDFLib.PDFName.of("Parent"));
      node = parent ? doc.context.lookup(parent) : null;
    }
    return `${key}=absent`;
  });

  return `${walk(page, new Set(), 0)} inherited(${inherited.join(" ")})`;
}

/**
 * Reads back the text in a page's own stream.
 *
 * `/Contents` is a single stream on a freshly written document and an array after
 * pdf-lib reloads it, so both shapes have to be handled or the assertion silently
 * compares two empty strings and passes.
 */
function pageStreamText(doc, page) {
  const contents = doc.context.lookup(page.node.get(PDFName.of("Contents")));
  const streams = contents instanceof PDFRawStream
    ? [contents]
    : (contents?.asArray?.() ?? []).map((ref) => doc.context.lookup(ref)).filter((s) => s instanceof PDFRawStream);

  return streams
    .flatMap((s) => findTextRuns(decodePDFRawStream(s).decode()).map((r) => r.text))
    .join("|");
}

/** Runs one edit through the same path the tools use. */
function edit(doc, pageIndex, matchText, replacement) {
  const page = doc.getPage(pageIndex);
  const units = collectContent(doc, page);
  const runs = units.flatMap((unit, unitIndex) =>
    findTextRuns(unit.bytes, unit.ctm).map((r) => ({ ...r, unitIndex })));
  const run = runs.find((r) => r.text === matchText);
  if (!run) return { done: false, reason: "run not found" };
  const unit = units[run.unitIndex];
  if (unit.shared) return { done: false, reason: "refused: shared" };

  writeStream(doc, unit.refs[0], replaceOperand(unit.bytes, run, literalOperand(enc(replacement))));
  return { done: true };
}

/**
 * pdf-lib only materialises a page's content stream when the document is saved,
 * so a freshly built one has nothing to edit. Saving and reloading also puts the
 * test on the same footing as the tools, which always open an existing file.
 */
async function twoPageDoc() {
  const built = await PDFDocument.create();
  const font = await built.embedFont(StandardFonts.Helvetica);
  for (const label of ["PAGE ONE TEXT", "PAGE TWO TEXT"]) {
    built.addPage([300, 300]).drawText(label, { x: 20, y: 200, size: 12, font });
  }
  return PDFDocument.load(await built.save());
}

/**
 * Two pages where the second carries everything an edit could plausibly damage:
 * an image XObject, an annotation with its own appearance stream, and a font it
 * shares with the first page.
 */
async function furnishedDoc() {
  const built = await PDFDocument.create();
  const font = await built.embedFont(StandardFonts.Helvetica);
  const first = built.addPage([300, 300]);
  const second = built.addPage([300, 300]);
  first.drawText("PAGE ONE TEXT", { x: 20, y: 200, size: 12, font });
  second.drawText("PAGE TWO TEXT", { x: 20, y: 200, size: 12, font });

  // A 2×2 grey image, stored uncompressed so the comparison sees its actual pixels.
  const image = built.context.register(PDFRawStream.of(
    built.context.obj({
      Type: "XObject", Subtype: "Image", Width: 2, Height: 2,
      ColorSpace: "DeviceGray", BitsPerComponent: 8,
    }),
    Uint8Array.from([0x00, 0x40, 0x80, 0xff]),
  ));
  const resources = built.context.lookup(second.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), built.context.obj({ Im: image }));

  const appearance = built.context.register(PDFRawStream.of(
    built.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 60, 20] }),
    enc("0 0 1 rg 0 0 60 20 re f"),
  ));
  second.node.set(PDFName.of("Annots"), built.context.obj([
    built.context.obj({
      Type: "Annot", Subtype: "Square", Rect: [10, 10, 70, 30], F: 4,
      AP: built.context.obj({ N: appearance }),
    }),
  ]));

  // Drawn after the text so the image is part of the page's own stream.
  second.drawRectangle({ x: 100, y: 100, width: 40, height: 40 });
  return built.save();
}

/** A page whose text lives in a Form XObject, as many generators emit. */
async function formDoc({ sharedAcrossPages = false } = {}) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const fontRef = page.node.newFontDictionary("Helv", helv.ref);

  const body = enc(`BT /${fontRef.encodedName ?? "Helv"} 12 Tf 1 0 0 1 20 200 Tm (INSIDE FORM) Tj ET`);
  const formDict = doc.context.obj({
    Type: "XObject",
    Subtype: "Form",
    BBox: [0, 0, 300, 300],
    Resources: doc.context.obj({ Font: doc.context.obj({ Helv: helv.ref }) }),
  });
  const formRef = doc.context.register(PDFRawStream.of(formDict, body));

  const attach = (target) => {
    const resources = doc.context.lookup(target.node.get(PDFName.of("Resources")));
    const xobjects = doc.context.obj({ Fx: formRef });
    resources.set(PDFName.of("XObject"), xobjects);
    const stream = doc.context.flateStream(enc("q 1 0 0 1 0 0 cm /Fx Do Q"));
    target.node.set(PDFName.of("Contents"), doc.context.register(stream));
  };
  attach(page);
  if (sharedAcrossPages) attach(doc.addPage([300, 300]));

  return { doc, formRef };
}

// -----------------------------------------------------------------------------

group("editing one page leaves the others byte for byte");
{
  const doc = await twoPageDoc();
  const before = pageStreamText(doc, doc.getPage(1));
  check("edit applied", edit(doc, 0, "PAGE ONE TEXT", "PAGE ONE CHANGED").done, true);

  const reopened = await PDFDocument.load(await doc.save());
  check("page 1 changed", pageStreamText(reopened, reopened.getPage(0)), "PAGE ONE CHANGED");
  check("page 2 untouched", pageStreamText(reopened, reopened.getPage(1)), before);
  check("page count kept", reopened.getPageCount(), 2);
}

group("the untouched page comes back identical, dictionary and stream bytes alike");
{
  const original = await furnishedDoc();
  const reference = snapshot(await PDFDocument.load(original), 1);

  const working = await PDFDocument.load(original);
  check("edit applied", edit(working, 0, "PAGE ONE TEXT", "PAGE ONE CHANGED").done, true);
  const after = await PDFDocument.load(await working.save());

  check("page 2 identical", snapshot(after, 1), reference);
  check("page 1 really did change", snapshot(after, 0) !== snapshot(await PDFDocument.load(original), 0), true);

  // The snapshot is only worth what it notices: prove it fails on real damage.
  const damaged = await PDFDocument.load(original);
  const res = damaged.context.lookup(damaged.getPage(1).node.get(PDFName.of("Resources")));
  const xo = damaged.context.lookup(res.get(PDFName.of("XObject")));
  const img = damaged.context.lookup(xo.get(PDFName.of("Im")));
  damaged.context.assign(
    xo.get(PDFName.of("Im")),
    PDFRawStream.of(img.dict, Uint8Array.from([0x00, 0x40, 0x80, 0xfe])),
  );
  check("one flipped pixel is caught", snapshot(damaged, 1) !== reference, true);

  // …and on an inherited attribute, which the page dictionary does not carry.
  const resized = await PDFDocument.load(original);
  const pages = resized.context.lookup(resized.getPage(1).node.get(PDFName.of("Parent")));
  pages.set(PDFName.of("MediaBox"), resized.context.obj([0, 0, 200, 200]));
  resized.getPage(1).node.delete(PDFName.of("MediaBox"));
  check("an inherited page size is compared", snapshot(resized, 1) !== reference, true);
}

group("a deeply nested form is compared, not truncated to a matching ellipsis");
{
  // The fourth review's case: ten forms in a chain, the last one rewritten. The
  // old depth cutoff replaced both versions with "…" and declared them equal.
  const build = async (tail) => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([300, 300]);
    let inner = doc.context.register(PDFRawStream.of(
      doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300] }),
      enc(`BT (${tail}) Tj ET`),
    ));
    for (let i = 0; i < 10; i++) {
      inner = doc.context.register(PDFRawStream.of(
        doc.context.obj({
          Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300],
          Resources: doc.context.obj({ XObject: doc.context.obj({ Fx: inner }) }),
        }),
        enc("q /Fx Do Q"),
      ));
    }
    const resources = doc.context.lookup(page.node.get(PDFName.of("Resources")));
    resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: inner }));
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(enc("q /Fx Do Q"))));
    return PDFDocument.load(await doc.save());
  };

  const before = snapshot(await build("ORIGINAL"), 0);
  const after = snapshot(await build("CHANGED!"), 0);
  check("the difference at depth 11 is seen", before !== after, true);
}

group("a Form XObject keeps its dictionary through a rewrite");
{
  const { doc } = await formDoc();
  check("edit applied", edit(doc, 0, "INSIDE FORM", "FORM REWRITTEN").done, true);

  const saved = await doc.save();
  const reopened = await PDFDocument.load(saved);
  // Find the form again in the reopened document rather than trusting the old ref.
  const page = reopened.getPage(0);
  const resources = reopened.context.lookup(page.node.get(PDFName.of("Resources")));
  const xobjects = reopened.context.lookup(resources.get(PDFName.of("XObject")));
  const form = reopened.context.lookup(xobjects.get(PDFName.of("Fx")));

  check("still a stream", form instanceof PDFRawStream, true);
  check("/Subtype survived", String(form.dict.get(PDFName.of("Subtype"))), "/Form");
  check("/BBox survived", !!form.dict.get(PDFName.of("BBox")), true);
  check("/Resources survived", !!form.dict.get(PDFName.of("Resources")), true);

  const text = findTextRuns(decodePDFRawStream(form).decode()).map((r) => r.text);
  check("text rewritten inside the form", text, ["FORM REWRITTEN"]);
}

group("a form drawn on two pages is refused");
{
  const { doc } = await formDoc({ sharedAcrossPages: true });
  const result = edit(doc, 0, "INSIDE FORM", "SHOULD NOT HAPPEN");
  check("refused", result, { done: false, reason: "refused: shared" });

  const reopened = await PDFDocument.load(await doc.save());
  const resources = reopened.context.lookup(reopened.getPage(0).node.get(PDFName.of("Resources")));
  const xobjects = reopened.context.lookup(resources.get(PDFName.of("XObject")));
  const form = reopened.context.lookup(xobjects.get(PDFName.of("Fx")));
  check("form left alone", findTextRuns(decodePDFRawStream(form).decode()).map((r) => r.text), ["INSIDE FORM"]);
}

group("a stream carrying an inline image is never written to");
{
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const body = Uint8Array.from([
    ...enc("q BI /W 2 /H 2 ID "), 0x45, 0x49, 0x00, 0x41, ...enc(" EI Q BT (REAL TEXT) Tj ET"),
  ]);
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(body)));

  const units = collectContent(doc, page);
  check("unit refused for writing", units[0].shared, true);
  check("but still readable", edit(doc, 0, "REAL TEXT", "NOPE"), { done: false, reason: "refused: shared" });
}

group("bytes above 0x7F survive a real save and reload");
{
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const body = Uint8Array.from([
    ...enc("q "), 0xff, 0x80, 0xe9, ...enc(" Q BT (TARGET) Tj ET q "), 0x9f, ...enc(" Q"),
  ]);
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(body)));

  check("edit applied", edit(doc, 0, "TARGET", "REPLACED").done, true);

  const reopened = await PDFDocument.load(await doc.save());
  const stream = reopened.context.lookup(reopened.getPage(0).node.get(PDFName.of("Contents")));
  const out = decodePDFRawStream(stream).decode();
  check("0xFF 0x80 0xE9 intact", [out[2], out[3], out[4]], [0xff, 0x80, 0xe9]);
  check("0x9F intact", [...out].includes(0x9f), true);
  check("text replaced", findTextRuns(out).map((r) => r.text), ["REPLACED"]);
}
