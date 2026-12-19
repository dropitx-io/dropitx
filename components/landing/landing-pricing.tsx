import Link from "next/link";
import { ProPrice } from "@/components/billing/pro-price";
import { reveal } from "@/components/landing/reveal";
import { SIGN_UP_HREF } from "@/components/site/site-links";
import { getBillingPlans } from "@/lib/billing-api";
import { BILLING_HREF, proPrices } from "@/lib/billing";
import { showBilling } from "@/lib/feature-flags";
import { cn } from "@/lib/utils";

const PLANS = [
  { name: "Free", price: { amount: "$0", per: "forever" }, features: ["10 active links", "1 GB of storage", "Basic view counts"], cta: "Start free", featured: false },
  // Pro has no price written here: its price comes from GET /api/billing/plans.
  { name: "Pro", features: ["Unlimited links", "5 GB of storage", "Full analytics with referrers", "Passwords, expiry and burn after reading"], cta: "Start Pro", featured: true },
  { name: "Team", price: { amount: "$29", per: "a month" }, features: ["Everything in Pro", "Shared team spaces", "Roles and invites"], cta: "Start Team", featured: false },
];

/** The price line of a plan whose price is written here; Pro takes its own component. */
function WrittenPrice({ plan }: { plan: (typeof PLANS)[number] }) {
  if (!plan.price) return null;
  return (
    <p className="plan-price">
      <span className="stat">{plan.price.amount}</span>
      <span>{plan.price.per}</span>
    </p>
  );
}

/**
 * The design's Pricing section. Rendered only when the pricing switch is on
 * (NEXT_PUBLIC_SHOW_PRICING, see lib/feature-flags.ts); off by default.
 *
 * The Pro price is not written in the web: it comes from
 * `GET /api/billing/plans` on each render, with a monthly and a yearly
 * choice. When that call fails, the section renders without the Pro price.
 * The Pro call to action goes to the billing page when the billing switch is
 * on (NEXT_PUBLIC_SHOW_BILLING); with it off, where it goes today.
 */
export async function LandingPricing() {
  const prices = proPrices(await getBillingPlans());
  const proHref = showBilling() ? BILLING_HREF : SIGN_UP_HREF;

  return (
    <section className="sec tone-warm" id="pricing" aria-labelledby="pricing-title" data-testid="landing-pricing">
      <div className="wrap">
        <div className="section-head" data-reveal>
          <h2 className="h-section" id="pricing-title">Pricing</h2>
          <p className="lead">Start free. Upgrade when you need more links, more storage or the full picture of who is reading.</p>
        </div>
        <div className="plans">
          {PLANS.map((plan, i) => (
            <article key={plan.name} className={cn("card plan", plan.featured && "card-featured")} data-reveal style={reveal(i)}>
              <h3 className="h-title">{plan.name}</h3>
              {plan.name === "Pro" ? prices.length > 0 && <ProPrice options={prices} /> : <WrittenPrice plan={plan} />}
              <ul>{plan.features.map((f) => <li key={f}>{f}</li>)}</ul>
              <Link className={cn("btn btn-block", plan.featured ? "btn-dark" : "btn-primary")} href={plan.name === "Pro" ? proHref : SIGN_UP_HREF}>
                {plan.cta}
              </Link>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
