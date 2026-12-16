"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { PasswordGate } from "@/components/password-gate";
import { RevealShareContent } from "@/components/reveal-share-content";
import { authFetch } from "@/lib/api-client";
import { parseKeyFragment, wipe } from "@/lib/crypto";
import { FALLBACK_NAME, displayName } from "@/lib/item-display";
import {
  EncryptedShareError,
  encryptedShareState,
  openEncryptedShare,
} from "@/lib/encrypted-share";
import type { ShareFilePayload } from "@/types/share-content";
import { EncryptedShareContent, type OpenedEncryptedShare } from "./encrypted-share-content";

interface EncryptedShareBodyProps {
  slug: string;
  /** The share's facts; only the fields the state decision and badges read leave the server. */
  facts: {
    is_owner: boolean;
    has_password: boolean;
    burn_after_reading: boolean;
    one_time_download: boolean;
    view_count: number;
    created_at: string;
    expires_at: string | null;
  };
}

type Phase =
  | { step: "checking" }
  | { step: "missing-key" }
  | { step: "gate" }
  | { step: "reveal" }
  | { step: "busy" }
  | { step: "error"; kind: "changed" | "too-large" | "unavailable" | "network" }
  | { step: "open"; opened: OpenedEncryptedShare };

/**
 * The encrypted share page's body (PR 5, part A). The key is read once, from
 * this page's own address — the only place in the share page that reads the
 * fragment; without a key the page fetches nothing at all. With one, the state
 * order is fixed (missing key, gate, reveal, open), the container is fetched in
 * the browser, and the open step decrypts it with the key from the link. The
 * server never reads this item's content, so no view is counted before the
 * visitor can actually decrypt.
 */
export function EncryptedShareBody({ slug, facts }: EncryptedShareBodyProps) {
  const [phase, setPhase] = useState<Phase>({ step: "checking" });
  // The key from the link: wiped as soon as the open step has run (inside
  // openEncryptedShare), or on unmount if the page never got that far.
  const keyRef = useRef<Uint8Array | null>(null);
  // The decrypted bytes: wiped on unmount and on pagehide (A6).
  const plaintextRef = useRef<Uint8Array | null>(null);

  useEffect(() => {
    // A page the browser keeps in its back-forward cache fires pagehide with
    // persisted: it will come back and its Download must still work, so only a
    // real unload wipes here. The unmount cleanup wipes unconditionally.
    const wipePlaintext = () => {
      if (plaintextRef.current) wipe(plaintextRef.current);
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) wipePlaintext();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      wipePlaintext();
      if (keyRef.current) wipe(keyRef.current);
    };
  }, []);

  const openWith = useCallback(async (payload: ShareFilePayload) => {
    const key = keyRef.current;
    if (!key) return; // unreachable: a key is required before any fetch or unlock
    setPhase({ step: "busy" });
    try {
      const opened = await openEncryptedShare(payload, key);
      plaintextRef.current = opened.plaintext;
      setPhase({ step: "open", opened });
    } catch (err) {
      setPhase({
        step: "error",
        kind: err instanceof EncryptedShareError && err.reason === "too-large" ? "too-large" : "changed",
      });
    }
  }, []);

  const beginFetch = useCallback(async () => {
    setPhase({ step: "busy" });
    try {
      const res = await authFetch(`/api/shares/${encodeURIComponent(slug)}/content`);
      if (res.status === 404 || res.status === 410) {
        setPhase({ step: "error", kind: "unavailable" });
        return;
      }
      if (!res.ok) {
        setPhase({ step: "error", kind: "network" });
        return;
      }
      const body = (await res.json()) as ShareFilePayload;
      await openWith(body);
    } catch {
      setPhase({ step: "error", kind: "network" });
    }
  }, [slug, openWith]);

  // The fragment read: once, on the client, before anything else happens. The
  // state lands after the first paint: the fragment exists only in the browser,
  // and no request may leave before the key check.
  // Once per mount: React StrictMode in development runs every effect twice,
  // and a second boot would send a second content request.
  const bootRef = useRef(false);
  useEffect(() => {
    if (bootRef.current) return;
    bootRef.current = true;
    const boot = async () => {
      await Promise.resolve();
      const key = parseKeyFragment(window.location.hash);
      if (!key) {
        // No key, no request: not the content, not the unlock.
        setPhase({ step: "missing-key" });
        return;
      }
      keyRef.current = key;
      const state = encryptedShareState(facts, true);
      if (state === "gate" || state === "reveal") {
        setPhase({ step: state });
        return;
      }
      await beginFetch();
    };
    void boot();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const opened = phase.step === "open" ? phase.opened : null;
  const title = opened ? displayName(opened.meta, slug) : FALLBACK_NAME;

  useEffect(() => {
    document.title = `${title} — DropItX`;
  }, [title]);

  return (
    <div className="grid gap-6" data-testid="encrypted-share-body">
      <h1 className="rise">{title}</h1>
      {phase.step === "checking" && null}
      {phase.step === "missing-key" && (
        <p className="card card-pad max-w-[34em]" data-testid="encrypted-missing-key">
          This link is missing its key. Ask for the full link, including the part after <code>#</code>.
        </p>
      )}
      {phase.step === "gate" && (
        <PasswordGate key={slug} slug={slug} selfDeleting={facts.burn_after_reading || facts.one_time_download} onUnlocked={(payload) => void openWith(payload)} />
      )}
      {phase.step === "reveal" && <RevealShareContent slug={slug} onRevealed={(payload) => void openWith(payload)} />}
      {phase.step === "busy" && (
        <p role="status" className="text-muted-foreground" data-testid="encrypted-busy">
          Unlocking the page…
        </p>
      )}
      {phase.step === "error" && (
        <div className="card card-pad grid max-w-[34em] justify-items-start gap-3" data-testid="encrypted-error">
          <p role="alert">
            {phase.kind === "changed" && "Wrong key or the content was changed."}
            {phase.kind === "too-large" && "This page is larger than 50 MiB and cannot be opened here."}
            {phase.kind === "unavailable" && "This share is no longer available."}
            {phase.kind === "network" && "Could not load the page. Check your connection and try again."}
          </p>
          {phase.kind === "network" && (
            <button type="button" onClick={() => void beginFetch()} className="btn btn-dark">
              Retry
            </button>
          )}
        </div>
      )}
      {opened && (
        <EncryptedShareContent
          opened={opened}
          slug={slug}
          viewCount={facts.view_count}
          createdAt={facts.created_at}
          expiresAt={facts.expires_at}
        />
      )}
    </div>
  );
}
