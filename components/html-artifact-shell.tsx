"use client";

import { useState } from "react";
import { BinaryShareContent } from "@/components/binary-share-content";
import { Wordmark } from "@/components/brand-mark";
import type { HtmlArtifactShareSummary } from "@/components/html-artifact-panel";
import { HtmlArtifactPill } from "@/components/html-artifact-pill";
import { HtmlViewer } from "@/components/html-viewer";
import { PasswordGate } from "@/components/password-gate";
import { RevealShareContent } from "@/components/reveal-share-content";
import { ShareAnalyticsTracker } from "@/components/share-analytics-tracker";
import { ShareViewedTracker } from "@/components/share-viewed-tracker";
import type { ShareFilePayload } from "@/types/share-content";

type ArtifactViewState =
  | { kind: "locked" }
  | { kind: "reveal" }
  | { kind: "viewing"; content: ShareFilePayload; password?: string };

interface HtmlArtifactShellProps {
  share: HtmlArtifactShareSummary;
  initialContent: ShareFilePayload | null;
  displayName: string;
  shareUrl: string;
  gated: boolean;
  needsReveal: boolean;
  isAuthenticated: boolean;
}

function getInitialViewState(
  gated: boolean,
  needsReveal: boolean,
  initialContent: ShareFilePayload | null,
): ArtifactViewState {
  if (gated) return { kind: "locked" };
  if (needsReveal || initialContent === null) return { kind: "reveal" };
  return { kind: "viewing", content: initialContent };
}

export function HtmlArtifactShell({
  share,
  initialContent,
  displayName,
  shareUrl,
  gated,
  needsReveal,
  isAuthenticated,
}: HtmlArtifactShellProps) {
  const [state, setState] = useState<ArtifactViewState>(() =>
    getInitialViewState(gated, needsReveal, initialContent),
  );

  if (state.kind === "locked") {
    return (
      <div className="site flex min-h-dvh flex-col bg-background">
        <header className="site-nav">
          <div className="wrap">
            <Wordmark />
          </div>
        </header>
        <main id="doc" className="flex flex-1 items-center justify-center p-6">
          <PasswordGate
            key={share.slug}
            slug={share.slug}
            filename={share.filename}
            mimeType={share.mimeType}
            groupFiles={[]}
            isAuthenticated={isAuthenticated}
            selfDeleting={needsReveal}
            onUnlocked={(content, password) => setState({ kind: "viewing", content, password })}
          />
        </main>
      </div>
    );
  }

  if (state.kind === "reveal") {
    return (
      <div className="site flex min-h-dvh flex-col bg-background">
        <header className="site-nav">
          <div className="wrap">
            <Wordmark />
          </div>
        </header>
        <main id="doc" className="flex flex-1 items-center justify-center p-6">
          <RevealShareContent
            slug={share.slug}
            filename={share.filename}
            mimeType={share.mimeType}
            onRevealed={(content) => setState({ kind: "viewing", content })}
          />
        </main>
      </div>
    );
  }

  if (state.content.encoding === "base64") {
    return (
      <>
        <ShareViewedTracker />
        <ShareAnalyticsTracker slug={share.slug} />
        <div className="site flex min-h-dvh flex-col bg-background">
          <header className="site-nav">
            <div className="wrap">
              <Wordmark />
            </div>
          </header>
          <main id="doc" className="wrap flex-1 py-8">
            <BinaryShareContent
              content={state.content.content}
              filename={share.filename}
              mimeType={share.mimeType}
            />
          </main>
        </div>
      </>
    );
  }

  const effectiveShare: HtmlArtifactShareSummary =
    gated || needsReveal ? { ...share, viewCount: share.viewCount + 1 } : share;

  return (
    <>
      <ShareViewedTracker />
      <ShareAnalyticsTracker slug={share.slug} />
      <main
        id="doc"
        data-testid="html-artifact-viewport"
        className="fixed inset-0 h-dvh w-screen overflow-hidden bg-white"
      >
        <HtmlViewer htmlContent={state.content.content} title={displayName} fullScreen />
        <HtmlArtifactPill
          share={effectiveShare}
          displayName={displayName}
          shareUrl={shareUrl}
          htmlContent={state.content.content}
          isAuthenticated={isAuthenticated}
          password={state.password}
        />
      </main>
    </>
  );
}
