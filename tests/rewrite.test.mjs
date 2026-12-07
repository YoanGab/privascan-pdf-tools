import { check, group, LIB } from "./harness.mjs";

const { findTextRuns, replaceOperand, literalOperand } = await import(`${LIB}/surgery.js`);

const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const dec = (b) => String.fromCharCode(...b);
const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join(" ");

group("string lexing survives its own escapes");
{
  // A backslash pair immediately before the closing parenthesis used to swallow it
  // and run the string on into the next operator.
  const runs = findTextRuns(enc("BT /F1 1 Tf (a\\\\) Tj (NEXT) Tj ET"));
  check("two runs, correctly split", runs.map((r) => r.text), ["a\\", "NEXT"]);

  const src = enc("BT /F1 1 Tf (a\\(b) Tj ET");
  const run = findTextRuns(src)[0];
  check("escaped paren decodes", run.text, "a(b");
  check("and is re-escaped on the way out", dec(replaceOperand(src, run, literalOperand(enc("x(y")))).includes("(x\\(y)"), true);
}

group("TJ is replaced as one array, kerning and all");
{
  const src = enc("BT /F1 1 Tf [(A) -120 (B) 40 (C)] TJ ET");
  const run = findTextRuns(src)[0];
  check("pieces concatenate", run.text, "ABC");
  const out = dec(replaceOperand(src, run, literalOperand(enc("XYZ"))));
  check("one array, not nested", (out.match(/\[/g) || []).length, 1);
  check("operator kept", out.includes("[(XYZ)] TJ"), true);
}

group("the quote operators keep their own operands");
{
  const src = enc('BT /F1 1 Tf 2 3 (word) " ET');
  const run = findTextRuns(src)[0];
  const out = dec(replaceOperand(src, run, literalOperand(enc("other"))));
  check("word and char spacing survive", out.includes('2 3 (other) "'), true);
}

group("a rewrite leaves every other byte alone");
{
  // Bytes above 0x7F on both sides of the edit: the old string round trip turned
  // each of these into two bytes.
  const src = Uint8Array.from([
    ...enc("q "), 0xff, 0xfe, 0x80, ...enc(" Q BT (target) Tj ET q "), 0x9f, 0xe9, ...enc(" Q"),
  ]);
  const out = replaceOperand(src, findTextRuns(src)[0], literalOperand(enc("new")));
  check("leading bytes untouched", hex(out.slice(0, 5)), hex(src.slice(0, 5)));
  check("trailing bytes untouched", hex(out.slice(-4)), hex(src.slice(-4)));
}

group("offsets stay valid across successive rewrites");
{
  let src = enc("BT (AAA) Tj ET BT (BBB) Tj ET");
  src = replaceOperand(src, findTextRuns(src)[0], literalOperand(enc("MUCH-LONGER")));
  const again = findTextRuns(src);
  check("re-parse sees both", again.map((r) => r.text), ["MUCH-LONGER", "BBB"]);
  check("second rewrite lands right", dec(replaceOperand(src, again[1], literalOperand(enc("ZZ")))), "BT (MUCH-LONGER) Tj ET BT (ZZ) Tj ET");
}

group("a truncated stream terminates");
{
  const started = Date.now();
  const runs = findTextRuns(enc("BT /F1 1 Tf (never closed"));
  check("no runs", runs.length, 0);
  check("returned promptly", Date.now() - started < 500, true);
}
