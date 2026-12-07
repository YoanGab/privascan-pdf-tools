/**
 * The three corruption paths named in the third review, each reproduced first and
 * then asserted closed.
 */
import { check, group, LIB } from "./harness.mjs";
import { PDFDocument, PDFName, PDFRawStream, StandardFonts } from "pdf-lib";

const { collectContent } = await import(`${LIB}/content.js`);
const { findTextRuns } = await import(`${LIB}/surgery.js`);
const { encodeSimple, graphicsStateUnsafe, parseCMap, simpleEncoding } = await import(`${LIB}/fonts.js`);

const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));

group("a /Differences encoding is never treated as plain");
{
  const built = await PDFDocument.create();
  const page = built.addPage([300, 300]);
  const helv = await built.embedFont(StandardFonts.Helvetica);
  page.drawText("x", { x: 1, y: 1, size: 10, font: helv });

  // The font from the review: /Differences swaps A and B, so writing back the byte
  // for "A" renders a B. The old page-text heuristic accepted this.
  const swapped = built.context.obj({
    Type: "Font", Subtype: "TrueType", BaseFont: "Helvetica",
    Encoding: built.context.obj({
      Type: "Encoding",
      Differences: built.context.obj([65, "B", 66, "A"]),
    }),
  });
  const resources = built.context.lookup(page.node.get(PDFName.of("Resources")));
  const fonts = built.context.lookup(resources.get(PDFName.of("Font")));
  fonts.set(PDFName.of("Swapped"), built.context.register(swapped));

  // Saved and reloaded: pdf-lib only materialises a standard font's dictionary on
  // save, and the check reads that dictionary.
  const doc = await PDFDocument.load(await built.save());
  const live = doc.context.lookup(doc.getPage(0).node.get(PDFName.of("Resources")));
  const liveFonts = doc.context.lookup(live.get(PDFName.of("Font")));
  const plainName = [...liveFonts.entries()]
    .map(([key]) => key.asString().replace(/^\//, ""))
    .find((name) => name !== "Swapped");

  check("swapped encoding refused", simpleEncoding(doc, live, "Swapped"), null);
  check("standard font named", simpleEncoding(doc, live, plainName), "WinAnsiEncoding");
}

group("only the standard encodings count as proven");
{
  const doc = await PDFDocument.create();
  const make = (dict) => {
    const resources = doc.context.obj({ Font: doc.context.obj({ F: doc.context.register(doc.context.obj(dict)) }) });
    return simpleEncoding(doc, resources, "F");
  };
  check("WinAnsi", make({ Type: "Font", Subtype: "Type1", Encoding: "WinAnsiEncoding" }), "WinAnsiEncoding");
  check("MacRoman is named, not conflated with Latin-1", make({ Type: "Font", Subtype: "Type1", Encoding: "MacRomanEncoding" }), "MacRomanEncoding");
  // The built-in encoding lives inside the embedded font programme, which is never
  // read here — so nothing about it is proven and it must not be written to.
  check("built-in (no /Encoding) refused", make({ Type: "Font", Subtype: "Type1" }), null);
  check("Type0 refused", make({ Type: "Font", Subtype: "Type0", Encoding: "Identity-H" }), null);
  check("unknown named encoding refused", make({ Type: "Font", Subtype: "Type1", Encoding: "MadeUpEncoding" }), null);
}

group("each encoding is written in its own bytes, or refused");
{
  // The fourth review's case: "é" is 0xE9 in WinAnsi and 0x8E in MacRoman. Writing
  // the first for the second rendered "È" with nothing said.
  check("WinAnsi carries the accents", [...encodeSimple("é", "WinAnsiEncoding").bytes], [0xe9]);
  check("and its 0x80-0x9F range", [...encodeSimple("€’—", "WinAnsiEncoding").bytes], [0x80, 0x92, 0x97]);
  check("MacRoman refuses what it does not agree on", encodeSimple("é", "MacRomanEncoding").missing, ["é"]);
  check("but writes ASCII", [...encodeSimple("Total", "MacRomanEncoding").bytes], [84, 111, 116, 97, 108]);
  // StandardEncoding puts typographic quotes on these two ASCII codes.
  check("StandardEncoding refuses the quotes", encodeSimple("it's", "StandardEncoding").missing, ["'"]);
  check("no proven encoding writes nothing", encodeSimple("A", null).missing, ["A"]);
}

group("an ExtGState that redefines the font makes the run unwritable");
{
  const doc = await PDFDocument.create();
  const resources = doc.context.obj({
    ExtGState: doc.context.obj({
      GSfont: doc.context.register(doc.context.obj({ Type: "ExtGState", Font: doc.context.obj([1, 12]) })),
      GShidden: doc.context.register(doc.context.obj({ Type: "ExtGState", ca: 0 })),
      GSplain: doc.context.register(doc.context.obj({ Type: "ExtGState", LW: 2 })),
      GSshown: doc.context.register(doc.context.obj({ Type: "ExtGState", ca: 1 })),
    }),
  });

  check("no gs at all is fine", graphicsStateUnsafe(doc, { graphicsStates: [] }, { resources }), false);
  check("a harmless one is fine", graphicsStateUnsafe(doc, { graphicsStates: ["GSplain"] }, { resources }), false);
  check("/Font refuses", graphicsStateUnsafe(doc, { graphicsStates: ["GSfont"] }, { resources }), true);
  check("zero alpha refuses", graphicsStateUnsafe(doc, { graphicsStates: ["GShidden"] }, { resources }), true);
  check("an unresolvable name refuses", graphicsStateUnsafe(doc, { graphicsStates: ["GSmissing"] }, { resources }), true);

  // And the tokenizer must actually report the name, with q/Q scoping.
  const runs = findTextRuns(enc("BT /F1 12 Tf /GSfont gs (x) Tj ET"));
  check("the name reaches the run", runs[0].graphicsStates, ["GSfont"]);
  const scoped = findTextRuns(enc("q /GSfont gs Q BT /F1 12 Tf (x) Tj ET"));
  check("and Q takes it back off", scoped[0].graphicsStates, []);

  // Refusing more than necessary is its own defect: an explicit Tf settles the font,
  // and alpha is a value whose last setting wins.
  const restored = findTextRuns(enc("BT /GSfont gs /F1 12 Tf (x) Tj ET"));
  check("a Tf after the gs clears the doubt", restored[0].graphicsStatesAfterFont, []);
  check("so the line is allowed", graphicsStateUnsafe(doc, restored[0], { resources }), false);
  check("ca 0 then ca 1 is visible again", graphicsStateUnsafe(doc, { graphicsStates: ["GShidden", "GSshown"] }, { resources }), false);
  check("but the other way round is not", graphicsStateUnsafe(doc, { graphicsStates: ["GSshown", "GShidden"] }, { resources }), true);
}

group("a graphics state applied outside a form reaches inside it");
{
  // The fifth review's case: `/GShidden gs /Fx Do` renders the form's text at zero
  // alpha, but nothing inside the form says so — it was offered as editable text.
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);

  const form = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300] }),
    enc("BT /F1 12 Tf (INVISIBLE) Tj ET"),
  ));
  const resources = doc.context.lookup(page.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: form }));
  resources.set(PDFName.of("ExtGState"), doc.context.obj({
    GShidden: doc.context.register(doc.context.obj({ Type: "ExtGState", ca: 0 })),
  }));
  page.node.set(PDFName.of("Contents"), doc.context.register(
    doc.context.flateStream(enc("q /GShidden gs /Fx Do Q")),
  ));

  const unit = collectContent(doc, page).find((u) => !u.isPage);
  check("the form was collected", !!unit, true);
  check("and it knows what state it ran under", unit.gsFrames.map((f) => f.names), [["GShidden"]]);
  check("which the guard refuses", graphicsStateUnsafe(doc, { graphicsStates: [], renderMode: 0 }, unit), true);
}

group("a form reached only through an appearance's Do counts as shared");
{
  const doc = await PDFDocument.create();
  const first = doc.addPage([300, 300]);
  const second = doc.addPage([300, 300]);

  const inner = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50] }),
    enc("BT (SHARED) Tj ET"),
  ));

  // Drawn directly on page one…
  const resources = doc.context.lookup(first.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: inner }));
  first.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(enc("q /Fx Do Q"))));

  // …and reached on page two only through an appearance that invokes it with Do,
  // which the previous count did not follow.
  const appearance = doc.context.register(PDFRawStream.of(
    doc.context.obj({
      Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50],
      Resources: doc.context.obj({ XObject: doc.context.obj({ Fx: inner }) }),
    }),
    enc("q /Fx Do Q"),
  ));
  second.node.set(PDFName.of("Annots"), doc.context.obj([
    doc.context.obj({ Type: "Annot", Subtype: "Stamp", Rect: [0, 0, 100, 50], AP: doc.context.obj({ N: appearance }) }),
  ]));

  const form = collectContent(doc, first).find((u) => !u.isPage);
  check("the form was found", !!form, true);
  check("and marked shared", form?.shared, true);
}

group("the graphics state is one running value across the whole chain");
{
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const extg = doc.context.obj({
    GSfont: doc.context.register(doc.context.obj({ Type: "ExtGState", Font: doc.context.obj([1, 12]) })),
    GShidden: doc.context.register(doc.context.obj({ Type: "ExtGState", ca: 0 })),
    GSshown: doc.context.register(doc.context.obj({ Type: "ExtGState", ca: 1 })),
    GSnoStroke: doc.context.register(doc.context.obj({ Type: "ExtGState", CA: 0 })),
  });

  // A repeated name is a repeated event. Deduplicating it lost the occurrence that
  // came *after* the Tf, and the line was then edited with the wrong font.
  const twice = findTextRuns(enc("BT /GSfont gs /F1 12 Tf /GSfont gs (x) Tj ET"));
  check("both occurrences are kept", twice[0].graphicsStates, ["GSfont", "GSfont"]);
  check("and the later one still counts", twice[0].graphicsStatesAfterFont, ["GSfont"]);
  check("so the line is refused", graphicsStateUnsafe(doc, twice[0], { resources: doc.context.obj({ ExtGState: extg }) }), true);

  // Stroke-only text under CA 0 paints nothing at all.
  const stroked = findTextRuns(enc("BT 1 Tr /F1 12 Tf /GSnoStroke gs (x) Tj ET"));
  check("outline-only text at zero stroke alpha is invisible",
    graphicsStateUnsafe(doc, stroked[0], { resources: doc.context.obj({ ExtGState: extg }) }), true);
  // …but filled text does not care about the stroke alpha.
  const filled = findTextRuns(enc("BT /F1 12 Tf /GSnoStroke gs (x) Tj ET"));
  check("filled text is unaffected by it",
    graphicsStateUnsafe(doc, filled[0], { resources: doc.context.obj({ ExtGState: extg }) }), false);

  // A form whose own Tf names a font is safe even under an outer /ExtGState /Font,
  // and an outer ca 0 cancelled inside the form is visible again.
  const resources = doc.context.lookup(page.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("ExtGState"), extg);
  const form = doc.context.register(PDFRawStream.of(
    doc.context.obj({
      Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300],
      Resources: doc.context.obj({ ExtGState: extg }),
    }),
    enc("BT /F1 12 Tf /GSshown gs (INSIDE) Tj ET"),
  ));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: form }));
  page.node.set(PDFName.of("Contents"), doc.context.register(
    doc.context.flateStream(enc("q /GSfont gs /GShidden gs /Fx Do Q")),
  ));

  const unit = collectContent(doc, page).find((u) => !u.isPage);
  const run = findTextRuns(unit.bytes).find((r) => r.text === "INSIDE");
  check("the chain reached the form", unit.gsFrames.map((f) => f.names), [["GSfont", "GShidden"]]);
  check("its own Tf and its own ca 1 make it safe", graphicsStateUnsafe(doc, run, unit), false);
}

group("a form six appearances deep is still counted");
{
  // The fifth review's case: the count gave up after four levels, so a form reached
  // through a longer chain of appearances looked unused and rewriting it changed a
  // signature's look on another page. The walk is now bounded by cycle detection.
  const doc = await PDFDocument.create();
  const first = doc.addPage([300, 300]);
  const second = doc.addPage([300, 300]);

  const inner = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50] }),
    enc("BT (DEEP) Tj ET"),
  ));

  const resources = doc.context.lookup(first.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: inner }));
  first.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(enc("q /Fx Do Q"))));

  let chain = inner;
  for (let i = 0; i < 6; i++) {
    chain = doc.context.register(PDFRawStream.of(
      doc.context.obj({
        Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50],
        Resources: doc.context.obj({ XObject: doc.context.obj({ Fx: chain }) }),
      }),
      enc("q /Fx Do Q"),
    ));
  }
  second.node.set(PDFName.of("Annots"), doc.context.obj([
    doc.context.obj({ Type: "Annot", Subtype: "Stamp", Rect: [0, 0, 100, 50], AP: doc.context.obj({ N: chain }) }),
  ]));

  const form = collectContent(doc, first).find((u) => !u.isPage);
  check("the form was found", !!form, true);
  check("and marked shared through six levels", form?.shared, true);
}

group("text nested deeply is found, not reported as absent");
{
  // The collection stopped at a fixed depth, so a document whose only text sat
  // inside ten nested forms reported no text at all — and the interface then told
  // the reader their file was a scan, which was simply untrue.
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);

  let inner = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300] }),
    enc("BT /F1 12 Tf (BURIED) Tj ET"),
  ));
  for (let i = 0; i < 12; i++) {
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

  const units = collectContent(doc, page);
  const found = units.flatMap((u) => findTextRuns(u.bytes).map((r) => r.text));
  check("the text is reached", found.includes("BURIED"), true);
  check("and nothing was cut short", Boolean(units.truncated), false);
}

group("a form that invokes itself terminates");
{
  // Without a cycle guard on the chain, removing the depth limit would recurse to
  // the runaway ceiling instead of stopping where the loop actually closes.
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  const form = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: [0, 0, 300, 300] }),
    enc("q /Fx Do Q BT (LOOP) Tj ET"),
  ));
  // Its own resources name itself.
  doc.context.lookup(form).dict.set(PDFName.of("Resources"), doc.context.obj({ XObject: doc.context.obj({ Fx: form }) }));
  const resources = doc.context.lookup(page.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: form }));
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(enc("q /Fx Do Q"))));

  const units = collectContent(doc, page);
  check("it returned at all", units.length > 1, true);
  check("having found the text once", units.filter((u) => !u.isPage).length, 1);
}

group("a mixed codespace is refused, not encoded at a guessed width");
{
  const mixed = parseCMap(
    "2 begincodespacerange <00> <80> <8140> <FFFF> endcodespacerange " +
    "1 beginbfchar <41> <0041> endbfchar",
  );
  check("flagged", mixed.mixed, true);

  const single = parseCMap("1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0041> endbfchar");
  check("a single width is fine", single.mixed, false);
  check("and one byte wide", single.bytes, 1);
}

group("a CMap that inherits from another one is refused");
{
  const borrowed = parseCMap(
    "/Identity-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange " +
    "1 beginbfchar <0041> <0041> endbfchar",
  );
  // Parsing still yields a map — the point is that it must not be trusted.
  check("the fragment parsed", borrowed.codeToChar.size, 1);
  check("but is flagged as incomplete", borrowed.external, true);

  const complete = parseCMap("1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0041> <0041> endbfchar");
  check("a self-contained CMap is not", complete.external, false);
}

group("an inline image opening the stream is still caught");
{
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  // Starts on BI, and its pixel data carries a forged `EI ... (PIXEL) Tj`.
  const body = Uint8Array.from([
    ...enc("BI /W 4 /H 1 /BPC 8 /CS /G ID "),
    0x00, 0x45, 0x49, 0x20, ...enc("(PIXEL) Tj"), 0x00,
    ...enc(" EI Q BT (REAL) Tj ET"),
  ]);
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(body)));

  const units = collectContent(doc, page);
  check("refused for writing", units[0].shared, true);
}

group("a form used by an annotation appearance counts as shared");
{
  const doc = await PDFDocument.create();
  const first = doc.addPage([300, 300]);
  const second = doc.addPage([300, 300]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);

  const formDict = doc.context.obj({
    Type: "XObject", Subtype: "Form", BBox: [0, 0, 100, 50],
    Resources: doc.context.obj({ Font: doc.context.obj({ Helv: helv.ref }) }),
  });
  const formRef = doc.context.register(PDFRawStream.of(formDict, enc("BT /Helv 10 Tf (SHARED) Tj ET")));

  // Drawn on page one…
  const resources = doc.context.lookup(first.node.get(PDFName.of("Resources")));
  resources.set(PDFName.of("XObject"), doc.context.obj({ Fx: formRef }));
  first.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream(enc("q /Fx Do Q"))));

  // …and reused as an annotation's appearance on page two.
  second.node.set(PDFName.of("Annots"), doc.context.obj([
    doc.context.obj({ Type: "Annot", Subtype: "Stamp", Rect: [0, 0, 100, 50], AP: doc.context.obj({ N: formRef }) }),
  ]));

  const units = collectContent(doc, first);
  const form = units.find((u) => !u.isPage);
  check("the form was found", !!form, true);
  check("and marked shared", form?.shared, true);
}
