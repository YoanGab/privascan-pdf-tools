/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Reads a font's `/ToUnicode` CMap so text can be written back in the font's own
 * encoding.
 *
 * This is what makes a subsetted font partly editable. Such a font stores glyph
 * indices rather than characters, so writing new bytes normally renders the wrong
 * glyphs — but the CMap gives the code→character mapping, and inverting it gives
 * character→code. Any character that already appears somewhere on the page can
 * therefore be written back correctly. Characters absent from the subset cannot:
 * the glyph simply is not in the file, and no library can invent it.
 */

// Read at call time, not import time: pdf-lib loads separately and may not be on
// window yet when this module is evaluated.
const lib = () => {
  const PDFLib = globalThis.window?.PDFLib;
  if (!PDFLib) throw new Error("pdf-lib is not loaded");
  return PDFLib;
};
const pdfName = (name) => lib().PDFName.of(name);
const PDFDictClass = () => lib().PDFDict;

/** `/Helvetica#2DBold` → `Helvetica-Bold`. */
const decodeName = (name) => name.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

const hexToString = (hex) => {
  let out = "";
  for (let i = 0; i + 3 < hex.length + 1; i += 4) {
    const unit = hex.slice(i, i + 4);
    if (unit.length === 4) out += String.fromCharCode(parseInt(unit, 16));
  }
  return out;
};

/**
 * Parses the `bfchar` and `bfrange` sections of a ToUnicode CMap.
 * @returns {{codeToChar: Map<number, string>, charToCode: Map<string, number>, bytes: number}}
 */
export function parseCMap(source) {
  const codeToChar = new Map();

  for (const [, body] of source.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const [, src, dst] of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      codeToChar.set(parseInt(src, 16), hexToString(dst));
    }
  }

  for (const [, body] of source.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    // <lo> <hi> <dst>  — consecutive codes map to consecutive characters
    for (const [, lo, hi, dst] of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const start = parseInt(lo, 16);
      const end = parseInt(hi, 16);
      if (!dst) continue;
      // The destination is a big-endian UTF-16 sequence, and consecutive codes
      // increment it as a whole. Incrementing only the first code unit turns the
      // surrogate pair for U+1F601 into U+1FA00 — a different character entirely.
      const units = [];
      for (let i = 0; i + 4 <= dst.length; i += 4) units.push(parseInt(dst.slice(i, i + 4), 16));
      if (!units.length) continue;
      for (let code = start; code <= end && code - start < 65536; code++) {
        const shifted = [...units];
        shifted[shifted.length - 1] += code - start;
        // Carry, so a run crossing 0xFFFF still lands on the right character.
        for (let i = shifted.length - 1; i > 0 && shifted[i] > 0xffff; i--) {
          shifted[i] -= 0x10000;
          shifted[i - 1] += 1;
        }
        codeToChar.set(code, String.fromCharCode(...shifted));
      }
    }
    // <lo> <hi> [ <a> <b> … ] — an explicit destination per code
    for (const [, lo, , list] of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      let code = parseInt(lo, 16);
      for (const [, dst] of list.matchAll(/<([0-9A-Fa-f]+)>/g)) codeToChar.set(code++, hexToString(dst));
    }
  }

  // Codespace width decides whether codes are written as one byte or two. A font
  // may declare several widths at once, and picking one of them would re-encode a
  // valid 1-byte code as 2 bytes — a silent corruption, not a missing feature. Such
  // a CMap is reported as unusable instead.
  const space = source.match(/begincodespacerange([\s\S]*?)endcodespacerange/);
  const widths = new Set(
    [...(space?.[1].matchAll(/<([0-9A-Fa-f]+)>/g) ?? [])].map((m) => Math.ceil(m[1].length / 2)),
  );
  const mixed = widths.size > 1;
  const bytes = widths.size === 1 ? [...widths][0] : 1;

  // `usecmap` imports codespace and mappings from a CMap that is not in this
  // stream — often a predefined one shipped with the reader. What we parsed here
  // is therefore a fragment: codes it does not list are not absent from the font,
  // only absent from this half of the definition. Encoding against a fragment
  // writes plausible bytes that mean something else, so it is refused outright.
  const external = /\busecmap\b/.test(source);

  // First code wins, so the character maps back to the glyph the document already uses.
  const charToCode = new Map();
  for (const [code, char] of codeToChar) if (char && !charToCode.has(char)) charToCode.set(char, code);

  return { codeToChar, charToCode, bytes, mixed, external };
}

/**
 * Loads the CMap for the font named in a content stream (`/f-0-0`, `/F1`…).
 * Returns null when the font has no `/ToUnicode` — then nothing can be written back.
 */
export function fontEncoding(doc, resources, name) {
  try {
    const fonts = doc.context.lookup(resources?.get(pdfName("Font")), PDFDictClass());
    if (!fonts) return null;

    const wanted = decodeName(name);
    let dict = null;
    for (const [key, value] of fonts.entries()) {
      if (decodeName(key.asString().replace(/^\//, "")) === wanted) {
        dict = doc.context.lookup(value, PDFDictClass());
        break;
      }
    }
    if (!dict) return null;

    const stream = doc.context.lookup(dict.get(pdfName("ToUnicode")));
    if (!stream) return null;

    const source = new TextDecoder("latin1").decode(lib().decodePDFRawStream(stream).decode());
    const map = parseCMap(source);
    if (map.mixed || map.external) return null;
    const subtype = dict.get(pdfName("Subtype"))?.asString?.() ?? "";
    if (/Type0/.test(subtype) && map.bytes !== 2) return null;
    return map;
  } catch {
    return null;
  }
}

/**
 * Encodes `text` in the font's own codes.
 * @returns {{hex: string}|{missing: string[]}} the bytes to write, or the
 *   characters the subset does not contain.
 */
export function encodeWithFont(text, encoding) {
  const missing = [];
  let hex = "";
  const width = encoding.bytes * 2;
  for (const char of text) {
    const code = encoding.charToCode.get(char);
    if (code === undefined) {
      if (!missing.includes(char)) missing.push(char);
      continue;
    }
    hex += code.toString(16).toUpperCase().padStart(width, "0");
  }
  return missing.length ? { missing } : { hex };
}

/**
 * Characters that WinAnsiEncoding places in 0x80–0x9F, where Latin-1 has control
 * codes. Everything else in WinAnsi — 0x20–0x7E and 0xA0–0xFF — is Latin-1, so
 * `charCodeAt` is the right byte there and only this range needs a table.
 */
const WIN_ANSI_HIGH = new Map(Object.entries({
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87,
  "ˆ": 0x88, "‰": 0x89, "Š": 0x8a, "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91,
  "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97, "˜": 0x98,
  "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
}));

/**
 * Names the encoding of a simple font, or returns null when it cannot be proven.
 *
 * The earlier version answered a plain yes/no and every "yes" was then written out
 * with `charCodeAt`, i.e. as Latin-1. That is right for WinAnsiEncoding and wrong
 * for the other two: in MacRomanEncoding "é" is byte 0x8E, so writing 0xE9 rendered
 * "È" — a different letter, with nothing said. The name is returned so the encoder
 * can write the bytes that encoding actually calls for, or refuse.
 *
 * A font with no /Encoding at all is refused: its built-in encoding lives inside the
 * embedded font programme, which is not read here, so nothing about it is proven.
 *
 * @returns {"WinAnsiEncoding"|"MacRomanEncoding"|"StandardEncoding"|null}
 */
export function simpleEncoding(doc, resources, name) {
  const KNOWN = ["WinAnsiEncoding", "MacRomanEncoding", "StandardEncoding"];
  try {
    const fonts = doc.context.lookup(resources?.get(pdfName("Font")), PDFDictClass());
    if (!fonts) return null;

    const wanted = decodeName(name);
    let dict = null;
    for (const [key, value] of fonts.entries()) {
      if (decodeName(key.asString().replace(/^\//, "")) === wanted) {
        dict = doc.context.lookup(value, PDFDictClass());
        break;
      }
    }
    if (!dict) return null;

    const subtype = dict.get(pdfName("Subtype"))?.asString?.() ?? "";
    if (!/Type1|TrueType|MMType1/.test(subtype)) return null;

    const encoding = dict.get(pdfName("Encoding"));
    if (!encoding) return null;                      // built-in, and therefore unknown

    const named = encoding.asString?.()?.replace(/^\//, "");
    if (named) return KNOWN.includes(named) ? named : null;

    // An encoding dictionary is only usable when it redefines nothing.
    const table = doc.context.lookup(encoding, PDFDictClass());
    if (!table) return null;
    if (table.get(pdfName("Differences"))) return null;
    const base = table.get(pdfName("BaseEncoding"))?.asString?.()?.replace(/^\//, "");
    return base && KNOWN.includes(base) ? base : null;
  } catch {
    return null;
  }
}

/**
 * True when any of the named /ExtGState dictionaries changes something this
 * rewriter relies on.
 *
 * `gs` can set /Font, which replaces the font the stream last selected with `Tf` —
 * so the tokenizer's idea of the active font is simply wrong from that point on,
 * and an edit encoded for the wrong font renders the wrong glyphs. It can also set
 * /ca to 0, which makes the text invisible while it still looks like ordinary
 * editable text on screen. Both cases are refused rather than second-guessed.
 */
export function graphicsStateUnsafe(doc, run, unit) {
  // The whole invocation chain, outermost first, then the run's own stream. The
  // graphics state is one running value across all of it, so evaluating each frame
  // on its own got both halves wrong: an outer `ca 0` cancelled by an inner `ca 1`
  // was still refused, and an inner `Tf` did not clear an outer /Font.
  const frames = [
    ...(unit?.gsFrames ?? []).map((f) => ({ names: f.names, resources: f.resources, own: false })),
    { names: run.graphicsStates ?? [], resources: unit?.resources, own: true },
  ];
  if (!frames.some((f) => f.names.length)) return false;

  try {
    let alpha, strokeAlpha;
    let fontFromExtGState = false;

    for (const frame of frames) {
      const states = doc.context.lookup(frame.resources?.get(pdfName("ExtGState")), PDFDictClass());
      // A `gs` naming a dictionary that cannot be resolved is itself a reason to stop.
      if (frame.names.length && !states) return true;

      // Which states can still be lying about the font. In the run's own stream,
      // only those applied after its last `Tf`. In an enclosing stream, only if
      // the run's own stream never named a font at all — a `Tf` inside a form
      // overrides whatever the caller's /ExtGState had set.
      const fontRelevant = frame.own
        ? (run.graphicsStatesAfterFont ?? frame.names)
        : (run.fontFromStream ? [] : frame.names);

      for (const wanted of frame.names) {
        let dict = null;
        for (const [key, value] of states.entries()) {
          if (decodeName(key.asString().replace(/^\//, "")) === decodeName(wanted)) {
            dict = doc.context.lookup(value, PDFDictClass());
            break;
          }
        }
        if (!dict) return true;
        if (dict.get(pdfName("Font")) && fontRelevant.includes(wanted)) fontFromExtGState = true;

        const fill = dict.get(pdfName("ca"))?.asNumber?.();
        if (fill !== undefined) alpha = fill;
        const stroke = dict.get(pdfName("CA"))?.asNumber?.();
        if (stroke !== undefined) strokeAlpha = stroke;
      }
    }

    if (fontFromExtGState) return true;

    // Invisible when everything it paints with is transparent. Which of the two
    // alphas applies depends on the render mode: 1 and 5 stroke only, 7 paints
    // nothing at all and is already handled as an OCR layer elsewhere.
    const mode = run.renderMode ?? 0;
    const fills = [0, 2, 4, 6].includes(mode);
    const strokes = [1, 2, 5, 6].includes(mode);
    const fillGone = !fills || (alpha !== undefined && alpha <= 0);
    const strokeGone = !strokes || (strokeAlpha !== undefined && strokeAlpha <= 0);
    return fillGone && strokeGone && (fills || strokes);
  } catch {
    return true;
  }
}

/**
 * Encodes `text` for a simple font, or names the characters it cannot encode.
 *
 * Only what is certain is written:
 *
 *  - **WinAnsiEncoding** is Latin-1 everywhere except 0x80–0x9F, which the table
 *    above covers, so the full accented range works.
 *  - **MacRomanEncoding** agrees with ASCII on 0x20–0x7E and diverges above it.
 *    Rather than carry a table whose accuracy would itself have to be trusted, the
 *    rest is refused — a refusal the reader sees beats a letter silently changed.
 *  - **StandardEncoding** additionally puts typographic quotes on 0x27 and 0x60,
 *    so those two are refused as well.
 *
 * @returns {{bytes: Uint8Array}|{missing: string[]}}
 */
export function encodeSimple(text, encodingName) {
  const out = [];
  const missing = [];
  const add = (char) => { if (!missing.includes(char)) missing.push(char); };

  for (const char of text) {
    const code = char.codePointAt(0);
    const ascii = code >= 0x20 && code <= 0x7e;

    if (encodingName === "WinAnsiEncoding") {
      if (ascii || (code >= 0xa0 && code <= 0xff)) out.push(code);
      else if (WIN_ANSI_HIGH.has(char)) out.push(WIN_ANSI_HIGH.get(char));
      else add(char);
      continue;
    }
    if (encodingName === "StandardEncoding") {
      if (ascii && char !== "'" && char !== "`") out.push(code);
      else add(char);
      continue;
    }
    if (encodingName === "MacRomanEncoding") {
      if (ascii) out.push(code);
      else add(char);
      continue;
    }
    add(char);
  }

  return missing.length ? { missing } : { bytes: Uint8Array.from(out) };
}
