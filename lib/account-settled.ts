/** The account a tab's callbacks have settled on: `{ uid }` once the first callback came, null before it. */
export type SettledAccount = { uid: string | null } | null;

export interface AccountReport {
  uid: string | null;
  /** True while a sign-in, sign-up or sign-out that this tab started itself is in flight. */
  own: boolean;
}

export interface AccountSettlement {
  settled: SettledAccount;
  /** True when the signed-in account changed and another tab made the change. */
  follow: boolean;
}

/**
 * Decides what the provider does with the SDK's report of the signed-in account.
 * The tab's first report only settles the account: the page was rendered for it.
 * A change this tab made itself is handled by the code that made it. A change to
 * a different account, or to none, that this tab did not make came from another
 * tab, and the page follows it.
 */
export function settleAccount(settled: SettledAccount, report: AccountReport): AccountSettlement {
  if (settled === null || report.own || settled.uid === report.uid) {
    return { settled: { uid: report.uid }, follow: false };
  }
  return { settled: { uid: report.uid }, follow: true };
}

/**
 * Runs a sign-in, sign-up or sign-out this tab makes itself, so the account change
 * it causes is not taken for another tab's. The flag is up while `run` is in flight
 * and down when it has settled, either way.
 */
export async function ownChangeMade<T>(flag: { current: boolean }, run: () => Promise<T>): Promise<T> {
  flag.current = true;
  try {
    return await run();
  } finally {
    flag.current = false;
  }
}
