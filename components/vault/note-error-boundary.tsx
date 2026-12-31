"use client";

import { Component } from "react";
import type { ReactNode } from "react";

/** The body as it is written, with the one notice that is true whatever stopped the formatted view. */
export function PlainNote({ body }: { body: string }) {
  return (
    <div className="w-full max-w-[65ch] pt-4">
      <p className="mb-3 text-[13px] text-muted-foreground">This note is shown as plain text because it could not be formatted here.</p>
      <pre className="whitespace-pre-wrap break-words text-[15px] text-foreground">{body}</pre>
    </div>
  );
}

interface NoteErrorBoundaryProps {
  /** The body shown as plain text when the Markdown render throws. */
  body: string;
  children: ReactNode;
}

interface NoteErrorBoundaryState {
  failed: boolean;
}

/**
 * The small boundary around the Markdown render only. When the render
 * throws, the body is shown as plain text. There is deliberately no componentDidCatch: an
 * error that carries note text must never reach a log (contract rules 16
 * and 18).
 */
export class NoteErrorBoundary extends Component<NoteErrorBoundaryProps, NoteErrorBoundaryState> {
  override state: NoteErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): NoteErrorBoundaryState {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) {
      return <PlainNote body={this.props.body} />;
    }
    return this.props.children;
  }
}
