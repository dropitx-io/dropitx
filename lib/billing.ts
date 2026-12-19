/**
 * Pro billing: the types of the three API answers and pure helpers on them.
 *
 * The prices are written in the API only (`app/billing/config.py`) and reach
 * the web through `GET /api/billing/plans`; nothing here holds a price. No
 * PayPal script runs on our pages: the browser only follows the approve link
 * the API answers, and only after `isPaypalPageUrl` says it is PayPal's own
 * https page.
 *
 * This module is pure (no server-only import, no path alias): the client
 * components under components/billing import it too, and `node --test` loads
 * it as it is.
 */

export type BillingPeriod = "monthly" | "yearly";

/** The two periods, in the order the API lists its plans. */
export const BILLING_PERIODS: readonly BillingPeriod[] = ["monthly", "yearly"];

/** The billing page, and where PayPal sends the browser back after the approval and after a cancel. */
export const BILLING_HREF = "/dashboard/billing";
export const BILLING_WELCOME_HREF = "/dashboard/billing/welcome";
export const BILLING_CANCELLED_HREF = "/dashboard/billing/cancelled";

/** One line of `GET /api/billing/plans`. `price` is a decimal string exactly as PayPal takes it. */
export interface BillingPlan {
  period: BillingPeriod;
  price: string;
  interval_unit: string;
  interval_count: number;
}

/** `GET /api/billing/plans`, public and cacheable. `available` is false until PayPal is configured. */
export interface BillingPlans {
  available: boolean;
  currency: string;
  plans: BillingPlan[];
}

/**
 * The 201 of `POST /api/billing/subscriptions`. `approve_url` is absent when
 * PayPal's approve link is not on the host of the configured environment.
 */
export interface CreatedSubscription {
  subscription_id: string;
  period: BillingPeriod;
  status: "APPROVAL_PENDING";
  approve_url?: string;
}

/**
 * The `billing` object of `GET /api/account`: the account's latest subscription.
 * `status` is PayPal's status in lower case (`approval_pending`, `approved`,
 * `active`, `suspended`, `cancelled`, `expired`), `none` without a
 * subscription, or a status PayPal adds later. `manage_url` is PayPal's page
 * where the buyer cancels, set with a live subscription only.
 */
export interface AccountBilling {
  available: boolean;
  status: string;
  period: BillingPeriod | null;
  /** The subscription row's `created_at`, an ISO time. */
  since: string | null;
  manage_url: string | null;
}

/** The statuses the API treats as a live subscription (its LIVE_STATUSES). */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["approval_pending", "approved", "active"]);

export function isBillingPeriod(value: unknown): value is BillingPeriod {
  return value === "monthly" || value === "yearly";
}

/** Whether a subscription is live: PayPal has it, or is waiting for the buyer's approval. */
export function isLiveStatus(status: string): boolean {
  return LIVE_STATUSES.has(status);
}

/**
 * PayPal's page where the buyer cancels, for a link, or null: without a live
 * subscription, or unless the link is PayPal's own https page
 * (`isPaypalPageUrl`), nothing is rendered as a link.
 */
export function manageLink(billing: AccountBilling | null): string | null {
  if (!billing || !isLiveStatus(billing.status)) return null;
  return paypalPageOrNull(billing.manage_url);
}

/**
 * What the billing page shows for an account, by its billing object and by
 * whether its plan is Pro.
 *
 * - `subscribed`: PayPal approved the subscription or it is active, so the
 *   account pays (the API answers `already_subscribed` to a new checkout). The
 *   status block stands in place of the checkout buttons. A subscription still
 *   waiting for approval reads the same when the checkout is closed. An
 *   account whose plan is Pro reads the same while it has no live
 *   subscription, with the checkout open or closed: it has Pro already (Pro
 *   can be given by hand, with nothing at PayPal), and a checkout would make
 *   it pay twice.
 * - `pending`: a subscription is waiting for the buyer's approval and the
 *   checkout works. Nothing is paid for yet, and the API closes the waiting
 *   subscription when a new one starts, so the buttons are shown again, under
 *   the status block.
 * - `open`: no subscription and the checkout works. The two buttons.
 * - `ended`: the latest subscription is suspended, cancelled or expired, and
 *   the checkout works. The two buttons again, under a note about it.
 * - `unavailable`: no live subscription and the checkout closed (billing is
 *   not configured, or the answer has no billing object). No buttons.
 */
export type BillingState = "subscribed" | "pending" | "open" | "ended" | "unavailable";

/** `planIsPro` is `isProAccount` of the same answer of `GET /api/account`, so that the plan is read together with the subscription. */
export function billingState(billing: AccountBilling | null, planIsPro = false): BillingState {
  if (planIsPro && !isLiveStatus(billing?.status ?? "none")) return "subscribed";
  if (!billing) return "unavailable";
  if (billing.status === "approval_pending") return billing.available ? "pending" : "subscribed";
  if (isLiveStatus(billing.status)) return "subscribed";
  if (!billing.available) return "unavailable";
  return billing.status === "none" ? "open" : "ended";
}

const USD = "USD";

/**
 * "$9" for "9.00" and "$9.50" for "9.50": the decimal string with its whole
 * cents dropped, never through a float. Another currency reads "EUR 9.50". A
 * price that is not a decimal string of up to two decimals gives null, so a
 * page shows no price rather than a wrong one.
 */
export function priceWords(price: string, currency: string = USD): string | null {
  const match = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(price);
  if (!match) return null;
  const whole = match[1].replace(/^0+(?=\d)/, "");
  const cents = (match[2] ?? "").padEnd(2, "0");
  const amount = cents === "00" ? whole : `${whole}.${cents}`;
  return currency === USD ? `$${amount}` : `${currency} ${amount}`;
}

/** "a month" or "a year": the words after a price. */
export function periodWords(period: BillingPeriod): string {
  return period === "yearly" ? "a year" : "a month";
}

/** "Monthly" or "Yearly": the period as a label. */
export function periodLabel(period: BillingPeriod): string {
  return period === "yearly" ? "Yearly" : "Monthly";
}

/** The plan of one period, or null when the answer has none. */
export function planFor(plans: BillingPlan[], period: BillingPeriod): BillingPlan | null {
  return plans.find((plan) => plan.period === period) ?? null;
}

/** A price a page can print: the period, the price and the words after it. */
export interface ProPriceWords {
  period: BillingPeriod;
  /** "$9", from the API's decimal string. */
  price: string;
  /** "a month" or "a year". */
  per: string;
}

/**
 * One price per period whose price reads, in the API's order. A failed call
 * (null), an answer whose `available` is false (the API lists its plans also
 * before PayPal is configured; the plans alone open nothing), or an answer
 * without a readable price leaves the list empty, and a page then shows no
 * Pro price and no checkout button.
 */
export function proPrices(plans: BillingPlans | null): ProPriceWords[] {
  if (!plans?.available) return [];
  return BILLING_PERIODS.flatMap((period) => {
    const plan = planFor(plans.plans, period);
    const price = plan ? priceWords(plan.price, plans.currency) : null;
    return price ? [{ period, price, per: periodWords(period) }] : [];
  });
}

/** One checkout button per readable price: its period, and the words on it, "$9 a month". */
export interface CheckoutOption {
  period: BillingPeriod;
  words: string;
}

export function checkoutOptions(plans: BillingPlans | null): CheckoutOption[] {
  return proPrices(plans).map(({ period, price, per }) => ({ period, words: `${price} ${per}` }));
}

/** The two buyer hosts of PayPal: the sandbox one and the live one. */
const PAYPAL_PAGE_HOSTS: ReadonlySet<string> = new Set(["www.sandbox.paypal.com", "www.paypal.com"]);

/**
 * Whether `url` is an https page on one of PayPal's two buyer hosts, and
 * nothing else: the host is exactly the sandbox one or the live one, with no
 * credentials and no port. Everything else is false (another host, http, a
 * relative link, not a string), so such a link is never followed and never
 * rendered.
 */
export function isPaypalPageUrl(url: unknown): url is string {
  if (typeof url !== "string" || url === "") return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === "https:" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.port === "" &&
    PAYPAL_PAGE_HOSTS.has(parsed.hostname)
  );
}

/** The link that may be followed only when it passes `isPaypalPageUrl`. */
export function paypalPageOrNull(url: unknown): string | null {
  return isPaypalPageUrl(url) ? url : null;
}

export const BILLING_NOT_OPEN = "Pro checkout is not open yet";
export const CHECKOUT_REDIRECT_FAILED = "PayPal could not start the checkout. Try again later.";
export const CHECKOUT_UNREACHABLE = "The checkout could not reach the server. Check your connection and try again.";

const CODE_WORDS: ReadonlyMap<string, string> = new Map([
  ["unknown_period", "That plan is not known. Choose monthly or yearly."],
  ["already_subscribed", "This account already has a Pro subscription."],
  ["paypal_unavailable", "PayPal could not be reached. Try again later."],
  ["billing_not_configured", BILLING_NOT_OPEN],
]);

/** The `code` of an API error body `{detail: {code, message}}`; null for any other body. */
function errorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail !== "object" || detail === null) return null;
  const code = (detail as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Plain words for a refused checkout: the status and the body the API
 * answered. A known `code` is named first; a rate limit (whose `detail` is a
 * plain string) and a lost session are known by their status; anything else
 * gets the general words.
 */
export function checkoutErrorWords(status: number, body: unknown): string {
  const code = errorCode(body);
  const byCode = code ? CODE_WORDS.get(code) : undefined;
  if (byCode) return byCode;
  if (status === 401 || status === 403) return "Your session has ended. Sign in again, then try once more.";
  if (status === 429) return "Too many checkout attempts. Wait a minute, then try again.";
  return "The checkout could not start. Try again later.";
}

const STATUS_WORDS: ReadonlyMap<string, string> = new Map([
  ["approval_pending", "PayPal is waiting for your approval. Pro is not active yet."],
  ["approved", "PayPal approved your subscription. Pro starts with the first payment."],
  ["active", "Your Pro subscription is active."],
  ["suspended", "Your Pro subscription is paused at PayPal. You are on Free while it is paused."],
  ["cancelled", "Your Pro subscription is cancelled."],
  ["expired", "Your Pro subscription has expired."],
  ["none", "You have no Pro subscription."],
]);

/** Plain words for the status of the account's latest subscription. */
export function statusWords(status: string): string {
  return (
    STATUS_WORDS.get(status) ??
    "PayPal reports this subscription with a status this site does not know yet."
  );
}

const sinceFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** An ISO time as a Date, or null when it is missing or not a time. Postgres sends six fraction digits; three are kept. */
function parseIso(value: string): Date | null {
  const time = Date.parse(value.replace(/\.(\d{3})\d+/, ".$1"));
  return Number.isNaN(time) ? null : new Date(time);
}

/** `since` as "19 Dec 2026" (a UTC calendar day), or null when it is missing or not a time. */
export function dateWords(iso: string | null): string | null {
  if (!iso) return null;
  const date = parseIso(iso);
  return date ? sinceFormat.format(date) : null;
}

/**
 * The latest subscription in a few words for a settings panel: "Monthly, since
 * 19 Dec 2026", with the status added when it is not live ("Monthly, since
 * 19 Dec 2026, cancelled"). Null without a subscription.
 */
export function subscriptionWords(billing: AccountBilling | null): string | null {
  if (!billing || billing.status === "none" || !billing.period) return null;
  const since = dateWords(billing.since);
  const words = since ? `${periodLabel(billing.period)}, since ${since}` : periodLabel(billing.period);
  return isLiveStatus(billing.status) ? words : `${words}, ${billing.status}`;
}

/** Whether an answer of `GET /api/account` says the plan is Pro. */
export function isProAccount(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { plan?: unknown }).plan === "pro";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `GET /api/billing/plans` as the pages use it, or null when the answer is
 * not the contract's: an object with `available`, `currency` and `plans`. A
 * plan whose four fields are not as the contract says is dropped; no plan
 * left is null too.
 */
export function readBillingPlans(value: unknown): BillingPlans | null {
  if (!isRecord(value) || typeof value.available !== "boolean") return null;
  if (typeof value.currency !== "string" || !Array.isArray(value.plans)) return null;
  const plans: BillingPlan[] = [];
  for (const item of value.plans) {
    if (
      isRecord(item) &&
      isBillingPeriod(item.period) &&
      typeof item.price === "string" &&
      typeof item.interval_unit === "string" &&
      typeof item.interval_count === "number"
    ) {
      plans.push({
        period: item.period,
        price: item.price,
        interval_unit: item.interval_unit,
        interval_count: item.interval_count,
      });
    }
  }
  return plans.length > 0 ? { available: value.available, currency: value.currency, plans } : null;
}

/**
 * The 201 of `POST /api/billing/subscriptions`, or null when the answer is not
 * the contract's: a subscription id, one of the two periods and the status
 * APPROVAL_PENDING. `approve_url` is kept only when it is a string; whether it
 * may be followed is the separate check `isPaypalPageUrl`.
 */
export function readCreatedSubscription(value: unknown): CreatedSubscription | null {
  if (!isRecord(value) || typeof value.subscription_id !== "string" || value.subscription_id === "") return null;
  if (!isBillingPeriod(value.period) || value.status !== "APPROVAL_PENDING") return null;
  const created: CreatedSubscription = {
    subscription_id: value.subscription_id,
    period: value.period,
    status: "APPROVAL_PENDING",
  };
  if (typeof value.approve_url === "string") created.approve_url = value.approve_url;
  return created;
}

/**
 * The `billing` object of `GET /api/account`, or null when the answer has no
 * such object. A field of the wrong type reads as its empty value, never as
 * a live subscription.
 */
export function readAccountBilling(value: unknown): AccountBilling | null {
  if (!isRecord(value)) return null;
  return {
    available: value.available === true,
    // The API sends PayPal's status in lower case; capitals are read the same way.
    status: typeof value.status === "string" && value.status !== "" ? value.status.toLowerCase() : "none",
    period: isBillingPeriod(value.period) ? value.period : null,
    since: typeof value.since === "string" && value.since !== "" ? value.since : null,
    manage_url: typeof value.manage_url === "string" && value.manage_url !== "" ? value.manage_url : null,
  };
}
