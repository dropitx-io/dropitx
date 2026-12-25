/**
 * Whether the account the auth SDK holds now is the one a part of the page was shown for.
 * No account is a value of its own: a part shown for nobody is still nobody's while nobody
 * is signed in, and stops being so when an account signs in.
 */
export function isSameAccount(current: string | null | undefined, shownFor: string | null): boolean {
  return (current ?? null) === shownFor;
}
