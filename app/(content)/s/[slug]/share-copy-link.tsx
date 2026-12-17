"use client";

import { useEffect, useRef, useState } from "react";

/**
 * The share bar's "Copy link": copies the share's full URL and confirms beside
 * the button. `copyCurrentHref` makes it copy the address as it is, fragment
 * included — the encrypted page's link carries its key after `#`; the default
 * stays today's behavior, the plain URL the server handed over.
 */
export function ShareCopyLink({ url, copyCurrentHref = false }: { url: string; copyCurrentHref?: boolean }) {
  const [status, setStatus] = useState("");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      const target = copyCurrentHref ? window.location.href : url;
      await navigator.clipboard.writeText(target);
      setStatus("Copied");
    } catch {
      setStatus("Copy failed");
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus(""), 2400);
  }

  return (
    <>
      <span className="copied" aria-live="polite">{status}</span>
      <button className="btn btn-dark" type="button" onClick={copy} data-testid="share-copy-link">
        Copy link
      </button>
    </>
  );
}
