"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { squareButton } from "@/app/(content)/_ui/public-styles";
import {
  HTML_ARTIFACT_SANDBOX,
  injectHtmlCsp,
  sanitizeHtmlErrorMessage,
} from "@/lib/html-csp";

interface HtmlViewerProps {
  htmlContent: string;
  title?: string;
  fullScreen?: boolean;
}

export function HtmlViewer({ htmlContent, title, fullScreen = false }: HtmlViewerProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const handleMessage = (event: MessageEvent<unknown>) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow || event.source !== frameWindow) return;
      if (event.origin !== "null") return;
      if (typeof event.data !== "object" || event.data === null) return;
      const payload = event.data as { type?: unknown; message?: unknown };
      if (payload.type === "error") {
        setError(sanitizeHtmlErrorMessage(payload.message));
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const safeContent = useMemo(() => injectHtmlCsp(htmlContent), [htmlContent]);

  const handleReload = () => {
    setError(null);
    setReloadKey((prev) => prev + 1);
  };

  if (error) {
    return (
      <div
        className={
          fullScreen
            ? "flex h-full w-full flex-col items-center justify-center gap-4 bg-pill-negative p-6 text-center"
            : "flex h-[80vh] w-full flex-col items-center justify-center gap-4 bg-pill-negative p-6 text-center"
        }
      >
        <p role="alert" className="max-w-lg break-words text-[17px] text-pill-negative-foreground">
          Uploaded HTML reported an error: {error}
        </p>
        <button type="button" onClick={handleReload} className={squareButton("quiet", "small")}>
          Reload view
        </button>
      </div>
    );
  }

  return (
    <iframe
      key={reloadKey}
      ref={iframeRef}
      srcDoc={safeContent}
      sandbox={HTML_ARTIFACT_SANDBOX}
      referrerPolicy="no-referrer"
      title={title || "Shared HTML content"}
      data-testid={fullScreen ? "html-artifact-iframe" : undefined}
      className={fullScreen ? "block h-full w-full border-0 bg-white" : "h-[80vh] w-full bg-card"}
      scrolling="auto"
    />
  );
}
