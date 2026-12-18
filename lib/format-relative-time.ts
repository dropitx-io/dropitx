/**
 * Relative times for the vault pages ("2 min ago", "Yesterday", "17 Dec
 * 2026"). Pure: both times in, words out. A time in the future is "Just
 * now".
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const dateFormatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function formatRelativeTime(fromMs: number, nowMs: number): string {
  const diff = nowMs - fromMs;
  if (diff < 45 * 1000) return "Just now";
  if (diff < HOUR_MS) return `${Math.max(1, Math.floor(diff / MINUTE_MS))} min ago`;
  if (diff < DAY_MS) return `${Math.floor(diff / HOUR_MS)} h ago`;
  if (diff < 2 * DAY_MS) return "Yesterday";
  if (diff < 7 * DAY_MS) return `${Math.floor(diff / DAY_MS)} days ago`;
  return dateFormatter.format(new Date(fromMs));
}
