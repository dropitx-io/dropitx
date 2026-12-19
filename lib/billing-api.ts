import "server-only";
import { serverApiFetch } from "@/lib/server-api";
import { readBillingPlans, type BillingPlans } from "@/lib/billing";

/** No page waits longer than this for the plans: a slow API leaves a page without its Pro price. */
const PLANS_TIMEOUT_MS = 4000;

/**
 * `GET /api/billing/plans` (public), or null when the call fails, takes too
 * long, or the answer is not shaped as the contract says. The landing pricing
 * section then renders without the Pro price, and the billing page shows no
 * checkout buttons.
 */
export async function getBillingPlans(): Promise<BillingPlans | null> {
  try {
    const body = await serverApiFetch<unknown>("/api/billing/plans", {
      auth: "none",
      signal: AbortSignal.timeout(PLANS_TIMEOUT_MS),
    });
    return readBillingPlans(body);
  } catch {
    return null;
  }
}
