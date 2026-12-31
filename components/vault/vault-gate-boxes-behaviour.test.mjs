import assert from "node:assert/strict";
import { test } from "node:test";
import { findAll, part, standIn } from "../../lib/test-support/component-harness.mjs";

standIn("@/components/app-shell/shell-skeleton", { Bar: part("Bar") });
const { VaultBlockedBox } = await import("./vault-gate-boxes.tsx");

const alertOf = (subtitle) => {
  const out = VaultBlockedBox({ icon: part("Icon"), subtitle, message: "m" });
  return findAll(out, "div").find((node) => node.props.role === "alert").props.className.split(" ");
};

test("a box without a subtitle keeps its message apart from the title", () => {
  assert.ok(alertOf("").includes("mt-5"));
  assert.ok(!alertOf("Your vault is locked").includes("mt-5"));
});
