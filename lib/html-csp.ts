export const HTML_ARTIFACT_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

export const HTML_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri about:;";

// In a sandboxed srcdoc iframe the document inherits the parent page's URL as
// its base URI unless a <base> says otherwise, so a bare in-page "#anchor" link
// resolves against the DropItX page and navigates the iframe away (the srcdoc
// content is lost — the blank "crash"). Pinning the base to about:srcdoc keeps
// fragment links same-document, and `base-uri about:` lets this one injected
// base through while blocking any author-supplied <base> that follows.
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}"><base href="about:srcdoc">`;
const UNSAFE_TEXT_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_DOWNLOAD_STEM_LENGTH = 120;
const MAX_ERROR_MESSAGE_LENGTH = 160;
const DEFAULT_HTML_ERROR = "Failed to render HTML content";

function isAsciiWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\f" || ch === "\r";
}

function skipHtml5Comment(html: string, start: number): number {
  if (!html.startsWith("<!--", start)) return -1;
  if (html[start + 4] === ">") return start + 5;
  if (html.startsWith("->", start + 4)) return start + 6;

  const normalEnd = html.indexOf("-->", start + 4);
  const bangEnd = html.indexOf("--!>", start + 4);
  if (normalEnd === -1 && bangEnd === -1) return -1;
  if (normalEnd !== -1 && (bangEnd === -1 || normalEnd < bangEnd)) {
    return normalEnd + 3;
  }
  return bangEnd + 4;
}

function matchStrictHtml5Doctype(html: string, start: number): number {
  if (html.slice(start, start + 9).toLowerCase() !== "<!doctype") return -1;
  let i = start + 9;
  const wsStart = i;
  while (i < html.length && isAsciiWhitespace(html[i])) i += 1;
  if (i === wsStart) return -1;
  if (html.slice(i, i + 4).toLowerCase() !== "html") return -1;
  i += 4;
  while (i < html.length && isAsciiWhitespace(html[i])) i += 1;
  return html[i] === ">" ? i + 1 : -1;
}

export function injectHtmlCsp(html: string): string {
  const bomOffset = html.startsWith("\uFEFF") ? 1 : 0;
  let i = bomOffset;

  while (i < html.length) {
    while (i < html.length && isAsciiWhitespace(html[i])) i += 1;
    if (i >= html.length) break;

    if (html.startsWith("<!--", i)) {
      const commentEnd = skipHtml5Comment(html, i);
      if (commentEnd === -1) {
        return `${html.slice(0, bomOffset)}${CSP_META}${html.slice(bomOffset)}`;
      }
      i = commentEnd;
      continue;
    }

    const doctypeEnd = matchStrictHtml5Doctype(html, i);
    if (doctypeEnd !== -1) {
      return `${html.slice(0, doctypeEnd)}${CSP_META}${html.slice(doctypeEnd)}`;
    }
    break;
  }

  return `${html.slice(0, bomOffset)}${CSP_META}${html.slice(bomOffset)}`;
}

function sanitizeDownloadFilename(raw: string | null | undefined): string {
  const withoutUnsafe = (raw ?? "").replace(UNSAFE_TEXT_CHARS, "");
  const segment = (withoutUnsafe.split(/[/\\]/).pop() ?? "")
    .replace(/[<>:"|?*]/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/[\s.]+$/g, "");

  if (!segment) return "";

  const extMatch = segment.match(/(\.html?)$/i);
  const ext = extMatch ? extMatch[1] : ".html";
  const rawStem = extMatch ? segment.slice(0, -extMatch[1].length) : segment;
  const trimmedStem = rawStem.replace(/^[\s.]+|[\s.]+$/g, "");
  if (!trimmedStem) return "";

  const cappedStem = trimmedStem
    .slice(0, MAX_DOWNLOAD_STEM_LENGTH)
    .replace(/[\s.]+$/g, "");
  if (!cappedStem) return "";

  return `${cappedStem}${ext}`;
}

export function safeHtmlDownloadName(filename?: string | null, slug?: string): string {
  return sanitizeDownloadFilename(filename) || sanitizeDownloadFilename(slug) || "document.html";
}

export function sanitizeHtmlErrorMessage(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_HTML_ERROR;
  const cleaned = raw
    .replace(/\s+/g, " ")
    .replace(UNSAFE_TEXT_CHARS, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_MESSAGE_LENGTH)
    .trim();
  return cleaned || DEFAULT_HTML_ERROR;
}
