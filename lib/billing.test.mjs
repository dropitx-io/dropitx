// Run from dropitx-fe/: node --test lib/billing.test.mjs
// Two parts. The first covers the pure helpers of lib/billing.ts. The second
// reads the source files as text and holds the wiring of the billing pages
// (node --test has no DOM here), the way components/account-key/*-wired.test.mjs do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BILLING_NOT_OPEN,
  billingState,
  checkoutErrorWords,
  checkoutOptions,
  dateWords,
  isBillingPeriod,
  isLiveStatus,
  isPaypalPageUrl,
  isProAccount,
  manageLink,
  periodLabel,
  periodWords,
  planFor,
  proPrices,
  priceWords,
  readAccountBilling,
  readBillingPlans,
  readCreatedSubscription,
  statusWords,
  subscriptionWords,
} from "./billing.ts";

// ---------------------------------------------------------------------------
// The pure helpers
// ---------------------------------------------------------------------------

/** The answer of `GET /api/billing/plans` as the API contract writes it. */
const PLANS = {
  available: true,
  currency: "USD",
  plans: [
    { period: "monthly", price: "9.00", interval_unit: "MONTH", interval_count: 1 },
    { period: "yearly", price: "79.00", interval_unit: "YEAR", interval_count: 1 },
  ],
};

const SANDBOX = "https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-123";
const LIVE = "https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-123";
const MANAGE = "https://www.sandbox.paypal.com/myaccount/autopay/connect/";
const SINCE = "2026-12-19T07:24:13.123456+00:00";

/** A billing object built as the API answers one, with fields replaced. */
const billing = (fields = {}) =>
  readAccountBilling({ available: true, status: "none", period: null, since: null, manage_url: null, ...fields });

test("price words: whole cents drop, other cents stay, and no price goes through a float", () => {
  assert.equal(priceWords("9.00"), "$9");
  assert.equal(priceWords("79.00"), "$79");
  assert.equal(priceWords("9.50"), "$9.50");
  assert.equal(priceWords("9.05"), "$9.05");
  assert.equal(priceWords("9.5"), "$9.50");
  assert.equal(priceWords("120.10"), "$120.10");
  assert.equal(priceWords("0"), "$0");
  assert.equal(priceWords("007.00"), "$7");
  assert.equal(priceWords("9.00", "EUR"), "EUR 9");
  assert.equal(priceWords("9.50", "EUR"), "EUR 9.50");
});

test("a price that is not a decimal string of up to two decimals gives null", () => {
  const bad = ["", "9.000", "abc", "-1.00", "1e3", " 9.00", "9.00 ", "$9.00", "9,00", "0x10", "12345678.00", "9.00\n", "9..00", ".50"];
  for (const price of bad) assert.equal(priceWords(price), null, JSON.stringify(price));
});

test("period words, period labels and the plan of one period", () => {
  assert.equal(periodWords("monthly"), "a month");
  assert.equal(periodWords("yearly"), "a year");
  assert.equal(periodLabel("monthly"), "Monthly");
  assert.equal(periodLabel("yearly"), "Yearly");
  assert.equal(planFor(PLANS.plans, "yearly"), PLANS.plans[1]);
  assert.equal(planFor([PLANS.plans[0]], "yearly"), null);
  assert.equal(isBillingPeriod("monthly"), true);
  assert.equal(isBillingPeriod("weekly"), false);
  assert.equal(isBillingPeriod(null), false);
});

test("a live status is one PayPal has, or is waiting for the buyer's approval", () => {
  for (const status of ["approval_pending", "approved", "active"]) {
    assert.equal(isLiveStatus(status), true, status);
  }
  const notLive = ["suspended", "cancelled", "expired", "none", "paused", "ACTIVE", "active ", "", "constructor", "toString"];
  for (const status of notLive) assert.equal(isLiveStatus(status), false, JSON.stringify(status));
});

test("an account with no live subscription and a closed checkout is unavailable", () => {
  assert.equal(billingState(null), "unavailable");
  assert.equal(billingState(billing({ available: false })), "unavailable");
  assert.equal(billingState(billing({ available: false, status: "cancelled" })), "unavailable");
});

test("a subscription PayPal approved, or that is active, is subscribed with the checkout open or closed", () => {
  for (const status of ["approved", "active"]) {
    assert.equal(billingState(billing({ status })), "subscribed", status);
    assert.equal(billingState(billing({ status, available: false })), "subscribed", status);
  }
});

test("a subscription still waiting for approval can be started again while the checkout is open", () => {
  // Nothing is paid for yet, and the API closes the waiting one when a new checkout starts.
  assert.equal(billingState(billing({ status: "approval_pending" })), "pending");
  // With the checkout closed there is nothing to start: the status block alone.
  assert.equal(billingState(billing({ status: "approval_pending", available: false })), "subscribed");
  // The buttons never show for a subscription that is paid for, open checkout or not.
  for (const status of ["approved", "active"]) {
    assert.notEqual(billingState(billing({ status })), "pending", status);
    assert.notEqual(billingState(billing({ status })), "open", status);
  }
});

test("without a subscription the checkout is open; after one ended it is open again, under a note", () => {
  assert.equal(billingState(billing({ status: "none" })), "open");
  for (const status of ["suspended", "cancelled", "expired", "paused"]) {
    assert.equal(billingState(billing({ status })), "ended", status);
  }
});

test("a Pro account never gets the checkout buttons, also without a subscription at PayPal", () => {
  // Pro can be given by hand: the plan says Pro and PayPal has nothing. A checkout would make it pay twice.
  for (const status of ["none", "cancelled", "expired", "suspended", "paused"]) {
    assert.equal(billingState(billing({ status }), true), "subscribed", status);
  }
  assert.equal(billingState(billing({ status: "none", available: false }), true), "subscribed");
  assert.equal(billingState(null, true), "subscribed");
  // With a subscription PayPal has, the plan changes nothing.
  assert.equal(billingState(billing({ status: "active" }), true), "subscribed");
  assert.equal(billingState(billing({ status: "approval_pending" }), true), "pending");
  assert.equal(billingState(billing({ status: "approval_pending", available: false }), true), "subscribed");
  // An account that is not Pro keeps its own states.
  assert.equal(billingState(billing({ status: "none" }), false), "open");
  assert.equal(billingState(billing({ status: "cancelled" }), false), "ended");
  assert.equal(billingState(null, false), "unavailable");
});

test("the status block of an account without a live subscription has no manage link, whatever link PayPal gave", () => {
  assert.equal(manageLink(billing({ status: "none", manage_url: MANAGE })), null);
  assert.equal(manageLink(billing({ status: "cancelled", manage_url: MANAGE })), null);
  assert.equal(manageLink(readAccountBilling({})), null);
});

test("an approve link is PayPal's own https page, on the sandbox host or the live host", () => {
  assert.equal(isPaypalPageUrl(SANDBOX), true);
  assert.equal(isPaypalPageUrl(LIVE), true);
  assert.equal(isPaypalPageUrl("https://www.paypal.com:443/webapps/billing/subscriptions"), true);
  assert.equal(isPaypalPageUrl("HTTPS://WWW.SANDBOX.PAYPAL.COM/x"), true);
});

test("anything else is not an approve link", () => {
  const refused = [
    undefined,
    null,
    42,
    "",
    "   ",
    "http://www.sandbox.paypal.com/webapps/billing/subscriptions",
    "http://www.paypal.com/x",
    "ftp://www.paypal.com/x",
    "//www.paypal.com/x",
    "/webapps/billing/subscriptions",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://sandbox.paypal.com/x",
    "https://wwwpaypal.com/x",
    "https://www.sandbox.paypal.com.evil.example/x",
    "https://www.paypal.com.evil.example/x",
    "https://www.paypal.com%2Eevil.example/x",
    "https://www.paypal.com./x",
    "https://evil.example/www/paypal.com/x",
    "https://evil.example/?next=https://www.paypal.com/x",
    "https://www.paypal.com@evil.example/x",
    "https://user:pass@www.paypal.com/x",
    "https://www.paypal.com:8443/x",
    "https://www[.]paypal.com/x",
    "https://www.paypal.community/x",
  ];
  for (const url of refused) assert.equal(isPaypalPageUrl(url), false, String(url));
});

test("the manage link shows with a live subscription only, and only on PayPal's own host", () => {
  assert.equal(manageLink(billing({ status: "active", manage_url: MANAGE })), MANAGE);
  assert.equal(manageLink(billing({ status: "approval_pending", manage_url: MANAGE })), MANAGE);
  assert.equal(manageLink(billing({ status: "cancelled", manage_url: MANAGE })), null);
  assert.equal(manageLink(billing({ status: "active", manage_url: "https://evil.example/cancel" })), null);
  assert.equal(manageLink(billing({ status: "active", manage_url: "http://www.paypal.com/x" })), null);
  assert.equal(manageLink(billing({ status: "active" })), null);
  assert.equal(manageLink(null), null);
});

test("each error code of the checkout has plain words", () => {
  const words = (status, code) => checkoutErrorWords(status, { detail: { code, message: "the API's words" } });
  assert.equal(words(400, "unknown_period"), "That plan is not known. Choose monthly or yearly.");
  assert.equal(words(409, "already_subscribed"), "This account already has a Pro subscription.");
  assert.equal(words(502, "paypal_unavailable"), "PayPal could not be reached. Try again later.");
  assert.equal(words(503, "billing_not_configured"), BILLING_NOT_OPEN);
  assert.equal(BILLING_NOT_OPEN, "Pro checkout is not open yet");
});

test("a rate limit (a plain-string detail), a lost session and an unknown error have their own words", () => {
  assert.equal(
    checkoutErrorWords(429, { detail: "Rate limit exceeded" }),
    "Too many checkout attempts. Wait a minute, then try again.",
  );
  assert.equal(checkoutErrorWords(401, null), "Your session has ended. Sign in again, then try once more.");
  assert.equal(checkoutErrorWords(403, { detail: "Forbidden" }), "Your session has ended. Sign in again, then try once more.");
  const general = "The checkout could not start. Try again later.";
  assert.equal(checkoutErrorWords(500, null), general);
  assert.equal(checkoutErrorWords(500, { detail: { code: "constructor" } }), general);
  assert.equal(checkoutErrorWords(500, { detail: ["bad"] }), general);
  assert.equal(checkoutErrorWords(500, { detail: { code: 7 } }), general);
  assert.equal(checkoutErrorWords(0, undefined), general);
});

test("each subscription status has plain words, and an unknown one is not silent", () => {
  for (const status of ["approval_pending", "approved", "active", "suspended", "cancelled", "expired", "none"]) {
    assert.ok(statusWords(status).length > 10, status);
  }
  assert.equal(statusWords("active"), "Your Pro subscription is active.");
  assert.equal(
    statusWords("constructor"),
    "PayPal reports this subscription with a status this site does not know yet.",
  );
});

test("a since date prints as its UTC calendar day, and a bad one prints nothing", () => {
  assert.equal(dateWords(SINCE), "19 Dec 2026");
  assert.equal(dateWords("2026-12-31T23:59:59Z"), "31 Dec 2026");
  // 00:30 at UTC+7 is 17:30 UTC on the day before.
  assert.equal(dateWords("2027-01-01T00:30:00+07:00"), "31 Dec 2026");
  assert.equal(dateWords("2026-12-19"), "19 Dec 2026");
  assert.equal(dateWords(null), null);
  assert.equal(dateWords(""), null);
  assert.equal(dateWords("not a date"), null);
});

test("the latest subscription in a few words, with its status when it is not live", () => {
  assert.equal(subscriptionWords(null), null);
  assert.equal(subscriptionWords(billing({ status: "none" })), null);
  assert.equal(subscriptionWords(billing({ status: "active" })), null);
  assert.equal(
    subscriptionWords(billing({ status: "active", period: "monthly", since: SINCE })),
    "Monthly, since 19 Dec 2026",
  );
  assert.equal(
    subscriptionWords(billing({ status: "cancelled", period: "yearly", since: "2026-12-19T07:24:13Z" })),
    "Yearly, since 19 Dec 2026, cancelled",
  );
  assert.equal(subscriptionWords(billing({ status: "active", period: "monthly", since: "bad" })), "Monthly");
});

test("the plans answer reads as the contract says, and nothing else does", () => {
  assert.deepEqual(readBillingPlans(PLANS), PLANS);
  assert.equal(readBillingPlans({ ...PLANS, available: false }).available, false);
  assert.equal(readBillingPlans(null), null);
  assert.equal(readBillingPlans("plans"), null);
  assert.equal(readBillingPlans({ ...PLANS, available: "yes" }), null);
  assert.equal(readBillingPlans({ ...PLANS, currency: 8 }), null);
  assert.equal(readBillingPlans({ ...PLANS, plans: "monthly" }), null);
  assert.equal(readBillingPlans({ ...PLANS, plans: [] }), null);
  assert.equal(readBillingPlans({ available: true, currency: "USD" }), null);
});

test("a plan with a field of the wrong type, or a period the web does not know, is dropped", () => {
  const yearly = PLANS.plans[1];
  const wrongType = readBillingPlans({ ...PLANS, plans: [PLANS.plans[0], { ...yearly, price: 79 }] });
  assert.deepEqual(wrongType.plans.map((plan) => plan.period), ["monthly"]);
  const noCount = readBillingPlans({ ...PLANS, plans: [{ ...yearly, interval_count: "1" }] });
  assert.equal(noCount, null);
  const weekly = readBillingPlans({ ...PLANS, plans: [PLANS.plans[0], { ...yearly, period: "weekly" }] });
  assert.deepEqual(weekly.plans.map((plan) => plan.period), ["monthly"]);
});

test("prices and checkout options come from the plans answer only", () => {
  assert.deepEqual(proPrices(PLANS), [
    { period: "monthly", price: "$9", per: "a month" },
    { period: "yearly", price: "$79", per: "a year" },
  ]);
  assert.deepEqual(checkoutOptions(PLANS), [
    { period: "monthly", words: "$9 a month" },
    { period: "yearly", words: "$79 a year" },
  ]);
  assert.deepEqual(proPrices(null), []);
  assert.deepEqual(checkoutOptions(null), []);
  const yearlyOnly = readBillingPlans({ ...PLANS, plans: [PLANS.plans[1]] });
  assert.deepEqual(checkoutOptions(yearlyOnly), [{ period: "yearly", words: "$79 a year" }]);
  const unreadable = readBillingPlans({ ...PLANS, plans: [{ ...PLANS.plans[0], price: "nine" }, PLANS.plans[1]] });
  assert.deepEqual(checkoutOptions(unreadable), [{ period: "yearly", words: "$79 a year" }]);
  const euros = readBillingPlans({ ...PLANS, currency: "EUR" });
  assert.deepEqual(checkoutOptions(euros), [
    { period: "monthly", words: "EUR 9 a month" },
    { period: "yearly", words: "EUR 79 a year" },
  ]);
});

test("no price and no checkout option when the checkout is not available, with plans or without", () => {
  // The API lists its plans also before PayPal is configured, with `available` false: the flag closes both, the plans do not open them.
  for (const closed of [null, { ...PLANS, available: false }, { ...PLANS, available: false, plans: [] }]) {
    assert.deepEqual(proPrices(closed), [], JSON.stringify(closed));
    assert.deepEqual(checkoutOptions(closed), [], JSON.stringify(closed));
  }
  // Through the reader, as the pages get the answer.
  const read = readBillingPlans({ ...PLANS, available: false });
  assert.equal(read.available, false);
  assert.deepEqual(proPrices(read), []);
  assert.deepEqual(checkoutOptions(read), []);
});

test("the 201 of the checkout reads with or without its approve link", () => {
  const created = { subscription_id: "I-ABC", period: "monthly", status: "APPROVAL_PENDING", approve_url: SANDBOX };
  assert.deepEqual(readCreatedSubscription(created), created);
  const bare = { subscription_id: "I-ABC", period: "yearly", status: "APPROVAL_PENDING" };
  assert.equal("approve_url" in readCreatedSubscription(bare), false);
  // The link is kept as it came, good or not: following it is a separate check.
  assert.equal(readCreatedSubscription({ ...bare, approve_url: "https://evil.example/" }).approve_url, "https://evil.example/");
  assert.equal(readCreatedSubscription({ ...bare, approve_url: 7 }).approve_url, undefined);
});

test("an answer that is not the contract's 201 reads as null", () => {
  const bare = { subscription_id: "I-ABC", period: "yearly", status: "APPROVAL_PENDING" };
  const bad = [null, undefined, "ok", [bare], {}, { ...bare, period: "weekly" }, { ...bare, status: "ACTIVE" }, { ...bare, subscription_id: "" }, { ...bare, subscription_id: 7 }];
  for (const answer of bad) assert.equal(readCreatedSubscription(answer), null, JSON.stringify(answer));
});

test("the billing object reads with its empty values, and a wrong type is never live", () => {
  const full = { available: true, status: "active", period: "monthly", since: SINCE, manage_url: SANDBOX };
  assert.deepEqual(readAccountBilling(full), full);
  const empty = { available: false, status: "none", period: null, since: null, manage_url: null };
  assert.equal(readAccountBilling(null), null);
  assert.equal(readAccountBilling("active"), null);
  assert.deepEqual(readAccountBilling({}), empty);
  assert.deepEqual(readAccountBilling({ available: "true", status: 3, period: "weekly", since: 5, manage_url: 9 }), empty);
  // A live status hides the buttons even when `available` is missing.
  assert.equal(billingState(readAccountBilling({ status: "active" })), "subscribed");
  // PayPal's own spelling of the status reads the same as the API's lower case.
  assert.equal(billingState(readAccountBilling({ status: "APPROVAL_PENDING", available: true })), "pending");
});

test("an account answer says whether its plan is Pro", () => {
  assert.equal(isProAccount({ plan: "pro" }), true);
  assert.equal(isProAccount({ plan: "free" }), false);
  assert.equal(isProAccount({ plan: "Pro" }), false);
  assert.equal(isProAccount(null), false);
  assert.equal(isProAccount("pro"), false);
});

// ---------------------------------------------------------------------------
// The wiring, read as text
// ---------------------------------------------------------------------------

const repo = fileURLToPath(new URL("../", import.meta.url));
const at = (...parts) => join(repo, ...parts);
const SELF = fileURLToPath(import.meta.url);
const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".css"]);

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (SOURCE_EXT.has(extname(name)) && path !== SELF) out.push(path);
  }
  return out;
}

/** Every file that runs in the app: the source trees, and the source files at the root (middleware.ts). */
function appSourceFiles() {
  const root = readdirSync(repo)
    .map((name) => join(repo, name))
    .filter((path) => statSync(path).isFile() && SOURCE_EXT.has(extname(path)) && path !== SELF);
  return ["app", "components", "lib", "hooks"].flatMap((dir) => sourceFiles(at(dir))).concat(root);
}

/** The source of one top-level function of a file: from its first line to its closing brace at column 0. */
function functionSource(text, name) {
  const start = text.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\(`, "m"));
  assert.ok(start >= 0, `${name} is missing`);
  const end = text.indexOf("\n}\n", start);
  assert.ok(end > start, `${name} has no end`);
  return text.slice(start, end + "\n}\n".length);
}

const PAGES = [
  ["app", "(dashboard)", "dashboard", "billing", "page.tsx"],
  ["app", "(dashboard)", "dashboard", "billing", "welcome", "page.tsx"],
  ["app", "(dashboard)", "dashboard", "billing", "cancelled", "page.tsx"],
];
const GATE = "if (!showBilling()) notFound();";

test("the three billing pages exist, and each answers not found before it reads a session", () => {
  for (const parts of PAGES) {
    assert.ok(existsSync(at(...parts)), `${parts.join("/")} is missing`);
    const text = readFileSync(at(...parts), "utf8");
    const gate = text.indexOf(GATE);
    assert.ok(gate >= 0, `${parts.join("/")}: the switch gate is missing`);
    assert.ok(text.indexOf("getSessionUser(") > gate, `${parts.join("/")}: the gate stands before the session read`);
    assert.match(text, /from "@\/lib\/feature-flags";/);
  }
});

test("the welcome page shows its heading, then the poller or the Pro state", () => {
  const page = readFileSync(at(...PAGES[1]), "utf8");
  assert.match(page, /title="Confirming your subscription"/);
  assert.match(page, /account\?\.plan === "pro" \? <ProConfirmed \/> : <WelcomePoll \/>/);
  const poller = readFileSync(at("components", "billing", "welcome-poll.tsx"), "utf8");
  assert.match(poller, /^const READ_EVERY_MS = 2000;$/m);
  assert.match(poller, /^const MAX_READS = 15;$/m);
  assert.match(poller, /authFetch\("\/api\/account"\)/);
  assert.match(poller, /if \(reads >= MAX_READS\) \{/);
  assert.match(poller, /PayPal has not confirmed yet\. Refresh this page in a minute\./);
  const confirmed = readFileSync(at("components", "billing", "pro-confirmed.tsx"), "utf8");
  assert.match(confirmed, /You are on Pro/);
});

test("the cancelled page says the checkout is cancelled and links back", () => {
  const page = readFileSync(at(...PAGES[2]), "utf8");
  assert.match(page, /title="Checkout cancelled"/);
  assert.match(page, /"You are still on Free\."/);
  assert.match(page, /<Link href=\{BILLING_HREF\} className=\{buttonVariants\(/);
});

test("the upgrade component calls POST /api/billing/subscriptions through authFetch", () => {
  const upgrade = readFileSync(at("components", "billing", "upgrade-buttons.tsx"), "utf8");
  assert.match(upgrade, /^"use client";$/m);
  assert.match(upgrade, /import \{ authFetch \} from "@\/lib\/api-client";/);
  assert.match(
    upgrade,
    /authFetch\("\/api\/billing\/subscriptions", \{\s*method: "POST",\s*body: JSON\.stringify\(\{ period \}\),\s*\}\)/,
  );
  // The redirect lives in this component only.
  assert.equal(upgrade.split("window.location.assign(").length - 1, 1);
  const redirecting = appSourceFiles().filter((file) => readFileSync(file, "utf8").includes("window.location.assign("));
  assert.deepEqual(redirecting, [at("components", "billing", "upgrade-buttons.tsx")]);
});

test("the host check comes before the redirect; a refused link shows the PayPal words and stays", () => {
  const upgrade = readFileSync(at("components", "billing", "upgrade-buttons.tsx"), "utf8");
  const check = upgrade.indexOf(
    "const approveUrl = created && isPaypalPageUrl(created.approve_url) ? created.approve_url : null;",
  );
  const refusal = upgrade.indexOf("if (!approveUrl) {");
  const words = upgrade.indexOf("setMessage(CHECKOUT_REDIRECT_FAILED);");
  const redirect = upgrade.indexOf("window.location.assign(approveUrl);");
  assert.ok(check >= 0, "the link is checked");
  assert.ok(refusal > check, "the refusal follows the check");
  assert.ok(words > refusal, "the words are shown when the link is refused");
  assert.ok(redirect > words, "the redirect comes last");
  const start = upgrade.indexOf("async function choose(");
  const handler = upgrade.slice(start, upgrade.indexOf("\n  }", start));
  assert.match(handler, /if \(!res\.ok\) \{/);
  // The browser is sent to the checked address only, as a navigation, never as markup.
  assert.doesNotMatch(handler, /location\.(href|replace)\s*=|window\.open\(|innerHTML|dangerouslySetInnerHTML/);
});

test("the two PayPal hosts are named once, inside the host check", () => {
  const naming = appSourceFiles().filter((file) =>
    /["'`]www\.(sandbox\.)?paypal\.com["'`]/.test(readFileSync(file, "utf8")),
  );
  assert.deepEqual(naming, [at("lib", "billing.ts")]);
  const billingSource = readFileSync(at("lib", "billing.ts"), "utf8");
  assert.match(billingSource, /new Set\(\["www\.sandbox\.paypal\.com", "www\.paypal\.com"\]\)/);
  // lib/billing.ts stays pure, so the client components and node --test can load it.
  assert.doesNotMatch(billingSource, /^import /m);
});

test("no file of the app loads a script from PayPal", () => {
  const files = appSourceFiles();
  assert.ok(files.some((file) => file.endsWith(join("app", "layout.tsx"))));
  assert.ok(files.length > 100, `only ${files.length} files scanned`);
  const loadsPaypal = /<script\b[^>]*\bsrc\s*=\s*["'`][^"'`]*paypal|paypalobjects\.com|paypal\.com\/sdk\/js|["']https?:\/\/[^"']*paypal\.com\/sdk/i;
  const offenders = files.filter((file) => loadsPaypal.test(readFileSync(file, "utf8"))).map((file) => file.slice(repo.length));
  assert.deepEqual(offenders, []);
  const dependencies = JSON.parse(readFileSync(at("package.json"), "utf8")).dependencies;
  assert.deepEqual(Object.keys(dependencies).filter((name) => /paypal/i.test(name)), []);
});

test("the profile page renders the billing block, and only while the switch is on", () => {
  const profile = readFileSync(at("app", "(dashboard)", "dashboard", "profile", "page.tsx"), "utf8");
  assert.match(profile, /import \{ BillingBlock \} from "@\/components\/billing\/billing-block";/);
  assert.match(profile, /const billingOn = showBilling\(\);/);
  assert.match(profile, /const usage = billingOn \? await getAccountUsage\(\) : null;/);
  assert.match(profile, /\{billingOn && \(/);
  assert.match(profile, /title="Plan and billing"/);
  assert.match(profile, /<BillingBlock account=\{usage\} \/>/);
  const block = readFileSync(at("components", "billing", "billing-block.tsx"), "utf8");
  assert.match(block, /href=\{BILLING_HREF\}/);
  assert.match(block, /Manage or cancel on PayPal/);
  assert.match(block, /\{manageUrl && \(/);
});

test("the side menu and the session gate have no billing entry", () => {
  assert.doesNotMatch(readFileSync(at("components", "dashboard-sidebar-nav.tsx"), "utf8"), /billing/i);
  assert.doesNotMatch(readFileSync(at("middleware.ts"), "utf8"), /billing/i);
});

test("the billing page shows the current plan, and its checkout comes from the API's prices", () => {
  const page = readFileSync(at(...PAGES[0]), "utf8");
  assert.match(page, /getAccountUsage\(\), getBillingPlans\(\)/);
  assert.match(page, /billingState\(billing, isProAccount\(account\)\)/);
  assert.match(page, /checkoutOptions\(plans\)/);
  assert.match(page, /\{BILLING_NOT_OPEN\}/);
  assert.match(page, /<UpgradeButtons options=\{options\} \/>/);
  assert.match(page, /options\.length === 0 \?/);
  // Only the status block comes out of the `subscribed` branch: the buttons are in the other one.
  const subscribed = page.slice(page.indexOf('state === "subscribed" && billing ? ('), page.indexOf('state === "unavailable" ? ('));
  assert.match(subscribed, /<SubscriptionStatus billing=\{billing\} \/>/);
  assert.doesNotMatch(subscribed, /UpgradeButtons/);
  // A subscription still waiting for approval shows its status block above the buttons, to start again.
  assert.match(page, /<LastSubscription state=\{state\} billing=\{billing\} \/>/);
});

test("the billing page closes the checkout for a Pro account, with or without a subscription", () => {
  const page = readFileSync(at(...PAGES[0]), "utf8");
  // The plan goes into the state: a Pro account without a live subscription reads `subscribed` (lib/billing.ts).
  assert.match(page, /const state = billingState\(billing, isProAccount\(account\)\);/);
  // An answer without a billing object reads as no subscription on record: such a Pro account still gets its status block.
  assert.match(page, /const billing = account \? readAccountBilling\(account\.billing \?\? \{\}\) : null;/);
  // `subscribed` leads to the status block alone, and it stands before the branch that holds the buttons.
  const status = page.indexOf('state === "subscribed" && billing ? (');
  const buttons = page.indexOf("<UpgradeButtons options={options} />");
  assert.ok(status >= 0, "the subscribed branch is missing");
  assert.ok(buttons > status, "the buttons come after the subscribed branch");
  const subscribed = page.slice(status, page.indexOf('state === "unavailable" ? ('));
  assert.match(subscribed, /<SubscriptionStatus billing=\{billing\} \/>/);
  assert.doesNotMatch(subscribed, /UpgradeButtons/);
});

test("the Docker image takes the two switches as build arguments, off unless a build passes them", () => {
  const dockerfile = readFileSync(at("Dockerfile"), "utf8");
  const build = dockerfile.indexOf("RUN npm run build");
  assert.ok(build >= 0, "the build line is missing");
  for (const name of ["NEXT_PUBLIC_SHOW_BILLING", "NEXT_PUBLIC_SHOW_PRICING"]) {
    // Declared like the other arguments, with no value: empty, so off, unless a build passes it.
    const arg = dockerfile.indexOf(`ARG ${name}\n`);
    const env = dockerfile.indexOf(`${name}=$${name}`, dockerfile.indexOf("ENV NEXT_PUBLIC_API_URL="));
    assert.ok(arg >= 0, `${name} is not a build argument`);
    assert.ok(env >= 0, `${name} is not in the environment of the build`);
    assert.ok(arg < build && env < build, `${name} is set after the build`);
    assert.equal(dockerfile.includes(`ARG ${name}=`), false, `${name} has a default value`);
  }
});

test("with the billing switch off, the landing pricing section is the static one and asks nothing from the API", () => {
  const landing = readFileSync(at("components", "landing", "landing-pricing.tsx"), "utf8");
  // The switch is read first, by a component that awaits nothing: with it off, nothing of billing can run.
  const pick = landing.match(/^export function LandingPricing\(\) \{\n  return showBilling\(\) \? <(\w+) \/> : <(\w+) \/>;\n\}$/m);
  assert.ok(pick, "LandingPricing is not the switch alone");
  const [, withBilling, withoutBilling] = pick;
  assert.match(landing, new RegExp(`^async function ${withBilling}\\(`, "m"));
  const ofBilling = /getBillingPlans|proPrices|ProPrice|BILLING_HREF/;
  // main's Pro card, word for word: its price is written here and its link goes to sign-up.
  assert.match(landing, /\{ name: "Pro", price: "\$9", per: "a month", .*"Start Pro", featured: true \}/);
  const section = functionSource(landing, withoutBilling);
  assert.match(section, /<span className="stat">\{plan\.price\}<\/span><span>\{plan\.per\}<\/span>/);
  assert.match(section, /href=\{SIGN_UP_HREF\}/);
  assert.equal(ofBilling.test(section), false, "the static section has nothing of billing in it");
  // The plans are asked for in one place only, inside the section that the switch alone selects.
  assert.equal(landing.split("getBillingPlans()").length - 1, 1);
  assert.match(functionSource(landing, withBilling), /getBillingPlans\(\)/);
});

test("with the billing switch on, the landing pricing takes the Pro price from the API and holds none of its own", () => {
  const landing = readFileSync(at("components", "landing", "landing-pricing.tsx"), "utf8");
  const section = functionSource(landing, "BillingPricing");
  assert.match(section, /const prices = proPrices\(await getBillingPlans\(\)\);/);
  // A failed call, or an answer that says the checkout is closed, leaves the Pro card without its price.
  assert.match(section, /prices\.length > 0 && <ProPrice options=\{prices\} \/>/);
  assert.match(section, /href=\{plan\.name === "Pro" \? BILLING_HREF : SIGN_UP_HREF\}/);
  // Pro's price is written in the API only, in the cards of the billing section and in the section itself.
  const cards = landing.slice(landing.indexOf("const BILLING_PLANS = ["));
  const ofBilling = cards.slice(0, cards.indexOf(functionSource(landing, "BillingPricing")) + section.length);
  assert.doesNotMatch(ofBilling, /\$9(?!\d)|\$79(?!\d)|"9\.00"|"79\.00"/);
  assert.doesNotMatch(landing, /\$79(?!\d)|"9\.00"|"79\.00"/);
  assert.doesNotMatch(landing, /<script/i);
  const api = readFileSync(at("lib", "billing-api.ts"), "utf8");
  assert.match(api, /^import "server-only";$/m);
  assert.match(api, /serverApiFetch<unknown>\("\/api\/billing\/plans", \{\s*auth: "none",/);
});
