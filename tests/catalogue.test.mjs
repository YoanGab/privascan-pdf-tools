import { check, group, LIB } from "./harness.mjs";

const { CATALOGUE, toolPath } = await import(`${LIB}/catalogue.js`);
const { strings } = await import(`${LIB}/i18n.js`);

group("every tool has a unique ID");
{
  const ids = CATALOGUE.map((tool) => tool.id);
  check("no id appears twice", ids.length, new Set(ids).size);
}

group("every tool has an address of its own, in both languages");
{
  for (const lang of ["en", "fr"]) {
    const paths = CATALOGUE.map((tool) => toolPath(tool, lang));
    check(`${lang}: no two tools share a URL`, paths.length, new Set(paths).size);
    // A slug is a promise to a search engine; a stray capital or space breaks it.
    const malformed = paths.filter((path) => !/^\/[a-z0-9/-]+$/.test(path));
    check(`${lang}: the URLs are clean`, malformed, []);
  }
}

group("every tile has words in both languages");
{
  for (const lang of ["en", "fr"]) {
    const t = strings(lang);
    const missing = CATALOGUE.filter((tool) => !t[tool.key]?.title || !t[tool.key]?.blurb);
    check(`${lang}: nothing missing a title or a blurb`, missing.map((tool) => tool.key), []);
  }
}
