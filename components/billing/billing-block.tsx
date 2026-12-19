import Link from "next/link";
import type { ReactNode } from "react";
import type { AccountUsage } from "@/lib/dashboard-data";
import {
  BILLING_HREF,
  dateWords,
  manageLink,
  periodLabel,
  readAccountBilling,
  statusWords,
  subscriptionWords,
  type AccountBilling,
} from "@/lib/billing";

/** The bordered panel the billing pages and the profile section fill. */
export function BillingPanel({ children }: { children: ReactNode }) {
  return <div className="grid gap-4 rounded-lg border border-border bg-sheet p-5">{children}</div>;
}

/** A label over its value. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm text-card-foreground">{children}</dd>
    </div>
  );
}

const LINK = "font-medium text-card-foreground hover:underline hover:underline-offset-[3px]";

/** The period and the since date of the latest subscription. */
function SubscriptionFacts({ billing }: { billing: AccountBilling }) {
  return (
    <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
      <Fact label="Billing period">{billing.period ? periodLabel(billing.period) : "Not set"}</Fact>
      <Fact label="Since">{dateWords(billing.since) ?? "Not set"}</Fact>
    </dl>
  );
}

/**
 * The status block a paying account sees on /dashboard/billing in place of the
 * checkout buttons: what PayPal says about the subscription, its period and
 * since date, and PayPal's manage link while there is one.
 */
export function SubscriptionStatus({ billing }: { billing: AccountBilling }) {
  const manageUrl = manageLink(billing);
  return (
    <BillingPanel>
      <p className="text-sm text-card-foreground">{statusWords(billing.status)}</p>
      <SubscriptionFacts billing={billing} />
      {manageUrl && (
        <a href={manageUrl} className={LINK}>
          Manage or cancel on PayPal
        </a>
      )}
    </BillingPanel>
  );
}

/**
 * The "Plan and billing" panel of the profile page: the plan, the period and
 * the since date of the latest subscription, PayPal's manage link while there
 * is one, and always the way to the billing page.
 */
export function BillingBlock({ account }: { account: AccountUsage | null }) {
  const billing = account ? readAccountBilling(account.billing) : null;
  const manageUrl = manageLink(billing);
  return (
    <div className="grid gap-4">
      {!account ? (
        <p className="text-sm text-muted-foreground">Your plan could not be loaded right now. Reload this page to try again.</p>
      ) : (
        <dl className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
          <Fact label="Plan">{account.plan_name || (account.plan === "pro" ? "Pro" : "Free")}</Fact>
          <Fact label="Subscription">{subscriptionWords(billing) ?? statusWords(billing ? billing.status : "none")}</Fact>
        </dl>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <Link href={BILLING_HREF} className={LINK}>
          Plan and billing
        </Link>
        {manageUrl && (
          <a href={manageUrl} className={LINK}>
            Manage or cancel on PayPal
          </a>
        )}
      </div>
    </div>
  );
}
