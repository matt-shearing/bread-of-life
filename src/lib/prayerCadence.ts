/**
 * Humane prayer cadence helpers ("daily" | "weekly" | "monthly").
 *
 * Pure and Dexie-free (only imports ./day.ts) so scripts/test-prayer-cadence.mjs
 * runs directly under Node and TodayCard / PrayThrough / PrayersPage share one
 * source of truth.
 *
 * Backward compatible: existing prayers with `remind: true` and no `cadence`
 * behave as `"daily"`.
 */
import { localDayKey, localDayNumber } from "./day.ts";

export type PrayerCadence = "daily" | "weekly" | "monthly";

export interface PrayerCadenceLike {
  status: string;
  remind?: boolean;
  cadence?: PrayerCadence;
  dayOfWeek?: number; // 0 (Sunday) .. 6 (Saturday)
  dayOfMonth?: number; // 1 .. 31
  lastPrayedAt: number | null;
  createdAt?: number;
}

export const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const WEEKDAY_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** Normalize cadence; omitted or unknown values default to "daily". */
export function normalizeCadence(raw: unknown): PrayerCadence {
  return raw === "weekly" || raw === "monthly" ? raw : "daily";
}

/** Resolve weekday 0..6, falling back to `fallbackTs`'s local weekday. */
export function resolveDayOfWeek(dayOfWeek: number | undefined, fallbackTs: number): number {
  if (typeof dayOfWeek === "number" && Number.isInteger(dayOfWeek) && dayOfWeek >= 0 && dayOfWeek <= 6) {
    return dayOfWeek;
  }
  return new Date(fallbackTs).getDay();
}

/** Resolve day-of-month 1..31, falling back to `fallbackTs`'s local day-of-month. */
export function resolveDayOfMonth(dayOfMonth: number | undefined, fallbackTs: number): number {
  if (typeof dayOfMonth === "number" && Number.isInteger(dayOfMonth) && dayOfMonth >= 1 && dayOfMonth <= 31) {
    return dayOfMonth;
  }
  return new Date(fallbackTs).getDate();
}

/** Number of days in the given local year + 0-based month (0 = January). */
export function daysInLocalMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate();
}

/**
 * True if this prayer is scheduled to surface today and has not yet been prayed for today.
 *
 * - Non-active or `remind` off → false.
 * - Already prayed on `localDayKey(now)` → false.
 * - `"daily"` (or unset `cadence`) → true.
 * - `"weekly"` → true on the configured local weekday (`dayOfWeek`, 0=Sun..6=Sat).
 * - `"monthly"` → true on `Math.min(dayOfMonth, lastDayOfThisMonth)` so 29/30/31
 *   still surface on the final day of shorter months (e.g. Feb 28/29, Apr 30).
 */
export function isPrayerDueToday(prayer: PrayerCadenceLike, now: number = Date.now()): boolean {
  if (prayer.status !== "active" || !prayer.remind) return false;
  if (prayer.lastPrayedAt != null && localDayKey(prayer.lastPrayedAt) === localDayKey(now)) {
    return false;
  }

  const cadence = normalizeCadence(prayer.cadence);
  if (cadence === "daily") return true;

  const d = new Date(now);
  const fallbackTs = prayer.createdAt ?? now;

  if (cadence === "weekly") {
    const targetDow = resolveDayOfWeek(prayer.dayOfWeek, fallbackTs);
    return d.getDay() === targetDow;
  }

  // monthly
  const targetDom = resolveDayOfMonth(prayer.dayOfMonth, fallbackTs);
  const effectiveDom = Math.min(targetDom, daysInLocalMonth(d.getFullYear(), d.getMonth()));
  return d.getDate() === effectiveDom;
}

/** English ordinal for 1..31 ("1st", "2nd", "3rd", "11th", "21st", ...). */
export function ordinal(n: number): string {
  const abs = Math.abs(Math.trunc(n));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${abs}th`;
  switch (abs % 10) {
    case 1:
      return `${abs}st`;
    case 2:
      return `${abs}nd`;
    case 3:
      return `${abs}rd`;
    default:
      return `${abs}th`;
  }
}

/** Short human label for a prayer's reminder cadence (empty string when `remind` is off). */
export function formatCadenceLabel(
  prayer: Pick<PrayerCadenceLike, "remind" | "cadence" | "dayOfWeek" | "dayOfMonth" | "createdAt">,
  now: number = Date.now(),
): string {
  if (!prayer.remind) return "";
  const cadence = normalizeCadence(prayer.cadence);
  const fallbackTs = prayer.createdAt ?? now;
  if (cadence === "daily") return "Daily";
  if (cadence === "weekly") {
    return `Weekly · ${WEEKDAY_SHORT[resolveDayOfWeek(prayer.dayOfWeek, fallbackTs)]}`;
  }
  return `Monthly · ${ordinal(resolveDayOfMonth(prayer.dayOfMonth, fallbackTs))}`;
}

/** Whole local calendar days since the prayer was last prayed (or created if never prayed). */
export function daysSinceLastPrayed(
  prayer: Pick<PrayerCadenceLike, "lastPrayedAt" | "createdAt">,
  now: number = Date.now(),
): number {
  const ref = prayer.lastPrayedAt ?? prayer.createdAt ?? now;
  return Math.max(0, localDayNumber(now) - localDayNumber(ref));
}

/** True if an active prayer has not been prayed for in at least `minDays` local days. */
export function isLongUnprayed(
  prayer: Pick<PrayerCadenceLike, "status" | "lastPrayedAt" | "createdAt">,
  now: number = Date.now(),
  minDays = 14,
): boolean {
  if (prayer.status !== "active") return false;
  if (prayer.lastPrayedAt != null && localDayKey(prayer.lastPrayedAt) === localDayKey(now)) {
    return false;
  }
  return daysSinceLastPrayed(prayer, now) >= minDays;
}

/**
 * Pick up to `limit` active prayers that haven't been prayed for in `minDays`+ days
 * and aren't already in today's due queue, ordered longest-waiting first.
 */
export function pickGentleNudges<T extends PrayerCadenceLike & { id: string }>(
  prayers: readonly T[],
  excludeIds: ReadonlySet<string>,
  now: number = Date.now(),
  limit = 2,
  minDays = 14,
): T[] {
  if (limit <= 0) return [];
  return prayers
    .filter((p) => !excludeIds.has(p.id) && isLongUnprayed(p, now, minDays))
    .sort(
      (a, b) =>
        (a.lastPrayedAt ?? 0) - (b.lastPrayedAt ?? 0) ||
        (a.createdAt ?? 0) - (b.createdAt ?? 0),
    )
    .slice(0, limit);
}
