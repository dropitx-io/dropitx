"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ProConfirmed } from "@/components/billing/pro-confirmed";
import { authFetch } from "@/lib/api-client";
import { BILLING_WELCOME_HREF, isProAccount } from "@/lib/billing";

/** A read every 2 seconds, at most 15: about half a minute in all. */
const READ_EVERY_MS = 2000;
const MAX_READS = 15;

type WelcomeState = "waiting" | "pro" | "unconfirmed" | "failed" | "signed-out";

/**
 * The client part of /dashboard/billing/welcome: reads `GET /api/account`
 * again every 2 seconds, up to 15 times, and shows "You are on Pro" as soon
 * as the plan is "pro". After the last read it says PayPal has not confirmed
 * yet. The server rendered this page read the account a first time.
 */
export function WelcomePoll() {
  const [state, setState] = useState<WelcomeState>("waiting");

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let reads = 0;

    async function read() {
      reads += 1;
      let next: WelcomeState;
      try {
        const res = await authFetch("/api/account");
        if (res.status === 401 || res.status === 403) {
          next = "signed-out";
        } else {
          const body: unknown = await res.json().catch(() => null);
          if (!res.ok || body === null) next = "failed";
          else next = isProAccount(body) ? "pro" : "waiting";
        }
      } catch {
        next = "failed";
      }
      if (stopped) return;
      if (next === "pro" || next === "signed-out") {
        setState(next);
        return;
      }
      if (reads >= MAX_READS) {
        setState(next === "failed" ? "failed" : "unconfirmed");
        return;
      }
      timer = setTimeout(read, READ_EVERY_MS);
    }

    timer = setTimeout(read, READ_EVERY_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, []);

  const line = "text-sm text-muted-foreground";

  return (
    <div aria-live="polite">
      {state === "pro" ? (
        <ProConfirmed />
      ) : state === "unconfirmed" ? (
        <p className={line}>PayPal has not confirmed yet. Refresh this page in a minute.</p>
      ) : state === "failed" ? (
        <p className={line}>Your plan could not be checked. Refresh this page in a minute.</p>
      ) : state === "signed-out" ? (
        <p className={line}>
          Your session has ended.{" "}
          <Link
            href={`/auth/login?next=${encodeURIComponent(BILLING_WELCOME_HREF)}`}
            className="font-medium text-card-foreground hover:underline hover:underline-offset-[3px]"
          >
            Sign in
          </Link>{" "}
          to see your plan.
        </p>
      ) : (
        <p role="status" className={line}>
          Waiting for PayPal to confirm. This usually takes a few seconds.
        </p>
      )}
    </div>
  );
}
