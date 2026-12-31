"use client";

import { KeyRound, Lock, TriangleAlert, Vault } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Bar } from "@/components/app-shell/shell-skeleton";

/**
 * The gate boxes of the vault screen: the loading skeleton (the flat bars of
 * the editor skeleton) and the blocked boxes with the look of the editor's
 * blocked pane — the editor one hard-codes its title, so the vault has its
 * own. A box that stops the person carries role="alert".
 */

export function VaultSkeleton({ label }: { label: string }) {
  return (
    <div data-vault-box aria-busy="true" aria-label={label} className="flex min-h-0 flex-1 flex-col">
      <Bar className="h-7 w-40" />
      <p className="mt-2 text-sm text-muted-foreground">Opening your vault…</p>
      <div className="mt-5 grid min-h-0 flex-1 gap-4 lg:grid-cols-[256px_minmax(0,1fr)] xl:grid-cols-[232px_288px_minmax(0,1fr)]">
        <div className="rounded-lg border border-border p-4 max-lg:hidden">
          <Bar className="w-24" />
          <div className="mt-5 grid gap-3">
            {["w-28", "w-24", "w-20", "w-24"].map((width, index) => (
              <Bar key={index} className={cn("block", width)} />
            ))}
          </div>
        </div>
        <div className="rounded-lg border border-border p-4">
          <Bar className="w-32" />
          <div className="mt-5 grid gap-3">
            {["w-3/4", "w-full", "w-5/6", "w-2/3", "w-full", "w-1/2"].map((width, index) => (
              <Bar key={index} className={cn("block", width)} />
            ))}
          </div>
        </div>
        <div className="rounded-lg border border-border p-4 max-lg:hidden">
          <Bar className="w-48" />
          <div className="mt-6 grid gap-3">
            {["w-full", "w-5/6", "w-2/3", "w-full", "w-1/2", "w-3/4"].map((width, index) => (
              <Bar key={index} className={cn("block", width)} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function VaultBlockedBox({
  icon: Icon,
  subtitle,
  message,
  action,
}: {
  icon: LucideIcon;
  /** The words under the page's h1 "Vault". */
  subtitle: string;
  message: string;
  action?: React.ReactNode;
}) {
  return (
    <div data-vault-box className="flex min-h-0 flex-1 flex-col">
      <h1 className="text-2xl font-semibold tracking-[-0.01em] text-card-foreground max-sm:text-[22px]">Vault</h1>
      {subtitle !== "" && <p className="mb-5 mt-1 text-sm text-muted-foreground">{subtitle}</p>}
      <div
        role="alert"
        className={cn("flex flex-wrap items-center gap-2.5 rounded-lg border border-border px-3.5 py-3 text-sm", subtitle === "" && "mt-5")}
      >
        <Icon className="size-4 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1">{message}</span>
        {action}
      </div>
    </div>
  );
}

export function VaultClientGate({
  kind,
  onRetry,
  onSetUp,
  onUnlock,
}: {
  kind: "error" | "no-key" | "locked";
  onRetry(): void;
  onSetUp(): void;
  onUnlock(): void;
}) {
  if (kind === "error") {
    return (
      <VaultBlockedBox
        icon={TriangleAlert}
        subtitle=""
        message="The vault could not be opened on this device."
        action={
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex h-8 shrink-0 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-active"
          >
            Try again
          </button>
        }
      />
    );
  }
  if (kind === "no-key") {
    return (
      <VaultBlockedBox
        icon={KeyRound}
        subtitle="Set up your account key first"
        message="Your notes are locked with your account key. This account has no key yet."
        action={
          <button
            type="button"
            onClick={onSetUp}
            className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground"
          >
            Set up
          </button>
        }
      />
    );
  }
  return (
    <VaultBlockedBox
      icon={Lock}
      subtitle="Your vault is locked"
      message="Unlock it to read your notes on this device. The key stays in this tab and locks again after 15 minutes away."
      action={
        <button
          type="button"
          onClick={onUnlock}
          className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground"
        >
          Unlock
        </button>
      }
    />
  );
}

/** The first-run card, centred in the sheet. */
export function VaultFirstRun({ onCreate, title }: { onCreate(): void; title: string }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center px-6 py-10">
      <h1 className="sr-only">{title}</h1>
      <div className="max-w-md text-center">
        <Vault className="mx-auto size-8 text-muted-foreground" strokeWidth={1.5} aria-hidden />
        <h2 className="mt-4 text-2xl font-semibold tracking-[-0.01em] text-card-foreground max-sm:text-[22px]">Create your first vault</h2>
        <p className="mx-auto mt-2 max-w-[40ch] text-sm text-muted-foreground">
          A vault holds your notes. It is locked with your account key, so only your devices can read it. The server stores locked copies
          only.
        </p>
        <button
          type="button"
          onClick={onCreate}
          className="mt-6 inline-flex h-10 items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground"
        >
          Create a vault
        </button>
      </div>
    </div>
  );
}

/** Offline with no vault, or the vault list that could not load. */
export function VaultNotLoaded({ gate, title, onTryAgain }: { gate: "offline-empty" | "not-loaded"; title: string; onTryAgain(): void }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center px-6 py-10">
      <h1 className="sr-only">{title}</h1>
      <div role="alert" className="flex max-w-md flex-wrap items-center gap-2.5 rounded-lg border border-border px-3.5 py-3 text-sm">
        <TriangleAlert className="size-4 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
        <span className="min-w-0 flex-1">
          {gate === "offline-empty" ? "You are offline. Connect to see your vaults." : "Your vaults could not be loaded. DropItX tries again by itself."}
        </span>
        <button
          type="button"
          onClick={onTryAgain}
          className="inline-flex h-8 shrink-0 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-active"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
