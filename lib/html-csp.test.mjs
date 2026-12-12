import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HTML_ARTIFACT_CSP,
  HTML_ARTIFACT_SANDBOX,
  injectHtmlCsp,
  safeHtmlDownloadName,
} from "./html-csp.ts";

const EXPECTED_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none';";
const EXPECTED_META = `<meta http-equiv="Content-Security-Policy" content="${EXPECTED_CSP}">`;

test("HTML_ARTIFACT_SANDBOX allows scripts, forms, and safe popups without same-origin or top-navigation", () => {
  const tokens = HTML_ARTIFACT_SANDBOX.split(/\s+/);
  assert.deepEqual(tokens, [
    "allow-scripts",
    "allow-forms",
    "allow-popups",
    "allow-popups-to-escape-sandbox",
  ]);
  assert.equal(HTML_ARTIFACT_SANDBOX.includes("allow-same-origin"), false);
  assert.equal(HTML_ARTIFACT_SANDBOX.includes("allow-top-navigation"), false);
});

test("HTML_ARTIFACT_CSP enforces strict isolation without unsafe-eval", () => {
  assert.equal(HTML_ARTIFACT_CSP, EXPECTED_CSP);
  assert.equal(HTML_ARTIFACT_CSP.includes("unsafe-eval"), false);
});

test("injectHtmlCsp inserts CSP inside standard <head> and preserves <!DOCTYPE html> first", () => {
  const input = "<!DOCTYPE html><html><head><title>Doc</title></head><body>Hi</body></html>";
  const output = injectHtmlCsp(input);
  assert.equal(
    output,
    `<!DOCTYPE html><html><head>${EXPECTED_META}<title>Doc</title></head><body>Hi</body></html>`,
  );
  assert.equal(output.startsWith("<!DOCTYPE html>"), true);
});

test("injectHtmlCsp handles uppercase <HEAD> and <head> with attributes", () => {
  const upper = "<!DOCTYPE html><HTML><HEAD><title>Upper</title></HEAD></HTML>";
  assert.equal(
    injectHtmlCsp(upper),
    `<!DOCTYPE html><HTML><HEAD>${EXPECTED_META}<title>Upper</title></HEAD></HTML>`,
  );

  const withAttrs = '<!DOCTYPE html><html><head data-x="1" data-gt="a>b"><meta charset="utf-8"></head></html>';
  assert.equal(
    injectHtmlCsp(withAttrs),
    `<!DOCTYPE html><html><head data-x="1" data-gt="a>b">${EXPECTED_META}<meta charset="utf-8"></head></html>`,
  );
});

test("injectHtmlCsp ignores <head> inside leading HTML comments", () => {
  const withRealHead =
    "<!-- <head> --><!DOCTYPE html><html><head><title>Real</title></head><body>ok</body></html>";
  assert.equal(
    injectHtmlCsp(withRealHead),
    `<!-- <head> --><!DOCTYPE html><html><head>${EXPECTED_META}<title>Real</title></head><body>ok</body></html>`,
  );

  const commentInsideHtml =
    '<!DOCTYPE html><html><!-- <head> --><head data-real="1"></head></html>';
  assert.equal(
    injectHtmlCsp(commentInsideHtml),
    `<!DOCTYPE html><html><!-- <head> --><head data-real="1">${EXPECTED_META}</head></html>`,
  );

  const withoutRealHead = "<!-- <head> --><!DOCTYPE html><body>ok</body>";
  const out = injectHtmlCsp(withoutRealHead);
  assert.equal(out, `<!-- <head> --><!DOCTYPE html>${EXPECTED_META}<body>ok</body>`);
  assert.ok(out.indexOf("<!DOCTYPE html>") < out.indexOf(EXPECTED_META));
});

test("injectHtmlCsp preserves BOM and handles <!DOCTYPE html><head> without <html>", () => {
  const bomInput = "\uFEFF<!DOCTYPE html><html><head><title>BOM</title></head></html>";
  assert.equal(
    injectHtmlCsp(bomInput),
    `\uFEFF<!DOCTYPE html><html><head>${EXPECTED_META}<title>BOM</title></head></html>`,
  );

  const noHtmlTag = "  \n<!DOCTYPE html><head><title>Direct</title></head><body>ok</body>";
  assert.equal(
    injectHtmlCsp(noHtmlTag),
    `  \n<!DOCTYPE html><head>${EXPECTED_META}<title>Direct</title></head><body>ok</body>`,
  );
});

test("injectHtmlCsp preserves <!DOCTYPE html> when <head> is missing and does not match <header>", () => {
  const withHtml = '<!DOCTYPE html><html lang="en"><body><header>Nav</header></body></html>';
  assert.equal(
    injectHtmlCsp(withHtml),
    `<!DOCTYPE html><html lang="en">${EXPECTED_META}<body><header>Nav</header></body></html>`,
  );

  const doctypeOnly = "<!DOCTYPE html><body><header>Nav</header></body>";
  assert.equal(
    injectHtmlCsp(doctypeOnly),
    `<!DOCTYPE html>${EXPECTED_META}<body><header>Nav</header></body>`,
  );
});

test("injectHtmlCsp prepends CSP for HTML fragments and ignores <head> inside script literals", () => {
  assert.equal(injectHtmlCsp("<div>Hello</div>"), `${EXPECTED_META}<div>Hello</div>`);

  const scriptFragment = '<script>const s = "<head>";</script><div>Hello</div>';
  assert.equal(injectHtmlCsp(scriptFragment), `${EXPECTED_META}${scriptFragment}`);
});

test("injectHtmlCsp still injects strict CSP first when the HTML already has a CSP meta tag", () => {
  const input =
    '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body></html>';
  const output = injectHtmlCsp(input);
  assert.equal(
    output,
    `<!DOCTYPE html><html><head>${EXPECTED_META}<meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body></html>`,
  );
});

test("safeHtmlDownloadName sanitizes traversal, control chars, extensions, and fallbacks", () => {
  assert.equal(safeHtmlDownloadName("report.html", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("page.htm", "abc123"), "page.htm");
  assert.equal(safeHtmlDownloadName("PAGE.HTML", "abc123"), "PAGE.HTML");
  assert.equal(safeHtmlDownloadName("dashboard", "abc123"), "dashboard.html");
  assert.equal(safeHtmlDownloadName("notes.txt", "abc123"), "notes.txt.html");
  assert.equal(safeHtmlDownloadName("../../evil.html", "abc123"), "evil.html");
  assert.equal(safeHtmlDownloadName("..\\..\\secret.htm", "abc123"), "secret.htm");
  assert.equal(safeHtmlDownloadName("a/b/c/report.html", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("bad\u0000\u001fname\r\n\u007f.html", "abc123"), "badname.html");
  assert.equal(safeHtmlDownloadName("..", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(".html", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName("../../", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(null, "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(undefined, undefined), "document.html");
  assert.equal(safeHtmlDownloadName("   ", "   "), "document.html");
  assert.equal(safeHtmlDownloadName("..", ".."), "document.html");
  assert.equal(safeHtmlDownloadName("report.", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("a<b>c:d.html", "abc123"), "abcd.html");
  assert.equal(safeHtmlDownloadName(null, "../evil"), "evil.html");
});
