/**
 * The browser quota helpers and the app handoff, driven through a minimal DOM:
 * exports never open a dialog, and only large files or batches offer the app.
 */
import { check, group, LIB } from "./harness.mjs";

const quota = await import(`${LIB}/quota.js`);

group("the web tools have no artificial daily cap");
{
  const storage = quota.memoryStorage();
  const day1 = new Date(2026, 11, 7, 9, 30);
  const at = (now) => ({ storage, now });

  check("daily exports are unlimited", quota.remaining(at(day1)), Infinity);
  check("consume stays unlimited", quota.consume(at(day1)), Infinity);
  check("reset stays unlimited", quota.reset(at(day1)), Infinity);
  check("the key helper still formats the local calendar day", quota.dayKey(new Date(2026, 0, 5, 23, 0)), "privascan_quota_2026-01-05");
}

group("normal exports never nag; only large files or batches offer the app");
{
  // Just enough DOM for ui.js's el() and handoff.js's dialog.
  class FakeNode extends EventTarget {
    constructor(tag) {
      super();
      Object.assign(this, { tagName: tag.toUpperCase(), children: [], parent: null, attrs: {}, style: {}, className: "", textContent: "" });
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
    remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
    get isConnected() { let n = this; while (n.parent) n = n.parent; return n === document.body; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
  }
  const page = new EventTarget();
  globalThis.Node = FakeNode;
  globalThis.document = {
    body: new FakeNode("body"),
    activeElement: null,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_, tag) => new FakeNode(tag),
    createTextNode: (text) => Object.assign(new FakeNode("#text"), { textContent: text }),
    querySelectorAll: () => [],
  };
  globalThis.addEventListener = page.addEventListener.bind(page);
  globalThis.dispatchEvent = page.dispatchEvent.bind(page);

  const handoff = await import(`${LIB}/handoff.js`);
  const dialogs = () => document.body.children.filter((n) => n.tagName === "DIALOG" && n.open);
  const exportOnce = () => dispatchEvent(new CustomEvent("privascan:export"));

  handoff.watchQuota("en");
  for (let i = 0; i < 5; i++) exportOnce();
  check("five consecutive exports never open a nagging dialog", dialogs().length, 0);

  const firstTool = new FakeNode("button");
  document.body.append(firstTool);
  check("a normal multi-file pick stays silent", handoff.checkFiles([{ size: 1024 }, { size: 1024 }, { size: 1024 }], "en", firstTool), null);
  check("an over-50 MB file opens the soft advisory dialog", handoff.checkFiles([{ size: 51 * 1024 ** 2 }], "en", firstTool), "size");
  check("it explains the 50 MB browser guardrail", dialogs()[0]?.children[0]?.children[1]?.textContent, "Large file (over 50 MB) · Faster on Privascan iOS");
  dialogs()[0].close();
  check("closing removes it", document.body.children.length, 1);
  check("closing hands focus to the given element", document.activeElement === firstTool, true);
  firstTool.remove();
}

group("the soft browser memory guardrails (50 MB / 20 files)");
{
  const mb = 1024 ** 2;
  check("20 small files are fine", quota.overLimits(Array.from({ length: 20 }, () => ({ size: mb }))), null);
  check("21 files triggers count advisory", quota.overLimits(Array.from({ length: 21 }, () => ({ size: 1 }))), "count");
  check("51 MB triggers size advisory", quota.overLimits([{ size: 51 * mb }]), "size");
  check("exactly 50 MB is fine", quota.overLimits([{ size: 50 * mb }]), null);
}
