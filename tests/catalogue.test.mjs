/**
 * The catalogue is read by three things that cannot see each other: the site's
 * pages, which build a URL and a tile for every entry; tool-page.js, which
 * imports a module by name and mounts one export from it; and the redirect that
 * keeps the old fragment links working.
 *
 * A wrong `module` or `exported` fails only in the browser, on one page, when
 * someone opens it — so it is checked here against the files themselves. They
 * are read as text rather than imported because the tool modules reach for the
 * PDF engine through absolute browser paths that nothing outside a page can
 * resolve.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { check, group, LIB } from "./harness.mjs";

const { CATALOGUE, toolPath } = await import(`${LIB}/catalogue.js`);
const { strings } = await import(`${LIB}/i18n.js`);

const here = dirname(fileURLToPath(import.meta.url));
const source = (module) =>
  readFileSync(join(here, "..", "tools", module), "utf8");

group("every tile mounts the tool it names");
{
  const ids = CATALOGUE.map((tool) => tool.id);
  check("no id appears twice", ids.length, new Set(ids).size);

  const broken = CATALOGUE.filter((tool) => {
    let text;
    try { text = source(tool.module); } catch { return true; }
    return !text.includes(`export const ${tool.exported} = {`);
  });
  check("each entry names a module and an export that exist", broken.map((t) => t.id), []);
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
