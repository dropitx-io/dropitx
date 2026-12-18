# DXE1 — the DropItX encrypted envelope, version 1

Status: fixed contract for Stage 1 (15 Dec 2026; on 16 Dec 2026 the product passphrase minimum was raised from 12 to 15 code points — no byte layout and no constant of this format changed). Owner of changes: the dropitx maintainers. Do not change a byte layout or a constant in a PR without a new version number and the maintainers' written OK.

Two code bases implement this format and must produce identical bytes:
`dropitx-io/dropitx` (web, `lib/crypto/`) and `dropitx-io/dropitx-cli` (`src/crypto/`).
The independent reference is `dxe1_reference.py` (Python, `cryptography`); it generated `dxe1-vectors.json`. Every implementation must pass every vector.

## 1. What it does

- A **data key (DEK)**, 32 random bytes, encrypts one version of one item (a page, a file, a note).
- The DEK travels in the share link: `#key=<base64url>` after the URL. Browsers never send the fragment.
- The DEK is also **wrapped for the owner** under the owner's **item wrap key**, and stored next to the ciphertext, so the owner can open the item on any device after unlocking an **account key** with a passphrase.
- The **account key** is a 32-byte random **master key (MK)**, wrapped under a key derived from the passphrase and under a key derived from a **recovery code**. The server stores only the two wrapped copies and public KDF parameters. It never sees MK, a DEK, the passphrase or the recovery code.
- Content is cut into chunks; each chunk is sealed with AES-256-GCM and bound to its position, so a chunk cannot be dropped, reordered or swapped.

```
passphrase --PBKDF2-SHA256(600k)--> PMK --HKDF--> KEK_pass --wrap--> MK
recovery code (15 random bytes) ------------------HKDF--> KEK_rec  --wrap--> MK
MK -------------------------------------------------HKDF--> K_item  --wrap--> DEK (one per item version)
DEK ------------------------------------------------AES-256-GCM, chunked--> container
```

Changing the passphrase re-wraps MK only. Losing the passphrase is recovered with the recovery code. Losing both loses the items: there is no server recovery.

## 2. Primitives and constants

Only what Web Crypto offers in every supported browser and in Node 20 and 22: AES-GCM, PBKDF2, HKDF, SHA-256. No WASM, no third-party crypto library.

| Name | Value |
|---|---|
| MAGIC | ASCII `DXE1` |
| KEY_LEN | 32 bytes (AES-256) |
| IV_LEN | 12 bytes, random (CSPRNG), never reused under one key. Bound: NIST SP 800-38D §8.3 allows at most 2^32 random IVs per key; this format allows at most 51,200 chunks per data key (50 MiB at the 1 KiB minimum chunk) and far fewer wraps per account |
| TAG_LEN | 16 bytes (128-bit GCM tag) |
| DEFAULT_CHUNK | 1,048,576 bytes |
| MIN_CHUNK / MAX_CHUNK | 1,024 / 1,048,576 bytes |
| PBKDF2_ITERATIONS | 600,000 (PBKDF2-HMAC-SHA256, OWASP minimum) |
| SALT_LEN | 16 bytes |
| RECOVERY_SECRET_LEN | 15 bytes (120 bits) |
| MAX_META_LEN | 16,384 bytes |
| DEFAULT_MAX_PLAIN | 52,428,800 bytes (50 MiB): the reader guard and the Stage 1 product cap. Tests that need more pass `maxPlainSize` explicitly |
| MAX_ITERATIONS | 10,000,000 (the server's ceiling for `kdf_iterations`; a record above it is `BAD_FORMAT`, so a hostile record cannot pin a CPU core) |
| Randomness | `crypto.getRandomValues` only (Node: `crypto.getRandomValues` from `node:crypto` or the global `crypto`) |

Every HKDF in this format uses SHA-256, outputs 32 bytes, and uses the **account salt** as its salt.

Info strings (UTF-8, no trailing NUL): `"DXE1 account kek passphrase"`, `"DXE1 account kek recovery"`, `"DXE1 item wrap"`.

## 3. Encodings

- **base64url**: RFC 4648 section 5, no `=` padding, canonical. Decoders reject `=`, whitespace, characters outside `A-Z a-z 0-9 - _`, a length of 4k+1, and non-canonical trailing bits (re-encoding the decoded bytes must reproduce the input).
- **hex**: lowercase.
- **Recovery code**: Crockford base32 of the 15-byte secret, big-endian, 5 bits per symbol, most significant first, alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O, U). 24 symbols, shown as six groups of four joined by `-`: `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. Decoding: drop spaces and hyphens, upper-case, map `O o → 0` and `I i L l → 1`, then require exactly 24 symbols from the alphabet.
- **Passphrase**: Unicode Normalization Form **NFC**, then UTF-8. Policy function (not the KDF): 8 to 128 code points, and no lone surrogate (UTF-8 would replace it, so two different passphrases would open one account). This is the format's floor only. The product policy on top of it (a minimum of 15 code points — the account passphrase has no second factor, and a password under 15 is weak without one — and refusal of passphrases found on a common-password list bundled with the app, never a network call) is enforced with the same minimum by the web app's account-key dialogs (web PR 4) and by the CLI (PR 6), before this function is reached.

## 4. Key derivation and wrapping

```
PMK      = PBKDF2-HMAC-SHA256(utf8(NFC(passphrase)), account_salt, iterations, 32)
KEK_pass = HKDF-SHA256(ikm = PMK,            salt = account_salt, info = "DXE1 account kek passphrase", 32)
KEK_rec  = HKDF-SHA256(ikm = recovery_secret, salt = account_salt, info = "DXE1 account kek recovery",   32)
K_item   = HKDF-SHA256(ikm = MK,              salt = account_salt, info = "DXE1 item wrap",              32)
```

**wrap(kek, key, context)**: `iv` = 12 random bytes; `ct` = AES-256-GCM(kek, iv, key, aad = context) including the 16-byte tag. Output is `iv || ct` (60 bytes for a 32-byte key). Unwrap reverses it; a tag failure is an error and returns nothing.

| Wrapped value | kek | key | context (bytes) |
|---|---|---|---|
| `mk_wrapped_pass` | KEK_pass | MK | `"DXE1 wrap account"` |
| `mk_wrapped_recovery` | KEK_rec | MK | `"DXE1 wrap account-recovery"` |
| `dek_wrapped_owner` | K_item | DEK | `"DXE1 wrap item" || SHA-256(container)` |

The item context contains the hash of the whole container, so a wrapped DEK opens exactly one ciphertext: swapping in another container, or moving a wrapped DEK to another item, fails.

`mk_wrapped_pass` is also the passphrase **verifier**: the passphrase is right when MK unwraps.

**Draw order** (so vectors can replay the random source):
- `createAccount`: account_salt (16), recovery_secret (15), MK (32), iv for `mk_wrapped_pass` (12), iv for `mk_wrapped_recovery` (12).
- `encryptItem`: DEK (32), then one iv (12) per chunk in order.
- `wrapItemKey`: one iv (12).
- `wrapKey` on its own: one iv (12).

## 5. Container byte layout

```
H          = "DXE1" || u32be(chunk_size) || u64be(plain_len)            (16 bytes, clear)
P          = u32be(meta_len) || meta_utf8 || content                     (the plaintext)
chunk i    = P[i * chunk_size : (i + 1) * chunk_size]
count      = max(1, ceil(plain_len / chunk_size))
aad_i      = H || u32be(i) || (0x01 if i is the last chunk else 0x00)
ct_i       = AES-256-GCM(DEK, iv_i, chunk_i, aad_i) with the 16-byte tag appended
container  = H || for each chunk: u32be(12 + len(chunk_i) + 16) || iv_i || ct_i
```

- `chunk_size` is 1,048,576 in product code. Smaller values (down to 1,024) exist for tests and small-memory callers; the reader accepts 1,024 to 1,048,576.
- The clear header carries structure only: version, chunk size, total length. Names, types and content are inside the encrypted plaintext.
- `meta` is JSON with exactly these keys: `{"v":1,"id":"<id>","name":"<string>","mime":"<type/subtype>","kind":"text"|"binary"}` — with one key optional: `id` may be absent. When it is present it is the id of the item (vault-item-format section 2): a string of 1 to 64 characters, each a digit, a lower-case ASCII letter or `-`; anything else is `BAD_FORMAT`. A version that carries no `id`, or an `id` that is not the id it came under, is not a version of that item. `name` is the file name or document title shown after unlocking (0 to 1,024 code points). `mime` is lower-case and matches `^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$`. Readers ignore unknown keys and reject anything else.

**Reading, in this order, before any cryptography or large allocation:**
1. Length at least 16 + 4 + 12 + 16, and magic `DXE1`. Otherwise `UNSUPPORTED_VERSION` (magic differs) or `BAD_FORMAT`.
2. `chunk_size` in range; `plain_len` at most the caller's limit (default DEFAULT_MAX_PLAIN). Otherwise `BAD_FORMAT` or `TOO_LARGE`.
3. Compute `count` and the exact expected container length in closed form: `16 + plain_len + 32 × count` (32 = 4-byte length prefix + 12-byte IV + 16-byte tag per chunk). Never iterate over `count` to reach this check: a forged header may claim 2^40 bytes. A different length is `CORRUPT`.
4. Each declared chunk length equals `12 + len(chunk_i) + 16`. Otherwise `CORRUPT`.
5. Decrypt every chunk with its own aad. Any failure is `DECRYPT_FAILED` (wrong key or changed bytes; the reader does not try to tell which).
6. Parse the plaintext: `meta_len` at most MAX_META_LEN and `4 + meta_len <= plain_len`; UTF-8 strict; a JSON object as defined above. Otherwise `BAD_FORMAT`.

## 6. Link fragment

- Fragment text is `key=<base64url(DEK)>`: `key=` then 43 characters that decode to exactly 32 bytes.
- `withKeyFragment(url, dek)` appends or replaces the fragment. `parseKeyFragment(hash)` reads `#key=...` or `key=...` and returns 32 bytes or null. `stripFragment(url)` returns the URL without any fragment, for showing or logging an address.

## 7. Errors

One error class, `CryptoError`, with a `code`: `BAD_FORMAT`, `UNSUPPORTED_VERSION`, `TOO_LARGE`, `CORRUPT`, `DECRYPT_FAILED`, `WRONG_PASSPHRASE`, `WRONG_RECOVERY_CODE`. Messages are fixed strings for the code. They never include key bytes, passphrase text or plaintext.

## 8. TypeScript module contract

Same file names and exports in both repositories.

```
crypto/bytes.ts      b64urlEncode b64urlDecode hexEncode hexDecode utf8Encode utf8Decode concatBytes equalBytes wipe
crypto/errors.ts     CryptoError, CryptoErrorCode
crypto/recovery.ts   recoveryCodeFromSecret recoverySecretFromCode
crypto/account.ts    normalizePassphrase isAcceptablePassphrase derivePassphraseKek deriveRecoveryKek
                     deriveItemWrapKey wrapKey unwrapKey createAccount unlockAccount recoverAccount
                     rewrapAccountPassphrase newRecoveryWrap
                     WRAP_CONTEXT_ACCOUNT WRAP_CONTEXT_RECOVERY wrapContextItem PBKDF2_ITERATIONS MAX_ITERATIONS
crypto/item.ts       encryptItem decryptItem containerCommitment wrapItemKey unwrapItemKey
                     DEFAULT_CHUNK MIN_CHUNK MAX_CHUNK MAX_META_LEN DEFAULT_MAX_PLAIN validateItemMeta
crypto/link.ts       withKeyFragment parseKeyFragment stripFragment dataKeyToFragment
crypto/index.ts      re-exports everything above
```

Signatures (Uint8Array everywhere for bytes; `Rng = (n: number) => Uint8Array`; every function that needs randomness takes `rng?: Rng`, default `crypto.getRandomValues`):

```ts
normalizePassphrase(p: string): string
isAcceptablePassphrase(p: string): boolean            // 8..128 code points after NFC, and no lone surrogate
derivePassphraseKek(passphrase: string, salt: Uint8Array, iterations = PBKDF2_ITERATIONS): Promise<Uint8Array>
deriveRecoveryKek(recoverySecret: Uint8Array, salt: Uint8Array): Promise<Uint8Array>
deriveItemWrapKey(masterKey: Uint8Array, salt: Uint8Array): Promise<Uint8Array>
wrapKey(kek: Uint8Array, keyToWrap: Uint8Array, context: Uint8Array, rng?: Rng): Promise<Uint8Array>
unwrapKey(kek: Uint8Array, wrapped: Uint8Array, context: Uint8Array): Promise<Uint8Array>   // WRONG_PASSPHRASE / WRONG_RECOVERY_CODE come from the callers below. A wrap that is not 60 bytes, or that does not hold a 32-byte key, is CORRUPT
createAccount(passphrase: string, rng?: Rng): Promise<AccountMaterial>                     // throws BAD_FORMAT if !isAcceptablePassphrase
unlockAccount(passphrase: string, salt: Uint8Array, mkWrappedPass: Uint8Array, iterations?: number): Promise<Uint8Array>   // WRONG_PASSPHRASE. BAD_FORMAT, before any derivation, when salt is not 16 bytes or iterations is present outside PBKDF2_ITERATIONS..MAX_ITERATIONS (NaN, non-integer, too low, too high): a weakened or hostile record fails closed
recoverAccount(recoveryCode: string, salt: Uint8Array, mkWrappedRecovery: Uint8Array): Promise<Uint8Array>                // WRONG_RECOVERY_CODE; a malformed code or a salt that is not 16 bytes is BAD_FORMAT. The recovery secret is wiped in a finally block
rewrapAccountPassphrase(masterKey: Uint8Array, newPassphrase: string, salt: Uint8Array, rng?: Rng, iterations = PBKDF2_ITERATIONS): Promise<Uint8Array>   // a new mk_wrapped_pass for the same master key, derived at `iterations` — the caller sends the same count it stores. BAD_FORMAT, before any derivation, on an unacceptable passphrase, a master key that is not 32 bytes, a salt that is not 16 bytes, or iterations outside PBKDF2_ITERATIONS..MAX_ITERATIONS (NaN, non-integer, too low, too high). The KEK is wiped in a finally block
newRecoveryWrap(masterKey: Uint8Array, salt: Uint8Array, rng?: Rng): Promise<{ recoveryCode: string; mkWrappedRecovery: Uint8Array }>   // a fresh 15-byte secret from rng and its derived code. BAD_FORMAT on a master key that is not 32 bytes or a salt that is not 16 bytes. The secret and the KEK are wiped in a finally block; only the code leaves the module

interface AccountMaterial { salt; recoveryCode; masterKey; mkWrappedPass; mkWrappedRecovery }  // all Uint8Array except recoveryCode: string. The raw recovery secret is not returned: the code is derived from it and it is wiped. createAccount wipes its intermediates (PMK, both KEKs, the recovery secret) on success and on error

interface ItemMeta { v: 1; id?: string; name: string; mime: string; kind: "text" | "binary" }  // id: optional; when present, 1..64 of [0-9a-z-]
interface EncryptedItem { container: Uint8Array; dataKey: Uint8Array; meta: ItemMeta }

encryptItem(plaintext: Uint8Array, meta: ItemMeta, rng?: Rng, opts?: { chunkSize?: number; maxPlainSize?: number }): Promise<EncryptedItem>   // TOO_LARGE when plain_len (the 4-byte meta length, the meta and the plaintext) exceeds maxPlainSize (default DEFAULT_MAX_PLAIN): the writer guard equals the reader guard, checked before the body is built
decryptItem(container: Uint8Array, dataKey: Uint8Array, opts?: { maxPlainSize?: number }): Promise<{ meta: ItemMeta; plaintext: Uint8Array }>   // maxPlainSize must be a non-negative safe integer, else BAD_FORMAT
containerCommitment(container: Uint8Array): Promise<Uint8Array>       // SHA-256
wrapItemKey(container: Uint8Array, dataKey: Uint8Array, itemWrapKey: Uint8Array, rng?: Rng): Promise<Uint8Array>
unwrapItemKey(container: Uint8Array, wrappedDataKey: Uint8Array, itemWrapKey: Uint8Array): Promise<Uint8Array>   // DECRYPT_FAILED
validateItemMeta(meta: unknown): ItemMeta                              // BAD_FORMAT
// Every key argument of the five functions above (encryptItem, decryptItem, wrapItemKey, unwrapItemKey, withKeyFragment) must be 32 bytes, else BAD_FORMAT: a wrong-length key never reaches SubtleCrypto, so no raw DOMException leaves the module.
withKeyFragment(url: string, key: Uint8Array): string                   // BAD_FORMAT unless the key is 32 bytes
```

Rules for the code: TypeScript strict, no `any`, no new dependency, no top-level reference to `window` or `document` (the module also runs in Node and in tests). Keys are imported into SubtleCrypto as **non-extractable** `CryptoKey` objects; the raw bytes a function returns stay in the caller's memory. The 64-bit length uses `BigInt` with `DataView.setBigUint64` / `getBigUint64`, then a `Number.MAX_SAFE_INTEGER` check.

## 9. Tests every implementation carries

1. **Vectors**: `dxe1-vectors.json` is committed unchanged next to the tests, and one test asserts every value: account derivation (also with the NFD spelling of the passphrase), recovery code both ways, `createAccount` with the recorded random stream, unlock, recover, every container (encrypt with the recorded stream and decrypt), the item wrap both ways, the commitment, the fragment.
2. **Round trip**: sizes 0, 1, 1,023, 1,024, 1,025 and 5,000 bytes with chunk size 1,024, and 1,048,577 bytes with the default chunk size (two chunks).
3. **Tampering**: flip one byte in each of the header fields, an iv, a ciphertext body and a length prefix; truncate by one byte; append one byte; swap two chunks. Every case throws `CryptoError` and returns no plaintext. A wrong DEK throws `DECRYPT_FAILED`.
4. **Guards before allocation**: a header that claims 2^40 plain bytes with a 200-byte container, `chunk_size` 1,023 and 1,048,577, `plain_len` above the caller's limit.
5. **Meta**: invalid JSON, `v` not 1, a missing key, an upper-case or pattern-failing `mime`, `name` over 1,024 code points, `kind` not `text` or `binary`.
6. **Wraps**: wrong passphrase and wrong recovery code (including one symbol changed, and `U` in the code), a changed byte in a wrapped MK or DEK, a wrapped DEK presented with another container.
7. **Determinism**: the same random stream gives the same container twice.
8. **Record and input guards**: salt of any length other than 16; iterations 599,999, 10,000,001, NaN, 1.5; a wrap of 59 and 61 bytes; a wrap that holds a 31-byte key; a passphrase with a lone surrogate; a non-canonical base64url value (non-zero trailing bits); a 15-byte data key on a shape-valid container; `maxPlainSize` of NaN, a negative number and a non-integer, on encrypt and on decrypt; a plaintext one byte over `DEFAULT_MAX_PLAIN` on encrypt, and one whose meta frame pushes `plain_len` one byte over the cap; a key of the wrong length in `withKeyFragment`, in `wrapItemKey` (both key arguments) and in `unwrapItemKey`. Each gives its `CryptoError` code and never another exception.

## 10. Rules for callers (UI and API code)

- The master key, data keys and passphrases live in JavaScript memory for the tab's lifetime only. Never write them to `localStorage`, `sessionStorage`, IndexedDB, a cookie, a URL other than the share link's `#key=`, an analytics property or a log line.
- Call `wipe` on key byte arrays when the account is locked or the tab unloads.
- JavaScript zeroing is best effort: a garbage-collected runtime may have copied a buffer. The module wipes its own intermediates; product copy must never promise that a key is unrecoverable from memory.
- A share page keeps `#key=` in the address bar (copy and reload need it) and must not call `clearKeyFromFragment`.
- Encrypted items are capped at 50 MiB of plaintext in Stage 1, on the client and on the server.
- The passphrase is typed by the user. The recovery code is shown once after the account key is created and is never shown again.
