/**
 * The return path after sign-in (`?next=`). A session that turns out stale,
 * forged or missing sends the browser to sign-in; the page it wanted is kept
 * in `?next=` so signing in returns it there. One place decides which paths
 * may be kept — same-origin only, so a hand-edited `?next=` can never send a
 * signed-in browser to another site.
 */

export const DEFAULT_NEXT = "/dashboard";

/** The request path that middleware hands to server components (middleware.ts). */
export const REQUEST_PATH_HEADER = "x-request-path";

/**
 * Same-origin paths sign-in may return to: a share, an invite, the editor, the
 * vault, or a dashboard page. (The list that lived on the sign-in page.)
 */
export function isValidRedirect(path: string | null | undefined): boolean {
  if (!path) return false;
  const allowed =
    path.startsWith("/s/") ||
    path.startsWith("/invite/") ||
    path === "/editor" ||
    path.startsWith("/editor?") ||
    path === "/vault" ||
    path.startsWith("/vault/") ||
    path === "/dashboard" ||
    path.startsWith("/dashboard/") ||
    path.startsWith("/dashboard?");
  return allowed && !path.includes("//") && !path.includes("\\");
}

/** The return path to keep: the one given when it is allowed, the dashboard otherwise. */
export function safeNextPath(path: string | null | undefined): string {
  return isValidRedirect(path) && path ? path : DEFAULT_NEXT;
}

/** The sign-in address that carries the return path in `next=`, encoded. */
export function loginRedirectHref(path: string | null | undefined): string {
  return `/auth/login?next=${encodeURIComponent(safeNextPath(path))}`;
}

/**
 * The current request path as middleware recorded it. Server components read
 * this, so a session redirect can name the exact page the browser asked for
 * (a layout covers many pages and cannot know its own path otherwise).
 */
export function requestPathOf(headers: { get(name: string): string | null }): string {
  return headers.get(REQUEST_PATH_HEADER) ?? DEFAULT_NEXT;
}
