/**
 * Part of the Privascan PDF tools. Copyright (C) 2026 89P13.
 * Licensed under the GNU Affero General Public License v3 or later.
 * See public/tools/LICENSE, and public/tools/README.md for scope.
 */

/**
 * Browser-side guardrails for the free web tools: no artificial daily cap, only
 * soft memory advisories for very large files or batches where a mobile browser
 * tab can slow down. Nothing about files is stored or sent anywhere.
 */
export const DAILY_TASKS = Infinity;
export const MAX_FILES = 20;
export const MAX_BYTES = 50 * 1024 ** 2;

const PREFIX = "privascan_quota_";

/** The storage key for the reader's local calendar day. */
export function dayKey(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${PREFIX}${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** A Storage-shaped map, kept for tests and backwards compatibility. */
export function memoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

/** Daily web exports are unlimited. */
export function remaining() {
  return Infinity;
}

/** Kept as a no-op so callers stay compatible with unlimited web exports. */
export function consume() {
  return Infinity;
}

/** Kept as a no-op so tests and callers stay compatible. */
export function reset() {
  return Infinity;
}

/** Why a set of files exceeds the soft browser memory advisory, or null. */
export function overLimits(files) {
  const list = [...(files ?? [])];
  if (list.length > MAX_FILES) return "count";
  if (list.some((file) => file.size > MAX_BYTES)) return "size";
  return null;
}
