// The UI marks and the gate of the vault screen (brief 1.2): M1 to M18.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markBanners, markName, noteMark, noteMarks, vaultGate } from "./ui-marks.ts";

function input(extra = {}) {
  return { marks: [], problems: [], unreadable: false, conflictCopy: false, pending: false, neverPush: false, ...extra };
}

test("M1: conflictCopy alone gives conflict-copy", () => {
  assert.deepEqual(noteMarks(input({ conflictCopy: true })), ["conflict-copy"]);
  assert.equal(noteMark(input({ conflictCopy: true })), "conflict-copy");
});

test("M2: the edited-after-delete mark gives edited-after-delete", () => {
  assert.deepEqual(noteMarks(input({ marks: ["edited-after-delete"] })), ["edited-after-delete"]);
});

test("M3: the back-after-delete mark gives back-after-delete", () => {
  assert.deepEqual(noteMarks(input({ marks: ["back-after-delete"] })), ["back-after-delete"]);
});

test("M4: unreadable gives cannot-open; a refused version has its own mark", () => {
  assert.deepEqual(noteMarks(input({ unreadable: true })), ["cannot-open"]);
  assert.deepEqual(noteMarks(input({ marks: ["refused-version"] })), ["refused-version"]);
  assert.deepEqual(noteMarks(input({ marks: ["refused-aside"] })), ["refused-aside"]);
});

test("M5: every needs-fix problem gives needs-fix", () => {
  const problems = [
    "no-front-matter",
    "front-matter-unreadable",
    "path-invalid",
    "path-rule7",
    "duplicate-path",
    "meta-path-mismatch",
    "save-count-invalid",
    "title-invalid",
    "tag-invalid",
    "internal-error",
  ];
  for (const problem of problems) {
    assert.deepEqual(noteMarks(input({ problems: [problem] })), ["needs-fix"], problem);
  }
});

test("M6: a pending without neverPush gives waiting", () => {
  assert.deepEqual(noteMarks(input({ pending: true })), ["waiting"]);
  assert.deepEqual(noteMarks(input({ pending: true, neverPush: true })), ["only-here"], "neverPush is not waiting");
});

test("M7: neverPush and the local-only marks are never waiting", () => {
  assert.deepEqual(noteMarks(input({ pending: true, neverPush: true })), ["only-here"]);
  for (const mark of ["not-synced", "conflict-copy-not-pushed", "vault-full", "storage-limit"]) {
    assert.deepEqual(noteMarks(input({ pending: true, neverPush: true, marks: [mark] })), [mark], mark);
  }
});

test("M8: several marks come in the order of the table, and noteMark gives the first", () => {
  const subject = input({ unreadable: true, pending: true, marks: ["push-stopped", "unreadable"] });
  assert.deepEqual(noteMarks(subject), ["cannot-open", "unreadable", "push-stopped", "waiting"]);
  assert.equal(noteMark(subject), "cannot-open");
});

test("M9: every mark of the store has a name and its own banner", () => {
  // Read from the store's source, so a new mark fails here until it has a text.
  const source = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
  const union = source.slice(source.indexOf("export type SyncMark ="), source.indexOf("export interface StoredItem"));
  const marks = [...union.matchAll(/^\s*\| "([a-z-]+)"/gm)].map((match) => match[1]);
  assert.equal(marks.length, 18);
  const seen = new Set();
  for (const mark of marks) {
    const banners = markBanners(input({ marks: [mark] }));
    assert.equal(banners.length, 1, mark);
    assert.ok(banners[0].length > 20, mark);
    assert.ok(markName(mark).length > 3, mark);
    seen.add(banners[0]);
  }
  assert.equal(seen.size, marks.length, "no two marks share a banner");
});

test("M9b: no banner asks for a save or an edit, and waiting has none", () => {
  const source = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
  const marks = [...source.matchAll(/^\s*\| "([a-z-]+)"\s*;?\s*\/\//gm)].map((match) => match[1]);
  const all = markBanners(input({ marks, conflictCopy: true, unreadable: true, problems: ["no-front-matter"] }));
  assert.ok(all.length > 16);
  for (const words of all) assert.doesNotMatch(words, /save it|when you save|will sync/i);
  assert.deepEqual(markBanners(input({ pending: true })), []);
  assert.deepEqual(markBanners(input({ neverPush: true })), ["This note is only on this device."]);
});

test("M10: a note with nothing gives no marks and no banner", () => {
  assert.deepEqual(noteMarks(input()), []);
  assert.equal(noteMark(input()), null);
  assert.deepEqual(markBanners(input()), []);
});

test("M11: the derived marks have names", () => {
  assert.equal(markName("conflict-copy"), "Conflict copy");
  assert.equal(markName("needs-fix"), "Could not be read");
  assert.equal(markName("cannot-open"), "Could not be opened");
  assert.equal(markName("waiting"), "Waiting to sync");
  assert.equal(markName("only-here"), "Only on this device");
});

test("M12: a signed-out or loading client gives loading", () => {
  const idle = { kind: "idle" };
  assert.deepEqual(vaultGate("signed-out", idle, null), { state: "loading" });
  assert.deepEqual(vaultGate("loading", idle, null), { state: "loading" });
});

test("M13: a client error gives error", () => {
  assert.deepEqual(vaultGate("error", { kind: "idle" }, null), { state: "error" });
});

test("M14: no-key and locked come from the client state", () => {
  assert.deepEqual(vaultGate("no-key", { kind: "idle" }, null), { state: "no-key" });
  assert.deepEqual(vaultGate("locked", { kind: "idle" }, null), { state: "locked" });
});

test("M15: a vault count of null gives loading", () => {
  assert.deepEqual(vaultGate("ready", { kind: "synced", at: 1 }, null), { state: "loading" });
});

test("M16: a vault count of 1 or more gives ready", () => {
  assert.deepEqual(vaultGate("ready", { kind: "idle" }, 1), { state: "ready" });
  assert.deepEqual(vaultGate("ready", { kind: "syncing" }, 3), { state: "ready" });
});

test("M17: no vaults — offline, synced, idle and syncing give their own states", () => {
  assert.deepEqual(vaultGate("ready", { kind: "offline" }, 0), { state: "offline-empty" });
  assert.deepEqual(vaultGate("ready", { kind: "synced", at: 1 }, 0), { state: "first-run" });
  assert.deepEqual(vaultGate("ready", { kind: "idle" }, 0), { state: "loading" });
  assert.deepEqual(vaultGate("ready", { kind: "syncing" }, 0), { state: "loading" });
});

test("M18: the remaining sync states give not-loaded with their reason", () => {
  assert.deepEqual(vaultGate("ready", { kind: "paused", until: 5 }, 0), { state: "not-loaded", reason: "paused" });
  assert.deepEqual(vaultGate("ready", { kind: "storage-full" }, 0), { state: "not-loaded", reason: "storage-full" });
  assert.deepEqual(vaultGate("ready", { kind: "stopped", code: "locked" }, 0), { state: "not-loaded", reason: "stopped" });
  assert.deepEqual(vaultGate("ready", { kind: "error", code: "server-error" }, 0), { state: "not-loaded", reason: "error" });
});

test("M19: a pending note with not-synced is never waiting", () => {
  const subject = input({ pending: true, marks: ["not-synced"] });
  assert.deepEqual(noteMarks(subject), ["not-synced"]);
});

test("M20: a pending note in a full vault is never waiting", () => {
  const subject = input({ pending: true, marks: ["vault-full"] });
  assert.deepEqual(noteMarks(subject), ["vault-full"]);
  assert.deepEqual(markBanners(subject), ["This vault is full, so this note stays on this device."]);
});
