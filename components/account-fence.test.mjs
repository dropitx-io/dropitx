// The account fence, read as text: node --test has no DOM or router here, so
// the sources are scanned in order, in the style of
// components/auth-provider.test.mjs. Scans (a) to (h) are
// the builder's; (i) is the review's; (j) to (l) are round 4's (the shell's own parts on /editor,
// and the invite page's card); (l) covers both cards of the invite page since round 5, and (m)
// is round 5's (the share page's owner page), widened in round 6 to a private share granted
// to the viewer.
// Run from dropitx-fe/: node --test components/account-fence.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const fenceText = readFileSync(
  fileURLToPath(new URL("./account-fence.tsx", import.meta.url)),
  "utf8",
);
const layoutText = readFileSync(
  fileURLToPath(new URL("../app/(dashboard)/dashboard/layout.tsx", import.meta.url)),
  "utf8",
);
const shellText = readFileSync(
  fileURLToPath(new URL("./dashboard-shell.tsx", import.meta.url)),
  "utf8",
);
const editorText = readFileSync(
  fileURLToPath(new URL("../app/(public)/editor/page.tsx", import.meta.url)),
  "utf8",
);
const inviteText = readFileSync(
  fileURLToPath(new URL("../app/(public)/invite/[token]/page.tsx", import.meta.url)),
  "utf8",
);
const shareText = readFileSync(
  fileURLToPath(new URL("../app/(content)/s/[slug]/page.tsx", import.meta.url)),
  "utf8",
);

/** Occurrences of `needle` in `text`. */
function count(text, needle) {
  let at = 0;
  let seen = 0;
  for (;;) {
    const found = text.indexOf(needle, at);
    if (found === -1) return seen;
    seen += 1;
    at = found + needle.length;
  }
}

/** The slice of the source inside the exported AccountFence. */
function fenceComponentText() {
  const start = fenceText.indexOf("export function AccountFence");
  assert.notEqual(start, -1, "account-fence.tsx defines AccountFence");
  const end = fenceText.indexOf("export function AccountGate(", start);
  assert.notEqual(end, -1, "AccountGate follows AccountFence");
  return fenceText.slice(start, end);
}

/** The source of the NeutralFrame JSX element. */
function neutralFrameElement() {
  const start = fenceText.indexOf("<NeutralFrame");
  assert.notEqual(start, -1, "the fence renders NeutralFrame");
  const end = fenceText.indexOf("/>", start);
  assert.notEqual(end, -1, "the NeutralFrame element closes");
  return fenceText.slice(start, end);
}

test("(a) the dashboard layout wraps DashboardShell in the fence, and AccountKeyProvider closes after it", () => {
  assert.ok(
    layoutText.includes('import { AccountFence } from "@/components/account-fence";'),
    "the fence is imported",
  );
  let at = -1;
  for (const needle of [
    "<AccountKeyProvider>",
    "<AccountFence account={session.uid}>",
    "<DashboardShell",
    "</AccountFence>",
    "</AccountKeyProvider>",
  ]) {
    const found = layoutText.indexOf(needle, at + 1);
    assert.notEqual(found, -1, `the layout holds "${needle}" after the previous part`);
    at = found;
  }
});

test("(b) the fence returns children only from the open branch, and the closed branch returns NeutralFrame", () => {
  const component = fenceComponentText();
  assert.equal(count(component, "return <>{children}</>;"), 1, "the fence returns children exactly once");
  assert.equal(count(fenceText, "<NeutralFrame"), 1, "NeutralFrame is rendered exactly once");
  const openAt = component.indexOf("if (accountFenceOpen(loading, uid, account))");
  const childrenAt = component.indexOf("return <>{children}</>;");
  const frameAt = component.indexOf("return <NeutralFrame");
  assert.notEqual(openAt, -1, "the open branch asks accountFenceOpen");
  assert.notEqual(childrenAt, -1, "the open branch returns children");
  assert.notEqual(frameAt, -1, "the closed branch returns NeutralFrame");
  assert.ok(openAt < childrenAt, "children is returned from the open branch");
  assert.ok(childrenAt < frameAt, "the closed branch's NeutralFrame stands after the open branch");
});

test("(c) NeutralFrame receives only the uid and the two actions", () => {
  const element = neutralFrameElement();
  const props = [...element.matchAll(/([A-Za-z]+)=/g)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(props)].sort(),
    ["key", "onRetry", "onSignInAgain", "uid"],
    "the frame gets no prop of the page",
  );
});

test("(d) the frame is keyed on the uid", () => {
  assert.ok(
    neutralFrameElement().includes('key={uid ?? "signed-out"}'),
    "the frame's key starts its state again for each account",
  );
});

test("(e) the frame's words and buttons", () => {
  assert.ok(fenceText.includes("Switching account…"), "the switching words are there");
  assert.ok(
    fenceText.includes("This tab could not finish switching accounts."),
    "the first sentence of the words after the wait",
  );
  assert.ok(
    fenceText.includes("Nothing of either account is shown here."),
    "the second sentence of the words after the wait",
  );
  const guardAt = fenceText.indexOf("{uid && (");
  const retryAt = fenceText.indexOf("onClick={onRetry}");
  const tryAt = fenceText.indexOf("Try again");
  const againAt = fenceText.indexOf("onClick={onSignInAgain}");
  const signInAt = fenceText.indexOf("Sign in again");
  assert.notEqual(guardAt, -1, "Try again sits behind a uid guard");
  assert.notEqual(retryAt, -1, "onRetry is wired to a button");
  assert.notEqual(tryAt, -1, "Try again is there");
  assert.notEqual(againAt, -1, "onSignInAgain is wired to a button");
  assert.notEqual(signInAt, -1, "Sign in again is there");
  assert.ok(guardAt < retryAt, "onRetry stands behind the uid guard, so the uid-less case has no Try again");
  assert.ok(retryAt < tryAt, "onRetry belongs to the Try again button");
  assert.ok(tryAt < againAt, "Try again comes before Sign in again");
  assert.ok(againAt < signInAt, "onSignInAgain belongs to the Sign in again button");
  assert.equal(count(fenceText, "Try again"), 1, "Try again appears once");
});

test("(f) the timer: setTimeout in an effect with an empty dependency list, 8 s", () => {
  assert.ok(fenceText.includes("const GAVE_UP_AFTER_MS = 8000;"), "the wait is 8 s");
  const effectStart = fenceText.indexOf("useEffect(() => {");
  const effectEnd = fenceText.indexOf("}, []);", effectStart);
  assert.notEqual(effectStart, -1, "the timer effect is there");
  assert.notEqual(effectEnd, -1, "the timer effect's dependency list is empty");
  const effect = fenceText.slice(effectStart, effectEnd);
  const setTimeoutAt = effect.indexOf("setTimeout(");
  const setAt = effect.indexOf("setGaveUp(true)");
  assert.notEqual(setTimeoutAt, -1, "the effect starts the timer");
  assert.notEqual(setAt, -1, "the state is set");
  assert.ok(setTimeoutAt < setAt, "the set happens inside the timeout's callback");
  assert.equal(count(fenceText, "}, []);"), 1, "the file has one empty dependency list");
});

test("(g) retry awaits ensureSession() before router.refresh()", () => {
  const start = fenceText.indexOf("async function retry()");
  const end = fenceText.indexOf("async function signInAgain()");
  assert.notEqual(start, -1, "retry is there");
  assert.notEqual(end, -1, "signInAgain follows retry");
  const body = fenceText.slice(start, end);
  const ensureAt = body.indexOf("await ensureSession();");
  const refreshAt = body.indexOf("router.refresh();");
  assert.notEqual(ensureAt, -1, "retry mints the cookie");
  assert.notEqual(refreshAt, -1, "retry asks the server");
  assert.ok(ensureAt < refreshAt, "ensureSession comes before router.refresh()");
});

test("(h) the fence file holds no storage, no cookie read and no console", () => {
  for (const needle of ["localStorage", "sessionStorage", "document.cookie", "console."]) {
    assert.equal(count(fenceText, needle), 0, `holds no ${needle}`);
  }
});

test("(i) Sign in again leaves with a full navigation to /auth/login, and the fence never pushes a route", () => {
  const start = fenceText.indexOf("async function signInAgain()");
  const end = fenceText.indexOf("return <NeutralFrame", start);
  assert.notEqual(start, -1, "signInAgain is there");
  assert.notEqual(end, -1, "the closed branch follows signInAgain");
  const body = fenceText.slice(start, end);
  const outAt = body.indexOf("await signOut();");
  const goAt = body.indexOf('window.location.replace("/auth/login");');
  assert.notEqual(outAt, -1, "signInAgain runs the tab's own sign-out");
  assert.notEqual(goAt, -1, "signInAgain goes to the sign-in page with a full navigation");
  assert.ok(outAt < goAt, "the sign-out is awaited before the page changes");
  assert.equal(count(fenceText, "router.push("), 0, "the fence never pushes a route");
  assert.equal(count(fenceText, 'role="alert"'), 1, "the words after the wait are announced");
});

/** The source of the exported AccountGate. */
function gateComponentText() {
  const start = fenceText.indexOf("export function AccountGate(");
  assert.notEqual(start, -1, "account-fence.tsx defines AccountGate");
  const end = fenceText.indexOf("function NeutralFrame", start);
  return fenceText.slice(start, end);
}

test("(j) AccountGate returns children only from the open branch, and the fallback from the closed one", () => {
  const gate = gateComponentText();
  const askAt = gate.indexOf("if (accountFenceOpen(loading, user?.uid ?? null, account))");
  const childrenAt = gate.indexOf("return <>{children}</>;");
  const fallbackAt = gate.indexOf("return <>{fallback}</>;");
  assert.notEqual(askAt, -1, "the gate asks the fence's rule with the browser's account");
  assert.notEqual(childrenAt, -1, "the open branch returns the part");
  assert.notEqual(fallbackAt, -1, "the closed branch returns the fallback");
  assert.ok(askAt < childrenAt && childrenAt < fallbackAt, "children comes from the open branch, the fallback after it");
  assert.ok(gate.includes('fallback = null'), "without a fallback the closed branch shows nothing");
});

test("(k) with an account given, the shell's own parts stand inside the gate; the editor page gives it, the dashboard layout fences its whole shell instead", () => {
  assert.ok(
    shellText.includes("function ownPart(account: string | null | undefined, part: React.ReactNode, fallback: React.ReactNode) {"),
    "the shell has ownPart",
  );
  assert.equal(count(shellText, "if (account === undefined) return part;"), 1, "without an account a part stands as it is");
  assert.ok(
    shellText.includes("<AccountGate account={account} fallback={fallback}>"),
    "with an account a part stands inside the gate, with its fallback",
  );
  for (const part of ["<SidebarContent", '<InviteBellSlot viewport="desktop" />', "<DashboardMobileNav"]) {
    assert.match(shellText, new RegExp(`account,\\s+${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), `${part} is one of the shell's own parts`);
    assert.equal(count(shellText, part), 1, `${part} is rendered once`);
  }
  assert.ok(shellText.includes("ownPart(account, <InviteBellSlot viewport=\"desktop\" />, null)"), "the bell's fallback is nothing");
  assert.equal(count(shellText, '<Wordmark withMark href="/" className={HOME_MARK} />'), 2, "the sidebar's and the phone navigation's fallback is the wordmark, the way home");
  assert.ok(editorText.includes("account={session.uid}"), "the editor page gives the shell the session's uid");
  assert.equal(count(editorText, "<AccountFence"), 0, "the editor page itself is not fenced: the editor keeps its own in-place rules");
  assert.equal(count(layoutText, "account={"), 1, "the dashboard layout gives the fence the session's uid, and does not fence its shell twice");
});

test("(l) the invite page's two cards that are the signed-in visitor's stand inside the fence", () => {
  const sessionAt = inviteText.indexOf("const user = await getSessionUser(await cookies());");
  const accountAt = inviteText.indexOf("const account = user?.uid ?? null;", sessionAt);
  assert.notEqual(sessionAt, -1, "the invite page reads the session");
  assert.equal(count(inviteText, "await getSessionUser(await cookies())"), 1, "the session is read once");
  assert.notEqual(accountAt, -1, "the fence's account is the account of the cookie");
  for (const [needle, name] of [
    ['variant="email_mismatch"', "the e-mail-mismatch card"],
    ['variant="invite_info"', "the card with the actions"],
  ]) {
    const cardAt = inviteText.indexOf(needle);
    assert.notEqual(cardAt, -1, `${name} is there`);
    assert.ok(accountAt < cardAt, `${name} stands after the session is read`);
    const openAt = inviteText.lastIndexOf("<AccountFence account={account}>", cardAt);
    const closeAt = inviteText.indexOf("</AccountFence>", cardAt);
    assert.notEqual(openAt, -1, `${name} is fenced`);
    assert.notEqual(closeAt, -1, "the fence closes after the card");
    assert.ok(openAt < cardAt && cardAt < closeAt, `${name} stands inside the fence`);
    assert.equal(count(inviteText.slice(openAt, closeAt), "<InviteStatusCard"), 1, `one card in that fence: ${name}`);
  }
  assert.equal(count(inviteText, "<AccountFence"), 2, "only those two cards are fenced");
  assert.equal(count(inviteText, "<InviteActions teamSlug={teamSlug} />"), 1, "the actions are rendered once");
  const actionsAt = inviteText.indexOf("<InviteActions teamSlug={teamSlug} />");
  assert.ok(
    inviteText.lastIndexOf("<AccountFence account={account}>", actionsAt) < actionsAt &&
      actionsAt < inviteText.indexOf("</AccountFence>", actionsAt),
    "the buttons stand inside the fence",
  );
  const notLoggedInAt = inviteText.indexOf('variant="not_logged_in"');
  assert.notEqual(notLoggedInAt, -1, "the card for a visitor without a session is there");
  assert.equal(count(inviteText.slice(notLoggedInAt, notLoggedInAt + 400), "<AccountFence"), 0, "that card is not fenced");
});

test("(m) the share page's private page and the owner's own page stand inside the fence, and only those", () => {
  assert.ok(shareText.includes('import { AccountFence } from "@/components/account-fence";'), "the share page imports the fence");
  const pageAt = shareText.indexOf("export default async function SharePage(");
  assert.notEqual(pageAt, -1, "the page is there");
  const page = shareText.slice(pageAt);
  const flat = page.replace(/\s+/g, " ");
  const metaAt = page.indexOf("const share = await getShareMeta(slug);");
  const sessionAt = page.indexOf("const sessionUser = await getSessionUser(await cookies());");
  const helperAt = page.indexOf("const forTheSession = (page: React.ReactNode) =>");
  assert.notEqual(metaAt, -1, "the page reads the share's metadata");
  assert.notEqual(sessionAt, -1, "the page reads the session");
  assert.notEqual(helperAt, -1, "the page has forTheSession");
  assert.ok(metaAt < sessionAt && sessionAt < helperAt, "the session is read, then the helper is defined, after the metadata");
  assert.equal(count(shareText, "await getSessionUser(await cookies())"), 1, "the session is read once");
  assert.equal(count(page, "const page = ("), 3, "each of the page's three branches builds its page first");
  assert.equal(count(page, "return forTheSession(page);"), 3, "and hands it to forTheSession");
  assert.equal(count(page, "return ("), 0, "no branch returns its page outside the helper");
  assert.equal(count(page, "<AccountFence"), 1, "the fence is rendered by the helper only");
  assert.equal(count(page, "forTheOwner"), 0, "the helper no longer speaks of the owner alone");
  assert.ok(
    flat.includes(
      "const forTheSession = (page: React.ReactNode) => (share.is_owner || share.is_private) && sessionUser ? ( <AccountFence account={sessionUser.uid}>{page}</AccountFence> ) : ( page );",
    ),
    "fenced for a private share (the owner's own, or one granted to the viewer) and for the owner's own page, rendered for a session, on that session's account; any other page stands as it is",
  );
  const helper = flat.slice(helperAt, flat.indexOf("if (share.enc_version === 1)"));
  assert.equal(helper.includes("has_password"), false, "a password-protected share of someone else is not fenced by the helper");
  for (const branchEnd of [");\n    return forTheSession(page);\n  }", ");\n  return forTheSession(page);\n}"]) {
    assert.ok(page.includes(branchEnd), `a branch ends with return forTheSession(page): ${JSON.stringify(branchEnd)}`);
  }
});
