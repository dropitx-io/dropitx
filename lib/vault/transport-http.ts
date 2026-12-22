/**
 * The HTTP vault transport.
 * Paths and status codes follow dropitx-api `docs/API.md`, section
 * "Internal — Encrypted vaults and sync" (main 39ffc39).
 *
 * `fetchFn` does the request (the web app passes authFetch in a later PR; a
 * test passes a fake). Every API or network failure is returned as a
 * `Refusal`, never thrown; only a wrong argument of the caller throws, and
 * then no request leaves. Answers are untrusted: every body goes through a
 * strict parser in api-types.ts. Runs in node: imports nothing that touches
 * `window`, `document` or a storage.
 */

import {
  hasFullItemKeys,
  isUuid,
  parseChangesPage,
  parseDetail,
  parseItem,
  parseItemMeta,
  parseVault,
  parseVaultList,
} from "./api-types.ts";
import type { ConflictCurrent, Refusal, TransportResult, VaultTransport } from "./transport.ts";

export interface VaultHttpOptions {
  /** Does the request. The web app passes authFetch (lib/api-client.ts) in a later PR; a test passes a fake. */
  fetchFn: (path: string, init: RequestInit) => Promise<Response>;
  /** A request is aborted after this many ms. Default 120000. */
  timeoutMs?: number;
}

export function createVaultTransport(options: VaultHttpOptions): VaultTransport {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const wrappedKeyRe = /^[A-Za-z0-9_-]{80}$/;

  function assertArg(condition: unknown, message: string): void {
    if (!condition) throw new Error(message);
  }

  function requireVaultId(vaultId: string): void {
    assertArg(isUuid(vaultId), "vaultId must be a lowercase UUID");
  }

  function requireItemId(itemId: string): void {
    assertArg(isUuid(itemId), "itemId must be a lowercase UUID");
  }

  function requireSince(since: number): void {
    assertArg(Number.isSafeInteger(since) && since >= 0, "since must be a safe integer of 0 or more");
  }

  function requireLimit(limit: number): void {
    assertArg(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, "limit must be from 1 to 200");
  }

  function requireExpectedRevision(expectedRevision: number): void {
    assertArg(Number.isSafeInteger(expectedRevision) && expectedRevision >= 0, "expected_revision must be a safe integer of 0 or more");
  }

  function requireWrapped(dekWrapped: string): void {
    assertArg(typeof dekWrapped === "string" && wrappedKeyRe.test(dekWrapped), "dek_wrapped must be 80 characters of base64url");
  }

  function requireContainer(container: Uint8Array): void {
    assertArg(container instanceof Uint8Array && container.length > 0, "container must be a non-empty Uint8Array");
  }

  async function readJson(res: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
    try {
      return { ok: true, value: await res.json() };
    } catch {
      return { ok: false };
    }
  }

  function badResponse(status: number, where: string): Refusal {
    return { code: "bad_response", status, where };
  }

  /** A parser answer as a transport result; a wrong shape is bad_response. */
  function parsedToResult<T>(parsed: { ok: true; value: T } | { ok: false; where: string }, status: number): TransportResult<T> {
    return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, refusal: badResponse(status, parsed.where) };
  }

  function isCount(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }

  function countField(detail: Record<string, unknown>, key: string): number | null {
    return isCount(detail[key]) ? (detail[key] as number) : null;
  }

  /** The 409 body's `current` as the API can send it: full item, metadata only, or null. Undefined when it is none of those. */
  function conflictCurrent(detail: Record<string, unknown>): ConflictCurrent | null | undefined {
    const raw = detail.current;
    if (raw === null) return null;
    if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
    if (hasFullItemKeys(raw as Record<string, unknown>)) {
      const item = parseItem(raw);
      if (!item.ok) return undefined;
      return { kind: "item", item: item.value };
    }
    if ("blob" in raw || "dek_wrapped" in raw) return undefined;
    const meta = parseItemMeta(raw);
    if (!meta.ok) return undefined;
    return { kind: "meta", meta: meta.value };
  }

  /** Map every non-success answer to a refusal (rule 7). */
  async function refusalFor(res: Response): Promise<Refusal> {
    const status = res.status;
    if (status === 401) return { code: "unauthorized" };
    if (status === 429) {
      const header = res.headers.get("Retry-After");
      const retryAfter = header !== null && /^[0-9]+$/.test(header) ? Number(header) : 60;
      return { code: "rate_limited", retry_after: retryAfter };
    }
    if (status >= 500) return { code: "server_error", status };

    const body = await readJson(res);
    if (!body.ok) return badResponse(status, "error.body");
    const detail = parseDetail(body.value);
    if (detail === null) return badResponse(status, "error.detail");
    const code = detail.code;

    if (status === 400) {
      return { code: "bad_request", server_code: typeof code === "string" ? code : "unknown" };
    }
    if (status === 403) {
      if (code === "item_limit_reached") {
        const itemLimit = countField(detail, "item_limit");
        const itemCount = countField(detail, "item_count");
        if (itemLimit === null || itemCount === null) return badResponse(status, "error.detail");
        return { code: "item_limit_reached", item_limit: itemLimit, item_count: itemCount };
      }
      if (code === "vault_limit_reached") {
        const vaultLimit = countField(detail, "vault_limit");
        const vaultCount = countField(detail, "vault_count");
        if (vaultLimit === null || vaultCount === null) return badResponse(status, "error.detail");
        return { code: "vault_limit_reached", vault_limit: vaultLimit, vault_count: vaultCount };
      }
      if (typeof code === "string") return { code: "forbidden", server_code: code };
      return badResponse(status, "error.detail");
    }
    if (status === 404) {
      if (code === "item_not_found") return { code: "item_not_found" };
      if (code === "vault_not_found") return { code: "vault_not_found" };
      return badResponse(status, "error.detail");
    }
    if (status === 409) {
      if (code !== "revision_conflict") return badResponse(status, "error.detail");
      const currentRevision = countField(detail, "current_revision");
      if (currentRevision === null) return badResponse(status, "error.detail");
      const current = conflictCurrent(detail);
      if (current === undefined) return badResponse(status, "error.detail");
      return { code: "revision_conflict", current_revision: currentRevision, current };
    }
    if (status === 413) {
      if (code === "item_too_large" || code === "name_too_large") {
        const maxBytes = countField(detail, "max_bytes");
        if (maxBytes === null) return badResponse(status, "error.detail");
        return code === "item_too_large"
          ? { code: "item_too_large", max_bytes: maxBytes }
          : { code: "name_too_large", max_bytes: maxBytes };
      }
      if (code === "storage_limit") {
        const usedBytes = countField(detail, "used_bytes");
        const limitBytes = countField(detail, "limit_bytes");
        if (usedBytes === null || limitBytes === null) return badResponse(status, "error.detail");
        return { code: "storage_limit", used_bytes: usedBytes, limit_bytes: limitBytes };
      }
      return badResponse(status, "error.detail");
    }
    return badResponse(status, "status");
  }

  async function request<T>(
    path: string,
    init: RequestInit,
    successStatuses: number[],
    onSuccess: (res: Response, body: unknown) => Promise<TransportResult<T>> | TransportResult<T>,
  ): Promise<TransportResult<T>> {
    const controller = new AbortController();
    // The timer covers the body read too: a server that sends headers and
    // then never finishes the body must not hang the call.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    let res: Response;
    try {
      res = await options.fetchFn(path, { ...init, signal: controller.signal });
    } catch {
      clearTimeout(timer);
      return { ok: false, refusal: { code: "network" } };
    }
    if (!(res instanceof Response)) {
      clearTimeout(timer);
      return { ok: false, refusal: badResponse(0, "response") };
    }
    if (!successStatuses.includes(res.status)) {
      const refusal = await refusalFor(res);
      clearTimeout(timer);
      if (refusal.code === "bad_response" && timedOut) return { ok: false, refusal: { code: "network" } };
      return { ok: false, refusal };
    }
    if (successStatuses.length === 1 && successStatuses[0] === 204) {
      clearTimeout(timer);
      return onSuccess(res, null);
    }
    const body = await readJson(res);
    clearTimeout(timer);
    if (!body.ok) {
      if (timedOut) return { ok: false, refusal: { code: "network" } };
      return { ok: false, refusal: badResponse(res.status, "body") };
    }
    return onSuccess(res, body.value);
  }

  return {
    listVaults() {
      return request(
        "/api/vaults",
        { method: "GET" },
        [200],
        (_res, body) => parsedToResult(parseVaultList(body), 200),
      );
    },

    createVault(input) {
      return request(
        "/api/vaults",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: input.name, name_dek_wrapped: input.name_dek_wrapped }),
        },
        [201],
        (_res, body) => parsedToResult(parseVault(body), 201),
      );
    },

    renameVault(vaultId, input) {
      requireVaultId(vaultId);
      return request(
        `/api/vaults/${vaultId}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: input.name, name_dek_wrapped: input.name_dek_wrapped }),
        },
        [200],
        (_res, body) => parsedToResult(parseVault(body), 200),
      );
    },

    deleteVault(vaultId) {
      requireVaultId(vaultId);
      return request<null>(
        `/api/vaults/${vaultId}`,
        { method: "DELETE" },
        [204],
        () => ({ ok: true, value: null }),
      );
    },

    pull(vaultId, since, limit) {
      requireVaultId(vaultId);
      requireSince(since);
      requireLimit(limit);
      return request(
        `/api/vaults/${vaultId}/changes?since=${since}&limit=${limit}`,
        { method: "GET" },
        [200],
        (_res, body) => parsedToResult(parseChangesPage(body, since), 200),
      );
    },

    getItem(vaultId, itemId) {
      requireVaultId(vaultId);
      requireItemId(itemId);
      return request(
        `/api/vaults/${vaultId}/items/${itemId}`,
        { method: "GET" },
        [200],
        (_res, body) => parsedToResult(parseItem(body), 200),
      );
    },

    putItem(vaultId, itemId, input) {
      requireVaultId(vaultId);
      requireItemId(itemId);
      requireExpectedRevision(input.expected_revision);
      requireWrapped(input.dek_wrapped);
      requireContainer(input.container);
      const form = new FormData();
      // The container's own bytes; the view cast is only for the BlobPart type.
      form.append("file", new Blob([input.container as unknown as BlobPart], { type: "application/octet-stream" }), "item.dxe");
      form.append("dek_wrapped", input.dek_wrapped);
      if (input.expected_revision >= 1) form.append("expected_revision", String(input.expected_revision));
      return request(
        `/api/vaults/${vaultId}/items/${itemId}`,
        { method: "PUT", body: form },
        [200, 201],
        (res, body) => {
          const meta = parseItemMeta(body);
          if (!meta.ok) return { ok: false, refusal: badResponse(res.status, meta.where) };
          if (meta.value.id !== itemId) return { ok: false, refusal: badResponse(res.status, "meta.id") };
          if (meta.value.deleted !== false) return { ok: false, refusal: badResponse(res.status, "meta.deleted") };
          return { ok: true, value: { created: res.status === 201, meta: meta.value } };
        },
      );
    },

    deleteItem(vaultId, itemId, expectedRevision) {
      requireVaultId(vaultId);
      requireItemId(itemId);
      requireExpectedRevision(expectedRevision);
      return request(
        `/api/vaults/${vaultId}/items/${itemId}?expected_revision=${expectedRevision}`,
        { method: "DELETE" },
        [200],
        (res, body) => {
          const meta = parseItemMeta(body);
          if (!meta.ok) return { ok: false, refusal: badResponse(res.status, meta.where) };
          if (meta.value.deleted !== true) return { ok: false, refusal: badResponse(res.status, "meta.deleted") };
          return { ok: true, value: meta.value };
        },
      );
    },
  };
}
