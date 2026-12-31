/**
 * The Content-Security-Policy of the vault pages, which show decrypted notes.
 * Scripts run only with this request's nonce (Next.js puts it on its own).
 * Images, frames and connections are closed to everything the app does not
 * use, so note content cannot make the page call another site.
 */

export interface VaultCspOptions {
  nonce: string;
  /** The API the browser calls (NEXT_PUBLIC_API_URL). */
  apiUrl: string | undefined;
  /** The Firebase auth domain (NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN), a host name. */
  authDomain: string | undefined;
  /** Next.js in development needs eval. */
  development: boolean;
}

/** The hosts the Firebase web SDK calls to sign in and to renew the token. */
const FIREBASE_HOSTS = [
  "https://identitytoolkit.googleapis.com",
  "https://securetoken.googleapis.com",
  "https://www.googleapis.com",
];

function originOf(url: string | undefined): string | null {
  try {
    const { protocol, origin } = new URL((url ?? "").trim());
    return protocol === "https:" || protocol === "http:" ? origin : null;
  } catch {
    return null;
  }
}

export function vaultCsp({ nonce, apiUrl, authDomain, development }: VaultCspOptions): string {
  const api = originOf(apiUrl);
  const auth = authDomain && /^[a-z0-9.-]+$/i.test(authDomain) ? `https://${authDomain}` : null;
  const directives: Record<string, (string | null)[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", development ? "'unsafe-eval'" : null],
    // The note parser runs in a worker of the app's own origin.
    "worker-src": ["'self'"],
    // Inline style attributes and the toasts' style tag.
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'", api, ...FIREBASE_HOSTS],
    "frame-src": [auth ?? "'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
  return Object.entries(directives)
    .map(([name, values]) => `${name} ${values.filter(Boolean).join(" ")}`)
    .join("; ");
}
