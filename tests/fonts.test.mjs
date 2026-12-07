import { check, group, LIB } from "./harness.mjs";

const { parseCMap, encodeWithFont } = await import(`${LIB}/fonts.js`);

const cmap = (body) => `1 begincodespacerange <00> <FF> endcodespacerange ${body}`;
const codePoint = (map, code) => map.codeToChar.get(code)?.codePointAt(0).toString(16).toUpperCase();

group("bfchar maps a code to its character");
{
  const map = parseCMap(cmap("2 beginbfchar <41> <0041> <42> <00E9> endbfchar"));
  check("41 -> A", map.codeToChar.get(0x41), "A");
  check("42 -> é", map.codeToChar.get(0x42), "é");
  check("inverse built", map.charToCode.get("é"), 0x42);
}

group("bfrange increments the destination as a big-endian whole");
{
  // The surrogate pair for U+1F600. Bumping only the first code unit lands on
  // U+1FA00 instead of U+1F601 — a different character.
  const map = parseCMap(cmap("1 beginbfrange <01> <03> <D83DDE00> endbfrange"));
  check("01 -> U+1F600", codePoint(map, 1), "1F600");
  check("02 -> U+1F601", codePoint(map, 2), "1F601");
  check("03 -> U+1F602", codePoint(map, 3), "1F602");
}

group("bfrange with an explicit destination per code");
{
  const map = parseCMap(cmap("1 beginbfrange <10> <12> [<0041> <0042> <0043>] endbfrange"));
  check("10 -> A", map.codeToChar.get(0x10), "A");
  check("12 -> C", map.codeToChar.get(0x12), "C");
}

group("codespace width decides how codes are written");
{
  const one = parseCMap(cmap("1 beginbfchar <41> <0041> endbfchar"));
  check("one byte", one.bytes, 1);
  const two = parseCMap(
    "1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0041> <0041> endbfchar",
  );
  check("two bytes", two.bytes, 2);
}

group("encoding refuses characters the subset does not carry");
{
  const map = parseCMap(cmap("2 beginbfchar <41> <0041> <42> <0042> endbfchar"));
  check("AB encodes", encodeWithFont("AB", map), { hex: "4142" });
  check("Z is named as missing", encodeWithFont("AZ", map), { missing: ["Z"] });
}
