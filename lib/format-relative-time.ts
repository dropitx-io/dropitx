/**
 * Relative times for the vault pages ("2 min ago", "Yesterday", "17 Dec
 * 2026"). Pure: both times in, words out. A time in the future is "Just
 * now". "Yesterday" and the day count follow the calendar in local time
 * (round 1, F4), not the 24-hour blocks.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const dateFormatter = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** The calendar day of a time, as UTC midnight of the local date. */
function calendarDay(ms: number): number {
  const date = new Date(ms);
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

export function formatRelativeTime(fromMs: number, nowMs: number): string {
  const diff = nowMs - fromMs;
  if (diff < 45 * 1000) return "Just now";
  const days = Math.floor((calendarDay(nowMs) - calendarDay(fromMs)) / DAY_MS);
  if (days <= 0) {
    if (diff < HOUR_MS) return `${Math.max(1, Math.floor(diff / MINUTE_MS))} min ago`;
    return `${Math.floor(diff / HOUR_MS)} h ago`;
  }
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return dateFormatter.format(new Date(fromMs));
}
