/**
 * The one error type of the DXE1 module (spec: docs/e2ee-dxe1.md, section 7).
 * Messages are fixed strings per code and never contain key bytes, a passphrase or plaintext.
 */

export type CryptoErrorCode =
  | "BAD_FORMAT"
  | "UNSUPPORTED_VERSION"
  | "TOO_LARGE"
  | "CORRUPT"
  | "DECRYPT_FAILED"
  | "WRONG_PASSPHRASE"
  | "WRONG_RECOVERY_CODE";

const MESSAGES: Record<CryptoErrorCode, string> = {
  BAD_FORMAT: "Malformed or out-of-range DXE1 data.",
  UNSUPPORTED_VERSION: "Not a DXE1 version 1 envelope.",
  TOO_LARGE: "The envelope exceeds the caller's size limit.",
  CORRUPT: "The envelope does not match the structure its header declares.",
  DECRYPT_FAILED: "Decryption failed: wrong key or changed bytes.",
  WRONG_PASSPHRASE: "The account key did not unlock with this passphrase.",
  WRONG_RECOVERY_CODE: "The account key did not recover with this recovery code.",
};

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode) {
    super(MESSAGES[code]);
    this.name = "CryptoError";
    this.code = code;
  }
}
