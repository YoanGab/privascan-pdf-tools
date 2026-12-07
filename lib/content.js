/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Collects everything a page draws, including what it delegates.
 *
 * A page's own content stream is only part of the story: generators routinely
 * wrap text in a Form XObject and invoke it with `Do`. Sejda's OCR layer does
 * exactly that. Reading only the page stream makes such a document look empty,
 * which is worse than unsupported — it reports "this is a scan" about a file full
 * of text.
 *
 * Streams are carried as bytes throughout. Decoding them to a string and encoding
 * them back changes every byte above 0x7F, which corrupts literal strings and
 * inline image data.
 */

import { IDENTITY, tokenize } from "./surgery.js";

const mul = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];

/**
 * pdf-lib's typed lookup throws when the object is not the expected type, and a
 * real file will happily point /Resources or /XObject at something else. A
 * malformed corner should degrade to "nothing to edit here", never to "this file
 * could not be read".
 */
const dictOf = (doc, value) => {
  try {
    return doc.context.lookup(value, window.PDFLib.PDFDict) ?? null;
  } catch {
    return null;
  }
};

const nameOf = (key) => key.asString().replace(/^\//, "");

/**
 * Resolves /Resources the way a reader does: a page that declares none inherits
 * from its ancestors. Reading only the page's own entry made an inherited font —
 * CMap and all — invisible, which let an unproven encoding through.
 */
function inheritedResources(doc, page) {
  const { PDFName } = window.PDFLib;
  // Bounded by having seen the node before, not by a count: a page tree is legally
  // any depth, and a fixed limit made a resource at level 34 simply invisible — the
  // font it named then looked absent rather than deep.
  const seen = new Set();
  let node = page.node;
  while (node && !seen.has(node)) {
    seen.add(node);
    const own = dictOf(doc, node.get(PDFName.of("Resources")));
    if (own) return own;
    const parent = node.get(PDFName.of("Parent"));
    node = parent ? doc.context.lookup(parent) : null;
  }
  return null;
}


/**
 * True when a stream carries an inline image.
 *
 * The bytes between `ID` and `EI` are arbitrary, so the scanner that skips them
 * can be made to stop on a forged `EI` and read image data as text — which would
 * let an edit overwrite pixels believing they were a word. Reading such a stream
 * is fine; writing to it is refused until the skip is provably exact.
 */
const isSpace = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x0c || b === 0x00;
const isDelim = (b) =>
  b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e || b === 0x5b ||
  b === 0x5d || b === 0x7b || b === 0x7d || b === 0x2f || b === 0x25;

/** A token boundary: whitespace, a delimiter, or the edge of the stream. */
const boundary = (bytes, i) => i < 0 || i >= bytes.length || isSpace(bytes[i]) || isDelim(bytes[i]);

const hasInlineImage = (bytes) => {
  // Start at 0: a stream may open on BI, and the previous guard skipped that case.
  for (let i = 0; i <= bytes.length - 2; i++) {
    if (bytes[i] === 0x42 && bytes[i + 1] === 0x49 && boundary(bytes, i - 1) && boundary(bytes, i + 2)) {
      return true;
    }
  }
  return false;
};

/** Entries that describe the encoding rather than the object, replaced on write. */
// Dropped rather than copied: /Filter and friends describe the new bytes, and
// /F, /FFilter, /FDecodeParms point at an external file whose data would take
// precedence over the bytes just written.
const ENCODING_KEYS = new Set([
  "Filter", "Length", "DecodeParms", "DL", "F", "FFilter", "FDecodeParms",
]);

/**
 * Writes new bytes into an existing stream, keeping its dictionary.
 *
 * Assigning a freshly built stream over the reference replaces the whole object,
 * and a Form XObject's dictionary is not decoration: without `/Subtype /Form`,
 * `/BBox` and `/Resources` the `Do` that draws it no longer resolves, and every
 * bit of that form's content vanishes — not just the edited text. Only the
 * encoding entries are allowed to change.
 */
export function writeStream(doc, ref, bytes) {
  const { PDFName, PDFRawStream } = window.PDFLib;
  const original = doc.context.lookup(ref);
  const replacement = doc.context.flateStream(bytes);

  if (original instanceof PDFRawStream) {
    for (const [key, value] of original.dict.entries()) {
      if (!ENCODING_KEYS.has(nameOf(key))) replacement.dict.set(PDFName.of(nameOf(key)), value);
    }
  }
  doc.context.assign(ref, replacement);
}

/**
 * Every `Do` in `bytes` that names an XObject, with the CTM and the /ExtGState
 * names in force there.
 *
 * The graphics state travels through `Do` — `/GShidden gs /Fx Do` runs the form's
 * whole content under that state. Carrying only the CTM meant text made invisible
 * by an ExtGState *outside* a form was offered as ordinary editable text, because
 * nothing inside the form said anything was unusual.
 */
function invocations(bytes) {
  const toks = tokenize(bytes);
  const out = [];
  let ctm = IDENTITY;
  let graphicsStates = [];
  const stack = [];
  let operands = [];

  for (const t of toks) {
    if (t.type !== "op") { operands.push(t); continue; }
    if (t.value === "q") stack.push({ ctm, graphicsStates });
    else if (t.value === "Q") {
      const saved = stack.pop();
      ctm = saved?.ctm ?? IDENTITY;
      graphicsStates = saved?.graphicsStates ?? [];
    } else if (t.value === "cm") {
      const n = operands.filter((o) => o.type === "number").map((o) => parseFloat(o.value));
      if (n.length >= 6) ctm = mul(n.slice(-6), ctm);
    } else if (t.value === "gs") {
      const name = [...operands].reverse().find((o) => o.type === "name");
      if (name) graphicsStates = [...graphicsStates, name.value];
    } else if (t.value === "Do") {
      const name = [...operands].reverse().find((o) => o.type === "name");
      if (name) out.push({ name: name.value, ctm, graphicsStates });
    }
    operands = [];
  }
  return out;
}

/**
 * Counts how many times each stream is actually drawn across the document.
 *
 * Counting dictionary entries was not enough: it missed a form invoked twice on
 * one page, a form reached through another form, and a `/Contents` stream shared
 * by several pages. Any of those makes an edit change more than the reader asked
 * for, so the count has to follow the `Do` operators and the page contents, not
 * the declarations.
 */
function usageCounts(doc) {
  const { PDFName, PDFRawStream } = window.PDFLib;
  const counts = new Map();
  // Set if the walk ever gives up. A missed consumer is a false "safe to rewrite",
  // so the caller treats truncation as "everything is shared" rather than as a
  // slightly incomplete count.
  let truncated = false;
  const bump = (ref) => {
    const key = String(ref);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };

  const walkContents = (obj, seen) => {
    const value = doc.context.lookup(obj);
    if (value instanceof PDFRawStream) { bump(obj); return; }
    if (value && typeof value.asArray === "function") value.asArray().forEach((o) => walkContents(o, seen));
  };

  // Bounded by cycle detection, not by a depth number. The old limit of four levels
  // meant a form reached through five nested appearances was counted as unused, and
  // rewriting it changed a signature's look on another page without a word. The
  // remaining ceiling is a runaway guard, far past any real document.
  const walkForms = (bytes, resources, depth, chain) => {
    if (depth > 256) { truncated = true; return; }
    const xobjects = dictOf(doc, resources?.get(PDFName.of("XObject")));
    if (!xobjects) return;

    for (const { name } of invocations(bytes)) {
      let entry = null;
      for (const [key, value] of xobjects.entries()) {
        if (nameOf(key) === name) { entry = value; break; }
      }
      if (!entry) continue;
      bump(entry);

      const id = String(entry);
      if (chain.has(id)) continue;                        // a real cycle guard
      const stream = doc.context.lookup(entry);
      if (!(stream instanceof PDFRawStream)) continue;
      if (stream.dict.get(PDFName.of("Subtype"))?.asString?.() !== "/Form") continue;

      const nested = dictOf(doc, stream.dict.get(PDFName.of("Resources"))) ?? resources;
      walkForms(window.PDFLib.decodePDFRawStream(stream).decode(), nested, depth + 1, new Set([...chain, id]));
    }
  };

  // An appearance stream is drawn by the viewer just like a Do, so a form reached
  // through /Annots -> /AP counts as another user of it. Missing them let an edit
  // change a stamp or a signature's look on another page without a word.
  //
  // Counting the appearance stream itself is not enough: an appearance is a Form
  // like any other and may invoke further forms with `Do`. A form reached only that
  // way looked unused, so rewriting it changed both the page and the annotation.
  const useAppearance = (ref) => {
    bump(ref);
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) return;
    const resources = dictOf(doc, stream.dict.get(PDFName.of("Resources")));
    if (!resources) return;
    walkForms(window.PDFLib.decodePDFRawStream(stream).decode(), resources, 1, new Set([String(ref)]));
  };

  const walkAppearances = (page) => {
    const annots = doc.context.lookup(page.node.get(PDFName.of("Annots")));
    if (!annots?.asArray) return;
    for (const ref of annots.asArray()) {
      const annot = dictOf(doc, ref);
      const ap = dictOf(doc, annot?.get(PDFName.of("AP")));
      if (!ap) continue;
      for (const [, value] of ap.entries()) {
        const target = doc.context.lookup(value);
        if (target instanceof PDFRawStream) { useAppearance(value); continue; }
        // /AP /N may be a dictionary of appearance states rather than one stream.
        const states = dictOf(doc, value);
        if (states) for (const [, sub] of states.entries()) useAppearance(sub);
      }
    }
  };

  for (const page of doc.getPages()) {
    const contents = page.node.get(PDFName.of("Contents"));
    walkContents(contents, new Set());
    walkAppearances(page);

    const resources = inheritedResources(doc, page);
    const chunks = [];
    const collect = (obj) => {
      const value = doc.context.lookup(obj);
      if (value instanceof PDFRawStream) { chunks.push(window.PDFLib.decodePDFRawStream(value).decode()); return; }
      if (value && typeof value.asArray === "function") value.asArray().forEach(collect);
    };
    collect(contents);
    walkForms(joinStreams(chunks.length ? chunks : [new Uint8Array(0)]), resources, 1, new Set());
  }
  return { counts, truncated };
}

function joinStreams(chunks) {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((n, c) => n + c.length + 1, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
    out[at++] = 0x0a;
  }
  return out;
}

/**
 * @returns {{refs: any[], bytes: Uint8Array, ctm: number[], resources: any,
 *            isPage: boolean, shared: boolean}[]}
 */
// The collection follows the same rule as the count: bounded by cycle detection.
// A fixed depth meant a document whose only text sat inside ten nested forms
// reported *no text at all* — and the interface then told the reader their file
// was a scan, which was simply untrue. The remaining ceiling is a runaway guard;
// reaching it sets `truncated` on the result so the caller can say so.
export function collectContent(doc, page, maxDepth = 256) {
  const { PDFName, PDFRawStream } = window.PDFLib;
  const units = [];
  const { counts: shares, truncated } = usageCounts(doc);

  // 1. the page's own streams, concatenated as viewers do
  const refs = [];
  const chunks = [];
  const walk = (obj) => {
    const value = doc.context.lookup(obj);
    if (value instanceof PDFRawStream) {
      refs.push(obj);
      chunks.push(window.PDFLib.decodePDFRawStream(value).decode());
      return;
    }
    if (value && typeof value.asArray === "function") value.asArray().forEach(walk);
  };
  walk(page.node.get(PDFName.of("Contents")));

  const joined = joinStreams(chunks.length ? chunks : [new Uint8Array(0)]);
  const pageResources = inheritedResources(doc, page);
  units.push({
    refs, bytes: joined, ctm: IDENTITY, resources: pageResources,
    isPage: true,
    // Nothing outside a page's own stream can have set its graphics state.
    gsFrames: [],
    // Several page streams concatenate for reading, but a byte offset in the joined
    // view no longer maps to one object, so writing back is refused.
    shared: truncated || refs.length > 1 || hasInlineImage(joined) || refs.some((r) => (shares.get(String(r)) ?? 0) > 1),
  });

  // 2. the Form XObjects it invokes, recursively, guarding against cycles
  const seen = new Set();
  let deepened = false;
  const visit = (source, resources, base, depth, frames, chain) => {
    if (depth > maxDepth) { deepened = true; return; }
    const xobjects = dictOf(doc, resources?.get(PDFName.of("XObject")));
    if (!xobjects) return;

    for (const { name, ctm, graphicsStates } of invocations(source)) {
      let entry = null;
      for (const [key, value] of xobjects.entries()) {
        if (nameOf(key) === name) { entry = value; break; }
      }
      if (!entry) continue;

      const id = `${String(entry)}@${ctm.join(",")}@${depth}`;
      if (seen.has(id)) continue;
      seen.add(id);
      // A form that invokes itself, directly or through others, would otherwise
      // recurse until the runaway guard rather than stopping at the real cycle.
      const link = String(entry);
      if (chain.has(link)) continue;

      const stream = doc.context.lookup(entry);
      if (!(stream instanceof PDFRawStream)) continue;
      if (stream.dict.get(PDFName.of("Subtype"))?.asString?.() !== "/Form") continue;

      const own = stream.dict.get(PDFName.of("Matrix"))?.asArray?.().map((v) => v.asNumber?.() ?? 0);
      const invoked = mul(ctm, base);
      const full = own?.length === 6 ? mul(own, invoked) : invoked;
      const ownResources = dictOf(doc, stream.dict.get(PDFName.of("Resources"))) ?? resources;
      const body = window.PDFLib.decodePDFRawStream(stream).decode();

      // The state at the `Do`, resolved against the *invoking* stream's resources —
      // the names mean nothing inside the form, whose own resources are different.
      const nested = graphicsStates.length
        ? [...frames, { names: graphicsStates, resources }]
        : frames;

      units.push({
        refs: [entry], bytes: body, ctm: full, resources: ownResources, isPage: false,
        gsFrames: nested,
        // A form drawn from more than one place cannot be edited for just one of
        // them: rewriting its stream changes every occurrence, on every page.
        shared: truncated || (shares.get(String(entry)) ?? 0) > 1 || hasInlineImage(body),
      });
      visit(body, ownResources, full, depth + 1, nested, new Set([...chain, link]));
    }
  };
  visit(joined, pageResources, IDENTITY, 1, [], new Set());

  // Carried on the array rather than changing the return shape: every caller reads
  // it as a list, and only the ones that report "no text" need to know.
  units.truncated = deepened;
  return units;
}
