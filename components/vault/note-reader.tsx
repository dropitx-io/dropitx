"use client";

import { useMemo } from "react";
import ReactMarkdown from "react-markdown";
import type { Components } from "react-markdown";
import { cn } from "@/lib/utils";
import { splitNoteText } from "@/lib/vault/text";
import { canRenderMarkdown } from "@/lib/vault/markdown-guard";
import type { MarkInput } from "@/lib/vault/ui-marks";
import type { NoteTextView } from "@/lib/vault/read";
import { MarkBanner } from "@/components/vault/note-marks";
import { NoteErrorBoundary, PlainNote } from "@/components/vault/note-error-boundary";
import { useNoteTree } from "@/components/vault/use-note-tree";
import "@/app/markdown-viewer.css";

/**
 * The note in Read. The rules of the contract bind here (rule 17): the body
 * is the part after the front matter block; an image never loads (no src is
 * ever set); a link is a button that opens only after a confirm and only
 * with http or https; raw HTML never renders (no plugin renders it); a code
 * block stays a plain pre.
 */

function openLink(address: string): void {
  if (!/^https?:\/\//i.test(address)) return;
  if (window.confirm(`Open this link in a new tab?\n\n${address}`)) {
    window.open(address, "_blank", "noopener,noreferrer");
  }
}

// A note's own level-1 heading renders as a level-2 heading with the level-1
// size, so the page keeps its one h1. The words are unchanged.
const components: Components = {
  a: ({ node, children }) => {
    const value = node?.properties?.href;
    const address = typeof value === "string" ? value : "";
    return (
      <button
        type="button"
        className="text-left text-brand-ink underline underline-offset-2"
        onClick={() => openLink(address)}
      >
        {children}
      </button>
    );
  },
  img: ({ node }) => {
    const value = node?.properties?.alt;
    const alt = typeof value === "string" && value !== "" ? `: ${value}` : "";
    return (
      <span
        role="img"
        aria-label={`Image not shown${alt}`}
        className="my-2 inline-flex max-w-full items-center rounded-md border border-dashed border-border px-3 py-2 text-[13px] text-muted-foreground"
      >
        Image not shown{alt}
      </span>
    );
  },
  h1: ({ children }) => (
    <h2 style={{ fontSize: "clamp(30px, 1.2rem + 1.8vw, 40px)", lineHeight: "var(--leading-tight)", letterSpacing: "var(--tracking-display)" }}>
      {children}
    </h2>
  ),
};

/** The note in Read: the banner of its mark above the body (the head with Back and the path lives in the pane file). */
export function NoteReader({ view }: { view: NoteTextView }) {
  const input: MarkInput = {
    marks: view.marks,
    problems: view.problems,
    unreadable: view.unreadable,
    conflictCopy: view.conflictCopy,
    pending: view.pending,
    neverPush: view.neverPush,
  };
  const body = splitNoteText(view.text).body;
  // The parse runs in a worker: the page stays able to lock and to switch
  // away whatever the note holds. The guard only saves a parse of a body that
  // is plainly too much.
  const parses = !view.unreadable && canRenderMarkdown(body);
  const tree = useNoteTree(parses ? body : null);
  const preparing = parses && tree === undefined;
  const renders = parses && tree !== null;
  // The rendered article is computed once per tree (round 1, F6): the element
  // keeps its identity across the shell's re-renders.
  const rendered = useMemo(
    () =>
      view.unreadable ? null : preparing ? (
        <p role="status" className="pt-4 text-[13px] text-muted-foreground">
          Preparing this note…
        </p>
      ) : parses && tree ? (
        <NoteErrorBoundary key={view.id} body={body}>
          <article className="markdown-body w-full max-w-[65ch] pt-4">
            {/* The worker's tree takes the place of the parse of the empty text, so the page never parses the note. */}
            <ReactMarkdown rehypePlugins={[() => () => tree]} components={components}>
              {""}
            </ReactMarkdown>
          </article>
        </NoteErrorBoundary>
      ) : (
        <PlainNote body={body} />
      ),
    [parses, preparing, tree, body, view.id, view.unreadable],
  );

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", renders && "items-center")}>
      <div className={cn("min-h-0 w-full max-w-[65ch] flex-1 overflow-y-auto px-6 py-5", renders ? "flex w-full flex-col items-center" : "")}>
        <MarkBanner input={input} />
        {rendered}
      </div>
    </div>
  );
}
