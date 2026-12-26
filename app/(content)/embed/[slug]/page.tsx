import { notFound } from "next/navigation";
import { EmbedViewedTracker } from "@/components/embed-viewed-tracker";
import { MarkdownViewerWrapper } from "@/components/markdown-viewer-wrapper";
import { StreamedShareContent } from "@/components/streamed-share-content";
import { injectHtmlCsp } from "@/lib/html-csp";
import { getShareContent, getShareMeta } from "@/lib/share-data";
import { getShareDelivery } from "@/lib/share-delivery";
import { textLink } from "@/app/(content)/_ui/public-styles";
import { isMarkdownMime } from "@/lib/mime";

interface EmbedPageProps {
  params: Promise<{ slug: string }>;
}

function OpenOnDropItX({ slug, message }: { slug: string; message: string }) {
  return (
    <div className="type-page flex min-h-svh items-center justify-center bg-background p-6 text-center text-lg leading-[1.5] text-foreground">
      <p className="max-w-[34em]">
        {message}{" "}
        <a href={`/s/${slug}`} target="_top" className={textLink}>
          Open it on DropItX
        </a>
      </p>
    </div>
  );
}

// An embed is shown on third-party sites to visitors who are not signed in, so a
// public share renders here for anyone. Shares that need a password, or that delete
// themselves on their first content read, never have their content read by an embed.
export default async function EmbedPage({ params }: EmbedPageProps) {
  const { slug } = await params;
  const share = await getShareMeta(slug);

  if (!share) notFound();

  // A DXE1 row's content is never read here — a read counts a view and can
  // consume the share, and an embed built from the slug alone has no key.
  if (share.enc_version === 1) {
    return <OpenOnDropItX slug={slug} message="This page is encrypted. Open it at its own link." />;
  }

  if (share.has_password) {
    return <OpenOnDropItX slug={slug} message="This share is password protected." />;
  }

  // The API answers 404 for a private share to everyone but its owner.
  if (share.is_private) {
    return <OpenOnDropItX slug={slug} message="This content is private." />;
  }

  if (share.burn_after_reading || share.one_time_download) {
    return (
      <>
        <EmbedViewedTracker slug={slug} />
        <OpenOnDropItX slug={slug} message="This content can be opened only once, so it is not shown in an embed." />
      </>
    );
  }

  // A large or media file is never read by this server: see lib/share-delivery.ts.
  const delivery = getShareDelivery({ mimeType: share.mime_type, fileSize: share.file_size });
  if (delivery === "media") {
    return (
      <div className="min-h-svh bg-background p-2 text-foreground">
        <EmbedViewedTracker slug={slug} />
        <StreamedShareContent
          slug={slug}
          filename={share.filename}
          mimeType={share.mime_type}
          delivery={delivery}
          viaAccount={false}
        />
      </div>
    );
  }
  if (delivery !== "server") {
    const message = share.file_size == null
      ? "This file can't be shown in an embed."
      : "This file is too large to show in an embed.";
    return (
      <>
        <EmbedViewedTracker slug={slug} />
        <OpenOnDropItX slug={slug} message={message} />
      </>
    );
  }

  const isMarkdown = isMarkdownMime(share.mime_type);
  const body = await getShareContent(slug);
  if (!body) notFound();
  const fileContent = body.content;

  return (
    <div className="min-h-svh bg-background text-foreground">
      <EmbedViewedTracker slug={slug} />
      {isMarkdown ? (
        <div className="mx-auto max-w-[680px] px-4 py-6">
          <MarkdownViewerWrapper content={fileContent} />
        </div>
      ) : (
        <iframe
          srcDoc={injectHtmlCsp(fileContent)}
          className="block h-svh w-full border-0"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          title={share.filename ?? share.title ?? slug}
        />
      )}
    </div>
  );
}
