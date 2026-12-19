import Link from "next/link";
import { buttonVariants } from "@/components/ui/button";
import { BILLING_HREF } from "@/lib/billing";

/** What /dashboard/billing/welcome shows once the account's plan is Pro. */
export function ProConfirmed() {
  return (
    <div className="grid gap-4">
      <p className="text-sm text-card-foreground">You are on Pro</p>
      <div>
        <Link href={BILLING_HREF} className={buttonVariants({ variant: "outline", size: "sm" })}>
          See your plan
        </Link>
      </div>
    </div>
  );
}
