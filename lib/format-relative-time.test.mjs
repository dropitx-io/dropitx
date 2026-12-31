// The relative time words (brief 1.5): F1 to F6. Both times are plain ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatRelativeTime } from "./format-relative-time.ts";

const NOW = 1_000_000_000_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

test("F1: under 45 seconds, and a time in the future, are Just now", () => {
  assert.equal(formatRelativeTime(NOW - 44_000, NOW), "Just now");
  assert.equal(formatRelativeTime(NOW, NOW), "Just now");
  assert.equal(formatRelativeTime(NOW + 5 * MINUTE, NOW), "Just now");
  assert.equal(formatRelativeTime(NOW - 45_000, NOW), "1 min ago", "45 seconds and more are minutes");
});

test("F2: under an hour is N min ago", () => {
  assert.equal(formatRelativeTime(NOW - 2 * MINUTE, NOW), "2 min ago");
  assert.equal(formatRelativeTime(NOW - 59 * MINUTE, NOW), "59 min ago");
});

const at = (year, month, day, hour, minute) => new Date(year, month, day, hour, minute, 0, 0).getTime();

test("F3: N h ago holds only on the same calendar day", () => {
  const now = at(2026, 11, 18, 23, 30);
  assert.equal(formatRelativeTime(at(2026, 11, 18, 0, 30), now), "23 h ago", "23:30 against 00:30 is the same day");
  assert.equal(formatRelativeTime(at(2026, 11, 18, 22, 30), now), "1 h ago");
  // 47 hours back crosses two calendar days: not Yesterday, not the same day.
  const morning = at(2026, 11, 18, 9, 0);
  assert.equal(formatRelativeTime(at(2026, 11, 16, 10, 0), morning), "2 days ago");
});

test("F4: the day before is Yesterday, by the calendar", () => {
  const now = at(2026, 11, 18, 9, 0);
  assert.equal(formatRelativeTime(at(2026, 11, 17, 9, 0), now), "Yesterday");
  assert.equal(formatRelativeTime(at(2026, 11, 17, 23, 30), now), "Yesterday", "9 hours and a half back is still yesterday");
  assert.equal(formatRelativeTime(at(2026, 11, 16, 9, 1), now), "2 days ago", "one calendar day more is not Yesterday");
});

test("F7: Yesterday follows the calendar day, not the 24 hours", () => {
  // Friday 09:00: 20 hours back is Thursday 13:00 — Yesterday.
  const fridayMorning = at(2026, 11, 18, 9, 0);
  assert.equal(formatRelativeTime(fridayMorning - 20 * HOUR, fridayMorning), "Yesterday");
  assert.equal(formatRelativeTime(fridayMorning - 25 * HOUR, fridayMorning), "Yesterday", "Thursday 08:00 is still yesterday");
  // At 01:00, two hours back is yesterday evening.
  const night = at(2026, 11, 18, 1, 0);
  assert.equal(formatRelativeTime(night - 2 * HOUR, night), "Yesterday");
});

test("F8: the days of 'N days ago' are calendar days", () => {
  const now = at(2026, 11, 18, 9, 0);
  assert.equal(formatRelativeTime(now - 47 * HOUR, now), "2 days ago", "47 hours back at 09:00 is not Yesterday");
  assert.equal(formatRelativeTime(at(2026, 11, 16, 9, 1), now), "2 days ago", "a minute past midnight of two days ago");
  assert.equal(formatRelativeTime(at(2026, 11, 12, 9, 0), now), "6 days ago");
});

test("F5: under 7 days is N days ago", () => {
  assert.equal(formatRelativeTime(NOW - 2 * DAY, NOW), "2 days ago");
  assert.equal(formatRelativeTime(NOW - 6 * DAY, NOW), "6 days ago");
});

test("F6: 7 days and more is the date", () => {
  const from = Date.UTC(2026, 11, 17, 9, 30, 0);
  const now = Date.UTC(2026, 11, 24, 9, 30, 0);
  assert.equal(formatRelativeTime(from, now), "17 Dec 2026");
  assert.equal(formatRelativeTime(Date.UTC(2027, 0, 3, 8, 0, 0), Date.UTC(2027, 0, 10, 8, 0, 0)), "3 Jan 2027");
});
