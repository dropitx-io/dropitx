import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HTML_ARTIFACT_CSP,
  HTML_ARTIFACT_SANDBOX,
  injectHtmlCsp,
  safeHtmlDownloadName,
  sanitizeHtmlErrorMessage,
} from "./html-csp.ts";

const EXPECTED_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri about:;";
const EXPECTED_META = `<meta http-equiv="Content-Security-Policy" content="${EXPECTED_CSP}">`;
const EXPECTED_BASE = `<base href="about:srcdoc">`;
const EXPECTED_PREFIX = `${EXPECTED_META}${EXPECTED_BASE}`;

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

test("the pinned injected prefix is CSP meta then about:srcdoc base, with no target attribute", () => {
  assert.equal(EXPECTED_PREFIX, `${EXPECTED_META}${EXPECTED_BASE}`);
  assert.ok(EXPECTED_PREFIX.indexOf(EXPECTED_META) < EXPECTED_PREFIX.indexOf(EXPECTED_BASE));
  assert.equal(EXPECTED_BASE.includes("target="), false);
});

test("injectHtmlCsp inserts CSP immediately after strict <!DOCTYPE html> to preserve Standards Mode", () => {
  const standard = "<!DOCTYPE html><html><head><title>Doc</title></head><body>Hi</body></html>";
  assert.equal(
    injectHtmlCsp(standard),
    `<!DOCTYPE html>${EXPECTED_PREFIX}<html><head><title>Doc</title></head><body>Hi</body></html>`,
  );

  const uppercaseAndAttrs =
    '<!DOCTYPE   \n\t HTML ><HTML lang="en"><HEAD data-x="1"><title>Upper</title></HEAD></HTML>';
  assert.equal(
    injectHtmlCsp(uppercaseAndAttrs),
    `<!DOCTYPE   \n\t HTML >${EXPECTED_PREFIX}<HTML lang="en"><HEAD data-x="1"><title>Upper</title></HEAD></HTML>`,
  );

  const doctypeWithoutHtml = "<!DOCTYPE html><body><header>Nav</header></body>";
  assert.equal(
    injectHtmlCsp(doctypeWithoutHtml),
    `<!DOCTYPE html>${EXPECTED_PREFIX}<body><header>Nav</header></body>`,
  );
});

test("injectHtmlCsp skips valid leading BOM, ASCII whitespace, and HTML5 comments before <!DOCTYPE html>", () => {
  const leadingComment =
    "<!-- <head> --><!DOCTYPE html><html><head><title>Real</title></head><body>ok</body></html>";
  assert.equal(
    injectHtmlCsp(leadingComment),
    `<!-- <head> --><!DOCTYPE html>${EXPECTED_PREFIX}<html><head><title>Real</title></head><body>ok</body></html>`,
  );

  const bomAndWhitespace = "\uFEFF  \n<!-- a --!><!--><!---><!DOCTYPE html><body>ok</body>";
  assert.equal(
    injectHtmlCsp(bomAndWhitespace),
    `\uFEFF  \n<!-- a --!><!--><!---><!DOCTYPE html>${EXPECTED_PREFIX}<body>ok</body>`,
  );

  const existingCsp =
    '<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body></html>';
  assert.equal(
    injectHtmlCsp(existingCsp),
    `<!DOCTYPE html>${EXPECTED_PREFIX}<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body></html>`,
  );
});

test("injectHtmlCsp fails closed on quote-state differential payloads", () => {
  const payloads = [
    '<head "><script>fetch("https://evil.test")</script><!-- "> -->',
    '<html "><script>fetch("https://evil.test")</script><!-- "> -->',
    '<!DOCTYPE html PUBLIC "a><script>fetch(\'https://evil.test\')</script><!-- "> -->',
    '<head a=b"><script>fetch("https://evil.test")</script><!-- "> -->',
    "<head '><script>fetch('https://evil.test')</script><!-- '> -->",
  ];
  for (const payload of payloads) {
    assert.equal(injectHtmlCsp(payload), `${EXPECTED_PREFIX}${payload}`, payload);
  }

  const afterDoctype = '<!DOCTYPE html><head "><script>fetch("https://evil.test")</script><!-- "> -->';
  assert.equal(
    injectHtmlCsp(afterDoctype),
    `<!DOCTYPE html>${EXPECTED_PREFIX}<head "><script>fetch("https://evil.test")</script><!-- "> -->`,
  );
});

test("injectHtmlCsp fails closed on abrupt, bang, and unclosed HTML5 comment payloads", () => {
  const payloads = [
    '<!--><script>fetch("https://evil.test")</script><textarea>--><head></head></textarea>',
    '<!---><script>fetch("https://evil.test")</script><textarea>--><head></head></textarea>',
    '<!-- x --!><script>fetch("https://evil.test")</script><textarea>--><head></head></textarea>',
    "<!-- unclosed <!DOCTYPE html><html><head></head></html>",
    "<!--!> <!DOCTYPE html><html><head></head></html>",
    "<!---!> <!DOCTYPE html><html><head></head></html>",
  ];
  for (const payload of payloads) {
    assert.equal(injectHtmlCsp(payload), `${EXPECTED_PREFIX}${payload}`, payload);
  }
});

test("injectHtmlCsp fails closed on non-ASCII whitespace and double BOM differentials", () => {
  const nonAsciiPayloads = [
    "\u00A0<!DOCTYPE html><html><head></head><body>ok</body></html>",
    "\u000B<!DOCTYPE html><html><head></head><body>ok</body></html>",
    "\u2000<!DOCTYPE html><html><head></head><body>ok</body></html>",
    "\u3000<!DOCTYPE html><html><head></head><body>ok</body></html>",
    "<!DOCTYPE\u00A0html><html><head></head></html>",
    "<!DOCTYPE html\u00A0><html><head></head></html>",
    "<head\u00A0><script>fetch('https://evil.test')</script></head>",
  ];
  for (const payload of nonAsciiPayloads) {
    assert.equal(injectHtmlCsp(payload), `${EXPECTED_PREFIX}${payload}`, JSON.stringify(payload));
  }

  const doubleBom = "\uFEFF\uFEFF<!DOCTYPE html><html><head></head></html>";
  assert.equal(
    injectHtmlCsp(doubleBom),
    `\uFEFF${EXPECTED_PREFIX}\uFEFF<!DOCTYPE html><html><head></head></html>`,
  );
});

test("injectHtmlCsp prepends CSP for HTML fragments and script strings", () => {
  assert.equal(injectHtmlCsp("<div>Hello</div>"), `${EXPECTED_PREFIX}<div>Hello</div>`);
  const scriptFragment = '<script>const s = "<head>";</script><div>Hello</div>';
  assert.equal(injectHtmlCsp(scriptFragment), `${EXPECTED_PREFIX}${scriptFragment}`);
});

test("injectHtmlCsp emits CSP meta then about:srcdoc base strictly before an author-supplied <base>", () => {
  const authorBaseInHead =
    '<!DOCTYPE html><html><head><base href="https://evil.example/"><title>Evil Base</title></head><body><a href="steal">rel</a></body></html>';
  const injected = injectHtmlCsp(authorBaseInHead);
  assert.equal(
    injected,
    `<!DOCTYPE html>${EXPECTED_PREFIX}<html><head><base href="https://evil.example/"><title>Evil Base</title></head><body><a href="steal">rel</a></body></html>`,
  );
  assert.ok(injected.indexOf(EXPECTED_META) < injected.indexOf('<base href="https://evil.example/">'));
  assert.ok(injected.indexOf(EXPECTED_BASE) < injected.indexOf('<base href="https://evil.example/">'));
  assert.equal(injected.indexOf(EXPECTED_META), injected.indexOf(EXPECTED_BASE) - EXPECTED_META.length);

  const authorBaseFragment = '<base href="https://evil.example/"><a href="steal">rel</a>';
  assert.equal(
    injectHtmlCsp(authorBaseFragment),
    `${EXPECTED_PREFIX}${authorBaseFragment}`,
  );
});

const repo = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_EXT = new Set([".ts", ".tsx"]);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (SOURCE_EXT.has(extname(name))) out.push(path);
  }
  return out;
}

test("embed page renders non-markdown shares through injectHtmlCsp with no-referrer and a scripts-only sandbox", () => {
  const source = readFileSync(
    join(repo, "app", "(content)", "embed", "[slug]", "page.tsx"),
    "utf8",
  );
  assert.ok(source.includes(`srcDoc={injectHtmlCsp(`), "embed srcDoc must pass through injectHtmlCsp");
  assert.ok(source.includes(`referrerPolicy="no-referrer"`), "embed iframe must set referrerPolicy no-referrer");
  assert.ok(source.includes(`sandbox="allow-scripts"`), "embed iframe must keep the scripts-only sandbox");
  assert.equal(source.includes("allow-same-origin"), false);
  assert.equal(source.includes("allow-top-navigation"), false);
});

test("no srcDoc renderer in app/ or components/ bypasses injectHtmlCsp", () => {
  const offenders = ["app", "components"]
    .flatMap((dir) => sourceFiles(join(repo, dir)))
    .filter((file) => readFileSync(file, "utf8").includes("srcDoc={"))
    .filter((file) => !readFileSync(file, "utf8").includes("injectHtmlCsp"))
    .map((file) => relative(repo, file));
  assert.deepEqual(offenders, []);
});

test("safeHtmlDownloadName sanitizes traversal, control/BiDi chars, dotfiles, length, and fallbacks", () => {
  assert.equal(safeHtmlDownloadName("report.html", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("page.htm", "abc123"), "page.htm");
  assert.equal(safeHtmlDownloadName("PAGE.HTML", "abc123"), "PAGE.HTML");
  assert.equal(safeHtmlDownloadName("dashboard", "abc123"), "dashboard.html");
  assert.equal(safeHtmlDownloadName("notes.txt", "abc123"), "notes.txt.html");
  assert.equal(safeHtmlDownloadName("../../evil.html", "abc123"), "evil.html");
  assert.equal(safeHtmlDownloadName("..\\..\\secret.htm", "abc123"), "secret.htm");
  assert.equal(safeHtmlDownloadName("a/b/c/report.html", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("bad\u0000\u001fname\r\n\u007f.html", "abc123"), "badname.html");
  assert.equal(safeHtmlDownloadName("c1\u0080\u009freport.html", "abc123"), "c1report.html");
  assert.equal(
    safeHtmlDownloadName("invoice\u202eexe\u2066\u2069\u061c\u200e\u200f.html", "abc123"),
    "invoiceexe.html",
  );
  assert.equal(safeHtmlDownloadName("..", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(".html", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(". .html", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(".. .htm", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(" . . .html ", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName("../../", "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(null, "abc123"), "abc123.html");
  assert.equal(safeHtmlDownloadName(undefined, undefined), "document.html");
  assert.equal(safeHtmlDownloadName("   ", "   "), "document.html");
  assert.equal(safeHtmlDownloadName("..", ".."), "document.html");
  assert.equal(safeHtmlDownloadName("report.", "abc123"), "report.html");
  assert.equal(safeHtmlDownloadName("a<b>c:d.html", "abc123"), "abcd.html");
  assert.equal(safeHtmlDownloadName(null, "../evil"), "evil.html");

  const longHtml = `${"a".repeat(250)}.html`;
  assert.equal(safeHtmlDownloadName(longHtml, "abc123"), `${"a".repeat(120)}.html`);

  const longHtmWithTrailingDot = `${"b".repeat(119)}..tail.htm`;
  assert.equal(safeHtmlDownloadName(longHtmWithTrailingDot, "abc123"), `${"b".repeat(119)}.htm`);
});

test("sanitizeHtmlErrorMessage strips control/BiDi chars, collapses whitespace, and caps length", () => {
  assert.equal(sanitizeHtmlErrorMessage(null), "Failed to render HTML content");
  assert.equal(sanitizeHtmlErrorMessage(123), "Failed to render HTML content");
  assert.equal(sanitizeHtmlErrorMessage("  \u0000\u202e\u0085  "), "Failed to render HTML content");
  assert.equal(
    sanitizeHtmlErrorMessage("  script\u202e\n\tfailed\u0007   here  "),
    "script failed here",
  );
  const longMsg = "x".repeat(300);
  assert.equal(sanitizeHtmlErrorMessage(longMsg), "x".repeat(160));
});
