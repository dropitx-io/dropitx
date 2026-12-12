export const HTML_ARTIFACT_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox";

export const HTML_ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none';";

const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_ARTIFACT_CSP}">`;

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i + 1;
    }
  }
  return -1;
}

function isTagPrefix(html: string, index: number, prefix: string): boolean {
  if (html.slice(index, index + prefix.length).toLowerCase() !== prefix) return false;
  const next = html[index + prefix.length];
  return next === ">" || next === "/" || (next !== undefined && /\s/.test(next));
}

export function injectHtmlCsp(html: string): string {
  let i = html.startsWith("\uFEFF") ? 1 : 0;
  let doctypeEnd: number | null = null;
  let htmlTagEnd: number | null = null;

  while (i < html.length) {
    while (i < html.length && /\s/.test(html[i])) i += 1;
    if (i >= html.length) break;

    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }

    if (isTagPrefix(html, i, "<!doctype")) {
      const end = findTagEnd(html, i + 9);
      if (end === -1) break;
      doctypeEnd = end;
      i = end;
      continue;
    }

    if (isTagPrefix(html, i, "<html")) {
      const end = findTagEnd(html, i + 5);
      if (end === -1) break;
      htmlTagEnd = end;
      i = end;
      continue;
    }

    if (isTagPrefix(html, i, "<head")) {
      const end = findTagEnd(html, i + 5);
      if (end === -1) break;
      return `${html.slice(0, end)}${CSP_META}${html.slice(end)}`;
    }

    break;
  }

  const insertAt = htmlTagEnd ?? doctypeEnd ?? (html.startsWith("\uFEFF") ? 1 : 0);
  return `${html.slice(0, insertAt)}${CSP_META}${html.slice(insertAt)}`;
}

function sanitizeBaseName(raw: string | null | undefined): string {
  const withoutControls = (raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "");
  const segment = withoutControls.split(/[/\\]/).pop() ?? "";
  const cleaned = segment
    .replace(/[<>:"|?*]/g, "")
    .replace(/\.{2,}/g, ".")
    .trim();

  if (!cleaned || cleaned === "." || /^\.html?$/i.test(cleaned)) {
    return "";
  }

  const trimmed = cleaned.replace(/^\.+/, "").replace(/\.+$/, "").trim();
  return trimmed;
}

export function safeHtmlDownloadName(filename?: string | null, slug?: string): string {
  const base = sanitizeBaseName(filename) || sanitizeBaseName(slug) || "document";
  return /\.html?$/i.test(base) ? base : `${base}.html`;
}
