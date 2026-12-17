"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { RecoverDialog } from "@/components/account-key/recover-dialog";
import { UnlockDialog } from "@/components/account-key/unlock-dialog";
import { useAccountKey } from "@/components/account-key-provider";
import { useAuth } from "@/components/auth-provider";
import { authFetch } from "@/lib/api-client";
import {
  AccountKeyError,
  assertAccountKeyGuard,
  captureAccountKeyGuard,
  getAccountKeyStatus,
  unwrapItemDataKey,
} from "@/lib/account-key-session";
import { copyEncryptedShareLink, type CopyEncryptedLinkDeps } from "@/lib/copy-encrypted-link";
import { SITE_URL } from "@/lib/site-url";

export const shareUrl = (slug: string) => `${SITE_URL}/s/${slug}`;

/** The link as it reads in a row: host and slug, no scheme. */
export const shareLabel = (slug: string) => shareUrl(slug).replace(/^https?:\/\//, "");

export async function copyShareLink(slug: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(shareUrl(slug));
    toast.success("Link copied to clipboard");
    return true;
  } catch {
    toast.error("Failed to copy link");
    return false;
  }
}

/** The item facts the encrypted Copy link decides on; a subset of the row's fields. */
export interface EncryptedCopyItemInfo {
  encrypted: boolean;
  enc_version: number | null;
  burn_after_reading: boolean;
  one_time_download: boolean;
}

export function isDxe1Item(item: EncryptedCopyItemInfo | undefined): item is EncryptedCopyItemInfo {
  return !!item && item.encrypted === true && item.enc_version === 1;
}

function encryptedCopyDeps(): CopyEncryptedLinkDeps {
  return {
    authFetch,
    clipboard: navigator.clipboard,
    toast,
    shareUrl,
    session: {
      requireUnlocked: () => {
        if (getAccountKeyStatus() !== "unlocked") throw new AccountKeyError("INVALID_STATE");
      },
      unwrapItemDataKey,
      captureAccountKeyGuard,
      assertAccountKeyGuard,
    },
  };
}

/**
 * The Copy link of a DXE1 item, shared by the row's icon button and its menu:
 * a locked tab first opens the unlock dialog and stops (the user clicks Copy
 * again); a self-deleting item is refused without a request (a content read
 * would consume it); otherwise the flow fetches the meta and the content,
 * unwraps the data key with the account key, and copies the link with its
 * `#key=` fragment. One content read counts a view — a known limitation until
 * the API has an owner read without side effects.
 */
export function useEncryptedCopy() {
  const { status } = useAccountKey();
  const { user } = useAuth();
  const uid = user?.uid ?? null;
  const [dialog, setDialog] = useState<"unlock" | "recover" | null>(null);
  const close = () => setDialog(null);

  // Every change of the signed-in account closes the dialogs from outside, a
  // sign-out included: the layout effect closes before the browser paints,
  // and each dialog is keyed on its own name and the uid, so React drops its
  // state in the same commit as the change. No two dialogs share a key: React
  // mounts a second copy of a sibling whose key another sibling has (the
  // same rule as the account-key manager).
  const lastUid = useRef(uid);
  useLayoutEffect(() => {
    if (lastUid.current === uid) return;
    lastUid.current = uid;
    setDialog(null);
  }, [uid]);

  async function copy(slug: string, item: EncryptedCopyItemInfo): Promise<boolean> {
    if (status !== "unlocked") {
      setDialog("unlock");
      return false;
    }
    const outcome = await copyEncryptedShareLink(encryptedCopyDeps(), slug, item);
    return outcome.kind === "copied";
  }

  const dialogs = (
    <>
      <UnlockDialog
        key={`unlock:${uid ?? "signed-out"}`}
        open={dialog === "unlock"}
        onOpenChange={(next) => (next ? setDialog("unlock") : close())}
        onRecover={() => setDialog("recover")}
      />
      <RecoverDialog key={`recover:${uid ?? "signed-out"}`} open={dialog === "recover"} onOpenChange={(next) => (next ? setDialog("recover") : close())} />
    </>
  );

  return { copy, dialogs };
}

/** A small grey icon button that copies a share's public link. */
export function CopyLinkButton({
  slug,
  label = "Copy link",
  item,
}: {
  slug: string;
  label?: string;
  item?: EncryptedCopyItemInfo;
}) {
  if (isDxe1Item(item)) return <EncryptedCopyLinkButton slug={slug} label={label} item={item} />;
  return <PlainCopyLinkButton slug={slug} label={label} />;
}

/** Today's copy button, unchanged: the row's public link, no key, no session. */
function PlainCopyLinkButton({ slug, label }: { slug: string; label: string }) {
  const [done, setDone] = useState(false);

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={async () => {
        if (!(await copyShareLink(slug))) return;
        setDone(true);
        setTimeout(() => setDone(false), 1400);
      }}
      className="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors duration-150 hover:bg-active hover:text-foreground max-sm:size-8"
    >
      {done ? <Check className="size-3.5" strokeWidth={1.5} /> : <Copy className="size-3.5" strokeWidth={1.5} />}
    </button>
  );
}

function EncryptedCopyLinkButton({ slug, label, item }: { slug: string; label: string; item: EncryptedCopyItemInfo }) {
  const { copy, dialogs } = useEncryptedCopy();
  const [done, setDone] = useState(false);

  return (
    <>
      {dialogs}
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={async () => {
          if (!(await copy(slug, item))) return;
          setDone(true);
          setTimeout(() => setDone(false), 1400);
        }}
        className="grid size-6 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors duration-150 hover:bg-active hover:text-foreground max-sm:size-8"
      >
        {done ? <Check className="size-3.5" strokeWidth={1.5} /> : <Copy className="size-3.5" strokeWidth={1.5} />}
      </button>
    </>
  );
}
