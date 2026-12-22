/**
 * Types of the vault API transport.
 * Shapes follow dropitx-api `docs/API.md`, section "Internal — Encrypted
 * vaults and sync" (main 39ffc39) and `app/internal/vaults.py`.
 *
 * Every API or network failure is a value (`Refusal`), never a throw. A
 * refusal never holds a response body, a header value, a URL, ciphertext or
 * a wrapped key: codes, numbers and ids only. The one exception is
 * `revision_conflict`'s `current`, which is the server's own item so the
 * caller can merge against it; it comes from the answer, never from what
 * this client sent.
 */

export interface VaultDto {
  id: string;
  /** Standard base64 of a DXE1 container, or null. Set together with name_dek_wrapped. */
  name: string | null;
  /** 80 characters of base64url, or null. */
  name_dek_wrapped: string | null;
  cursor: number;
  created_at: string;
  updated_at: string;
}

export interface ItemMetaDto {
  id: string;
  revision: number;
  seq: number;
  deleted: boolean;
  enc_version: number;
  size_bytes: number;
  created_at: string;
  updated_at: string;
}

/** A full item. On a tombstone blob and dek_wrapped are both null. */
export interface ItemDto extends ItemMetaDto {
  dek_wrapped: string | null;
  blob: Uint8Array | null;
}

export interface ChangesPage {
  items: ItemDto[];
  cursor: number;
  has_more: boolean;
}

export type ConflictCurrent =
  /** The full current item. A tombstone is an item whose blob and dek_wrapped are null. */
  | { kind: "item"; item: ItemDto }
  /** The server could add only the metadata (vaults.py, _revision_conflict): fetch the item with getItem. */
  | { kind: "meta"; meta: ItemMetaDto }
  /** The server has no row with this id. current_revision is 0. */
  | null;

export type Refusal =
  | { code: "revision_conflict"; current_revision: number; current: ConflictCurrent }
  | { code: "item_limit_reached"; item_limit: number; item_count: number }
  | { code: "vault_limit_reached"; vault_limit: number; vault_count: number }
  | { code: "item_too_large"; max_bytes: number }
  | { code: "name_too_large"; max_bytes: number }
  | { code: "storage_limit"; used_bytes: number; limit_bytes: number }
  | { code: "item_not_found" }
  | { code: "vault_not_found" }
  | { code: "rate_limited"; retry_after: number }
  | { code: "bad_request"; server_code: string }
  | { code: "unauthorized" }
  | { code: "forbidden"; server_code: string }
  | { code: "network" }
  | { code: "server_error"; status: number }
  | { code: "bad_response"; status: number; where: string };

export type TransportResult<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };

export interface PutOutcome {
  /** True when the server created the item (201), false when it replaced one (200). */
  created: boolean;
  meta: ItemMetaDto;
}

export interface VaultTransport {
  listVaults(): Promise<TransportResult<{ vaults: VaultDto[]; vault_limit: number }>>;
  createVault(input: { name: string | null; name_dek_wrapped: string | null }): Promise<TransportResult<VaultDto>>;
  renameVault(vaultId: string, input: { name: string | null; name_dek_wrapped: string | null }): Promise<TransportResult<VaultDto>>;
  deleteVault(vaultId: string): Promise<TransportResult<null>>;
  /** GET /api/vaults/{id}/changes?since=<since>&limit=<limit> */
  pull(vaultId: string, since: number, limit: number): Promise<TransportResult<ChangesPage>>;
  /** GET /api/vaults/{id}/items/{itemId} */
  getItem(vaultId: string, itemId: string): Promise<TransportResult<ItemDto>>;
  putItem(vaultId: string, itemId: string, input: {
    container: Uint8Array;
    dek_wrapped: string;
    /** 0 creates the item. 1 or more replaces the item at that revision. */
    expected_revision: number;
  }): Promise<TransportResult<PutOutcome>>;
  deleteItem(vaultId: string, itemId: string, expected_revision: number): Promise<TransportResult<ItemMetaDto>>;
}
