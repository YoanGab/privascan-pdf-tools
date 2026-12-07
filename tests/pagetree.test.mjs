/**
 * Reordering pages must not quietly cost the document everything that lives
 * outside its page tree — the loss the fourth review measured.
 */
import { check, group, LIB } from "./harness.mjs";
import { PDFDocument, PDFName, PDFRawStream, PDFString, StandardFonts } from "pdf-lib";
import { inflateSync } from "node:zlib";

const enc = (t) => Uint8Array.from([...t].map((c) => c.charCodeAt(0)));

const { carriedFeatures, rearrangePages } = await import(`${LIB}/pagetree.js`);

/** Three pages, plus a title, a form, a bookmark tree and an attachment. */
async function furnished() {
  const built = await PDFDocument.create();
  const font = await built.embedFont(StandardFonts.Helvetica);
  for (const label of ["ONE", "TWO", "THREE"]) {
    built.addPage([300, 300]).drawText(label, { x: 20, y: 200, size: 12, font });
  }
  built.setTitle("A document with things in it");
  await built.attach(Uint8Array.from([1, 2, 3]), "note.bin");

  const catalog = built.catalog;

  // Real ones, pointing at real pages. The first version of this fixture used an
  // empty /Fields and an empty /Outlines, so it proved nothing: a bookmark that
  // targets a page is exactly what keeps that page alive through a collection.
  const pageRef = (i) => built.getPage(i).ref;
  const widget = built.context.register(built.context.obj({
    Type: "Annot", Subtype: "Widget", FT: "Tx", T: "champ", Rect: [10, 10, 100, 30],
    P: pageRef(1),
  }));
  built.getPage(1).node.set(PDFName.of("Annots"), built.context.obj([widget]));
  catalog.set(PDFName.of("AcroForm"), built.context.obj({ Fields: built.context.obj([widget]) }));

  const second = built.context.register(built.context.obj({
    Title: "Vers la page deux", Dest: built.context.obj([pageRef(1), "Fit"]),
  }));
  const first = built.context.register(built.context.obj({
    Title: "Vers la page une", Dest: built.context.obj([pageRef(0), "Fit"]), Next: second,
  }));
  catalog.set(PDFName.of("Outlines"), built.context.register(
    built.context.obj({ Type: "Outlines", First: first, Last: second, Count: 2 }),
  ));

  catalog.set(PDFName.of("Names"), built.context.obj({
    Dests: built.context.obj({
      Names: built.context.obj(["deux", built.context.obj([pageRef(1), "Fit"])]),
    }),
  }));

  catalog.set(PDFName.of("PageLabels"), built.context.obj({
    Nums: built.context.obj([0, built.context.obj({ S: "r" }), 1, built.context.obj({ S: "D", St: 7 })]),
  }));

  return PDFDocument.load(await built.save());
}

/**
 * True when `text` is still findable anywhere in the saved bytes.
 *
 * pdf-lib writes strings as hex, so a plain scan of the file finds nothing and
 * would pass on a leak — the decompressed streams have to be searched too.
 */
function leaks(saved, text) {
  const bytes = Buffer.from(saved);
  const raw = bytes.toString("latin1");
  const hex = Buffer.from(text, "latin1").toString("hex").toUpperCase();
  const hit = (s) => s.includes(`(${text})`) || s.toUpperCase().includes(hex);
  if (hit(raw)) return true;
  for (const m of raw.matchAll(/stream\r?\n/g)) {
    const start = m.index + m[0].length;
    const end = raw.indexOf("endstream", start);
    try { if (hit(inflateSync(bytes.subarray(start, end)).toString("latin1"))) return true; } catch { /* not flate */ }
  }
  return false;
}

/** The labels a document actually assigns, page by page. */
function labelsOf(doc) {
  const nums = doc.context.lookup(
    doc.context.lookup(doc.catalog.get(PDFName.of("PageLabels")))?.get(PDFName.of("Nums")),
  );
  if (!nums) return null;
  const flat = nums.asArray();
  const out = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const rule = doc.context.lookup(flat[i + 1]);
    out.push([
      doc.context.lookup(flat[i]).asNumber(),
      rule.get(PDFName.of("S"))?.asString?.() ?? "",
      rule.get(PDFName.of("St"))?.asNumber?.() ?? 1,
    ]);
  }
  return out;
}

group("what a document carries beyond its pages is named");
{
  const doc = await furnished();
  const carried = carriedFeatures(doc).sort();
  check("all of them are seen", carried,
    ["attachments", "bookmarks", "formFields", "metadata", "namedDestinations", "pageLabels"]);

  // A document with genuinely nothing. Note that anything pdf-lib writes carries a
  // /Producer of its own, so "nothing" has to be constructed deliberately.
  const bare = await PDFDocument.create();
  bare.addPage([100, 100]);
  const reloaded = await PDFDocument.load(await bare.save());
  reloaded.context.trailerInfo.Info = undefined;
  check("a document with nothing carries nothing", carriedFeatures(reloaded), []);
}

group("reordering keeps the form, the bookmarks, the attachment and the title");
{
  const doc = await furnished();
  rearrangePages(doc, [{ index: 2 }, { index: 0, rotation: 90 }]);
  const out = await PDFDocument.load(await doc.save());

  check("the dropped page is gone", out.getPageCount(), 2);
  check("the rotation was applied", out.getPage(1).getRotation().angle, 90);
  check("still carries everything", carriedFeatures(out).sort(),
    ["attachments", "bookmarks", "formFields", "metadata", "namedDestinations", "pageLabels"]);
  check("the title survived", out.getTitle(), "A document with things in it");
}

group("a deleted page is gone from the bytes, not merely off the list");
{
  const doc = await furnished();
  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);   // "TWO" dropped
  const saved = await doc.save();

  check("the dropped page left no trace", leaks(saved, "TWO"), false);
  // The search has to be able to find it, or the assertion above proves nothing.
  check("and the same search does find it before deletion", leaks(await (await furnished()).save(), "TWO"), true);

  // Deleting pages must not take the rest of the document with it.
  const out = await PDFDocument.load(saved);
  check("the kept pages are still there", out.getPageCount(), 2);
  check("and everything else survived", carriedFeatures(out).includes("attachments"), true);
}

group("a bookmark pointing at the deleted page does not keep it alive");
{
  // The fifth review's case. A dropped page still named by an outline item or a
  // form field stays reachable from the catalogue, so the collector spares it and
  // every byte of it is written out again.
  const doc = await furnished();
  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const saved = await doc.save();
  check("the deleted page left no trace", leaks(saved, "TWO"), false);

  const out = await PDFDocument.load(saved);
  const outlines = out.context.lookup(out.catalog.get(PDFName.of("Outlines")));
  const second = out.context.lookup(out.context.lookup(outlines.get(PDFName.of("First"))).get(PDFName.of("Next")));
  check("the bookmark keeps its title", second.get(PDFName.of("Title")).decodeText(), "Vers la page deux");
  check("but no longer has a destination", second.get(PDFName.of("Dest")), undefined);

  const acro = out.context.lookup(out.catalog.get(PDFName.of("AcroForm")));
  check("the field on the deleted page is gone", out.context.lookup(acro.get(PDFName.of("Fields"))).asArray().length, 0);

  const dests = out.context.lookup(
    out.context.lookup(out.catalog.get(PDFName.of("Names"))).get(PDFName.of("Dests")),
  );
  check("and so is its named destination", out.context.lookup(dests.get(PDFName.of("Names"))).asArray().length, 0);
}

group("every shape of reference to a deleted page is cut");
{
  // The sixth review's cases, each of which kept the page in the file: a field whose
  // widget is a /Kid rather than the field itself, a link annotation on a page that
  // is *kept*, a bookmark reaching the page through a named destination, and an
  // outline longer than the old 512-item cap.
  const shapes = {
    async "widget under /Kids"(doc, deadRef) {
      const kid = doc.context.register(doc.context.obj({ Subtype: "Widget", Rect: [0, 0, 9, 9], P: deadRef }));
      const alive = doc.context.register(doc.context.obj({ Subtype: "Widget", Rect: [0, 0, 9, 9], P: doc.getPage(0).ref }));
      const parent = doc.context.register(doc.context.obj({ FT: "Tx", T: "parent", Kids: doc.context.obj([kid, alive]) }));
      doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({ Fields: doc.context.obj([parent]) }));
    },
    async "link annotation on a kept page"(doc, deadRef) {
      const link = doc.context.register(doc.context.obj({
        Type: "Annot", Subtype: "Link", Rect: [0, 0, 50, 20],
        Dest: doc.context.obj([deadRef, "Fit"]),
      }));
      doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([link]));
    },
    async "bookmark through a named destination"(doc, deadRef) {
      doc.catalog.set(PDFName.of("Names"), doc.context.obj({
        Dests: doc.context.obj({ Names: doc.context.obj(["gone", doc.context.obj([deadRef, "Fit"])]) }),
      }));
      const item = doc.context.register(doc.context.obj({ Title: "vers gone", Dest: "gone" }));
      doc.catalog.set(PDFName.of("Outlines"), doc.context.register(
        doc.context.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }),
      ));
    },
    async "an article bead anchored on it"(doc, deadRef) {
      const bead = doc.context.register(doc.context.obj({ P: deadRef, R: doc.context.obj([0, 0, 9, 9]) }));
      doc.context.lookup(bead).set(PDFName.of("N"), bead);
      doc.context.lookup(bead).set(PDFName.of("V"), bead);
      const thread = doc.context.register(doc.context.obj({ Type: "Thread", F: bead }));
      doc.catalog.set(PDFName.of("Threads"), doc.context.obj([thread]));
    },
    async "a tagged-structure element on it"(doc, deadRef) {
      const element = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: deadRef }));
      doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(
        doc.context.obj({ Type: "StructTreeRoot", K: doc.context.obj([element]) }),
      ));
    },
    async "an /AA action on a kept annotation"(doc, deadRef) {
      const action = doc.context.register(doc.context.obj({
        S: "GoTo", D: doc.context.obj([deadRef, "Fit"]),
      }));
      const annot = doc.context.register(doc.context.obj({
        Type: "Annot", Subtype: "Link", Rect: doc.context.obj([0, 0, 9, 9]),
        AA: doc.context.obj({ E: action }),
      }));
      doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([annot]));
    },
    async "an outline longer than any fixed cap"(doc, deadRef) {
      let next = null;
      let first = null;
      for (let i = 0; i < 600; i++) {
        const item = doc.context.register(doc.context.obj({
          Title: `item ${i}`,
          // Only the very last one points at the doomed page.
          ...(i === 599 ? { Dest: doc.context.obj([deadRef, "Fit"]) } : {}),
        }));
        if (next) doc.context.lookup(next).set(PDFName.of("Next"), item);
        else first = item;
        next = item;
      }
      doc.catalog.set(PDFName.of("Outlines"), doc.context.register(
        doc.context.obj({ Type: "Outlines", First: first, Last: next, Count: 600 }),
      ));
    },
  };

  for (const [label, attach] of Object.entries(shapes)) {
    const doc = await furnished();
    await attach(doc, doc.getPage(1).ref);
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    check(label, leaks(await doc.save(), "TWO"), false);
  }
}

group("an article thread comes out valid or not at all");
{
  // A bead must name the page it sits on, so one whose page has gone cannot just
  // lose its /P — that is an invalid bead, which the leak test did not notice.
  const doc = await furnished();
  const deadRef = doc.getPage(1).ref;
  const keptRef = doc.getPage(0).ref;

  const onKept = doc.context.register(doc.context.obj({ P: keptRef, R: doc.context.obj([0, 0, 9, 9]) }));
  const onDead = doc.context.register(doc.context.obj({ P: deadRef, R: doc.context.obj([0, 0, 9, 9]) }));
  for (const [a, b] of [[onKept, onDead], [onDead, onKept]]) {
    doc.context.lookup(a).set(PDFName.of("N"), b);
    doc.context.lookup(b).set(PDFName.of("V"), a);
  }
  const thread = doc.context.register(doc.context.obj({ Type: "Thread", F: onKept }));
  doc.catalog.set(PDFName.of("Threads"), doc.context.obj([thread]));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const threads = out.context.lookup(out.catalog.get(PDFName.of("Threads")));
  check("the thread survives", threads.asArray().length, 1);

  const firstRef = out.context.lookup(threads.asArray()[0]).get(PDFName.of("F"));
  const first = out.context.lookup(firstRef);
  check("its first bead still names a page", first.get(PDFName.of("P")) !== undefined, true);
  // One bead left, so the ring must close *on that bead*. Asserting only that /N
  // and /V matched each other would have passed on two links to something else.
  check("the ring closes on it", String(first.get(PDFName.of("N"))), String(firstRef));
  check("in both directions", String(first.get(PDFName.of("V"))), String(firstRef));
  check("the deleted page left no trace", leaks(await doc.save(), "TWO"), false);
}

group("threads in every shape come out valid or refuse");
{
  /** Builds a thread whose beads sit on the pages named, in order. */
  const threaded = async (indices) => {
    const doc = await furnished();
    const beads = indices.map((i) => doc.context.register(doc.context.obj({
      P: doc.getPage(i).ref, R: doc.context.obj([0, 0, 9, 9]),
    })));
    beads.forEach((ref, i) => {
      doc.context.lookup(ref).set(PDFName.of("N"), beads[(i + 1) % beads.length]);
      doc.context.lookup(ref).set(PDFName.of("V"), beads[(i - 1 + beads.length) % beads.length]);
    });
    doc.catalog.set(PDFName.of("Threads"), doc.context.obj([
      doc.context.register(doc.context.obj({ Type: "Thread", F: beads[0] })),
    ]));
    return { doc, beads };
  };

  // Every bead on the doomed page: the thread has nothing left to be.
  {
    const { doc } = await threaded([1]);
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    const threads = doc.context.lookup(doc.catalog.get(PDFName.of("Threads")));
    check("an emptied thread is dropped", threads.asArray().length, 0);
    check("and leaves no trace", leaks(await doc.save(), "TWO"), false);
  }

  // /F naming the bead that is about to go: it has to move, not dangle.
  {
    const { doc } = await threaded([1, 0]);
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    const threads = doc.context.lookup(doc.catalog.get(PDFName.of("Threads")));
    const first = doc.context.lookup(doc.context.lookup(threads.asArray()[0]).get(PDFName.of("F")));
    check("/F moves to the survivor", first.get(PDFName.of("P")) !== undefined, true);
    check("no trace either", leaks(await doc.save(), "TWO"), false);
  }

  // A bead with no /P was already invalid; keeping it would hand back a document no
  // better than the one this code exists to avoid.
  {
    const { doc, beads } = await threaded([0, 1]);
    doc.context.lookup(beads[0]).delete(PDFName.of("P"));
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    const threads = doc.context.lookup(doc.catalog.get(PDFName.of("Threads")));
    check("the invalid bead went too", threads.asArray().length, 0);
  }
}

group("private application data is never quietly discarded");
{
  // /PieceInfo holds data belonging to whatever program wrote it. Nothing here knows
  // what it means, so a reference inside it is not something to delete — the
  // operation is refused instead, and the data stays exactly as it was.
  //
  // The keys below are the ones the walker handles *elsewhere*: /A is an action on
  // an annotation, /Kids a list of fields. Inside private data they mean whatever
  // that application decided, which is why handling keys by name rather than by the
  // kind of dictionary they sit in was wrong.
  const shapes = {
    "an opaque reference": (d, deadRef) => d.context.obj({ Ref: deadRef }),
    "a key called /A": (d, deadRef) => d.context.obj({ A: deadRef }),
    "a key called /Kids": (d, deadRef) => d.context.obj({ Kids: d.context.obj([deadRef]) }),
  };

  for (const [label, build] of Object.entries(shapes)) {
    const doc = await furnished();
    const deadRef = doc.getPage(1).ref;
    const before = doc.context.obj({ LastModified: "D:20200101", Private: build(doc, deadRef) });
    doc.getPage(0).node.set(PDFName.of("PieceInfo"), doc.context.obj({ SomeApp: before }));

    let code = null;
    try { rearrangePages(doc, [{ index: 0 }, { index: 2 }]); } catch (err) { code = err.code; }
    check(`${label}: refused`, code, "cannotDeletePage");

    // Deep equality, not "the key is still there": the earlier assertion passed
    // while the contents had been emptied out.
    const kept = doc.context.lookup(doc.getPage(0).node.get(PDFName.of("PieceInfo")));
    const app = doc.context.lookup(kept?.get(PDFName.of("SomeApp")));
    const priv = doc.context.lookup(app?.get(PDFName.of("Private")));
    check(`${label}: intact`, String(priv), String(build(doc, deadRef)));
  }
}

group("standard structures are handled, not refused");
{
  // Each of these made deletion fail outright — a tagged PDF, a form with a
  // calculation order, an action chain. Refusing a whole class of real documents is
  // not a safe default, it is a broken feature.
  const shapes = {
    "a structure element straight under /K"(doc, deadRef) {
      const element = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: deadRef }));
      doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(
        doc.context.obj({ Type: "StructTreeRoot", K: element }),
      ));
    },
    "a tagged PDF's /ParentTree"(doc, deadRef) {
      const element = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: deadRef }));
      doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(doc.context.obj({
        Type: "StructTreeRoot",
        K: doc.context.obj([element]),
        ParentTree: doc.context.obj({ Nums: doc.context.obj([0, doc.context.obj([element])]) }),
      })));
    },
    "an AcroForm calculation order"(doc, deadRef) {
      const field = doc.context.register(doc.context.obj({ FT: "Tx", T: "calc", P: deadRef }));
      doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({
        Fields: doc.context.obj([field]), CO: doc.context.obj([field]),
      }));
    },
    "a structure element named only by /IDTree"(doc, deadRef) {
      const element = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: deadRef, ID: "e1" }));
      doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(doc.context.obj({
        Type: "StructTreeRoot",
        IDTree: doc.context.obj({ Names: doc.context.obj(["e1", element]) }),
      })));
    },
    "a page's own /AA action"(doc, deadRef) {
      doc.getPage(0).node.set(PDFName.of("AA"), doc.context.obj({
        O: doc.context.obj({ S: "GoTo", D: doc.context.obj([deadRef, "Fit"]) }),
      }));
    },
    "an outline tied to the structure of the page"(doc, deadRef) {
      const element = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: deadRef }));
      doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(
        doc.context.obj({ Type: "StructTreeRoot", K: doc.context.obj([element]) }),
      ));
      const item = doc.context.register(doc.context.obj({ Title: "vers la structure", SE: element }));
      doc.catalog.set(PDFName.of("Outlines"), doc.context.register(
        doc.context.obj({ Type: "Outlines", First: item, Last: item, Count: 1 }),
      ));
    },
    "an annotation replying to one on the deleted page"(doc, deadRef) {
      const original = doc.context.register(doc.context.obj({
        Type: "Annot", Subtype: "Text", Rect: doc.context.obj([0, 0, 9, 9]), P: deadRef,
      }));
      const reply = doc.context.register(doc.context.obj({
        Type: "Annot", Subtype: "Text", Rect: doc.context.obj([0, 0, 9, 9]), IRT: original,
      }));
      doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([reply]));
    },
    "a name tree of pages"(doc, deadRef) {
      doc.catalog.set(PDFName.of("Names"), doc.context.obj({
        Pages: doc.context.obj({ Names: doc.context.obj(["deux", deadRef]) }),
      }));
    },
    "document scripts whose action leads there"(doc, deadRef) {
      doc.catalog.set(PDFName.of("Names"), doc.context.obj({
        JavaScript: doc.context.obj({
          Names: doc.context.obj(["go", doc.context.obj({ S: "GoTo", D: doc.context.obj([deadRef, "Fit"]) })]),
        }),
      }));
    },
    "an action chain nested two levels deep"(doc, deadRef) {
      const deepest = doc.context.obj({ S: "GoTo", D: doc.context.obj([deadRef, "Fit"]) });
      const middle = doc.context.register(doc.context.obj({
        S: "GoTo", D: doc.context.obj([doc.getPage(0).ref, "Fit"]),
        Next: doc.context.obj([deepest]),
      }));
      doc.catalog.set(PDFName.of("OpenAction"), doc.context.register(doc.context.obj({
        S: "GoTo", D: doc.context.obj([doc.getPage(0).ref, "Fit"]),
        Next: doc.context.obj([middle]),
      })));
    },
    "an action chain given as an array"(doc, deadRef) {
      const target = doc.context.obj({ S: "GoTo", D: doc.context.obj([deadRef, "Fit"]) });
      const head = doc.context.register(doc.context.obj({
        S: "GoTo", D: doc.context.obj([doc.getPage(0).ref, "Fit"]),
        Next: doc.context.obj([target]),
      }));
      doc.catalog.set(PDFName.of("OpenAction"), head);
    },
  };

  for (const [label, attach] of Object.entries(shapes)) {
    const doc = await furnished();
    attach(doc, doc.getPage(1).ref);
    let code = null;
    let saved = null;
    try { rearrangePages(doc, [{ index: 0 }, { index: 2 }]); saved = await doc.save(); }
    catch (err) { code = err.code ?? err.message; }
    check(`${label}: succeeds`, code, null);
    check(`${label}: no leak`, saved ? leaks(saved, "TWO") : "not saved", false);
  }
}

group("cutting a reference does not damage what held it");
{
  // Taking the dead page out of the destination array `[page /Fit]` leaves `[/Fit]`,
  // which is not a destination but a broken one. The key that holds it goes instead.
  const doc = await furnished();
  const deadRef = doc.getPage(1).ref;
  const action = doc.context.register(doc.context.obj({ S: "GoTo", D: doc.context.obj([deadRef, "Fit"]) }));
  const annot = doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Link", Rect: doc.context.obj([0, 0, 9, 9]), AA: doc.context.obj({ E: action }),
  }));
  doc.getPage(0).node.set(PDFName.of("Annots"), doc.context.obj([annot]));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const kept = out.context.lookup(out.getPage(0).node.get(PDFName.of("Annots"))).asArray()[0];
  const live = out.context.lookup(kept);
  check("the annotation survives", !!live, true);

  // The earlier assertion only asked that the destination array was not truncated,
  // which a GoTo action stripped of its required /D also satisfies. What has to be
  // true is that no action is left that a reader cannot follow.
  const aa = out.context.lookup(live.get(PDFName.of("AA")));
  const remaining = out.context.lookup(aa?.get(PDFName.of("E")));
  check("the whole action went, not just its target", remaining, undefined);
  check("and the empty /AA went with it", aa, undefined);
}

group("a name tree keeps its key types and survives a cycle");
{
  const doc = await furnished();
  const deadRef = doc.getPage(1).ref;
  const dests = doc.context.register(doc.context.obj({
    Names: doc.context.obj([
      PDFString.of("aaa"), doc.context.obj([doc.getPage(0).ref, "Fit"]),
      PDFString.of("zzz"), doc.context.obj([deadRef, "Fit"]),
    ]),
  }));
  doc.catalog.set(PDFName.of("Names"), doc.context.obj({ Dests: dests }));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const tree = out.context.lookup(out.context.lookup(out.catalog.get(PDFName.of("Names"))).get(PDFName.of("Dests")));
  const limits = out.context.lookup(tree.get(PDFName.of("Limits")));
  // A name tree is keyed by strings; rebuilding the bounds through context.obj()
  // turned them into /Names, a different type that a reader will not match.
  check("the bounds are still strings", limits.asArray().every((v) => typeof v.decodeText === "function"), true);
  check("and describe what is left", limits.asArray().map((v) => v.decodeText()), ["aaa", "aaa"]);
}

group("a page nothing can unlink is refused, not silently kept");
{
  // The safety net. /Info is reachable from the trailer but not from the catalogue,
  // so the sweep cannot see it — exactly the situation every review kept finding in
  // a different guise. The operation fails rather than returning a document whose
  // deleted page is still inside it.
  const doc = await furnished();
  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  info.set(PDFName.of("Stuck"), doc.getPage(1).ref);

  let message = null;
  try { rearrangePages(doc, [{ index: 0 }, { index: 2 }]); } catch (err) { message = err.message; }
  check("it says so rather than lying", /still referenced/.test(String(message)), true);
}

group("page numbering follows its pages");
{
  // Pages labelled i, 7, 8. Reordering to [THREE, ONE] must give 8 then i — the
  // tree keys page indices, so leaving it alone renames every page it covers.
  const doc = await furnished();
  check("before: i, then 7 onwards", labelsOf(doc), [[0, "/r", 1], [1, "/D", 7]]);

  rearrangePages(doc, [{ index: 2 }, { index: 0 }]);
  const out = await PDFDocument.load(await doc.save());
  check("after: 8 first, i second", labelsOf(out), [[0, "/D", 8], [1, "/r", 1]]);
}

group("a form only the deleted page drew is left in place, not removed");
{
  // Removing the declaration meant proving that nothing draws it, and that proof
  // needs a complete list of every way a PDF can draw a form — patterns, Type 3
  // glyphs, soft masks through `gs`, escaped names. Four rounds of review found four
  // more, each one blanking content on a page that was kept.
  //
  // So the content survives, and the tool says so on every document rather than
  // trying to work out which ones. What is tested here is the fact behind that
  // sentence: the form is still in the bytes, and the kept pages are unharmed.
  const doc = await furnished();
  const template = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: doc.context.obj([0, 0, 300, 300]) }),
    enc("BT (SECRET DE LA PAGE DEUX) Tj ET"),
  ));
  // Declared on both pages; drawn only by the one about to go.
  for (const index of [0, 1]) {
    const resources = doc.context.lookup(doc.getPage(index).node.get(PDFName.of("Resources")));
    resources.set(PDFName.of("XObject"), doc.context.obj({ TPL: template }));
  }
  doc.getPage(1).node.set(PDFName.of("Contents"), doc.context.register(
    doc.context.flateStream(enc("q /TPL Do Q")),
  ));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  check("the content is indeed still there", leaks(await doc.save(), "SECRET DE LA PAGE DEUX"), true);
}

group("a form a kept page still draws is left alone");
{
  // The other half: pruning what nothing draws must not take what something does.
  const doc = await furnished();
  const shared = doc.context.register(PDFRawStream.of(
    doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: doc.context.obj([0, 0, 300, 300]) }),
    enc("BT (EN-TETE COMMUN) Tj ET"),
  ));
  for (const index of [0, 1]) {
    const resources = doc.context.lookup(doc.getPage(index).node.get(PDFName.of("Resources")));
    resources.set(PDFName.of("XObject"), doc.context.obj({ TPL: shared }));
    doc.getPage(index).node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q /TPL Do Q")),
    ));
  }

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const resources = out.context.lookup(out.getPage(0).node.get(PDFName.of("Resources")));
  const xobjects = out.context.lookup(resources.get(PDFName.of("XObject")));
  check("the shared form is still declared", !!xobjects?.get(PDFName.of("TPL")), true);
  check("and still there", leaks(await out.save(), "EN-TETE COMMUN"), true);
}

group("the shapes a deleted page's material can take, and what becomes of it");
{
  // Five ways a page's marks live in objects the rest of the document also declares.
  // Four detectors were built to spot them and each missed the next shape: reached
  // through inheritance, an image, a Type 3 glyph, a soft mask, a shading. That is
  // why the tool no longer guesses per file. What is pinned here is the outcome the
  // permanent note describes — the material stays, and the document stays whole.
  const reported = async (build) => {
    const doc = await furnished();
    const form = doc.context.register(PDFRawStream.of(
      doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: doc.context.obj([0, 0, 300, 300]) }),
      enc("BT (TRACE DE LA PAGE DEUX) Tj ET"),
    ));
    build(doc, form);
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    const saved = await doc.save();
    // Reloadable and complete: leaving material behind must not be a symptom of a
    // document that no longer opens.
    check("  the document is still whole", (await PDFDocument.load(saved)).getPageCount(), 2);
    return leaks(saved, "TRACE DE LA PAGE DEUX");
  };

  // Resources on the shared ancestor, nothing on the page.
  check("resources inherited from the page tree", await reported((doc, form) => {
    const { PDFName: N } = window.PDFLib;
    const parent = doc.context.lookup(doc.getPage(1).node.get(N.of("Parent")));
    parent.set(N.of("Resources"), doc.context.obj({ XObject: doc.context.obj({ TPL: form }) }));
    for (const index of [0, 1, 2]) doc.getPage(index).node.delete(N.of("Resources"));
    doc.getPage(1).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q /TPL Do Q")),
    ));
  }), true);

  // An image no surviving page draws, declared by one that stays.
  check("an image only the dropped page drew", await reported((doc, form) => {
    const { PDFName: N, PDFRawStream: RS } = window.PDFLib;
    const image = doc.context.register(RS.of(
      doc.context.obj({
        Type: "XObject", Subtype: "Image", Width: 1, Height: 1,
        ColorSpace: "DeviceGray", BitsPerComponent: 8,
      }),
      enc("(TRACE DE LA PAGE DEUX)"),
    ));
    for (const index of [0, 1]) {
      const resources = doc.context.lookup(doc.getPage(index).node.get(N.of("Resources")));
      resources.set(N.of("XObject"), doc.context.obj({ IM: image }));
    }
    doc.getPage(1).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q 100 0 0 100 50 50 cm /IM Do Q")),
    ));
    void form;
  }), true);

  // A Type 3 glyph is a content stream with nothing on it saying so: only the font
  // it hangs from identifies it, and sharing the font shares every glyph.
  check("a Type 3 glyph procedure", await reported((doc, form) => {
    const { PDFName: N, PDFRawStream: RS } = window.PDFLib;
    // The marker lives in the glyph's own stream, which is where a reader would
    // still find it: `leaks()` searches the bytes, not the rendered page.
    const glyph = doc.context.register(RS.of(
      doc.context.obj({}),
      enc("10 0 0 0 10 10 d0 0 0 10 10 re f % (TRACE DE LA PAGE DEUX)"),
    ));
    const other = doc.context.register(RS.of(doc.context.obj({}), enc("10 0 d0")));
    const font = doc.context.register(doc.context.obj({
      Type: "Font", Subtype: "Type3",
      FontBBox: doc.context.obj([0, 0, 10, 10]),
      FontMatrix: doc.context.obj([0.1, 0, 0, 0.1, 0, 0]),
      CharProcs: doc.context.obj({ deux: glyph, une: other }),
      Encoding: doc.context.obj({ Differences: doc.context.obj([65, "une", 66, "deux"]) }),
      FirstChar: 65, LastChar: 66, Widths: doc.context.obj([10, 10]),
    }));
    // Declared on both pages, as a shared font is; only the dropped page sets B.
    for (const index of [0, 1]) {
      const resources = doc.context.lookup(doc.getPage(index).node.get(N.of("Resources")));
      resources.set(N.of("Font"), doc.context.obj({ T3: font }));
    }
    doc.getPage(0).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("BT /T3 12 Tf (A) Tj ET")),
    ));
    doc.getPage(1).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("BT /T3 12 Tf (B) Tj ET")),
    ));
    // `form` is unused here: this case is about the font, not an XObject.
    void form;
  }), true);

  // A form reached through /ExtGState /SMask /G rather than named in /XObject.
  check("a form used as a soft mask", await reported((doc, form) => {
    const { PDFName: N } = window.PDFLib;
    const state = doc.context.obj({
      SMask: doc.context.obj({ S: "Luminosity", G: form }),
    });
    for (const index of [0, 1]) {
      const resources = doc.context.lookup(doc.getPage(index).node.get(N.of("Resources")));
      resources.set(N.of("ExtGState"), doc.context.obj({ GS0: state }));
    }
    doc.getPage(1).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q /GS0 gs 0 0 300 300 re f Q")),
    ));
  }), true);

  // A shading painted by `sh`. The format calls it a resource of its own, distinct
  // from a shading pattern — which is how it walked past a rule written in terms of
  // forms, images, patterns and glyphs, and the last case any detector here missed.
  check("a shading painted with sh", await reported((doc, form) => {
    const { PDFName: N } = window.PDFLib;
    const shading = doc.context.register(doc.context.obj({
      ShadingType: 2, ColorSpace: "DeviceRGB",
      Coords: doc.context.obj([0, 0, 300, 300]),
      // The marker rides in a key the writer keeps verbatim: what matters is that
      // the object is still written out, not what a renderer makes of it.
      Function: doc.context.obj({
        FunctionType: 2, Domain: doc.context.obj([0, 1]), N: 1,
        C0: doc.context.obj([0, 0, 0]), C1: doc.context.obj([1, 1, 1]),
      }),
      ID: PDFString.of("TRACE DE LA PAGE DEUX"),
    }));
    for (const index of [0, 1]) {
      const resources = doc.context.lookup(doc.getPage(index).node.get(N.of("Resources")));
      resources.set(N.of("Shading"), doc.context.obj({ S0: shading }));
    }
    doc.getPage(1).node.set(N.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q /S0 sh Q")),
    ));
    void form;
  }), true);
}

group("a kept page keeps everything it draws");
{
  // These cases came from a pruning pass that no longer exists — it deleted resource
  // declarations it believed unused, and each of these shapes proved it wrong by
  // blanking content on a page that stayed. The pass is gone; the assertions are
  // kept, because "deleting a page must not cost a kept page its rendering" is the
  // property that matters, whatever the implementation.
  const drawnThrough = async (build) => {
    const doc = await furnished();
    const form = doc.context.register(PDFRawStream.of(
      doc.context.obj({ Type: "XObject", Subtype: "Form", BBox: doc.context.obj([0, 0, 300, 300]) }),
      enc("BT (TOUJOURS VISIBLE) Tj ET"),
    ));
    build(doc, form);
    rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
    // What matters is that it is still *there*, whichever path led to it.
    return leaks(await doc.save(), "TOUJOURS VISIBLE");
  };

  // `/TPL#31` and `/TPL1` are the same name; comparing the written forms said the
  // resource was unused and took the content off a page that was kept.
  check("an escaped name is the same name", await drawnThrough((doc, form) => {
    const resources = doc.context.lookup(doc.getPage(0).node.get(PDFName.of("Resources")));
    resources.set(PDFName.of("XObject"), doc.context.obj({ TPL1: form }));
    doc.getPage(0).node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("q /TPL#31 Do Q")),
    ));
  }), true);

  // A tiling pattern is a content stream, and it can invoke an XObject.
  check("a pattern draws too", await drawnThrough((doc, form) => {
    const resources = doc.context.lookup(doc.getPage(0).node.get(PDFName.of("Resources")));
    resources.set(PDFName.of("XObject"), doc.context.obj({ X1: form }));
    const pattern = doc.context.register(PDFRawStream.of(
      doc.context.obj({
        Type: "Pattern", PatternType: 1, PaintType: 1, TilingType: 1,
        BBox: doc.context.obj([0, 0, 10, 10]), XStep: 10, YStep: 10,
        Resources: doc.context.obj({ XObject: doc.context.obj({ X1: form }) }),
      }),
      enc("q /X1 Do Q"),
    ));
    resources.set(PDFName.of("Pattern"), doc.context.obj({ P1: pattern }));
    doc.getPage(0).node.set(PDFName.of("Contents"), doc.context.register(
      doc.context.flateStream(enc("/Pattern cs /P1 scn 0 0 10 10 re f")),
    ));
  }), true);
}

group("a field emptied three levels down empties its ancestors");
{
  // The loss has to carry all the way up: marking only the immediate parent left the
  // root field in /Fields and /CO with nothing under it.
  const doc = await furnished();
  const widget = doc.context.register(doc.context.obj({
    Subtype: "Widget", Rect: doc.context.obj([0, 0, 9, 9]), P: doc.getPage(1).ref,
  }));
  const middle = doc.context.register(doc.context.obj({ T: "milieu", Kids: doc.context.obj([widget]) }));
  const root = doc.context.register(doc.context.obj({ T: "racine", Kids: doc.context.obj([middle]) }));
  // …and one that arrived empty, which is somebody's choice and must be left alone.
  const preexisting = doc.context.register(doc.context.obj({ T: "vide", Kids: doc.context.obj([]) }));
  doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({
    Fields: doc.context.obj([root, preexisting]), CO: doc.context.obj([root, preexisting]),
  }));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const acro = out.context.lookup(out.catalog.get(PDFName.of("AcroForm")));
  const names = (key) => out.context.lookup(acro.get(PDFName.of(key))).asArray()
    .map((ref) => out.context.lookup(ref).get(PDFName.of("T")).decodeText());
  check("only the pre-existing empty field remains", names("Fields"), ["vide"]);
  check("and the calculation order agrees", names("CO"), ["vide"]);
}

group("a structure element without /Type is recognised by its shape");
{
  // Real tagged output leaves /Type off. What it does not leave off is /S and /Pg,
  // and nothing else in a PDF carries that pair.
  const doc = await furnished();
  const element = doc.context.register(doc.context.obj({ S: "Texte_courant", Pg: doc.getPage(1).ref }));
  doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(
    doc.context.obj({ Type: "StructTreeRoot", K: doc.context.obj([]) }),
  ));
  // Reachable only through a parent chain the tree walk does not follow.
  doc.context.register(doc.context.obj({ S: "Corps", P: element, K: element }));

  let code = null;
  try { rearrangePages(doc, [{ index: 0 }, { index: 2 }]); } catch (err) { code = err.code; }
  check("no refusal", code, null);
  check("and no trace", leaks(await doc.save(), "TWO"), false);
}

group("a form's calculation order matches its fields");
{
  // /CO was filtered before the recursion emptied the field's /Kids and never looked
  // at again, so the form came out with no fields and a calculation order still
  // naming one. Valid-looking, incoherent, and nothing said.
  const doc = await furnished();
  const deadRef = doc.getPage(1).ref;
  const widget = doc.context.register(doc.context.obj({
    Subtype: "Widget", Rect: doc.context.obj([0, 0, 9, 9]), P: deadRef,
  }));
  const field = doc.context.register(doc.context.obj({
    FT: "Tx", T: "calc", Kids: doc.context.obj([widget]),
  }));
  doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({
    Fields: doc.context.obj([field]), CO: doc.context.obj([field]),
  }));

  rearrangePages(doc, [{ index: 0 }, { index: 2 }]);
  const out = await PDFDocument.load(await doc.save());
  const acro = out.context.lookup(out.catalog.get(PDFName.of("AcroForm")));
  const fields = out.context.lookup(acro.get(PDFName.of("Fields")));
  const order = out.context.lookup(acro.get(PDFName.of("CO")));
  check("the emptied field left /Fields", fields.asArray().length, 0);
  check("and left /CO with it", order.asArray().length, 0);
}

group("a number tree split across /Kids is read too");
{
  // Legal, and the old reader only looked at the root's /Nums — so a document in
  // this form kept the labels of the positions rather than of its pages.
  const doc = await furnished();
  doc.catalog.set(PDFName.of("PageLabels"), doc.context.obj({
    Kids: doc.context.obj([
      doc.context.register(doc.context.obj({
        Limits: doc.context.obj([0, 0]),
        Nums: doc.context.obj([0, doc.context.obj({ S: "r" })]),
      })),
      doc.context.register(doc.context.obj({
        Limits: doc.context.obj([1, 2]),
        Nums: doc.context.obj([1, doc.context.obj({ S: "D", St: 7 })]),
      })),
    ]),
  }));

  rearrangePages(doc, [{ index: 2 }, { index: 0 }]);
  const out = await PDFDocument.load(await doc.save());
  check("the split tree was understood", labelsOf(out), [[0, "/D", 8], [1, "/r", 1]]);
}

group("what a copy leaves behind is named in full");
{
  const doc = await furnished();
  check("all of it is seen", carriedFeatures(doc).sort(),
    ["attachments", "bookmarks", "formFields", "metadata", "namedDestinations", "pageLabels"]);

  // A document whose only losable thing is its Producer still has to be flagged:
  // the copy comes out claiming pdf-lib wrote it.
  const plain = await PDFDocument.create();
  plain.addPage([100, 100]);
  plain.setProducer("Un autre outil");
  const reloaded = await PDFDocument.load(await plain.save());
  check("even just a producer counts", carriedFeatures(reloaded), ["metadata"]);
}

group("a signature is called out, and only when there is one");
{
  const withAcroForm = async (acro) => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj(acro));
    return carriedFeatures(doc).includes("signatures");
  };

  check("SigFlags set", await withAcroForm({ SigFlags: 3, Fields: [] }), true);
  // A bit field of 0 says "no signatures"; reporting it as one was a false alarm.
  check("SigFlags 0 is not a signature", await withAcroForm({ SigFlags: 0, Fields: [] }), false);

  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  // The usual shape: the signature is a kid, not a top-level field.
  const kid = doc.context.register(doc.context.obj({ FT: "Sig", T: "signature" }));
  const parent = doc.context.register(doc.context.obj({ T: "groupe", Kids: doc.context.obj([kid]) }));
  doc.catalog.set(PDFName.of("AcroForm"), doc.context.obj({ Fields: doc.context.obj([parent]) }));
  check("a nested one is found", carriedFeatures(doc).includes("signatures"), true);
}

group("the catalogue's long tail is not passed over in silence");
{
  const only = async (key, value) => {
    const doc = await PDFDocument.create();
    doc.addPage([100, 100]);
    doc.catalog.set(PDFName.of(key), value(doc));
    const reloaded = await PDFDocument.load(await doc.save());
    return carriedFeatures(reloaded);
  };

  for (const key of ["StructTreeRoot", "OCProperties", "OutputIntents", "ViewerPreferences", "Lang", "MarkInfo"]) {
    const carried = await only(key, (d) => d.context.obj({}));
    check(key, carried.includes("otherCatalogue"), true);
  }

  const scripts = await only("Names", (d) => d.context.obj({ JavaScript: d.context.obj({ Names: d.context.obj([]) }) }));
  check("document JavaScript", scripts.includes("documentScripts"), true);

  // The catch-all has to be one. An allowlist of keys someone thought of missed /AA
  // the first time it was tried, so the rule is now the other way round: anything
  // not on the short list of what a copy rebuilds counts as lost.
  const additional = await only("AA", (d) => d.context.obj({}));
  check("a key nobody listed", additional.includes("otherCatalogue"), true);

  // Metadata means the whole Info dictionary, not a list of keys someone recalled.
  const doc = await PDFDocument.create();
  doc.addPage([100, 100]);
  doc.setModificationDate(new Date(0));
  const reloaded = await PDFDocument.load(await doc.save());
  check("a /ModDate alone counts", carriedFeatures(reloaded).includes("metadata"), true);
}

group("a page tree too deep to walk is refused, not silently truncated");
{
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 300]);
  // A /Parent cycle: the old fixed depth counted to 32 and gave up without a word,
  // leaving the page with no size at all.
  const a = doc.context.obj({ Type: "Pages", Kids: doc.context.obj([]), Count: 0 });
  const aRef = doc.context.register(a);
  const b = doc.context.obj({ Type: "Pages", Kids: doc.context.obj([]), Count: 0, Parent: aRef });
  const bRef = doc.context.register(b);
  a.set(PDFName.of("Parent"), bRef);
  page.node.delete(PDFName.of("MediaBox"));
  page.node.set(PDFName.of("Parent"), aRef);

  let message = null;
  try { rearrangePages(doc, [{ index: 0 }]); } catch (err) { message = err.message; }
  check("it says so", /cycle/.test(String(message)), true);
}

group("a page inheriting its size keeps it when the tree is flattened");
{
  const doc = await furnished();
  const root = doc.context.lookup(doc.catalog.get(PDFName.of("Pages")));

  // Move /MediaBox up to the parent, as a generator emitting a shared page size does.
  const box = doc.getPage(0).node.get(PDFName.of("MediaBox"));
  root.set(PDFName.of("MediaBox"), box);
  for (let i = 0; i < 3; i++) doc.getPage(i).node.delete(PDFName.of("MediaBox"));

  rearrangePages(doc, [{ index: 1 }, { index: 0 }]);
  const out = await PDFDocument.load(await doc.save());
  check("the page still has a size", out.getPage(0).getSize(), { width: 300, height: 300 });
}
