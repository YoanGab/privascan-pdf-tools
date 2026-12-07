/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

// Content-stream surgery, on bytes.
//
// Two decisions shape this file, and both came from being wrong first.
//
// 1. Everything works on `Uint8Array`, never on a JavaScript string. Decoding a
//    stream with TextDecoder("latin1") and re-encoding it with TextEncoder turns
//    every byte above 0x7F into two — `E9` becomes `C3 A9` — which silently
//    corrupts literal strings and inline image data. Offsets here are byte offsets.
//
// 2. A replacement overwrites the *operand in place* rather than deleting the show
//    operator and appending a new one somewhere else. Show operators advance the
//    text matrix, so removing one moves everything after it in the same BT..ET
//    block; and the surrounding state (font, size, colour, Tz, Tc, Tw, Ts, clipping
//    mode) no longer has to be reproduced, because it is never left behind.

// ---------------------------------------------------------------- byte helpers

const LPAREN = 0x28, RPAREN = 0x29, LT = 0x3c, GT = 0x3e, BACKSLASH = 0x5c;
const LBRACKET = 0x5b, RBRACKET = 0x5d, SLASH = 0x2f, PERCENT = 0x25;

const isWS = (b) => b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09 || b === 0x00 || b === 0x0c;
const isDelim = (b) =>
  b === LPAREN || b === RPAREN || b === LT || b === GT || b === LBRACKET ||
  b === RBRACKET || b === 0x7b || b === 0x7d || b === SLASH || b === PERCENT;

/** ASCII-only view of a byte range — safe for operators, names and numbers. */
const ascii = (bytes, start, end) => {
  let out = "";
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
};

const encodeAscii = (text) => {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
};

export const concatBytes = (chunks) => {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

// ------------------------------------------------------------------- tokenizer

/**
 * Lexes a content stream into tokens carrying byte offsets.
 *
 * Inline images are skipped whole: the bytes between `ID` and `EI` are arbitrary
 * image data, and reading them as operators invents `Tj`, parentheses and `Do`
 * out of JPEG noise.
 */
export function tokenize(bytes) {
  const toks = [];
  let i = 0;
  const push = (type, start, end, value) => toks.push({ type, start, end, value });

  while (i < bytes.length) {
    const b = bytes[i];
    if (isWS(b)) { i++; continue; }

    if (b === PERCENT) {                                  // comment
      while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }

    if (b === LPAREN) {                                   // literal string
      const start = i++;
      let depth = 1;
      while (i < bytes.length && depth > 0) {
        const c = bytes[i];
        if (c === BACKSLASH) { i += 2; continue; }        // escape: skip the pair
        if (c === LPAREN) depth++;
        else if (c === RPAREN) { depth--; if (depth === 0) { i++; break; } }
        i++;
      }
      push("string", start, i);
      continue;
    }

    if (b === LT && bytes[i + 1] !== LT) {                // hex string
      const start = i++;
      while (i < bytes.length && bytes[i] !== GT) i++;
      i++;
      push("hexstring", start, i);
      continue;
    }

    if (b === LT && bytes[i + 1] === LT) { push("dictopen", i, i + 2); i += 2; continue; }
    if (b === GT && bytes[i + 1] === GT) { push("dictclose", i, i + 2); i += 2; continue; }
    if (b === LBRACKET) { push("arrayopen", i, i + 1); i++; continue; }
    if (b === RBRACKET) { push("arrayclose", i, i + 1); i++; continue; }

    if (b === SLASH) {                                    // name
      const start = i++;
      while (i < bytes.length && !isWS(bytes[i]) && !isDelim(bytes[i])) i++;
      push("name", start, i, ascii(bytes, start + 1, i));
      continue;
    }

    const start = i;                                      // number or operator
    while (i < bytes.length && !isWS(bytes[i]) && !isDelim(bytes[i])) i++;
    if (i === start) { i++; continue; }
    const value = ascii(bytes, start, i);

    if (value === "BI") {
      // Inline image: skip past ID, its binary payload, and the closing EI.
      let j = i;
      while (j < bytes.length - 1 && !(bytes[j] === 0x49 && bytes[j + 1] === 0x44)) j++;   // "ID"
      j += 3;                                             // ID + one whitespace byte
      while (j < bytes.length - 1) {
        const atEI = bytes[j] === 0x45 && bytes[j + 1] === 0x49;                          // "EI"
        if (atEI && (j + 2 >= bytes.length || isWS(bytes[j + 2])) && isWS(bytes[j - 1])) break;
        j++;
      }
      i = Math.min(bytes.length, j + 2);
      push("op", start, i, "BI-EI");
      continue;
    }

    push(/^[-+.\d]+$/.test(value) ? "number" : "op", start, i, value);
  }
  return toks;
}

// ------------------------------------------------------------ matrix helpers

const mul = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
export const IDENTITY = [1, 0, 0, 1, 0, 0];

const OCTAL = { 110: "\n", 114: "\r", 116: "\t", 98: "\b", 102: "\f" };

/** Decodes a `(...)` literal into the bytes it denotes. */
function decodeLiteral(bytes, start, end) {
  const out = [];
  for (let i = start + 1; i < end - 1; i++) {
    const b = bytes[i];
    if (b !== BACKSLASH) { out.push(b); continue; }
    const next = bytes[++i];
    if (next >= 0x30 && next <= 0x37) {                   // \ooo
      let code = next - 0x30;
      for (let k = 0; k < 2 && bytes[i + 1] >= 0x30 && bytes[i + 1] <= 0x37; k++) {
        code = code * 8 + (bytes[++i] - 0x30);
      }
      out.push(code & 0xff);
    } else if (next === 0x0a) {                           // line continuation
      continue;
    } else if (next === 0x0d) {
      if (bytes[i + 1] === 0x0a) i++;
    } else if (OCTAL[next]) {
      out.push(OCTAL[next].charCodeAt(0));
    } else {
      out.push(next);
    }
  }
  return Uint8Array.from(out);
}

/** Decodes a `<...>` hex string, padding an odd final digit with 0 as the spec says. */
function decodeHex(bytes, start, end) {
  const digits = [];
  for (let i = start + 1; i < end - 1; i++) {
    const c = bytes[i];
    const v =
      c >= 0x30 && c <= 0x39 ? c - 0x30 :
      c >= 0x41 && c <= 0x46 ? c - 0x37 :
      c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
    if (v >= 0) digits.push(v);
  }
  if (digits.length % 2) digits.push(0);
  const out = new Uint8Array(digits.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = (digits[i * 2] << 4) | digits[i * 2 + 1];
  return out;
}

// --------------------------------------------------------------- extraction

const SHOW_OPS = new Set(["Tj", "TJ", "'", '"']);

/**
 * Every text-showing operator, with the state needed to describe it and the byte
 * span of the operand to overwrite.
 *
 * @param {Uint8Array} bytes
 * @param {number[]} initialCTM transform a Form XObject was invoked under
 */
export function findTextRuns(bytes, initialCTM = IDENTITY) {
  const toks = tokenize(bytes);
  const runs = [];

  let ctm = initialCTM;
  const gsStack = [];
  let tm = IDENTITY, tlm = IDENTITY;
  let font = null, size = 0, leading = 0, fill = [0, 0, 0];
  let renderMode = 0, scaleH = 100, charSpace = 0, wordSpace = 0, rise = 0;
  let inText = false, block = 0;
  // Which /ExtGState dictionaries are in force. An ExtGState may carry /Font, which
  // silently replaces the font this tracker believes is active, and /ca, which can
  // make the text fully transparent while it still looks like ordinary visible text.
  // Neither is readable from the stream alone, so the names travel with the run and
  // the caller — which has the resources — decides.
  let graphicsStates = [];
  let fontSetAt = 0;
  let operands = [];

  const nums = () => operands.filter((o) => o.type === "number").map((o) => parseFloat(o.value));

  for (const t of toks) {
    if (t.type !== "op") { operands.push(t); continue; }
    const n = nums();

    switch (t.value) {
      case "q":
        gsStack.push({ ctm, fill, font, size, leading, renderMode, scaleH, charSpace, wordSpace, rise, graphicsStates: [...graphicsStates], fontSetAt });
        break;
      case "Q": {
        const s = gsStack.pop();
        // The whole text state is restored, not just the transform: a `q /F2 20 Tf Q`
        // used to leave the run reported in F2/20 when the page had gone back to F1/10.
        if (s) ({ ctm, fill, font, size, leading, renderMode, scaleH, charSpace, wordSpace, rise, graphicsStates, fontSetAt } = s);
        break;
      }
      case "cm": if (n.length >= 6) ctm = mul(n.slice(-6), ctm); break;
      case "BT": inText = true; tm = IDENTITY; tlm = IDENTITY; block++; break;
      case "ET": inText = false; break;
      case "Tf": {
        const name = [...operands].reverse().find((o) => o.type === "name");
        if (name) font = name.value;
        if (n.length) size = n[n.length - 1];
        // Anything an earlier /ExtGState said about the font is now overridden by
        // this operator, so only what comes after it can still be in doubt.
        fontSetAt = graphicsStates.length;
        break;
      }
      case "TL": if (n.length) leading = n[n.length - 1]; break;
      case "Tz": if (n.length) scaleH = n[n.length - 1]; break;
      case "Tc": if (n.length) charSpace = n[n.length - 1]; break;
      case "Tw": if (n.length) wordSpace = n[n.length - 1]; break;
      case "Ts": if (n.length) rise = n[n.length - 1]; break;
      case "Tr": if (n.length) renderMode = n[n.length - 1]; break;
      case "Tm": if (n.length >= 6) { tm = n.slice(-6); tlm = tm; } break;
      case "Td": if (n.length >= 2) { tlm = mul([1, 0, 0, 1, n[n.length - 2], n[n.length - 1]], tlm); tm = tlm; } break;
      case "TD": if (n.length >= 2) { leading = -n[n.length - 1]; tlm = mul([1, 0, 0, 1, n[n.length - 2], n[n.length - 1]], tlm); tm = tlm; } break;
      case "T*": tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm; break;
      case "gs": {
        // Kept in order and NOT deduplicated: `/GSfont gs /F1 12 Tf /GSfont gs`
        // applies that state twice, and dropping the second occurrence hid the one
        // that came after the font was set.
        const name = [...operands].reverse().find((o) => o.type === "name");
        if (name) graphicsStates = [...graphicsStates, name.value];
        break;
      }
      case "rg": case "sc": case "scn": if (n.length >= 3) fill = n.slice(-3); break;
      case "g": if (n.length >= 1) fill = [n[0], n[0], n[0]]; break;
      default: break;
    }

    if (SHOW_OPS.has(t.value)) {
      // `'` and `"` move to the next line before showing.
      if (t.value === "'" || t.value === '"') { tlm = mul([1, 0, 0, 1, 0, -leading], tlm); tm = tlm; }

      const pieces = operands.filter((o) => o.type === "string" || o.type === "hexstring");
      let raw = new Uint8Array(0);
      for (const p of pieces) {
        raw = concatBytes([raw, p.type === "string" ? decodeLiteral(bytes, p.start, p.end) : decodeHex(bytes, p.start, p.end)]);
      }

      if (raw.length && inText) {
        const m = mul(tm, ctm);
        // The operand span covers the whole array for TJ, so a replacement keeps the
        // operator and its arity intact.
        const first = operands.find((o) => ["string", "hexstring", "arrayopen"].includes(o.type));
        const last = [...operands].reverse().find((o) => ["string", "hexstring", "arrayclose"].includes(o.type));
        runs.push({
          bytes: raw,
          text: ascii(raw, 0, raw.length),
          font, size, fill: [...fill], block,
          invisible: renderMode === 3 || renderMode === 7,
          clipping: renderMode >= 4,
          scaleH, charSpace, wordSpace, rise,
          x: m[4], y: m[5], matrix: m,
          operator: t.value,
          // The numbers inside a TJ array nudge individual glyphs apart. A rewrite
          // replaces the array with one string, so those nudges are gone — the
          // words are right, the letter spacing is the font's default. Flagged so
          // the reader is told rather than left to notice.
          kerned: t.value === "TJ" && operands.some((o) => o.type === "number"),
          graphicsStates: [...graphicsStates],
          // Only these can still have replaced the font: an explicit `Tf` after them
          // settles the question, and refusing the line anyway was a pointless refusal.
          graphicsStatesAfterFont: graphicsStates.slice(fontSetAt),
          // True when this stream selected its own font. An enclosing /ExtGState
          // /Font is then irrelevant, whatever the invoking stream did.
          fontFromStream: fontSetAt > 0 || font !== null,
          renderMode,
          operandStart: first ? first.start : t.start,
          operandEnd: last ? last.end : t.start,
        });
      }
    }

    operands = [];
  }

  // A show operator advances the text matrix for the ones after it in the same
  // block, and the advance depends on the glyphs shown. Changing a run's text
  // therefore moves its neighbours — unless it has none.
  const perBlock = new Map();
  for (const r of runs) perBlock.set(r.block, (perBlock.get(r.block) ?? 0) + 1);
  for (const r of runs) r.solo = perBlock.get(r.block) === 1;

  return runs;
}

// ----------------------------------------------------------------- rewriting

const ESCAPE = new Set([LPAREN, RPAREN, BACKSLASH]);

/** `(...)` operand bytes for a simple font, with the three characters that need escaping. */
export function literalOperand(raw) {
  const out = [LPAREN];
  for (const b of raw) {
    if (ESCAPE.has(b)) out.push(BACKSLASH);
    out.push(b);
  }
  out.push(RPAREN);
  return Uint8Array.from(out);
}

/** `<...>` operand bytes, used when the font's codes are not characters. */
export function hexOperand(hex) {
  return encodeAscii(`<${hex}>`);
}

/**
 * Overwrites a run's operand in place.
 *
 * Everything else in the stream — the operator, the text state around it, the
 * bytes of every other object — is left untouched, which is the whole point.
 */
export function replaceOperand(bytes, run, operand) {
  const wrapped = run.operator === "TJ" ? concatBytes([encodeAscii("["), operand, encodeAscii("]")]) : operand;
  return concatBytes([bytes.subarray(0, run.operandStart), wrapped, bytes.subarray(run.operandEnd)]);
}
