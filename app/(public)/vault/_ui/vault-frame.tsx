import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Wordmark } from "@/components/brand-mark";

/**
 * What the four vault pages share (as `app/(content)/_ui` does): the
 * metadata, the sheet classes of the vault screen, and the plain frame that
 * opens a vault page when the shell's data could not load. Server-only
 * pieces; the providers and the screen stay in each page file.
 */

export const vaultMetadata = {
  title: "Vault — DropItX",
  description: "Your private notes, locked with your account key.",
} as const;

// The sheet becomes a fixed-height column with no inner padding: the columns touch the edges and each scrolls alone.
// The gate boxes, the skeleton and the list (data-vault-box) get the sheet's usual padding back.
export const VAULT_SHEET = "flex flex-col overflow-hidden p-0 md:p-0 h-[calc(100svh-48px)] md:h-[calc(100svh-56px)] **:data-vault-box:px-4 **:data-vault-box:pt-5 md:**:data-vault-box:p-6";

/** The frame minus the sidebar: the header with the wordmark around the providers and the screen (the editor's fallback, minus the "Sign in" link). */
export function VaultPlainFrame({ children, sheetClassName }: { children: ReactNode; sheetClassName?: string }) {
  return (
    <div className="min-h-svh bg-frame font-sans text-foreground">
      <header className="flex h-12 items-center px-5 max-md:px-4">
        <Wordmark withMark href="/" className="[&_svg]:text-primary" />
      </header>
      <main
        className={cn(
          "mx-2 mb-2 rounded-2xl border border-border bg-sheet px-4 pb-8 pt-5 text-card-foreground max-md:mx-0 max-md:mb-0 max-md:rounded-none max-md:border-x-0 max-md:border-b-0 max-md:px-4 max-md:pt-5 md:p-6",
          sheetClassName,
        )}
      >
        {children}
      </main>
    </div>
  );
}
