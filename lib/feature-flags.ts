/**
 * Build-time feature switches. Each reads a `NEXT_PUBLIC_*` variable, so the
 * value is inlined at build time and the same answer reaches server and client.
 */

type Env = Record<string, string | undefined>;

/**
 * Whether the landing page shows its Pricing section (and the nav/footer show
 * Pricing links). Only the exact string "true" turns it on; unset, "TRUE", "1"
 * and "false" all keep pricing hidden.
 *
 * `env` defaults to `process.env`; the variable is read by its literal name so
 * Next.js can inline it.
 */
export function showPricing(env: Env = { NEXT_PUBLIC_SHOW_PRICING: process.env.NEXT_PUBLIC_SHOW_PRICING }): boolean {
  return env.NEXT_PUBLIC_SHOW_PRICING === "true";
}

/**
 * Whether the site shows Pro billing: `/dashboard/billing` and its two return
 * pages, the "Plan and billing" section on the profile page, and the Pro call
 * to action of the landing pricing section when it leads to the billing page.
 * Only the exact string "true" turns it on; unset, "TRUE", "1" and "false"
 * all keep billing off, and with it off the three billing pages answer not found.
 *
 * `env` defaults to `process.env`; the variable is read by its literal name so
 * Next.js can inline it.
 */
export function showBilling(env: Env = { NEXT_PUBLIC_SHOW_BILLING: process.env.NEXT_PUBLIC_SHOW_BILLING }): boolean {
  return env.NEXT_PUBLIC_SHOW_BILLING === "true";
}
