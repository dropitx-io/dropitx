/**
 * One authenticated request whose retried attempt keeps the account that signed
 * the first one.
 *
 * The account is read once, at the call, and its token right after. On a 401
 * the request is retried at most once, and only when the account signed in at
 * the retry moment has the same uid: the retry carries that first account's
 * refreshed token, with the same method, path and body. When the account in the
 * tab changed during the flight — or signed out — the 401 answer is returned as
 * it is: no second request, and the account signed in now is never asked for a
 * token. Reading the account again for the retry would send the same body as
 * another account, storing a record under the wrong one.
 */

export interface SignedInAccount {
  uid: string;
  getIdToken(forceRefresh?: boolean): Promise<string>;
}

export async function fetchAsSignedInAccount(args: {
  path: string;
  options: RequestInit;
  url: (path: string) => string;
  /** Reads the signed-in account now, straight from the auth SDK. */
  currentUser: () => SignedInAccount | null;
  /** The network; the global fetch by default. */
  doFetch?: (input: string, init?: RequestInit) => Promise<Response>;
}): Promise<Response> {
  const doFetch = args.doFetch ?? fetch;

  // The account is read once, at the call, and its token right after, before
  // any other await. No account is read again before the first request.
  const sender = args.currentUser();
  const senderToken = sender ? await sender.getIdToken() : null;

  const headers = new Headers(args.options.headers || {});
  if (sender && senderToken) headers.set("Authorization", `Bearer ${senderToken}`);
  if (!headers.has("Content-Type") && !(args.options.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  const res = await doFetch(args.url(args.path), { ...args.options, headers });

  // The retry keeps the account that signed the first request. Both conditions
  // come before any token is asked for: this request itself carried the token
  // of a signed-in account, and the account signed in now has the same uid.
  if (res.status !== 401 || !sender || !senderToken) return res;
  const signedInNow = args.currentUser();
  if (!signedInNow || signedInNow.uid !== sender.uid) return res;

  const refreshed = await sender.getIdToken(true);
  if (!refreshed) return res;

  headers.set("Authorization", `Bearer ${refreshed}`);
  return doFetch(args.url(args.path), { ...args.options, headers });
}
