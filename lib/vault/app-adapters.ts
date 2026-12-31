/**
 * The app's two engine adapters over the account key session of Stage 1
 * (`lib/account-key-session.ts`): the `VaultCrypto` and `SyncSession` the
 * sync engine and the reads take. Nothing else lives here — an error passes
 * through, and the engine and the reads turn it into a code.
 */

import {
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  getAccountKeyStatus,
  openItem,
  sealItem,
  type AccountKeyGuard,
} from "../account-key-session.ts";
import { b64urlDecode, b64urlEncode, wipe } from "../crypto/bytes.ts";
import type { SyncSession, VaultCrypto } from "./sync.ts";

/** The guard is what `capture` answered: user generation and a uid or null. */
function isAccountKeyGuard(guard: unknown): guard is AccountKeyGuard {
  if (typeof guard !== "object" || guard === null) return false;
  const candidate = guard as { user?: unknown; startedUid?: unknown };
  return (
    typeof candidate.user === "number" &&
    (typeof candidate.startedUid === "string" || candidate.startedUid === null)
  );
}

/**
 * `seal` wraps the session's `sealItem`: the engine and the API want the
 * wrapped key as a base64url string and the session answers bytes, and the
 * engine has no use for the raw data key — its bytes are wiped at once.
 */
export function createAppVaultCrypto(): VaultCrypto {
  return {
    async seal(plaintext, meta) {
      const sealed = await sealItem(plaintext, meta);
      const dekWrapped = b64urlEncode(sealed.dekWrapped);
      wipe(sealed.dataKey);
      return { blob: sealed.container, dekWrapped };
    },
    open(blob, dekWrapped) {
      return openItem(blob, b64urlDecode(dekWrapped));
    },
  };
}

/**
 * The session guard of Stage 1, in the engine's `SyncSession` shape, held to
 * one account: a guard captured while the key session belongs to any other
 * account, or to none, never passes.
 */
export function createAppSyncSession(uid: string): SyncSession {
  return {
    capture() {
      return captureAccountKeyGuard();
    },
    assert(guard) {
      if (!isAccountKeyGuard(guard)) throw new Error("the session guard is not an account key guard");
      assertAccountKeyGuard(guard);
      if (guard.startedUid !== uid) throw new Error("the key session belongs to another account");
    },
    isUnlocked() {
      return getAccountKeyStatus() === "unlocked";
    },
  };
}
