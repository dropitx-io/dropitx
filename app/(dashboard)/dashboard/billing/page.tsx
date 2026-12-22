import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { BillingPanel, SubscriptionStatus } from "@/components/billing/billing-block";
import { UpgradeButtons } from "@/components/billing/upgrade-buttons";
import { TitleRow } from "@/components/analytics/title-row";
import { getSessionUser } from "@/lib/firebase/server";
import { loginRedirectHref, requestPathOf } from "@/lib/login-redirect";
import { getBillingPlans } from "@/lib/billing-api";
import {
  BILLING_NOT_OPEN,
  billingState,
  checkoutOptions,
  isProAccount,
  readAccountBilling,
  statusWords,
  type AccountBilling,
  type BillingState,
} from "@/lib/billing";
import { getAccountUsage } from "@/lib/dashboard-data";
import { showBilling } from "@/lib/feature-flags";

const NOTE = "text-sm text-muted-foreground";

/** What the page says about the account's latest subscription while the checkout buttons are shown. */
function LastSubscription({ state, billing }: { state: BillingState; billing: AccountBilling | null }) {
  if (!billing || state === "open") return null;
  if (state === "pending") return <SubscriptionStatus billing={billing} />;
  return <p className={NOTE}>{statusWords(billing.status)}</p>;
}

/**
 * Plan and billing. The current plan comes from `GET /api/account`: an
 * account whose subscription PayPal approved or has active sees the status
 * block, and so does an account whose plan is Pro without a live
 * subscription (Pro can be given by hand), because a checkout would make it
 * pay twice; any other account sees the two checkout buttons with the prices
 * from `GET /api/billing/plans`, when the checkout is open and the prices
 * read. The prices are written in the API only; none is written here.
 */
export default async function BillingPage() {
  // With the billing switch off (the default) this page answers not found.
  if (!showBilling()) notFound();

  const cookieStore = await cookies();
  const user = await getSessionUser(cookieStore);
  if (!user) redirect(loginRedirectHref(requestPathOf(await headers())));

  // Each call stands alone: one failing leaves the page rendering, without the part it feeds.
  const [account, plans] = await Promise.all([getAccountUsage(), getBillingPlans()]);
  // An answer without a billing object (the API has billing off, or predates it) reads as no subscription on record.
  const billing = account ? readAccountBilling(account.billing ?? {}) : null;
  // A Pro account without a live subscription has Pro already: it shows its status block, never the buttons, and would pay twice.
  const state = billingState(billing, isProAccount(account));
  const options = checkoutOptions(plans);
  const planName = account?.plan_name || (account?.plan === "pro" ? "Pro" : "Free");

  return (
    <>
      <TitleRow title="Plan and billing" finding={account ? `You are on ${planName}.` : "Your plan could not be loaded right now."} />

      {!account ? (
        <BillingPanel>
          <p className={NOTE}>Your account could not be loaded, so the checkout stays closed. Reload this page to try again.</p>
        </BillingPanel>
      ) : state === "subscribed" && billing ? (
        <SubscriptionStatus billing={billing} />
      ) : state === "unavailable" ? (
        <BillingPanel>
          <p className={NOTE}>{BILLING_NOT_OPEN}</p>
        </BillingPanel>
      ) : (
        <div className="grid gap-4">
          <LastSubscription state={state} billing={billing} />
          {options.length === 0 ? (
            <p className={NOTE}>The prices could not be loaded, so the checkout stays closed. Reload this page to try again.</p>
          ) : (
            <>
              <p className={NOTE}>
                {state === "pending"
                  ? "Nothing is paid for yet. Start the checkout again: the subscription that is still waiting at PayPal is closed when a new one starts."
                  : "Choose how often to pay. You approve the payment on PayPal, and Pro starts when PayPal confirms it."}
              </p>
              <UpgradeButtons options={options} />
            </>
          )}
        </div>
      )}
    </>
  );
}
