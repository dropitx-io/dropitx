import Link from "next/link";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { TitleRow } from "@/components/analytics/title-row";
import { buttonVariants } from "@/components/ui/button";
import { getSessionUser } from "@/lib/firebase/server";
import { BILLING_HREF } from "@/lib/billing";
import { getAccountUsage } from "@/lib/dashboard-data";
import { showBilling } from "@/lib/feature-flags";

/**
 * Where PayPal sends the browser after the buyer cancels the checkout. A
 * cancel leaves the account on Free; the account is read, so a plan that is
 * Pro for another reason is not called Free. PayPal may add its own query to
 * this URL; it is not read.
 */
export default async function BillingCancelledPage() {
  // With the billing switch off (the default) this page answers not found.
  if (!showBilling()) notFound();

  const cookieStore = await cookies();
  const user = await getSessionUser(cookieStore);
  if (!user) redirect("/auth/login");

  const account = await getAccountUsage();

  return (
    <>
      <TitleRow title="Checkout cancelled" finding={account?.plan === "pro" ? "You are on Pro." : "You are still on Free."} />
      <Link href={BILLING_HREF} className={buttonVariants({ variant: "outline", size: "sm" })}>
        Back to plans
      </Link>
    </>
  );
}
