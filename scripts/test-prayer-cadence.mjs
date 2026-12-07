/**
 * Unit tests for humane prayer cadence scheduling and gentle 14+ day nudges.
 *
 * Run: node --test-reporter=spec scripts/test-prayer-cadence.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  daysSinceLastPrayed,
  formatCadenceLabel,
  isLongUnprayed,
  isPrayerDueToday,
  ordinal,
  pickGentleNudges,
} from "../src/lib/prayerCadence.ts";

/** Build a local noon timestamp for deterministic calendar-day assertions. */
function localNoon(year, month1Based, day) {
  return new Date(year, month1Based - 1, day, 12, 0, 0, 0).getTime();
}

test("backward compatibility: remind=true without cadence behaves as daily", () => {
  const now = localNoon(2026, 6, 15);
  const yesterday = localNoon(2026, 6, 14);
  const earlierToday = new Date(2026, 5, 15, 7, 30, 0, 0).getTime();

  assert.equal(isPrayerDueToday({ status: "active", remind: true, lastPrayedAt: null }, now), true);
  assert.equal(isPrayerDueToday({ status: "active", remind: true, lastPrayedAt: yesterday }, now), true);
  assert.equal(isPrayerDueToday({ status: "active", remind: true, lastPrayedAt: earlierToday }, now), false);
  assert.equal(isPrayerDueToday({ status: "active", remind: false, lastPrayedAt: null }, now), false);
  assert.equal(isPrayerDueToday({ status: "active", lastPrayedAt: null }, now), false);
  assert.equal(isPrayerDueToday({ status: "answered", remind: true, lastPrayedAt: null }, now), false);
  assert.equal(isPrayerDueToday({ status: "archived", remind: true, lastPrayedAt: null }, now), false);
});

test("weekly cadence surfaces only on the chosen weekday until prayed today", () => {
  // 2026-06-14 is Sunday (0), 2026-06-15 is Monday (1), 2026-06-17 is Wednesday (3)
  const sun = localNoon(2026, 6, 14);
  const mon = localNoon(2026, 6, 15);
  const wed = localNoon(2026, 6, 17);
  const wedMorning = new Date(2026, 5, 17, 6, 0, 0, 0).getTime();

  const p = {
    status: "active",
    remind: true,
    cadence: "weekly",
    dayOfWeek: 3, // Wednesday
    lastPrayedAt: null,
  };

  assert.equal(isPrayerDueToday(p, sun), false);
  assert.equal(isPrayerDueToday(p, mon), false);
  assert.equal(isPrayerDueToday(p, wed), true);
  assert.equal(isPrayerDueToday({ ...p, lastPrayedAt: wedMorning }, wed), false);
  assert.equal(isPrayerDueToday({ ...p, lastPrayedAt: sun }, wed), true);
});

test("monthly cadence surfaces on target day and clamps to shorter months", () => {
  const p15 = { status: "active", remind: true, cadence: "monthly", dayOfMonth: 15, lastPrayedAt: null };
  assert.equal(isPrayerDueToday(p15, localNoon(2026, 6, 14)), false);
  assert.equal(isPrayerDueToday(p15, localNoon(2026, 6, 15)), true);
  assert.equal(isPrayerDueToday(p15, localNoon(2026, 6, 16)), false);

  // 31st clamps to Feb 28 (non-leap), Feb 29 (leap), Apr 30, and Jan 31
  const p31 = { status: "active", remind: true, cadence: "monthly", dayOfMonth: 31, lastPrayedAt: null };
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 1, 31)), true);
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 1, 30)), false);
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 2, 28)), true);
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 2, 27)), false);
  assert.equal(isPrayerDueToday(p31, localNoon(2028, 2, 28)), false); // 2028 is leap year
  assert.equal(isPrayerDueToday(p31, localNoon(2028, 2, 29)), true);
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 4, 30)), true);
  assert.equal(isPrayerDueToday(p31, localNoon(2026, 4, 29)), false);
});

test("ordinal and formatCadenceLabel produce clean labels", () => {
  assert.equal(ordinal(1), "1st");
  assert.equal(ordinal(2), "2nd");
  assert.equal(ordinal(3), "3rd");
  assert.equal(ordinal(4), "4th");
  assert.equal(ordinal(11), "11th");
  assert.equal(ordinal(12), "12th");
  assert.equal(ordinal(13), "13th");
  assert.equal(ordinal(21), "21st");
  assert.equal(ordinal(22), "22nd");
  assert.equal(ordinal(23), "23rd");
  assert.equal(ordinal(31), "31st");

  assert.equal(formatCadenceLabel({ remind: false }), "");
  assert.equal(formatCadenceLabel({ remind: true }), "Daily");
  assert.equal(formatCadenceLabel({ remind: true, cadence: "daily" }), "Daily");
  assert.equal(formatCadenceLabel({ remind: true, cadence: "weekly", dayOfWeek: 0 }), "Weekly · Sun");
  assert.equal(formatCadenceLabel({ remind: true, cadence: "monthly", dayOfMonth: 22 }), "Monthly · 22nd");
});

test("isLongUnprayed and pickGentleNudges surface up to 2 prayers waiting 14+ days", () => {
  const now = localNoon(2026, 6, 30);
  const prayers = [
    { id: "recent", status: "active", remind: false, lastPrayedAt: localNoon(2026, 6, 25), createdAt: localNoon(2026, 1, 1) },
    { id: "in-due", status: "active", remind: true, lastPrayedAt: localNoon(2026, 5, 1), createdAt: localNoon(2026, 1, 1) },
    { id: "old-1", status: "active", remind: false, lastPrayedAt: localNoon(2026, 6, 1), createdAt: localNoon(2026, 2, 1) },
    { id: "never-old", status: "active", remind: false, lastPrayedAt: null, createdAt: localNoon(2026, 6, 10) },
    { id: "old-2", status: "active", remind: false, lastPrayedAt: localNoon(2026, 6, 15), createdAt: localNoon(2026, 3, 1) },
    { id: "answered", status: "answered", remind: false, lastPrayedAt: localNoon(2026, 1, 1), createdAt: localNoon(2026, 1, 1) },
  ];

  assert.equal(daysSinceLastPrayed(prayers[2], now), 29);
  assert.equal(isLongUnprayed(prayers[0], now, 14), false);
  assert.equal(isLongUnprayed(prayers[2], now, 14), true);
  assert.equal(isLongUnprayed(prayers[3], now, 14), true);
  assert.equal(isLongUnprayed(prayers[5], now, 14), false);

  const nudges = pickGentleNudges(prayers, new Set(["in-due"]), now, 2, 14);
  assert.deepEqual(
    nudges.map((p) => p.id),
    ["never-old", "old-1"],
  );
});
