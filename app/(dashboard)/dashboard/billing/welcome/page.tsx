import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { ProConfirmed } from "@/components/billing/pro-confirmed";
import { WelcomePoll } from "@/components/billing/welcome-poll";
import { TitleRow } from "@/components/analytics/title-row";
import { getSessionUser } from "@/lib/firebase/server";
import { loginRedirectHref, requestPathOf } from "@/lib/login-redirect";
import { getAccountUsage } from "@/lib/dashboard-data";
import { showBilling } from "@/lib/feature-flags";

/**
 * Where PayPal sends the browser after the buyer approves: the heading, then
 * a client part that reads the account again until the plan is Pro. The
 * server read the account a first time here, so a plan that is already Pro is
 * shown at once. PayPal may add its own query to this URL; it is not read.
 */
export default async function BillingWelcomePage() {
  // With the billing switch off (the default) this page answers not found.
  if (!showBilling()) notFound();

  const cookieStore = await cookies();
  const user = await getSessionUser(cookieStore);
  if (!user) redirect(loginRedirectHref(requestPathOf(await headers())));

  const account = await getAccountUsage();

  return (
    <>
      <TitleRow title="Confirming your subscription" />
      {account?.plan === "pro" ? <ProConfirmed /> : <WelcomePoll />}
    </>
  );
}
