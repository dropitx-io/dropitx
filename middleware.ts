import { NextResponse, type NextRequest } from "next/server";
import { REQUEST_PATH_HEADER } from "@/lib/login-redirect";
import { isVaultPath } from "@/lib/vault-access";
import { vaultCsp } from "@/lib/vault-csp";

const securityHeaders: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-xss-protection": "1; mode=block",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const SESSION_COOKIE = "session";

// A signed-in user's account key state (and, from the next PR, page ciphertext) is
// keyed to this response: no cache may hold it (DXE1 design, docs/e2ee-dxe1.md §10).
const NO_STORE_PATHS = ["/editor", "/dashboard/profile", "/vault"];

function isNoStorePath(pathname: string): boolean {
  return NO_STORE_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

// Embed pages exist to be framed by third-party sites, so they drop X-Frame-Options
// (which cannot name an allowed origin) and allow any frame ancestor instead.
const EMBED_FRAMING_HEADERS: Record<string, string> = {
  "content-security-policy": "frame-ancestors *",
};

function isEmbedPath(pathname: string): boolean {
  return pathname.startsWith("/embed/");
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Gate protected routes on session-cookie presence. This is a cheap check —
  // full verification happens via verifySessionCookie in server components.
  if (pathname.startsWith("/dashboard") && !request.cookies.get(SESSION_COOKIE)?.value) {
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = "/auth/login";
    loginUrl.search = `?next=${encodeURIComponent(pathname + search)}`;
    return NextResponse.redirect(loginUrl);
  }

  // Hand the exact request path to server components, so a session redirect
  // can keep it in ?next= when the cookie turns out stale or forged.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(REQUEST_PATH_HEADER, pathname + search);
  // The vault pages show decrypted notes: their own policy, with a new nonce
  // that Next.js reads from the request and puts on its scripts.
  const csp = isVaultPath(pathname)
    ? vaultCsp({
        nonce: btoa(crypto.randomUUID()),
        apiUrl: process.env.NEXT_PUBLIC_API_URL,
        authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
        development: process.env.NODE_ENV === "development",
      })
    : null;
  if (csp) requestHeaders.set("content-security-policy", csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  for (const [key, value] of Object.entries(securityHeaders)) {
    response.headers.set(key, value);
  }
  if (isNoStorePath(pathname)) {
    response.headers.set("Cache-Control", "no-store");
  }
  if (csp) response.headers.set("content-security-policy", csp);
  if (isEmbedPath(pathname)) {
    response.headers.delete("x-frame-options");
    for (const [key, value] of Object.entries(EMBED_FRAMING_HEADERS)) {
      response.headers.set(key, value);
    }
  }
  if (process.env.NODE_ENV === "production") {
    response.headers.set(
      "strict-transport-security",
      "max-age=31536000; includeSubDomains",
    );
  }
  return response;
}

export const config = {
  matcher: [
    // Skip static assets and OG image generation
    "/((?!_next/static|_next/image|favicon.ico|api/og-image).*)",
  ],
};
