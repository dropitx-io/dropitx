/** Header the API reads the password of a password-protected share from (comments). */
export const SHARE_PASSWORD_HEADER = "X-Share-Password";

/** `headers` plus the share password, when the page holds one. */
export function withSharePassword(
  headers: Record<string, string>,
  password: string | undefined,
): Record<string, string> {
  return password ? { ...headers, [SHARE_PASSWORD_HEADER]: password } : headers;
}
