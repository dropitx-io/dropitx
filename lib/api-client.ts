import { auth } from "@/lib/firebase/client";
import { fetchAsSignedInAccount } from "@/lib/auth-fetch";

const envApiUrl = process.env.NEXT_PUBLIC_API_URL;
if (!envApiUrl) {
  throw new Error("NEXT_PUBLIC_API_URL is required. Set it as a build arg (or in .env.local for development) and rebuild.");
}
const API_URL = envApiUrl;

export function getApiUrl(path: string): string {
  return `${API_URL.trim()}${path}`;
}

/**
 * The API's `detail` value as one message: a string as is, a FastAPI validation
 * list joined by its `msg` fields, anything else the fallback. The same rule
 * `apiErrorDetail` applies, on a body a caller has already read — so one read
 * of an error response can feed both this and the encrypted error words.
 */
export function apiDetailWords(detail: unknown, fallback: string): string {
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    const messages = detail.map((d) => (d && typeof (d as { msg?: unknown }).msg === "string" ? (d as { msg: string }).msg : null));
    const joined = messages.filter(Boolean).join("; ");
    if (joined) return joined;
  }
  return fallback;
}

export async function apiErrorDetail(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
  return apiDetailWords(body?.detail, fallback);
}

export async function getAuthHeaders(): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) return {};
  const idToken = await user.getIdToken();
  return idToken ? { Authorization: `Bearer ${idToken}` } : {};
}

/**
 * Authenticated fetch with 401 retry. The decision lives in lib/auth-fetch.ts:
 * the retried request keeps the account that signed the first one — a retry
 * never goes out as an account that signed in during the flight.
 */
export async function authFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetchAsSignedInAccount({
    path,
    options,
    url: getApiUrl,
    currentUser: () => auth.currentUser,
  });
}
