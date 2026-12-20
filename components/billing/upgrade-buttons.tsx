"use client";

import { useRef, useState } from "react";
import { CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/api-client";
import {
  CHECKOUT_REDIRECT_FAILED,
  CHECKOUT_UNREACHABLE,
  checkoutErrorWords,
  isPaypalPageUrl,
  periodLabel,
  readCreatedSubscription,
  type BillingPeriod,
  type CheckoutOption,
} from "@/lib/billing";

/** The JSON of an answer, or null when it has none. */
async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

/**
 * The two checkout buttons of /dashboard/billing, monthly and yearly, with the
 * prices from the API. A click starts one subscription with
 * `POST /api/billing/subscriptions` through `authFetch`, and then sends the
 * browser to PayPal's approve page. It goes there only when the link passes
 * the host check (`isPaypalPageUrl`): PayPal's own https page, and nothing
 * else. No PayPal script, button or iframe runs on our page.
 */
export function UpgradeButtons({ options }: { options: CheckoutOption[] }) {
  const [busy, setBusy] = useState<BillingPeriod | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // The guard of a second click: state changes after a render, a ref at once.
  const inFlight = useRef(false);

  async function choose(period: BillingPeriod) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(period);
    setMessage(null);
    let gone = false;
    try {
      const res = await authFetch("/api/billing/subscriptions", {
        method: "POST",
        body: JSON.stringify({ period }),
      });
      const body = await readJson(res);
      if (!res.ok) {
        setMessage(checkoutErrorWords(res.status, body));
        return;
      }
      // The host check comes before the redirect: only PayPal's own https page is followed.
      const created = readCreatedSubscription(body);
      const approveUrl = created && isPaypalPageUrl(created.approve_url) ? created.approve_url : null;
      if (!approveUrl) {
        setMessage(CHECKOUT_REDIRECT_FAILED);
        return;
      }
      window.location.assign(approveUrl);
      gone = true;
      setLeaving(true);
    } catch {
      setMessage(CHECKOUT_UNREACHABLE);
    } finally {
      inFlight.current = false;
      // On the way to PayPal the buttons stay off: one click is one subscription.
      if (!gone) setBusy(null);
    }
  }

  return (
    <div className="grid gap-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {options.map((option) => {
          const current = busy === option.period;
          return (
            <div key={option.period} className="rounded-lg border border-border bg-raised p-4">
              <h2 className="text-base leading-[22px] font-semibold text-card-foreground">{periodLabel(option.period)}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{option.words}</p>
              <Button
                type="button"
                className="mt-4 w-full"
                variant={option.period === "monthly" ? "default" : "outline"}
                disabled={busy !== null}
                aria-busy={current}
                onClick={() => choose(option.period)}
              >
                {current ? "Starting checkout" : `Choose ${periodLabel(option.period)}`}
              </Button>
            </div>
          );
        })}
      </div>

      {message ? (
        <p role="alert" className="flex items-start gap-2.5 rounded-lg border border-border px-3.5 py-3 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" strokeWidth={1.5} aria-hidden />
          <span className="text-card-foreground">{message}</span>
        </p>
      ) : busy ? (
        <p role="status" className="text-sm text-muted-foreground">
          {leaving ? "Going to PayPal…" : "Starting the checkout…"}
        </p>
      ) : null}
    </div>
  );
}
