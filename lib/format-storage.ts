/**
 * The dashboard storage line's numbers (PR 5), in decimal units of 1000, as the
 * plans promise them ("1 GB", "5 GB"). `lib/file-utils.ts` stays on its own units
 * for the file rows; nothing there is changed.
 */

const UNITS = ["bytes", "kB", "MB", "GB", "TB"] as const;

/**
 * `0 bytes`, `999 bytes`, `1 kB`, `1.2 MB`, `12 MB`, `1 GB`, `5 GB`:
 * below 10 of a unit one decimal, from 10 up none; a whole number under 1000
 * reads as bytes.
 */
export function formatStorageBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 bytes";
  if (n < 1000) return `${Math.round(n)} bytes`;
  let value = n;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const text = value >= 10 ? String(Math.round(value)) : trimTrailingZero(value.toFixed(1));
  return `${text} ${UNITS[unit]}`;
}

/** The one line above the share list: `12 MB of 1 GB used`. */
export function formatStorageLine(used: number, limit: number): string {
  return `${formatStorageBytes(used)} of ${formatStorageBytes(limit)} used`;
}

function trimTrailingZero(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}
