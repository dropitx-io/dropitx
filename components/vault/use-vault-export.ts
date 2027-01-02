"use client";

/**
 * The vault export button's state (NEX-75): the zip is built through the
 * vault client only, downloaded, and every trace a lock, a vault change, a
 * hidden page or a closed screen can leave behind is dropped (contract
 * rules 15 and 16). The parts live inside buildVaultZip's call; the Blob
 * and its object URL live only here and in save-blob, and the URL is
 * revoked after the download starts, at once on pagehide, and on unmount.
 * A lock mid-build stops the loop at the next note's check: nothing is
 * kept, and the screen's own gate closes over it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { VaultClient } from "@/lib/vault/client";
import { buildVaultZip, type ExportProgress } from "@/lib/vault/export/markdown-export";
import { revokeSavedBlob, saveBlob } from "@/lib/vault/export/save-blob";

export interface VaultExportState {
  packing: boolean;
  progress: ExportProgress | null;
  exportZip(): void;
}

export function useVaultExport(client: VaultClient | null, vaultId: string | null, vaultName: string | null): VaultExportState {
  const [packing, setPacking] = useState(false);
  const [progress, setProgress] = useState<ExportProgress | null>(null);
  const runRef = useRef(0);
  // A vault switch re-arms the button here in the render phase (state
  // adjusted when a prop changes, as in vault-screen): the superseded run
  // owns nothing any more.
  const [lastVaultId, setLastVaultId] = useState(vaultId);
  if (lastVaultId !== vaultId) {
    setLastVaultId(vaultId);
    setPacking(false);
    setProgress(null);
  }

  useEffect(() => {
    // Under SSR and in mounts without a window (back-save's guard), the
    // screen's own unmount still clears the run.
    if (typeof window === "undefined") {
      return () => {
        runRef.current += 1;
        revokeSavedBlob();
      };
    }
    const hide = () => revokeSavedBlob();
    window.addEventListener("pagehide", hide);
    // The screen unmounts when the vault closes (locked, signed out, the
    // account changed): nothing of this run may stay.
    return () => {
      window.removeEventListener("pagehide", hide);
      runRef.current += 1;
      revokeSavedBlob();
    };
  }, []);

  // A vault switch cancels the run of the vault the user left: it stops at
  // its next note.
  useEffect(() => {
    runRef.current += 1;
    revokeSavedBlob();
  }, [vaultId]);

  const exportZip = useCallback(() => {
    if (client === null || vaultId === null || packing) return;
    const run = runRef.current + 1;
    runRef.current = run;
    setPacking(true);
    setProgress(null);
    void (async () => {
      const result = await buildVaultZip(
        client,
        vaultId,
        vaultName,
        (next) => {
          if (run === runRef.current) setProgress(next);
        },
        // The old run stops at its next note instead of decrypting the
        // vault the person left.
        () => run !== runRef.current,
      );
      if (run !== runRef.current) return; // superseded or closed: the newer run owns the state
      setPacking(false);
      setProgress(null);
      if (!result.ok) {
        if (result.code === "locked" || result.code === "account-changed") return;
        if (result.code === "empty") {
          toast("Nothing to export yet.");
          return;
        }
        if (result.code === "too-many-notes" || result.code === "too-large") {
          toast.error("This vault is too large to export. Nothing was saved.");
          return;
        }
        toast.error("Export failed. Nothing was saved.");
        return;
      }
      saveBlob(result.blob, result.fileName);
      const leftOut =
        result.unreadable > 0
          ? ` ${result.unreadable} ${result.unreadable === 1 ? "note was" : "notes were"} too damaged to read and ${result.unreadable === 1 ? "is" : "are"} left out.`
          : "";
      toast.success(`Saved ${result.written} ${result.written === 1 ? "note" : "notes"} to ${result.fileName}.${leftOut}`);
    })();
  }, [client, vaultId, vaultName, packing]);

  return { packing, progress, exportZip };
}
