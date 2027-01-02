"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { isVaultPath } from "@/lib/vault-access";
import { useVaultClient } from "@/hooks/use-vault-client";
import { VaultSyncProvider } from "@/components/vault/use-vault-sync";
import { VaultClientGate, VaultSkeleton } from "@/components/vault/vault-gate-boxes";
import { VaultReady } from "@/components/vault/vault-ready";
import { clearBackSave } from "@/components/vault/back-save";
import { clearPendingCopySave } from "@/components/vault/pending-copy-save";
import { VaultKeyDialogs, type VaultKeyDialog } from "@/components/vault/vault-key-dialogs";

/** The view the one vault route shows: vault id and note id, nothing else (rule 16). */
export interface VaultRoute {
  variant: "vault" | "list";
  vaultId?: string;
  itemId?: string;
}

/**
 * `/vault`, `/vault/all`, `/vault/<vaultId>` or `/vault/<vaultId>/<itemId>`;
 * null at any other address.
 */
export function vaultRouteFromPath(pathname: unknown): VaultRoute | null {
  if (typeof pathname !== "string" || !isVaultPath(pathname)) return null;
  const parts = pathname.split("/").filter(Boolean).slice(1);
  if (parts.length === 0) return { variant: "vault" };
  if (parts.length === 1 && parts[0] === "all") return { variant: "list" };
  const [vaultId, itemId] = parts;
  return itemId === undefined ? { variant: "vault", vaultId } : { variant: "vault", vaultId, itemId };
}

/**
 * The vault screen: the gate boxes by the state of the account key and of
 * the store, then the vault list or the three columns. Mounted inside
 * `AccountKeyProvider` and `VaultProvider` by the one vault page.
 *
 * A move inside the vault is a history write and a state change, never a
 * router navigation (NEX-170): offline it must ask the server for nothing.
 * The view state starts from the page's props and follows `popstate` after
 * that, so browser Back and Forward restore it in place.
 */
export function VaultScreen({
  variant = "vault",
  vaultId,
  itemId,
}: {
  variant?: "vault" | "list";
  vaultId?: string;
  itemId?: string;
}) {
  const router = useRouter();
  const { state: clientState, uid, client, retry } = useVaultClient();
  const [route, setRoute] = useState<VaultRoute>({ variant, vaultId, itemId });
  const [currentVaultId, setCurrentVaultId] = useState<string | null>(vaultId ?? null);
  const [reloadKey, setReloadKey] = useState(0);
  const [keyDialog, setKeyDialog] = useState<VaultKeyDialog>(null);
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  const applyRoute = useCallback((next: VaultRoute) => {
    setRoute(next);
    setCurrentVaultId(next.vaultId ?? null);
  }, []);
  const onNavigate = useCallback(
    (href: string, opts?: { replace?: boolean }) => {
      const next = vaultRouteFromPath(href.split(/[?#]/)[0]);
      if (next === null) {
        // Not a vault address: a real exit, as before.
        router.push(href);
        return;
      }
      window.history[opts?.replace ? "replaceState" : "pushState"](window.history.state, "", href);
      applyRoute(next);
    },
    [router, applyRoute],
  );

  // Back and Forward restore the view from the URL. A move made no request,
  // so there is no cached route to expire; the browser's entries carry it.
  useEffect(() => {
    const onPop = () => {
      if (typeof window === "undefined" || window.location === undefined) return;
      const next = vaultRouteFromPath(window.location.pathname);
      if (next !== null) applyRoute(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [applyRoute]);

  const ready = clientState === "ready" && client !== null && uid !== null;

  // The locked, signed-out and errored states show the gate instead of the
  // editor: its armed Back save must not outlive the closing (Low-1). It
  // clears only when this screen instance was ready and stopped being:
  // browser Back remounts the page while the provider is still loading, and
  // a clear on that first mount would disarm fix 14's save before the
  // popstate reaches it (the P-1 regression on 7fe7d52).
  const wasReady = useRef(false);
  useEffect(() => {
    if (ready) {
      wasReady.current = true;
      return;
    }
    if (wasReady.current) clearBackSave();
    if (wasReady.current) clearPendingCopySave();
  }, [ready]);

  // No user in this browser is not a broken vault: the guard around the screen
  // waits for a loading tab, then offers sign-in.
  const gate =
    clientState === "loading" ? null : clientState === "signed-out" ? (
      <VaultSkeleton label="Opening your vault…" />
    ) : (
      // The box carries the page's one heading.
      <VaultClientGate
        kind={clientState as "error" | "no-key" | "locked"}
        onRetry={retry}
        onSetUp={() => setKeyDialog("setup")}
        onUnlock={() => setKeyDialog("unlock")}
      />
    );
  const body =
    clientState === "loading" ? (
      <VaultSkeleton label="Opening your vault…" />
    ) : (
      <VaultSyncProvider client={ready ? client : null} ready={ready} currentVaultId={currentVaultId} onSynced={reload}>
        {ready && client !== null && uid !== null ? (
          <VaultReady
            variant={route.variant}
            vaultId={route.vaultId}
            itemId={route.itemId ?? null}
            uid={uid}
            client={client}
            currentVaultId={currentVaultId}
            onSelectVault={setCurrentVaultId}
            reload={reload}
            reloadKey={reloadKey}
            onRetry={() => {
              retry();
              reload();
            }}
            onNavigate={onNavigate}
          />
        ) : (
          gate
        )}
      </VaultSyncProvider>
    );
  // The dialogs keep their place while the body changes, so what they hold stays.
  return (
    <>
      {body}
      <VaultKeyDialogs dialog={keyDialog} onChange={setKeyDialog} uid={uid} />
    </>
  );
}
