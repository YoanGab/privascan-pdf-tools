/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/** Password protection and removal, and lossless structural optimisation. */

import { baseName, download, formatSize, readFile } from "../lib/core.js";
import { qpdf } from "../lib/qpdf.js";
import { button, busy, dropzone, el, field, select, statusLine } from "../lib/ui.js";

/** Whoever holds the owner password can lift the printing limit, so it is random and never kept. */
export function randomOwnerPassword() {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._";
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => alphabet[byte % 64]).join("");
}

export const protect = {
  mount(root, { t }) {
    const s = t.protect;
    const status = statusLine();
    let source = null;
    let password = "";
    let strength = "256";
    let allowPrint = "full";

    const act = button(s.act, () =>
      busy(act, status, { working: t.working, failed: t.failed, t }, async () => {
        if (!password) {
          status.set(s.needPassword, "bad");
          return;
        }
        const res = await qpdf(source.bytes, (n) => [
          // A 128-bit key defaults to RC4, so the "AES-128" label would name
          // something the file does not use. At 256 bits AES is the only option and
          // qpdf rejects the flag outright — hence the condition rather than always.
          "--encrypt", password, randomOwnerPassword(), strength,
          ...(strength === "128" ? ["--use-aes=y"] : []),
          `--print=${allowPrint}`,
          "--", n.input, n.output,
        ]);
        if (!res.ok) {
          status.set(`${t.failed} ${res.log.split("\n")[0] ?? ""}`.trim(), "bad");
          return;
        }
        download(res.output, `${baseName(source.name)}-${t.suffix.protected}.pdf`);
        status.set(`${s.protected} ${formatSize(res.output.length)}`, "good");
      }),
    );

    const removeBtn = button(
      s.remove,
      () =>
        busy(removeBtn, status, { working: t.working, failed: t.failed, t }, async () => {
          const res = await qpdf(source.bytes, (n) => [
            `--password=${password}`, "--decrypt", n.input, n.output,
          ]);
          if (!res.ok) {
            // Removing a password fails for one reason far more often than any
            // other, and qpdf does not always surface its own diagnostic through
            // the WASM build — so say the useful thing unless the log disagrees.
            status.set(/damaged|not a pdf|syntax/i.test(res.log) ? t.failed : s.wrongPassword, "bad");
            return;
          }
          download(res.output, `${baseName(source.name)}-${t.suffix.unlocked}.pdf`);
          status.set(`${s.removed} ${formatSize(res.output.length)}`, "good");
        }),
      "quiet",
    );

    const optimiseBtn = button(
      s.optimise,
      () =>
        busy(optimiseBtn, status, { working: t.working, failed: t.failed, t }, async () => {
          const res = await qpdf(source.bytes, (n) => [
            ...(password ? [`--password=${password}`] : []),
            "--linearize", "--object-streams=generate", "--compress-streams=y",
            n.input, n.output,
          ]);
          if (!res.ok) {
            status.set(t.failed, "bad");
            return;
          }
          download(res.output, `${baseName(source.name)}-${t.suffix.optimised}.pdf`);
          const delta = Math.round((1 - res.output.length / source.size) * 100);
          status.set(
            `${formatSize(source.size)} → ${formatSize(res.output.length)}` + (delta > 0 ? ` (−${delta} %)` : ""),
            delta > 0 ? "good" : "",
          );
        }),
      "quiet",
    );

    root.append(
      dropzone({
        status,
        t,
        label: t.pickOne,
        hint: t.drop,
        onFiles: async ([file]) => {
          source = { name: file.name, bytes: await readFile(file), size: file.size };
          status.set(`${file.name} — ${formatSize(file.size)}`);
          for (const b of [act, removeBtn, optimiseBtn]) b.disabled = false;
        },
      }),
      field(
        s.password,
        el("input", { class: "t-input", type: "password", autocomplete: "new-password", oninput: (e) => (password = e.target.value) }),
      ),
      field(s.strength, select([{ value: "256", label: "AES-256" }, { value: "128", label: "AES-128" }], strength, (v) => (strength = v))),
      field(s.printing, select([{ value: "full", label: s.printFull }, { value: "low", label: s.printLow }, { value: "none", label: s.printNone }], allowPrint, (v) => (allowPrint = v))),
      el("p", { class: "t-hint", text: s.note }),
      el("div", { class: "t-actions" }, act, removeBtn, optimiseBtn),
      status.node,
    );
    for (const b of [act, removeBtn, optimiseBtn]) b.disabled = true;
  },
};
