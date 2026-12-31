import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, mount, part, runHooksOf, standIn } from "../../lib/test-support/component-harness.mjs";

standIn("lucide-react", { Check: part("Check"), Copy: part("Copy"), Loader2: part("Loader2") });
standIn("sonner", { toast: () => {} });
standIn("@/components/ui/button", { Button: part("Button") });
standIn("@/components/ui/dialog", {
  Dialog: part("Dialog"),
  DialogContent: part("DialogContent"),
  DialogDescription: part("DialogDescription"),
  DialogTitle: part("DialogTitle"),
});
standIn("@/components/team/settings-row", { Field: part("Field"), INPUT: "" });
standIn("@/components/account-key-provider", { useAccountKey: () => ({ recover: async () => {} }) });
standIn("@/lib/crypto", { CryptoError: class extends Error {} });
standIn("@/lib/account-key-session", { AccountKeyError: class extends Error {} });
standIn("@/lib/passphrase-policy", { PASSPHRASE_MIN_CODE_POINTS: 12, PASSPHRASE_UNCHECKED_HINT: "" });
runHooksOf("components/account-key/recover-dialog.tsx");
const { PassphraseField } = await import("./shared.tsx");
const { RecoverDialog } = await import("./recover-dialog.tsx");

const attributes = (tree) => findAll(tree, "input").map((field) => [field.props.type, field.props.autoComplete, field.props.spellCheck]);

// The vault asks for these secrets: none may land in the browser's saved form entries.
test("a passphrase field is password-typed and never spell checked", () => {
  for (const [current, autoComplete] of [[true, "current-password"], [false, "new-password"]]) {
    const out = PassphraseField({ id: "p", label: "Passphrase", value: "", onChange() {}, current });
    assert.deepEqual(attributes(out), [["password", autoComplete, false]]);
  }
});

test("the browser does not save or spell check the recovery code", () => {
  const out = mount(() => RecoverDialog({ open: true, onOpenChange() {} })).output;
  assert.deepEqual(attributes(out), [[undefined, "off", false]]);
});
