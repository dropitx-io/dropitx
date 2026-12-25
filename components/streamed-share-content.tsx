"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { Download, Loader2 } from "lucide-react";
import { squareButton } from "@/app/(content)/_ui/public-styles";
import { ShareFileContent } from "@/components/share-file-content";
import { authFetch, getApiUrl } from "@/lib/api-client";
import { auth } from "@/lib/firebase/client";
import { baseMime } from "@/lib/mime";
import type { StreamedDelivery } from "@/lib/share-delivery";
import type { ShareContentEncoding, ShareFilePayload } from "@/types/share-content";

interface StreamedShareContentProps {
  slug: string;
  filename?: string | null;
  mimeType?: string | null;
  delivery: StreamedDelivery;
  /** Private or password-protected: only a request that carries the sign-in can read it. */
  viaAccount: boolean;
}

type Loaded =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "media"; url: string }
  | { status: "text"; content: ShareFilePayload };

function failureWords(status: number): string {
  if (status === 403) return "This file is password protected.";
  if (status === 404 || status === 410) return "This file is no longer available.";
  return "Could not load this file.";
}

async function signedFetch(path: string): Promise<Response> {
  await auth.authStateReady();
  return authFetch(path);
}

/**
 * A file too big, or of the wrong kind, to be read by the web server. A public
 * video, audio file or image is played straight from the API; anything else is
 * fetched by the browser. So is a PDF, which is framed from the browser's own
 * copy as before: a frame pointed at `/raw` would depend on which framing
 * headers the API, and whatever sits in front of it, put on that answer.
 */
export function StreamedShareContent({ slug, filename, mimeType, delivery, viaAccount }: StreamedShareContentProps) {
  const api = `/api/shares/${encodeURIComponent(slug)}`;
  const name = filename?.trim() || "shared file";
  const framed = baseMime(mimeType) === "application/pdf";
  const fetches = delivery === "text" || (delivery === "media" && (viaAccount || framed));
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" });
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!fetches) return;
    let stale = false;
    let objectUrl: string | null = null;
    const load = async (): Promise<Loaded> => {
      const res = await signedFetch(delivery === "text" ? `${api}/content` : `${api}/raw`);
      if (!res.ok) return { status: "failed", message: failureWords(res.status) };
      if (delivery === "media") {
        const blob = await res.blob();
        if (stale) return { status: "loading" };
        objectUrl = URL.createObjectURL(blob);
        return { status: "media", url: objectUrl };
      }
      const data = (await res.json()) as { content?: string; encoding?: ShareContentEncoding; password_protected?: boolean };
      if (data.password_protected && !data.content) return { status: "failed", message: failureWords(403) };
      return { status: "text", content: { content: data.content ?? "", encoding: data.encoding ?? "utf8" } };
    };
    load()
      .catch((): Loaded => ({ status: "failed", message: failureWords(0) }))
      .then((next) => {
        if (!stale) setLoaded(next);
      });
    return () => {
      stale = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [api, delivery, fetches]);

  const save = async () => {
    setSaveError(null);
    try {
      const res = await signedFetch(`${api}/download`);
      if (!res.ok) return setSaveError(failureWords(res.status));
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      setSaveError(failureWords(0));
    }
  };

  const downloadControl = viaAccount ? (
    <button type="button" onClick={save} className={squareButton("quiet")}>
      <Download className="size-4" aria-hidden="true" />
      Download
    </button>
  ) : (
    <a href={getApiUrl(`${api}/download`)} className={squareButton("quiet")}>
      <Download className="size-4" aria-hidden="true" />
      Download
    </a>
  );

  if (delivery === "download") {
    return (
      <div className="flex h-[60vh] flex-col items-center justify-center gap-5 bg-surface p-6 text-center">
        <p className="max-w-full truncate text-[clamp(18px,1.05rem+0.3vw,21px)] font-medium text-foreground">{name}</p>
        {downloadControl}
        {saveError && <p role="alert" className="field-error">{saveError}</p>}
      </div>
    );
  }

  if (fetches && loaded.status === "failed") {
    return <p role="alert" className="field-error p-6">{loaded.message}</p>;
  }

  if (fetches && loaded.status === "loading") {
    return (
      <div role="status" className="flex h-[60vh] items-center justify-center text-muted-foreground">
        <Loader2 className="size-6 animate-spin" aria-hidden="true" />
        <span className="sr-only">Loading the file</span>
      </div>
    );
  }

  if (loaded.status === "text") {
    return <ShareFileContent content={loaded.content} filename={filename} mimeType={mimeType} />;
  }

  const type = baseMime(mimeType);
  const src = loaded.status === "media" ? loaded.url : getApiUrl(`${api}/raw`);

  return (
    <div className="grid justify-items-start gap-3">
      {type.startsWith("video/") ? (
        <video controls preload="metadata" src={src} className="h-[80vh] w-full bg-black" />
      ) : type.startsWith("audio/") ? (
        <audio controls preload="metadata" src={src} className="w-full" />
      ) : type.startsWith("image/") ? (
        <div className="relative h-[80vh] w-full overflow-hidden bg-surface p-2">
          <Image src={src} alt={name} fill unoptimized sizes="100%" className="object-contain p-2" />
        </div>
      ) : (
        <iframe src={src} title={name} className="h-[80vh] w-full bg-card" />
      )}
      {downloadControl}
      {saveError && <p role="alert" className="field-error">{saveError}</p>}
    </div>
  );
}
