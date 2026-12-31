import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

standIn("sonner", { toast: () => {} });
standIn("@/components/ui/button", { Button: part("Button") });
standIn("@/components/ui/dialog", {
  Dialog: part("Dialog"),
  DialogContent: part("DialogContent"),
  DialogDescription: part("DialogDescription"),
  DialogTitle: part("DialogTitle"),
});
standIn("@/components/team/settings-row", { Field: part("Field"), INPUT: "" });
runHooksOf("components/vault/vault-dialogs.tsx");
const { VaultDialogs } = await import("./vault-dialogs.tsx");

// A vault name is decrypted text: the browser must not keep it in its saved
// form entries, which stay on disk after sign-out (contract rule 16).
test("the browser does not save or spell check a vault name", () => {
  const out = mount(() =>
    VaultDialogs({
      client: {},
      createOpen: true,
      renameVault: { id: "v1", name: "Private name" },
      limitOpen: false,
      vaultCount: 1,
      onCloseCreate() {},
      onCloseRename() {},
      onCloseLimit() {},
      onDone() {},
      onLimitReached() {},
    }),
  ).output;
  const fields = findAll(out, "input");
  assert.deepEqual(
    fields.map((field) => [field.props.id, field.props.autoComplete, field.props.spellCheck]),
    [
      ["vault-create-name", "off", false],
      ["vault-rename-name", "off", false],
    ],
  );
});
