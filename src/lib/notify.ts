import { db } from "@/db";
import { isDueToday } from "@/db/repos";
import { localDayKey } from "@/lib/day";
import { devotionDoneId } from "@/lib/devotionDone";
import { getAnyPlan, countVerses } from "@/data/plans";
import { useUI } from "@/store/ui";
import { readingStreak } from "@/lib/streak";
import { readingDaysFromDb } from "@/db/readingLog";
import { deepLinkFor, NOTIFICATION_ICON, toPluginPayload, type NativeNotification } from "@/lib/notifyPayload";
import {
  READING_DEEP_LINK,
  dueReadingReminders,
  minutesForVerses,
  planReadingReminders,
  type PlannedReminder,
  type ReadingReminderState,
} from "@/lib/readingReminders";
import { planDailyReminders, toNative, type DailyReminder, type PlannedDaily } from "@/lib/dailyReminders";
import { isMobile, isTauri, isTauriAndroid } from "./platform";

/**
 * Notifications. Two delivery paths:
 *
 * - **Android / iOS app** — real OS notifications via `@tauri-apps/plugin-notification`,
 *   registered as OS *schedules* so they fire when the app is closed. Tapping one opens
 *   the right screen. Every reminder (reading, devotional, memory, prayers) is a one-off
 *   notification over a short rolling window, re-planned whenever state changes
 *   (src/lib/readingReminders.ts, src/lib/dailyReminders.ts).
 * - **Desktop app and browser** — the plugin cannot schedule on desktop (it shows the
 *   notification immediately), so the in-app foreground checks below fire reminders
 *   while the app is open, through the plugin on desktop and the Web Notification API
 *   in a browser.
 */

const isAndroid = isTauriAndroid;
/**
 * Can the OS deliver our scheduled notifications? Only on mobile. The DESKTOP build of
 * tauri-plugin-notification (2.3.x) ignores `schedule` entirely and shows the
 * notification the moment it is sent, so "scheduling" a 2 pm reminder on Linux popped
 * it at launch. On desktop, as in a browser, reminders come from the in-app checks
 * below while the app is open.
 */
export const osSchedulesReminders = isTauri && isMobile;

type NotifPlugin = typeof import("@tauri-apps/plugin-notification");
let _plugin: Promise<NotifPlugin> | null = null;
function plugin(): Promise<NotifPlugin> {
  if (!_plugin) _plugin = import("@tauri-apps/plugin-notification");
  return _plugin;
}

/**
 * The ids of the old REPEATING reminders, replaced by rolling one-offs
 * (src/lib/dailyReminders.ts cancels them). Kept so a tap on one still showing from
 * before the upgrade opens the right screen.
 */
const SCHEDULE_ID = { devotion: 8801, memory: 8802, prayers: 8803, plan: 8804 } as const;
const DEEP_LINK_BY_ID: Record<number, string> = {
  [SCHEDULE_ID.devotion]: "/devotional",
  [SCHEDULE_ID.memory]: "/memory",
  [SCHEDULE_ID.prayers]: "/prayers",
  [SCHEDULE_ID.plan]: READING_DEEP_LINK,
};

/** Ask for notification permission (native plugin in the app, Web API in a browser). */
export async function ensureNotificationPermission(): Promise<boolean> {
  if (isTauri) {
    const p = await plugin();
    if (await p.isPermissionGranted()) return true;
    return (await p.requestPermission()) === "granted";
  }
  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

// Android needs an explicit channel (8+) for notifications to present richly, and an
// action type for the "Go now" button. Both are registered once at startup.
const CHANNEL_ID = "bol-reminders";
const ACTION_TYPE = "bol-open";

let androidReady: Promise<void> | null = null;
/** Create the notification channel + register the "Go now" action (idempotent, Tauri only). */
export function setupNativeNotifications(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  if (!androidReady) {
    androidReady = (async () => {
      const p = await plugin();
      try {
        await p.createChannel({
          id: CHANNEL_ID,
          name: "Reminders",
          description: "Daily reading, devotional, prayer and memory-verse reminders",
          importance: p.Importance.High,
          visibility: p.Visibility.Public,
        });
      } catch {
        /* desktop / unsupported — non-fatal */
      }
      try {
        await p.registerActionTypes([
          { id: ACTION_TYPE, actions: [{ id: "open", title: "Go now", foreground: true }] },
        ]);
      } catch {
        /* non-fatal */
      }
    })();
  }
  return androidReady;
}

/** Options for an immediate native notification: channel, "Go now", expandable text. */
function nativeOptions(o: {
  id?: number;
  title: string;
  body: string;
  largeBody?: string;
  deepLink?: string;
}) {
  return {
    id: o.id,
    title: o.title,
    body: o.body,
    // largeBody drives the EXPANDED (big-text) view on Android — without it, expanding
    // showed an empty shell. summary is the collapsed detail line.
    largeBody: o.largeBody ?? o.body,
    summary: "Bread of Life",
    channelId: CHANNEL_ID,
    actionTypeId: ACTION_TYPE, // adds the "Go now" button
    autoCancel: true, // tapping dismisses it
    // Android only: on desktop `icon` is an image path, and there is no such file.
    ...(isAndroid ? NOTIFICATION_ICON : {}),
    extra: o.deepLink ? { deepLink: o.deepLink } : undefined,
  };
}

/** Fire an OS notification NOW (native or web), optionally deep-linking on tap. */
async function sendNow(title: string, body: string, deepLink?: string, largeBody?: string): Promise<void> {
  if (isTauri) {
    const p = await plugin();
    await setupNativeNotifications();
    p.sendNotification(nativeOptions({ title, body, largeBody, deepLink }));
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    new Notification(title, { body });
  }
}

/* -------------------- scheduled reminders (Android / iOS only) ----------------- */

/**
 * How scheduled notifications reach the plugin, and why not `sendNotification`.
 *
 * `sendNotification` goes through the plugin's Rust `notify` command, which drops
 * fields it does not model and never persists the schedule, so every reminder was
 * lost at a reboot until the app was next opened. Its `batch` command goes straight to
 * the Kotlin side, which saves each scheduled notification and re-arms it after a
 * reboot (LocalNotificationRestoreReceiver).
 *
 * What it saves, and what it hands back when a notification is tapped, is the
 * notification's `sourceJson`, a field the plugin never fills in itself. Without it a
 * saved notification is the string "null" and a tap arrives with no notification
 * attached, so the app cannot tell which screen to open. So we set it. It may only contain fields
 * the Kotlin `Notification` class has: the fire and restore paths parse it with a
 * strict Jackson mapper, and an unknown key would throw inside a BroadcastReceiver.
 * That rules out `extra` (Kotlin's JSObject cannot be deserialised from it anyway), so
 * the screen to open is worked out from the notification's id when it is tapped.
 */
async function scheduleNative(list: NativeNotification[]): Promise<void> {
  if (!list.length) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("plugin:notification|batch", { notifications: list.map((n) => toPluginPayload(n, CHANNEL_ID, ACTION_TYPE)) });
}

/** The settings needed to build the devotional, memory and prayer reminders. */
export interface ReminderSettings {
  notifyDevotion: boolean;
  devotionTime: string;
  notifyMemory: boolean;
  notifyPrayers: boolean;
  reminderTime: string; // shared clock time for the memory / prayers reminders
}

function dailyReminders(s: ReminderSettings): DailyReminder[] {
  return [
    {
      kind: "devotion",
      enabled: s.notifyDevotion,
      time: s.devotionTime,
      title: "Time for your devotional",
      body: "Your Morning & Evening reading is ready.",
      largeBody:
        "A few quiet minutes with Spurgeon’s devotional. Tap “Go now” to read today’s portion and mark it done.",
    },
    {
      kind: "memory",
      enabled: s.notifyMemory,
      time: s.reminderTime,
      title: "Hide His word in your heart",
      body: "Verses are due for review in Memory Lane.",
      largeBody: "You have memory verses due today. A short review keeps them fresh — tap “Go now” to open Memory Lane.",
    },
    {
      kind: "prayers",
      enabled: s.notifyPrayers,
      time: s.reminderTime,
      title: "Time to pray",
      body: "Lift up today’s prayers.",
      largeBody:
        "Bring your requests before God, and look back on the ones He’s already answered. Tap “Go now” to open your prayers.",
    },
  ];
}

/**
 * Re-plan the devotional, memory and prayer reminders after a toggle or time changes.
 * Call at app start and on every change. They are rolling one-offs planned together
 * with the reading reminders, so this is the same reconcile (which reads the current
 * settings from the store). No-op off mobile.
 */
export function syncReminderSchedules(): Promise<void> {
  return reconcileReadingReminders();
}

/* ------------------------------ reading reminders ------------------------------ */

/**
 * Everything the reading-reminder planner needs, read from the store and Dexie now.
 * "Today's reading" is the active plan's first unfinished day (plans are self-paced,
 * exactly as the dashboard and /read-today work it out); it counts as done today when
 * any plan day was completed during today's LOCAL day.
 */
export async function readingReminderState(now: number = Date.now()): Promise<ReadingReminderState> {
  const ui = useUI.getState();
  let hasReading = false;
  let doneToday = false;
  let minutes: number | null = null;
  if (ui.activePlanId) {
    const [plan, prog] = await Promise.all([getAnyPlan(ui.activePlanId), db.plans.get(ui.activePlanId)]);
    if (plan) {
      const done = new Set(prog?.completedDays ?? []);
      let day = 0;
      while (day < plan.days.length && done.has(day)) day++;
      hasReading = day < plan.days.length;
      const today = localDayKey(now);
      doneToday = Object.values(prog?.completedAt ?? {}).some((ts) => localDayKey(ts) === today);
      if (hasReading) minutes = minutesForVerses((await countVerses(plan.days[day]).catch(() => null)) ?? 0);
    }
  }
  const streak = readingStreak(await readingDaysFromDb(), now);
  return {
    now,
    enabled: ui.notifyPlan,
    slots: ui.readingReminderSlots,
    hasReading,
    doneToday,
    streak,
    minutes,
  };
}

/** The last plan applied, for debugging from the console (`__bolReadingReminders`). */
let lastApplied: { at: string; state: ReadingReminderState; schedule: (PlannedReminder | PlannedDaily)[] } | null = null;

/**
 * Every notification the last reconcile scheduled or kept, with its time. The next
 * reconcile uses it to tell a reminder that already fired (leave it in the shade) from
 * one whose slot was just moved into the past (its old alarm is pending: cancel it).
 */
const APPLIED_KEY = "bol-reminders-applied";
function loadApplied(): { id: number; at: number }[] | undefined {
  try {
    const raw = JSON.parse(localStorage.getItem(APPLIED_KEY) ?? "null") as unknown;
    return Array.isArray(raw) ? raw.filter((r) => typeof r?.id === "number" && typeof r?.at === "number") : undefined;
  } catch {
    return undefined;
  }
}

async function applyReadingReminders(): Promise<void> {
  if (!osSchedulesReminders) return;
  const p = await plugin();
  await setupNativeNotifications();
  const state = await readingReminderState();
  const granted = await p.isPermissionGranted().catch(() => false);
  // What the OS is showing now. If it cannot say, the saved record alone decides.
  const delivered = await p
    .active()
    .then((list) => new Set(list.map((n) => Number(n.id))))
    .catch(() => undefined);
  const fired = { delivered, previous: loadApplied() };
  const plan = planReadingReminders({ ...state, ...fired, enabled: granted && state.enabled });
  const ui = useUI.getState();
  const daily = planDailyReminders({
    now: state.now,
    ...fired,
    reminders: dailyReminders(ui).map((r) => ({ ...r, enabled: granted && r.enabled })),
  });
  await p.cancel([...plan.cancel, ...daily.cancel]).catch(() => {});
  const schedule = [...plan.schedule, ...daily.schedule].sort((a, b) => a.at - b.at);
  await scheduleNative(schedule.map(toNative));
  try {
    localStorage.setItem(
      APPLIED_KEY,
      JSON.stringify([...schedule, ...plan.keep, ...daily.keep].map((r) => ({ id: r.id, at: r.at }))),
    );
  } catch {
    /* storage blocked: the next reconcile relies on active() alone */
  }
  lastApplied = { at: new Date().toString(), state, schedule };
  (window as unknown as Record<string, unknown>).__bolReadingReminders = lastApplied;
}

let reconciling: Promise<void> | null = null;
let reconcileAgain = false;
/**
 * Make the OS's reminders (reading, and the devotional, memory and prayer ones planned
 * alongside) match the current state: call on app start, on
 * return to the app, when a reading is completed here or arrives by sync, and when the
 * settings change. Calls that arrive while one is running collapse into one more run.
 * No-op off mobile (see `maybeNotifyReading`).
 */
export function reconcileReadingReminders(): Promise<void> {
  if (!osSchedulesReminders) return Promise.resolve();
  if (reconciling) {
    reconcileAgain = true;
    return reconciling;
  }
  reconciling = (async () => {
    do {
      reconcileAgain = false;
      try {
        await applyReadingReminders();
      } catch (e) {
        console.error("reading reminders: reconcile failed", e);
      }
    } while (reconcileAgain);
  })().finally(() => {
    reconciling = null;
  });
  return reconciling;
}

const READING_SHOWN_KEY = "bol-reading-notified";

/** Can we show a foreground notification right now (native plugin on desktop, Web API in browser)? */
async function hasForegroundPermission(): Promise<boolean> {
  if (isTauri) {
    try {
      const p = await plugin();
      return await p.isPermissionGranted();
    } catch {
      return false;
    }
  }
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}

/**
 * Desktop app and browser: the OS cannot hold the schedule, so while the app is open
 * this is checked every minute and shows each of today's reminders once, from its time
 * for fifteen minutes, unless today's reading is already done.
 */
export async function maybeNotifyReading(): Promise<void> {
  if (osSchedulesReminders) return;
  if (!(await hasForegroundPermission())) return;
  const state = await readingReminderState();
  const today = localDayKey(state.now);
  let shown: string[] = [];
  try {
    const raw = JSON.parse(localStorage.getItem(READING_SHOWN_KEY) ?? "null") as { day?: string; keys?: string[] } | null;
    if (raw?.day === today && Array.isArray(raw.keys)) shown = raw.keys;
  } catch {
    /* unreadable: start the day afresh */
  }
  const due = dueReadingReminders(state, new Set(shown));
  if (!due.length) return;
  // Several due at once (a slow wake): show only the latest, but mark them all.
  const r = due[due.length - 1];
  try {
    localStorage.setItem(
      READING_SHOWN_KEY,
      JSON.stringify({ day: today, keys: [...shown, ...due.map((d) => `${d.dayKey}#${d.slot}`)] }),
    );
  } catch {
    /* storage blocked: may repeat, never crashes */
  }
  await sendNow(r.title, r.body, r.deepLink, r.largeBody);
}

/* ------------------------------ tap → screen ----------------------------------- */

/** Route a tapped notification (or its "Go now" action) to its screen. Call once at
 *  startup with the router's navigate. Also registers the channel + action type. */
let routingInit = false;
export async function initNotificationRouting(navigate: (path: string) => void): Promise<void> {
  if (!isTauri || routingInit) return;
  routingInit = true;
  try {
    await setupNativeNotifications();
    const p = await plugin();
    // A tap while the app is running (or in the background).
    await p.onAction((payload) => {
      const link = deepLinkFor(payload, DEEP_LINK_BY_ID);
      if (link) navigate(link);
    });
  } catch {
    // onAction isn't supported on every platform — non-fatal.
  }
  // A tap that STARTED the app: the plugin reported it before we were listening, so
  // ask our own plugin for the launch intent's notification (Android only).
  if (isAndroid) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const launch = await invoke<{ id?: number; notification?: string }>("plugin:reminders|launch_notification");
      if (launch && typeof launch.id === "number") {
        const link = deepLinkFor({ id: launch.id, notification: launch.notification }, DEEP_LINK_BY_ID);
        if (link) navigate(link);
      }
    } catch {
      /* older build without the plugin: the app just opens normally */
    }
  }
}

/* ------------------- foreground checks (desktop app and browser) --------------- */
// On Android/iOS the OS schedules above own delivery, so these return early there to
// avoid double-notifying. In a browser and in the DESKTOP app (whose notification
// plugin cannot schedule) they are how reminders arrive while the app is open.

let prayersNotifiedThisSession = false;
let memoryNotifiedThisSession = false;

/** Devotional reminder: at/after the set time each day, fire once (desktop app and browser). */
export async function maybeNotifyDevotion(enabled: boolean, timeHHMM: string): Promise<void> {
  if (osSchedulesReminders || !enabled) return;
  if (!(await hasForegroundPermission())) return;
  const now = new Date();
  const [hh, mm] = timeHHMM.split(":").map(Number);
  if (now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return; // not time yet
  const todayKey = localDayKey();
  if (localStorage.getItem("bol-devotion-notified") === todayKey) return;
  // Morning reading before 5 pm, Evening after: the key the devotional screens and
  // the audio player write when a reading is finished (src/lib/devotionDone.ts).
  const index = now.getHours() < 17 ? 0 : 1;
  const md = `${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const already = await db.devotions.get(devotionDoneId(useUI.getState().devotionalId, md, index, now.getTime()));
  localStorage.setItem("bol-devotion-notified", todayKey);
  if (already) return;
  await sendNow("Bread of Life", "Time for your Morning & Evening devotional.", "/devotional");
}

/** Memory-verse nudge, once/session/day when cards are due (desktop app and browser). */
export async function maybeNotifyMemory(enabled: boolean): Promise<void> {
  if (osSchedulesReminders || memoryNotifiedThisSession || !enabled) return;
  if (!(await hasForegroundPermission())) return;
  if (memoryNotifiedThisSession) return;
  memoryNotifiedThisSession = true;
  const todayKey = localDayKey();
  if (localStorage.getItem("bol-memory-notified") === todayKey) return;
  const due = await db.memory.where("dueAt").belowOrEqual(Date.now()).count();
  if (due <= 0) return;
  localStorage.setItem("bol-memory-notified", todayKey);
  await sendNow("Bread of Life", `${due} verse${due === 1 ? "" : "s"} to hide in your heart today — visit Memory Lane.`, "/memory");
}

/** Due-prayers nudge, once per launch (desktop app and browser). */
export async function maybeNotifyPrayers(enabled: boolean): Promise<void> {
  if (osSchedulesReminders || prayersNotifiedThisSession || !enabled) return;
  if (!(await hasForegroundPermission())) return;
  if (prayersNotifiedThisSession) return;
  prayersNotifiedThisSession = true;
  const prayers = await db.prayers.where("status").equals("active").toArray();
  const due = prayers.filter(isDueToday).length;
  if (due > 0) await sendNow("Bread of Life", `You have ${due} prayer${due === 1 ? "" : "s"} to lift up today.`, "/prayers");
}
