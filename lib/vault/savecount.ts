/**
 * The save count.
 * Spec: docs/vault-item-format.md section 9 — base 10, no sign, no leading
 * zero, no underscore, no point, no exponent, at most 9,007,199,254,740,991.
 */

/** 2^53 − 1: the largest count a version may carry. */
export const MAX_SAVE_COUNT = 9007199254740991;

const COUNT_FORM = /^[1-9][0-9]*$/;

export type SaveCountParse =
  | { ok: true; value: number }
  | { ok: false; code: "form" | "too-large" };

/** Parse the written form of `dx-save-count`. */
export function parseSaveCount(raw: string): SaveCountParse {
  if (!COUNT_FORM.test(raw)) return { ok: false, code: "form" };
  const value = Number(raw);
  if (value > MAX_SAVE_COUNT) return { ok: false, code: "too-large" };
  return { ok: true, value };
}
