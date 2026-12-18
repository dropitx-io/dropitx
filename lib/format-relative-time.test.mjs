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

test("F3: under 24 hours is N h ago", () => {
  assert.equal(formatRelativeTime(NOW - HOUR, NOW), "1 h ago");
  assert.equal(formatRelativeTime(NOW - 5 * HOUR, NOW), "5 h ago");
  assert.equal(formatRelativeTime(NOW - 23 * HOUR, NOW), "23 h ago");
});

test("F4: the day before is Yesterday", () => {
  assert.equal(formatRelativeTime(NOW - DAY, NOW), "Yesterday");
  assert.equal(formatRelativeTime(NOW - DAY - HOUR, NOW), "Yesterday");
  assert.equal(formatRelativeTime(NOW - 2 * DAY + 1, NOW), "Yesterday", "just under 48 hours");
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
