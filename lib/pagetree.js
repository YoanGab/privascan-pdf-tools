/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Rearranging a document's pages without rebuilding the document.
 *
 * The obvious way to reorder, rotate or delete pages is to create a new document
 * and copy the wanted pages into it. It is also lossy in a way nothing in the
 * result shows: form fields become orphaned widget annotations, bookmarks and
 * attachments disappear, and the title empties — because all of that lives in the
 * catalogue, outside the page tree, and none of it is copied.
 *
 * So the page tree is edited in place instead. Everything else in the document is
 * left exactly as it was.
 *
 * There used to be a detector here that tried to tell the reader when a deleted
 * page had left something behind. Four versions of it were built and measured, each
 * one closing the case review had found and missing the next: the ways a PDF can
 * draw a form, then the resource branches worth treating conservatively, then the
 * kinds of object that carry marks — form, image, pattern, Type 3 glyph, and after
 * all that a /Shading painted by `sh`. Every formulation was an enumeration, and
 * every enumeration was open. Measured on a real corpus, the surviving version was
 * right about the object still being in the file, but only 3 warnings in 21 pointed
 * at something the deleted page had actually drawn and no kept page had: 86 % noise,
 * and still incomplete.
 *
 * What it was groping at is a property of the format, not of any one file: a page's
 * images, templates and fonts are declared alongside the pages that stay, and taking
 * them out risks those pages. Telling "declares" from "draws" is the open question
 * this module exists to avoid. So the tool says that plainly, in the open, on every
 * document — see `organise.note` — instead of guessing per file.
 */

/** Attributes a page may inherit from an ancestor rather than declare itself. */
const INHERITABLE = ["Resources", "MediaBox", "CropBox", "Rotate"];

/**
 * Reorders, rotates and drops pages in `doc`.
 *
 * @param {*} doc pdf-lib document, modified in place
 * @param {{index: number, rotation?: number}[]} keep pages to keep, in their new order
 */
export function rearrangePages(doc, keep) {
  const { PDFName, degrees } = window.PDFLib;

  const labels = readPageLabels(doc);
  const originalRefs = doc.getPages().map((page) => page.ref);

  for (const { index, rotation } of keep) {
    if (!rotation) continue;
    const page = doc.getPage(index);
    page.setRotation(degrees(((page.getRotation().angle + rotation) % 360 + 360) % 360));
  }

  const rootRef = doc.catalog.get(PDFName.of("Pages"));
  const root = doc.context.lookup(rootRef);
  const refs = keep.map(({ index }) => doc.getPage(index).ref);
  const kept = new Set(refs.map(String));

  for (const ref of refs) {
    const node = doc.context.lookup(ref);
    // The tree is flattened onto the root, so anything a page was inheriting from an
    // intermediate node is written onto the page first: otherwise a page loses its
    // size or its resources the moment the node it inherited from stops being its
    // parent, and it renders blank with nothing said.
    for (const key of INHERITABLE) {
      if (node.get(PDFName.of(key)) !== undefined) continue;
      const value = inherited(doc, node, key);
      if (value !== undefined) node.set(PDFName.of(key), value);
    }
    node.set(PDFName.of("Parent"), rootRef);
  }

  root.set(PDFName.of("Kids"), doc.context.obj(refs));
  root.set(PDFName.of("Count"), doc.context.obj(refs.length));

  // Before collecting: a bookmark or a form field still pointing at a dropped page
  // keeps that page reachable from the catalogue, so it stays in the file in full.
  // Cutting the tree is not deleting anything until nothing else points at it.
  const deadRefs = originalRefs.filter((ref) => !kept.has(String(ref)));
  cutReferencesTo(doc, deadRefs);
  writePageLabels(doc, labels, keep.map(({ index }) => index));
  dropUnreachable(doc);

  // The guarantee is checked, not assumed.
  //
  // Every round of review found another shape of reference that kept a dropped page
  // alive — a widget under /Kids, a link on a page that stayed, a bookmark reaching
  // it through a name, an article bead, a tagged-structure element. Enumerating them
  // is a losing game: what matters is whether the page is still in the file, and
  // that is answerable directly. If one survived, the operation fails instead of
  // handing back a document whose deleted pages are still in it.
  const survivors = deadRefs.filter((ref) => doc.context.lookup(ref) !== undefined);
  if (survivors.length) {
    const error = new Error(`page tree: ${survivors.length} deleted page(s) are still referenced`);
    error.code = "cannotDeletePage";   // ui.js turns this into a sentence
    throw error;
  }
}

/**
 * Resolves an inheritable attribute by walking ancestors.
 *
 * The ancestor walk used to stop silently after 32 levels, which on a deep page
 * tree meant the page kept no size at all and the document came out unopenable —
 * an error is at least visible. Cycles are detected rather than counted, so a
 * legal deep tree is handled and a malformed one is named.
 */
function inherited(doc, node, key) {
  const { PDFName } = window.PDFLib;
  const seen = new Set();
  let ancestor = doc.context.lookup(node.get(PDFName.of("Parent")));
  while (ancestor) {
    const id = String(ancestor.get(PDFName.of("Parent")) ?? "");
    if (seen.has(id) && id) {
      const error = new Error("page tree: /Parent forms a cycle");
      error.code = "brokenPageTree";
      throw error;
    }
    seen.add(id);
    const value = ancestor.get(PDFName.of(key));
    if (value !== undefined) return value;
    ancestor = doc.context.lookup(ancestor.get(PDFName.of("Parent")));
  }
  return undefined;
}

/**
 * Removes the references to dropped pages whose meaning is known.
 *
 * Three rules, each learned from a failure.
 *
 * The first: chasing reference types one at a time misses one every round —
 * bookmarks but not link annotations, top-level fields but not their /Kids, direct
 * destinations but not named ones — and each miss keeps the page reachable, so it
 * stays in the file in full.
 *
 * The second: only structures this understands are touched. A blanket "delete any
 * key that points at a dropped page" also deleted a /PieceInfo entry, which is
 * private application data whose meaning nothing here knows.
 *
 * The third, and the reason this is a typed walk rather than a sweep over every
 * dictionary: **a key name is not a meaning**. Handling `/A` or `/Kids` wherever
 * they appear reaches inside `/PieceInfo << /SomeApp << /A … >> >>` and deletes an
 * application's own data — the same failure as the second rule, wearing a
 * different hat. So the document is walked from its known roots, each node is
 * visited *as* something, and a node that is not one of those things is left
 * entirely alone. `rearrangePages` then refuses the operation if a dropped page is
 * still reachable, which is the honest outcome for a structure nobody here can
 * safely edit.
 */
function cutReferencesTo(doc, deadRefs) {
  const { PDFName, PDFDict, PDFArray } = window.PDFLib;
  if (!deadRefs.length) return;
  const dead = new Set(deadRefs.map(String));

  const at = (node, key) => node?.get?.(PDFName.of(key));
  const look = (value) => doc.context.lookup(value);
  const dict = (value) => {
    const resolved = look(value);
    return resolved instanceof PDFDict ? resolved : null;
  };
  const array = (value) => {
    const resolved = look(value);
    return resolved instanceof PDFArray ? resolved : null;
  };

  /** Rewrites an array in place, since other objects hold a reference to it. */
  const refill = (node, items) => {
    while (node.size() > 0) node.remove(0);
    for (const item of items) node.push(item);
  };

  /** A destination is an array whose first element names a page. */
  const destinationIsDead = (value, visited = new Set()) => {
    if (visited.has(String(value))) return false;   // a cycle, not a destination
    visited.add(String(value));
    const target = look(value);
    if (target instanceof PDFArray) {
      const first = target.get(0);
      return first !== undefined && dead.has(String(first));
    }
    const inner = at(target, "D");            // an action holding one
    return inner !== undefined ? destinationIsDead(inner, visited) : false;
  };

  // ---------------------------------------------------------------- name trees

  // Named destinations go first, so the names they leave behind can be recognised
  // later: a /Dest that is a name rather than an array points here, and once the
  // entry is gone the name resolves to nothing.
  const orphanedNames = new Set();
  const asKey = (value) => {
    const resolved = look(value);
    return resolved?.decodeText?.() ?? resolved?.asString?.() ?? null;
  };

  /**
   * Prunes a name tree.
   *
   * `policy.dropIf` decides what goes and `policy.visit` is called on what stays,
   * because the same shape holds destinations, structure elements, page references
   * and scripts — and each of those is dead for a different reason.
   */
  const pruneNameTree = (node, visited = new Set(), policy = null) => {
    if (!(node instanceof PDFDict) || visited.has(node)) return false;
    visited.add(node);
    const dropIf = policy?.dropIf ?? destinationIsDead;

    const entries = array(at(node, "Names"));
    if (entries) {
      const flat = entries.asArray();
      const live = [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        if (dropIf(flat[i + 1])) {
          // Only a lost *destination* leaves a name behind that others may cite.
          if (!policy) {
            const name = asKey(flat[i]);
            if (name !== null) orphanedNames.add(name.replace(/^\//, ""));
          }
          continue;
        }
        policy?.visit?.(flat[i + 1]);
        live.push(flat[i], flat[i + 1]);
      }
      refill(entries, live);
      // /Limits must describe what the node actually holds, or a reader binary-
      // searching the tree walks past a key that is still there. The key objects are
      // reused rather than rebuilt: a name tree is keyed by strings, and
      // `context.obj("live")` turns one back into a /Name, a different type.
      if (live.length) {
        node.set(PDFName.of("Limits"), doc.context.obj([]));
        const limits = array(at(node, "Limits"));
        limits.push(live[0]);
        limits.push(live[live.length - 2]);
      } else {
        node.delete(PDFName.of("Limits"));
      }
    }

    const kids = array(at(node, "Kids"));
    if (kids) {
      const live = kids.asArray().filter((kid) => !pruneNameTree(dict(kid), visited, policy));
      refill(kids, live);
      if (live.length) {
        const first = array(at(dict(live[0]), "Limits"))?.get(0);
        const last = array(at(dict(live[live.length - 1]), "Limits"))?.get(1);
        if (first !== undefined && last !== undefined) {
          node.set(PDFName.of("Limits"), doc.context.obj([]));
          const limits = array(at(node, "Limits"));
          limits.push(first);
          limits.push(last);
        }
      }
    }

    const stillHolds = (array(at(node, "Names"))?.asArray().length ?? 0) > 0 ||
      (array(at(node, "Kids"))?.asArray().length ?? 0) > 0;
    return !stillHolds;   // true when the node is empty and its parent should drop it
  };

  const names = dict(at(doc.catalog, "Names"));
  pruneNameTree(dict(at(names, "Dests")));

  const legacy = dict(at(doc.catalog, "Dests"));
  if (legacy) {
    for (const [key, value] of [...legacy.entries()]) {
      if (!destinationIsDead(value)) continue;
      orphanedNames.add(key.asString().replace(/^\//, ""));
      legacy.delete(key);
    }
  }

  /** A /Dest given as a name or a string whose named destination has just gone. */
  const destinationIsOrphaned = (value) => {
    const resolved = look(value);
    const name = resolved?.decodeText?.() ?? resolved?.asString?.();
    return typeof name === "string" && orphanedNames.has(name.replace(/^\//, ""));
  };

  const leadsNowhere = (value) => destinationIsDead(value) || destinationIsOrphaned(value);
  const onDeadPage = (node) => {
    for (const key of ["P", "Pg"]) {
      const page = at(node, key);
      if (page !== undefined && dead.has(String(page))) return true;
    }
    return false;
  };

  // ------------------------------------------------------------- typed walkers

  const seen = new Set();
  const once = (node) => {
    if (!node || seen.has(node)) return false;
    seen.add(node);
    return true;
  };

  /**
   * An action, and the chain of actions that follow it. /Next may be one action or
   * an array of them, and both shapes have to survive losing a member.
   */
  const walkActionNode = (action) => {
    if (!action || !once(action)) return;
    walkAction(action, "Next");
  };

  const walkAction = (holder, key) => {
    const value = at(holder, key);
    if (value === undefined) return;
    if (leadsNowhere(value)) { holder.delete(PDFName.of(key)); return; }

    // /Next is one action or a list of them, and a member of that list may itself
    // carry another list. Recursing only one level was enough for the test that was
    // written and not for the shape a real generator emits.
    const chain = array(value);
    if (chain) {
      refill(chain, chain.asArray().filter((ref) => !leadsNowhere(ref)));
      for (const ref of chain.asArray()) walkActionNode(dict(ref));
      return;
    }
    walkActionNode(dict(value));
  };

  /** Every event of an /AA dictionary is an action; an /AA with none left goes. */
  const walkAdditionalActions = (holder) => {
    const events = dict(at(holder, "AA"));
    if (!events || !once(events)) return;
    for (const [event] of [...events.entries()]) {
      walkAction(events, event.asString().replace(/^\//, ""));
    }
    if (![...events.entries()].length) holder.delete(PDFName.of("AA"));
  };

  /** What an annotation, an outline item or a field can all point at. */
  const walkDestinations = (node) => {
    const destination = at(node, "Dest");
    if (destination !== undefined && leadsNowhere(destination)) node.delete(PDFName.of("Dest"));

    // /SE names a structure element, not a destination — testing it as one meant a
    // bookmark tied to the structure of a dropped page kept that page alive. Same
    // for /IRT, which is one annotation replying to another.
    for (const key of ["SE", "IRT"]) {
      const target = dict(at(node, key));
      if (target && onDeadPage(target)) node.delete(PDFName.of(key));
    }

    walkAction(node, "A");
    walkAdditionalActions(node);
  };

  const walkOutline = (node) => {
    if (!once(node)) return;
    walkDestinations(node);
    for (const key of ["First", "Next"]) {
      const child = dict(at(node, key));
      if (child) walkOutline(child);
    }
  };

  /** Fields whose kids this run removed, so a field that arrived empty is left alone. */
  const emptied = new Set();

  /** A form field, its widgets and its kids — all of which are fields too. */
  const walkField = (ref) => {
    const field = dict(ref);
    if (!field || !once(field)) return;
    walkDestinations(field);
    const kids = array(at(field, "Kids"));
    if (!kids) return;
    const before = kids.asArray().length;
    const live = kids.asArray().filter((kid) => !onDeadPage(dict(kid)));
    refill(kids, live);
    if (live.length !== before) emptied.add(String(ref));
    for (const kid of live) walkField(kid);
  };

  /**
   * A structure element's /K is a page-content reference, a child element, or an
   * array mixing both — and it is legally a scalar, which the array-only handling
   * missed, so every tagged PDF was refused.
   */
  const walkStructure = (node) => {
    if (!node || !once(node)) return;
    if (onDeadPage(node)) node.delete(PDFName.of("Pg"));
    walkAction(node, "A");

    const kids = at(node, "K");
    if (kids === undefined) return;
    const list = array(kids);
    if (list) {
      const live = list.asArray().filter((kid) => {
        const child = dict(kid);
        return !(dead.has(String(kid)) || (child && onDeadPage(child)));
      });
      refill(list, live);
      for (const kid of live) walkStructure(dict(kid));
      return;
    }
    if (dead.has(String(kids))) { node.delete(PDFName.of("K")); return; }
    const child = dict(kids);
    if (child && onDeadPage(child)) { node.delete(PDFName.of("K")); return; }
    walkStructure(child);
  };

  /**
   * Takes dead beads out of a thread, keeping the ring intact.
   *
   * A bead must name the page it sits on, so one whose page has gone cannot simply
   * lose its /P — it has to stop being a bead. Its neighbours are relinked around
   * it; a thread left with none is dropped by the pass below. Beads with no /P at
   * all are dropped too: they were already invalid, and keeping one would hand back
   * a document no more valid than the reason this code exists.
   */
  const walkThread = (thread) => {
    if (!thread || !once(thread)) return;
    const first = at(thread, "F");
    if (first === undefined) return;

    const ring = [];
    const visited = new Set();
    let cursor = first;
    // Bounded by having seen the bead before, not by a number: a legal ring can be
    // any length, and a cap is a silent wrong answer on the ones that are longer.
    while (cursor !== undefined && !visited.has(String(cursor))) {
      visited.add(String(cursor));
      const bead = dict(cursor);
      if (!bead) break;
      ring.push({ ref: cursor, bead });
      cursor = at(bead, "N");
    }

    const live = ring.filter(({ bead }) => at(bead, "P") !== undefined && !onDeadPage(bead));
    if (live.length === ring.length) return;

    if (!live.length) { thread.delete(PDFName.of("F")); return; }
    live.forEach(({ bead }, i) => {
      bead.set(PDFName.of("N"), live[(i + 1) % live.length].ref);
      bead.set(PDFName.of("V"), live[(i - 1 + live.length) % live.length].ref);
    });
    thread.set(PDFName.of("F"), live[0].ref);
  };

  // ------------------------------------------------------------------ the walk

  walkAction(doc.catalog, "OpenAction");
  const openDest = at(doc.catalog, "OpenAction");
  if (openDest !== undefined && leadsNowhere(openDest)) doc.catalog.delete(PDFName.of("OpenAction"));
  walkAdditionalActions(doc.catalog);

  const outlines = dict(at(doc.catalog, "Outlines"));
  if (outlines) walkOutline(outlines);

  const acroForm = dict(at(doc.catalog, "AcroForm"));
  if (acroForm) {
    for (const key of ["Fields", "CO"]) {
      const list = array(at(acroForm, key));
      if (!list) continue;
      refill(list, list.asArray().filter((ref) => !onDeadPage(dict(ref))));
      for (const ref of list.asArray()) walkField(ref);
    }

    /**
     * A field is gone once every kid it had has gone.
     *
     * Bottom-up, because the loss propagates upwards: a widget removed three levels
     * down empties its parent, which empties *its* parent, and a single pass over
     * the top level saw none of that. And only fields this run emptied are dropped —
     * a field that arrived with an empty /Kids was somebody's choice, not our doing.
     */
    const survives = (ref, visited = new Set()) => {
      const field = dict(ref);
      // A cycle in /Kids is malformed; keeping the field is the safe reading, and a
      // depth number returning true was the same answer given for the wrong reason.
      if (!field || visited.has(String(ref))) return true;
      visited.add(String(ref));

      const kids = array(at(field, "Kids"));
      if (!kids) return true;
      const before = kids.asArray().length;
      refill(kids, kids.asArray().filter((kid) => survives(kid, visited)));
      // Emptied *here* counts as emptied by this run, so the loss carries on up:
      // a widget removed three levels down empties its parent, and its parent's
      // parent, which a single mark at the bottom never reached.
      if (kids.asArray().length !== before) emptied.add(String(ref));
      return kids.asArray().length > 0 || !emptied.has(String(ref));
    };

    // Reconciled after the recursion, not before it. /CO was filtered first and never
    // looked at again, so a field emptied by the recursion left the form with no
    // fields and a calculation order still naming one — valid-looking and incoherent.
    for (const key of ["Fields", "CO"]) {
      const list = array(at(acroForm, key));
      if (list) refill(list, list.asArray().filter((ref) => survives(ref)));
    }
  }

  const structTree = dict(at(doc.catalog, "StructTreeRoot"));
  if (structTree) {
    // Every structure element the tree can reach, by whichever route. Walking /K
    // alone left the elements that only /ParentTree or /IDTree names still holding
    // their /Pg, which on real tagged output — Chrome, Typst, PDFKit, Canva — meant
    // deletion was refused outright on a whole class of documents.
    walkStructure(structTree);

    const parents = dict(at(structTree, "ParentTree"));
    const pruneNums = (node, visited = new Set()) => {
      if (!node || visited.has(node)) return;
      visited.add(node);
      const nums = array(at(node, "Nums"));
      if (nums) {
        const flat = nums.asArray();
        const live = [];
        for (let i = 0; i + 1 < flat.length; i += 2) {
          const value = flat[i + 1];
          const list = array(value);
          if (list) {
            refill(list, list.asArray().filter((ref) => !dead.has(String(ref)) && !onDeadPage(dict(ref))));
            for (const ref of list.asArray()) walkStructure(dict(ref));
            live.push(flat[i], value);
            continue;
          }
          if (dead.has(String(value)) || onDeadPage(dict(value))) continue;
          walkStructure(dict(value));
          live.push(flat[i], value);
        }
        refill(nums, live);
      }
      const kids = array(at(node, "Kids"));
      if (kids) for (const kid of kids.asArray()) pruneNums(dict(kid), visited);
    };
    pruneNums(parents);

    // /IDTree is a name tree of the same elements, keyed by their /ID.
    pruneNameTree(dict(at(structTree, "IDTree")), new Set(), {
      dropIf: (value) => dead.has(String(value)) || onDeadPage(dict(value)),
      visit: (value) => walkStructure(dict(value)),
    });

    // And then every remaining structure object, wherever it sits.
    //
    // Real tagged output — the one document in 445 that still refused — holds
    // elements the tree's own links do not reach: a parent whose /K names them by
    // marked-content id, an element left in the file by an incremental update. They
    // are still unambiguous: /Type says what they are, and /Pg is optional on all
    // three, so dropping a reference to a page that no longer exists is always
    // right. This is identification by kind, not by key name — the distinction that
    // keeps /PieceInfo untouched.
    const STRUCTURE_TYPES = new Set(["/StructElem", "/MCR", "/OBJR"]);
    for (const [, object] of doc.context.enumerateIndirectObjects()) {
      const node = object instanceof PDFDict ? object : object?.dict;
      if (!(node instanceof PDFDict)) continue;
      if (!onDeadPage(node)) continue;

      // /Type is optional on a structure element and real generators leave it out —
      // one document in the corpus was refused for exactly that. What is not
      // optional is the shape: /S names the structure type, /Pg the page it tags.
      // A dictionary carrying both is a structure element whatever it calls itself,
      // and nothing else in a PDF has that pair.
      const declared = STRUCTURE_TYPES.has(node.get(PDFName.of("Type"))?.asString?.() ?? "");
      const shaped = node.get(PDFName.of("S")) !== undefined;
      if (declared || shaped) node.delete(PDFName.of("Pg"));
    }
  }

  // The other name trees under /Names: page references by name, and scripts whose
  // actions may lead to a page that has gone.
  pruneNameTree(dict(at(names, "Pages")), new Set(), { dropIf: (value) => dead.has(String(value)) });
  pruneNameTree(dict(at(names, "JavaScript")), new Set(), {
    dropIf: (value) => leadsNowhere(value),
    visit: (value) => walkActionNode(dict(value)),
  });

  const threads = array(at(doc.catalog, "Threads"));
  if (threads) {
    for (const ref of threads.asArray()) walkThread(dict(ref));
    refill(threads, threads.asArray().filter((ref) => at(dict(ref), "F") !== undefined));
  }

  // Pages that stay keep their annotations, minus the ones that pointed at a page
  // that did not, and minus the beads of a thread that no longer runs through here.
  for (const page of doc.getPages()) {
    // A page has its own actions too — open and close — and they were never visited.
    walkAdditionalActions(page.node);

    const annots = array(at(page.node, "Annots"));
    if (annots) {
      const live = annots.asArray().filter((ref) => !onDeadPage(dict(ref)));
      refill(annots, live);
      for (const ref of live) {
        const annot = dict(ref);
        if (annot && once(annot)) walkDestinations(annot);
      }
    }
    const beads = array(at(page.node, "B"));
    if (beads) {
      refill(beads, beads.asArray().filter((ref) => {
        const bead = dict(ref);
        return bead && at(bead, "P") !== undefined && !onDeadPage(bead);
      }));
    }
  }
}

/**
 * Expands /PageLabels into one descriptor per page, in the document's page order.
 *
 * The tree keys page *indices*, so reordering silently renames pages: after moving
 * page 3 to the front it is still labelled with whatever rule covers index 0. The
 * labels are therefore read before the move and written back after it.
 */
function readPageLabels(doc) {
  const { PDFName, PDFArray } = window.PDFLib;
  const tree = doc.context.lookup(doc.catalog.get(PDFName.of("PageLabels")));
  if (!tree) return null;

  // A number tree is allowed to split across /Kids, and reading only the root's
  // /Nums found nothing there — so a document that used the legal split form kept
  // its old labels, which after a reorder name the wrong pages.
  const rules = [];
  const visit = (node, seen) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    const nums = doc.context.lookup(node.get(PDFName.of("Nums")));
    if (nums instanceof PDFArray) {
      const flat = nums.asArray();
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const at = doc.context.lookup(flat[i])?.asNumber?.();
        const rule = doc.context.lookup(flat[i + 1]);
        if (at !== undefined && rule) rules.push({ at, rule });
      }
    }
    const kids = doc.context.lookup(node.get(PDFName.of("Kids")));
    if (kids instanceof PDFArray) for (const kid of kids.asArray()) visit(doc.context.lookup(kid), seen);
  };
  visit(tree, new Set());

  if (!rules.length) return null;
  rules.sort((a, b) => a.at - b.at);

  return doc.getPages().map((_, index) => {
    let active = null;
    for (const candidate of rules) if (candidate.at <= index) active = candidate;
    if (!active) return null;
    const start = active.rule.get(PDFName.of("St"))?.asNumber?.() ?? 1;
    return {
      style: active.rule.get(PDFName.of("S")),
      prefix: active.rule.get(PDFName.of("P")),
      start: start + (index - active.at),
    };
  });
}

/** Writes one rule per page, so each kept page keeps the label it had. */
function writePageLabels(doc, labels, order) {
  const { PDFName } = window.PDFLib;
  if (!labels) return;

  const nums = [];
  order.forEach((originalIndex, position) => {
    const label = labels[originalIndex];
    if (!label) return;
    const rule = doc.context.obj({});
    if (label.style !== undefined) rule.set(PDFName.of("S"), label.style);
    if (label.prefix !== undefined) rule.set(PDFName.of("P"), label.prefix);
    rule.set(PDFName.of("St"), doc.context.obj(label.start));
    nums.push(doc.context.obj(position), rule);
  });

  if (!nums.length) {
    doc.catalog.delete(PDFName.of("PageLabels"));
    return;
  }
  doc.catalog.set(PDFName.of("PageLabels"), doc.context.obj({ Nums: doc.context.obj(nums) }));
}

/**
 * Removes every object no longer reachable from the trailer.
 *
 * Taking a page out of /Kids stops it being *shown*; it does not stop it being
 * *there*. The page dictionary, its content stream and its images stay in the file
 * and any reader can pull them back out — so "delete this page" left the page in
 * the document, which on a tool whose whole point is that nothing leaves your
 * machine is the worst possible way to be wrong.
 *
 * Reachability from the trailer is the exact definition of what a reader can use,
 * so anything outside it can go. Objects shared with a page that was kept are
 * reached through that page and survive.
 *
 * @returns {number} how many objects were dropped
 */
function dropUnreachable(doc) {
  const { PDFRef, PDFDict, PDFArray, PDFRawStream } = window.PDFLib;

  const live = new Set();
  const queue = [];
  const push = (value) => { if (value !== undefined && value !== null) queue.push(value); };

  const trailer = doc.context.trailerInfo;
  for (const key of ["Root", "Info", "Encrypt", "ID"]) push(trailer[key]);

  while (queue.length) {
    const value = queue.pop();
    if (value instanceof PDFRef) {
      const key = String(value);
      if (live.has(key)) continue;         // also the cycle guard
      live.add(key);
      push(doc.context.lookup(value));
    } else if (value instanceof PDFRawStream) {
      push(value.dict);
    } else if (value instanceof PDFArray) {
      for (const item of value.asArray()) push(item);
    } else if (value instanceof PDFDict) {
      for (const [, item] of value.entries()) push(item);
    }
  }

  let dropped = 0;
  for (const [ref] of doc.context.enumerateIndirectObjects()) {
    if (live.has(String(ref))) continue;
    doc.context.delete(ref);
    dropped++;
  }
  return dropped;
}

/**
 * Names what a document carries beyond its pages.
 *
 * Building a new document and copying pages into it — which is what merging and
 * extracting must do — leaves all of this behind: form fields become orphaned
 * widget annotations, attachments and bookmarks disappear, the title empties.
 * None of that is visible in the result, so the reader is told which of these the
 * file actually had.
 *
 * @returns {string[]} keys into the tools' dictionary, empty when nothing is at risk
 */
/**
 * Everything in the catalogue that a page copy leaves behind and that has no
 * category of its own.
 *
 * Enumerating the ones worth naming individually and stopping there meant the tagged
 * -PDF structure, the layers, the colour profile and the document JavaScript all
 * disappeared without a word. There will always be more of these than anyone lists,
 * so the long tail gets one honest catch-all rather than silence.
 */
// Written the other way round: not a list of what is lost, but of what a copied
// document rebuilds for itself, plus the entries that already have a category of
// their own. Everything else in the catalogue is lost, whether or not anyone here
// thought of it — an allowlist was a fallback that missed /AA the moment it was
// tried.
const CATALOGUE_REBUILT = new Set([
  "Type", "Pages", "Version", "Extensions",     // structural, recreated by the copy
  "AcroForm", "Outlines", "Names", "Dests", "PageLabels", "Metadata", "AF",  // named above
]);

export function carriedFeatures(doc) {
  const { PDFName, PDFArray, PDFDict } = window.PDFLib;
  const catalog = doc.catalog;
  const has = (key) => Boolean(catalog.get(PDFName.of(key)));

  const names = doc.context.lookup(catalog.get(PDFName.of("Names")));
  const attachments = Boolean(names?.get?.(PDFName.of("EmbeddedFiles"))) ||
    // A file attached to a page rather than to the document.
    doc.getPages().some((page) => page.node.get(PDFName.of("AF")) !== undefined);

  // The whole Info dictionary, not a list of keys someone thought of: /ModDate,
  // /Trapped and any custom key are lost the same way the title is, and the copy
  // comes out claiming pdf-lib wrote it, today.
  const info = doc.context.lookup(doc.context.trailerInfo?.Info);
  const hasInfo = info instanceof PDFDict && [...info.entries()].length > 0;

  // A signature covers the bytes of the file; rewriting them invalidates it, and
  // keeping /AcroForm keeps the field, not the cryptography. Fields nest, so this
  // has to recurse — a signature is usually a kid, not a top-level field.
  const acroForm = doc.context.lookup(catalog.get(PDFName.of("AcroForm")));
  const anySignature = (ref, seen = new Set()) => {
    const key = String(ref);
    if (seen.has(key)) return false;
    seen.add(key);
    const field = doc.context.lookup(ref);
    if (!(field instanceof PDFDict)) return false;
    if (field.get(PDFName.of("FT"))?.asString?.() === "/Sig") return true;
    const kids = doc.context.lookup(field.get(PDFName.of("Kids")));
    return kids instanceof PDFArray && kids.asArray().some((kid) => anySignature(kid, seen));
  };
  const fields = doc.context.lookup(acroForm?.get(PDFName.of("Fields")));
  // /SigFlags is a bit field; 0 means "no signatures", so its mere presence proves
  // nothing and reporting it as a signature was a false alarm.
  const sigFlags = acroForm?.get(PDFName.of("SigFlags"))?.asNumber?.() ?? 0;
  const signed = sigFlags > 0 ||
    (fields instanceof PDFArray && fields.asArray().some((ref) => anySignature(ref)));

  return [
    has("AcroForm") && "formFields",
    has("Outlines") && "bookmarks",
    attachments && "attachments",
    has("PageLabels") && "pageLabels",
    Boolean(names?.get?.(PDFName.of("Dests"))) || has("Dests") ? "namedDestinations" : null,
    Boolean(names?.get?.(PDFName.of("JavaScript"))) && "documentScripts",
    (has("Metadata") || hasInfo) && "metadata",
    signed && "signatures",
    [...catalog.keys()].some((key) => !CATALOGUE_REBUILT.has(key.asString().replace(/^\//, ""))) && "otherCatalogue",
  ].filter(Boolean);
}
