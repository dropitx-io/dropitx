// The UI marks and the gate of the vault screen (brief 1.2): M1 to M18.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MARK_NAME, markBanner, noteMark, noteMarks, vaultGate } from "./ui-marks.ts";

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

test("M4: unreadable, refused-version and refused-aside give cannot-open", () => {
  assert.deepEqual(noteMarks(input({ unreadable: true })), ["cannot-open"]);
  assert.deepEqual(noteMarks(input({ marks: ["refused-version"] })), ["cannot-open"]);
  assert.deepEqual(noteMarks(input({ marks: ["refused-aside"] })), ["cannot-open"]);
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

test("M7: neverPush and the only-here marks give only-here", () => {
  assert.deepEqual(noteMarks(input({ neverPush: true })), ["only-here"]);
  assert.deepEqual(noteMarks(input({ marks: ["not-synced"] })), ["only-here"]);
  assert.deepEqual(noteMarks(input({ marks: ["conflict-copy-not-pushed"] })), ["only-here"]);
  assert.deepEqual(noteMarks(input({ marks: ["vault-full"] })), ["only-here"]);
  assert.deepEqual(noteMarks(input({ marks: ["storage-limit"] })), ["only-here"]);
});

test("M8: three marks come in the order of the table, and noteMark gives the first", () => {
  const subject = input({ unreadable: true, conflictCopy: true, pending: true });
  assert.deepEqual(noteMarks(subject), ["conflict-copy", "cannot-open", "waiting"]);
  assert.equal(noteMark(subject), "conflict-copy");
  const other = input({ conflictCopy: true, marks: ["edited-after-delete", "refused-version"], problems: ["no-front-matter"] });
  assert.deepEqual(noteMarks(other), ["conflict-copy", "edited-after-delete", "cannot-open", "needs-fix"]);
  assert.equal(noteMark(other), "conflict-copy");
});

test("M9: markBanner — waiting gives null, vault-full and storage-limit give their own words", () => {
  assert.equal(markBanner(input({ pending: true })), null);
  assert.equal(
    markBanner(input({ marks: ["vault-full"] })),
    "This vault is full, so this note stays on this device.",
  );
  assert.equal(
    markBanner(input({ marks: ["storage-limit"] })),
    "Your storage is full, so this note is only on this device. Make room, then save it again.",
  );
  assert.equal(
    markBanner(input({ neverPush: true })),
    "This note could not be sent to the server, so it is only on this device. Save it again to retry.",
  );
  assert.equal(
    markBanner(input({ conflictCopy: true })),
    "This is a conflict copy. Another device changed this note at the same time, so DropItX kept both versions.",
  );
  assert.equal(
    markBanner(input({ marks: ["edited-after-delete"] })),
    "You edited this note after another device deleted it. Your edits are kept and will sync.",
  );
  assert.equal(
    markBanner(input({ marks: ["back-after-delete"] })),
    "This note was deleted, then brought back by another device. The copy from before the delete stays in the trash for 30 days.",
  );
  assert.equal(
    markBanner(input({ problems: ["no-front-matter"] })),
    "The properties of this note could not be read. The text below is safe. When you save, DropItX writes a new properties block and keeps the old lines as text.",
  );
  assert.equal(
    markBanner(input({ unreadable: true })),
    "This note could not be opened on this device. Its newest version does not unlock with your key.",
  );
  assert.equal(markBanner(input()), null, "a note with no mark has no banner");
});

test("M10: a note with nothing gives no marks and no banner", () => {
  assert.deepEqual(noteMarks(input()), []);
  assert.equal(noteMark(input()), null);
  assert.equal(markBanner(input()), null);
});

test("M11: MARK_NAME names every mark", () => {
  assert.deepEqual(MARK_NAME, {
    "conflict-copy": "Conflict copy",
    "edited-after-delete": "Edited after a delete",
    "back-after-delete": "Back after a delete",
    "needs-fix": "Could not be read",
    "cannot-open": "Could not be opened",
    "waiting": "Waiting to sync",
    "only-here": "Only on this device",
  });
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

test("M19: a pending note with not-synced is only-here, never waiting", () => {
  const subject = input({ pending: true, marks: ["not-synced"] });
  assert.deepEqual(noteMarks(subject), ["only-here"], "a note that is only-here is never waiting");
  assert.equal(noteMark(subject), "only-here");
  assert.equal(
    markBanner(subject),
    "This note could not be sent to the server, so it is only on this device. Save it again to retry.",
  );
});

test("M20: a pending note in a full vault is only-here, never waiting", () => {
  const subject = input({ pending: true, marks: ["vault-full"] });
  assert.deepEqual(noteMarks(subject), ["only-here"], "a note that is only-here is never waiting");
  assert.equal(noteMark(subject), "only-here");
  assert.equal(markBanner(subject), "This vault is full, so this note stays on this device.");
});
