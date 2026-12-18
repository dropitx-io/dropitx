"use client";

import { Component } from "react";
import type { ReactNode } from "react";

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
 * throws (the quote shape throws a RangeError out of the parser), the body
 * is shown as plain text. There is deliberately no componentDidCatch: an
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
      return <pre className="whitespace-pre-wrap break-words text-[15px] text-foreground">{this.props.body}</pre>;
    }
    return this.props.children;
  }
}
