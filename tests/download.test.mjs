import { check, group, LIB } from "./harness.mjs";

const { download } = await import(`${LIB}/core.js`);

group("Download Blob identity and byte payloads");
const createUrl = URL.createObjectURL;
const revokeUrl = URL.revokeObjectURL;
const timer = globalThis.setTimeout;
const anchor = { click() {}, remove() {} };
const calls = [];
const revoked = [];
try {
  globalThis.document = { createElement: () => anchor, body: { appendChild() {} } };
  URL.createObjectURL = (blob) => {
    calls.push(blob);
    return "blob:test";
  };
  URL.revokeObjectURL = (url) => revoked.push(url);
  globalThis.setTimeout = (work) => work();
  const zip = new Blob(["zip"], { type: "application/zip" });
  download(zip, "pages.zip", "application/zip");
  check("uses the supplied Blob", calls[0] === zip, true);
  check("uses the requested filename", anchor.download, "pages.zip");
  download(new Uint8Array([37, 80, 68, 70]), "pages.pdf");
  check("wraps byte payload with the default type", [await calls[1].text(), calls[1].type], ["%PDF", "application/pdf"]);
  check("revokes both download URLs", revoked, ["blob:test", "blob:test"]);
} finally {
  delete globalThis.document;
  URL.createObjectURL = createUrl;
  URL.revokeObjectURL = revokeUrl;
  globalThis.setTimeout = timer;
}
