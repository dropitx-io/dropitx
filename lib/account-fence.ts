export type FenceAccount = string | null;

/**
 * Whether a page's parts may be shown. Before the browser's first report of its signed-in account the page is
 * the server's, so it is shown. After it, only while that account is the one the server rendered the page for.
 */
export function accountFenceOpen(loading: boolean, uid: FenceAccount, account: FenceAccount): boolean {
  return loading || uid === account;
}
