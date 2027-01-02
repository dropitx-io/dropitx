import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn, textOf } from "../../lib/test-support/component-harness.mjs";

const VaultTree = part("VaultTree");
const VaultNoteList = part("VaultNoteList");

standIn("@/components/ui/popover", { Popover: part("Popover"), PopoverContent: part("PopoverContent"), PopoverTrigger: part("PopoverTrigger") });
standIn("@/components/app-shell/shell-skeleton", { Bar: part("Bar") });
standIn("@/components/vault/use-vault-sync", { useVaultSync: () => ({ state: { kind: "synced" }, syncNow: () => {} }) });
standIn("@/components/vault/vault-note-list", { VaultNoteList });
standIn("@/components/vault/vault-note-pane", { VaultNotePane: part("VaultNotePane") });
standIn("@/components/vault/vault-switcher", { VaultSwitcher: part("VaultSwitcher") });
standIn("@/components/vault/vault-sync-status", { VaultSyncStatus: part("VaultSyncStatus") });
// The trash sentinel the real tree exports; this harness never selects it.
standIn("@/components/vault/vault-tree", { VaultTree, TRASH_FOLDER: "/trash" });
runHooksOf("components/vault/vault-columns.tsx", "components/vault/use-vault-export.ts");
const { VaultColumns } = await import("./vault-columns.tsx");

const notes = ["Deep/Sub/inner.md", "Deeper/other.md", "top.md"].map((path) => ({ id: path, path }));
const screen = mount(() => VaultColumns({ vaultId: "v1", itemId: null, vaults: [], notes, progress: null }));
const select = (folder) => {
  findAll(screen.output, VaultTree)[0].props.onSelect(folder);
  return screen.render();
};
const listed = (out) => findAll(out, VaultNoteList)[0]?.props.notes.map((note) => note.path) ?? [];

test("a folder lists the notes of its subfolders, as its count in the tree does", () => {
  const out = select("Deep");
  assert.deepEqual(listed(out), ["Deep/Sub/inner.md"]);
  assert.match(textOf(out), /1 note/);
  assert.doesNotMatch(textOf(out), /no notes/i);
});

test("an empty folder does not say the vault is empty", () => {
  const out = select("Gone");
  assert.match(textOf(out), /This folder has no notes/);
  assert.doesNotMatch(textOf(out), /This vault has no notes/);
});
