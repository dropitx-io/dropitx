// Run from dropitx-fe/: node --test lib/login-redirect.test.mjs
// The ?next= keeper: a session that turns out stale, forged or missing sends
// the browser to sign-in with the return path kept in ?next=, and only
// same-origin paths may be kept (no open redirect).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_NEXT,
  REQUEST_PATH_HEADER,
  isValidRedirect,
  loginRedirectHref,
  requestPathOf,
  safeNextPath,
} from "./login-redirect.ts";

test("paths sign-in may return to", () => {
  const allowed = [
    "/dashboard",
    "/dashboard/billing",
    "/dashboard/billing?paypal_token=1",
    "/dashboard/profile",
    "/editor",
    "/editor?slug=abc",
    "/vault",
    "/vault/all",
    "/vault/1b4e28ba-2fa1-4d3b-a3f5-ef19c1a7b0d9/0f8fad5b-d9cb-469f-a165-70867728950e",
    "/s/abc123",
    "/invite/tok9",
  ];
  for (const path of allowed) assert.equal(isValidRedirect(path), true, path);
});

test("off-origin and malformed paths are refused", () => {
  const refused = [
    null,
    undefined,
    "",
    "https://evil.com",
    "http://evil.com/dashboard",
    "//evil.com",
    "/\\evil.com",
    "/dashboard//evil",
    "/dashboard\\evil",
    " /dashboard",
    "dashboard/billing",
    "javascript:alert(1)",
  ];
  for (const path of refused) assert.equal(isValidRedirect(path), false, String(path));
});

test("a dashboard path that walks up stays on the origin, so it is kept", () => {
  // /dashboard/../../evil resolves to /evil on the same host: same-origin, allowed.
  assert.equal(isValidRedirect("/dashboard/../../evil"), true);
});

test("safeNextPath keeps an allowed path and falls back for the rest", () => {
  assert.equal(safeNextPath("/dashboard/billing?x=1"), "/dashboard/billing?x=1");
  assert.equal(safeNextPath("//evil.com"), DEFAULT_NEXT);
  assert.equal(safeNextPath(null), DEFAULT_NEXT);
});

test("loginRedirectHref keeps the path in next=, encoded", () => {
  assert.equal(loginRedirectHref("/dashboard/billing"), "/auth/login?next=%2Fdashboard%2Fbilling");
  assert.equal(
    loginRedirectHref("/dashboard/billing?a=1&b=2"),
    "/auth/login?next=%2Fdashboard%2Fbilling%3Fa%3D1%26b%3D2",
  );
});

test("loginRedirectHref round-trips through a URL, and a forged next falls back", () => {
  const read = (href) => new URL(href, "https://dropitx.site").searchParams.get("next");
  assert.equal(read(loginRedirectHref("/dashboard/billing/welcome")), "/dashboard/billing/welcome");
  assert.equal(read(loginRedirectHref("//evil.com")), DEFAULT_NEXT);
});

test("requestPathOf reads the header middleware sets, and falls back", () => {
  assert.equal(requestPathOf({ get: (name) => (name === REQUEST_PATH_HEADER ? "/dashboard/billing?x=1" : null) }), "/dashboard/billing?x=1");
  assert.equal(requestPathOf({ get: () => null }), DEFAULT_NEXT);
});

test("loginRedirectHref builds on the middleware header value", () => {
  const href = loginRedirectHref(requestPathOf({ get: (name) => (name === REQUEST_PATH_HEADER ? "/dashboard/profile" : null) }));
  assert.equal(href, "/auth/login?next=%2Fdashboard%2Fprofile");
});
