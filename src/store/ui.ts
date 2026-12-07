import { create } from "zustand";
import { persist } from "zustand/middleware";
import { localDayKey, yesterdayKey } from "@/lib/day";
import { normalizeThemeMode, resolveTheme } from "@/lib/theme";
import { normalizeJournalVerseStyle, type JournalVerseStyle } from "@/lib/verseLink";
import { DEFAULT_READING_SLOTS, MAX_READING_SLOTS, migrateReminderPrefs, type ReminderSlot } from "@/lib/readingReminders";
import type { ResolvedTheme, ThemeLocation, ThemeMode } from "@/lib/theme";

/**
 * The ONE UI-state store. Everything transient/navigational lives here; all
 * durable data lives in Dexie. This deliberate split is the antidote to the
 * "five competing state systems" that sank the prior attempt.
 */
export type ReadingLayout = "lines" | "flowing";
export type DashboardBg = "plain" | "still" | "animated";

/** A verse to bring into view once its chapter has rendered (see `goTo`). */
export interface VerseTarget {
  ho: string;
  chapter: number;
  verse: number;
  /** Briefly highlight the verse on arrival. Off when restoring your own place. */
  flash: boolean;
  /** Changes on every request, so asking for the verse already on screen still scrolls. */
  nonce: number;
}
/** Where you are in your OWN reading (the Bible tab), as opposed to a plan or a peek. */
export interface ReadingPos {
  ho: string;
  chapter: number;
  verse: number;
  at: number;
}
/** The page a followed reference came from, for the "Back to …" chip in the reader. */
export interface ReturnPoint {
  path: string;
  label: string;
  /** The Bible location before the jump, put back when you return. */
  prev: { ho: string; chapter: number; verse: number | null };
}
// The theme types are defined in @/lib/theme (the store imports the resolver, so
// they cannot live here without a cycle) and re-exported so `@/store/ui` stays the
// one place to look for UI-state types, as it already is for AIProvider.
export type { ResolvedTheme, ThemeLocation, ThemeMode } from "@/lib/theme";
export type { JournalVerseStyle } from "@/lib/verseLink";

export interface UIState {
  /**
   * How the theme is CHOSEN — a manual pin ("light"/"dark") or one of the two auto
   * modes ("system"/"sun"). Persisted under the `theme` key it has always used, so
   * an install that was on dark yesterday is still on dark today.
   */
  theme: ThemeMode;
  /**
   * What is actually PAINTED right now. The auto modes collapse to this. Anything
   * that wants to know "is the app dark?" — the `html.dark` class, the dashboard
   * art, the quick toggle's icon — must read this, never `theme`.
   */
  resolvedTheme: ResolvedTheme;
  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  /** Written only by `useAutoTheme()`. */
  setResolvedTheme: (t: ResolvedTheme) => void;
  /** Coordinate for auto-sun, if the user pinned one. Device-local; never synced. */
  themeLocation: ThemeLocation | null;
  setThemeLocation: (loc: ThemeLocation | null) => void;

  // current Bible location
  ho: string;
  chapter: number;
  /**
   * Move the reader. With a verse, the reader scrolls it into view once the chapter
   * has rendered and (unless `flash: false`) highlights it briefly.
   */
  goTo: (ho: string, chapter: number, verse?: number | null, opts?: { flash?: boolean }) => void;
  /** Pending scroll request for the reader; consumed (cleared) once honoured. Not persisted. */
  target: VerseTarget | null;
  clearTarget: () => void;

  /** Your own reading position (top visible verse on the Bible tab). Written only by the
   *  Bible page's reader — never by the guided plan reader or a reference peek. */
  readingPos: ReadingPos | null;
  setReadingPos: (p: ReadingPos) => void;

  /** Set when a reference is followed from another page; drives "Back to …". Not persisted. */
  returnTo: ReturnPoint | null;
  setReturnTo: (r: ReturnPoint | null) => void;

  /** Last few searches typed on the Search page (device-local). */
  recentSearches: string[];
  addRecentSearch: (q: string) => void;
  clearRecentSearches: () => void;
  // The guided reader can scope the reader to a verse range (Soul Food Classic
  // "part of a psalm"). Only honoured where a portion is explicitly wanted;
  // any plain goTo clears it.
  portion: { ho: string; chapter: number; start: number; end: number } | null;
  goToPortion: (ho: string, chapter: number, start: number, end: number) => void;

  translation: string;
  setTranslation: (id: string) => void;

  parallel: string | null; // second translation shown side-by-side, or null
  setParallel: (id: string | null) => void;

  // right study rail (commentary)
  railOpen: boolean;
  toggleRail: () => void;
  setRailOpen: (open: boolean) => void;

  railWidth: number; // desktop study-rail width in px (clamped)
  setRailWidth: (px: number) => void;

  // Discovery: has the study rail EVER been opened, and how many times the Bible
  // page has been opened — used to coach commentary on touch tablets/folds (where
  // the rail no longer auto-opens) without nagging people who already found it.
  railEverOpened: boolean;
  bibleOpens: number;
  noteBibleOpen: () => number; // increment + return the new count

  // left nav (Spotify-style collapse to icons-only on desktop)
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  /**
   * The same choice for COMPACT layouts (768–1023px, or any touch screen such as the
   * unfolded Fold), remembered separately so expanding it on the Fold doesn't change
   * the desktop. null = never chosen → collapsed by default.
   */
  sidebarCompactPref: boolean | null;
  setSidebarCompactPref: (collapsed: boolean) => void;

  commentarySource: string;
  setCommentarySource: (id: string) => void;

  fontScale: number; // scripture font multiplier
  setFontScale: (n: number) => void;

  readingLayout: ReadingLayout;
  setReadingLayout: (l: ReadingLayout) => void;

  /** How scripture inserted from the journal verse picker appears inline. */
  journalVerseStyle: JournalVerseStyle;
  setJournalVerseStyle: (s: JournalVerseStyle) => void;
  /** Whether inserted scripture links carry the translation tag, e.g. "(BSB)". */
  journalVerseShowTranslation: boolean;
  setJournalVerseShowTranslation: (v: boolean) => void;
  /** Whether multi-verse scripture quotes include superscript verse numbers. */
  journalVerseShowNumbers: boolean;
  setJournalVerseShowNumbers: (v: boolean) => void;

  // verse currently selected for study (Strong's / cross-refs in the rail)
  selectedVerse: number | null;
  selectVerse: (n: number | null) => void;

  railTab: "commentary" | "xref" | "strongs" | "references";
  setRailTab: (t: "commentary" | "xref" | "strongs" | "references") => void;

  activePlanId: string | null;
  setActivePlan: (id: string | null) => void;

  notifyPrayers: boolean;
  setNotifyPrayers: (v: boolean) => void;

  devotionalId: string;
  setDevotionalId: (id: string) => void;

  // devotional reminder
  notifyDevotion: boolean;
  devotionTime: string; // "HH:MM"
  setNotifyDevotion: (v: boolean) => void;
  setDevotionTime: (t: string) => void;

  // Daily-reading reminders (defaults ON when a plan is enrolled). PER DEVICE: neither
  // this switch nor the times are mirrored to the synced `settings` table, so the phone
  // can nag at 2 pm while the desktop stays quiet. See src/lib/readingReminders.ts.
  notifyPlan: boolean;
  setNotifyPlan: (v: boolean) => void;
  readingReminderSlots: ReminderSlot[];
  setReadingReminderSlots: (slots: ReminderSlot[]) => void;
  // shared clock time for the memory / prayers daily reminders
  reminderTime: string; // "HH:MM"
  setReminderTime: (t: string) => void;

  // memory verses ("Memory Lane")
  notifyMemory: boolean; // opt-in daily "verse to hide in your heart" nudge
  setNotifyMemory: (v: boolean) => void;
  memoryStreak: number; // consecutive days with a completed review
  memoryLastReviewDay: string | null; // YYYY-MM-DD of the last review
  recordMemoryReview: () => void; // call once when a review session is done

  dashboardBg: DashboardBg;
  setDashboardBg: (b: DashboardBg) => void;

  // first-run onboarding + the unobtrusive dashboard sync nudge
  hasOnboarded: boolean;
  setHasOnboarded: (v: boolean) => void;
  syncPromptDismissed: boolean;
  dismissSyncPrompt: () => void;
  /** The reader's first-run hint ("tap a verse to…") has been dismissed. */
  readerHintDismissed: boolean;
  dismissReaderHint: () => void;

  // Backups (src/lib/backup.ts). PER DEVICE on purpose: a backup made on the desktop
  // does nothing for the phone, so each device remembers its own. The monthly nudge
  // shows only when there is no sync account.
  lastBackupAt: number | null;
  setLastBackupAt: (ts: number) => void;
  backupReminder: boolean;
  setBackupReminder: (v: boolean) => void;
  backupNudgeSnoozedAt: number | null;
  snoozeBackupNudge: () => void;

  /**
   * Your own keys for licensed Bible APIs (ESV, API.Bible), and the API.Bible texts
   * you chose to show. Per device, like the AI key; with `keySync` on, the keys (not the
   * list) are also shared with the user's other devices, end-to-end encrypted only
   * (src/store/keySync.ts). See
   * src/store/syncedPrefs.ts for what does travel.
   */
  bibleKeys: BibleKeys;
  setBibleKey: (provider: keyof BibleKeys, key: string) => void;
  apiBibleBibles: ApiBibleChoice[];
  setApiBibleBibles: (list: ApiBibleChoice[]) => void;
  /**
   * "Sync my keys to my other devices", per device and off until the user turns it on.
   * The keys then travel only end-to-end encrypted (src/store/keySync.ts).
   */
  keySync: boolean;
  setKeySync: (on: boolean) => void;
  /**
   * Per key, the value this device and the synced copy last agreed on, and where it came
   * from ("other": adopted from another device). Lets key sync tell a key replaced or
   * removed elsewhere from one the user set here. Written only by src/store/keySync.ts.
   */
  keySyncAgreed: Partial<Record<keyof BibleKeys, { value: string; from: "here" | "other" }>>;
  /** Where each provider's guided key setup was left (per device; sign-up approval can take days). */
  keySetupStep: Partial<Record<keyof BibleKeys, number>>;
  setKeySetupStep: (provider: keyof BibleKeys, step: number | null) => void;

  // AI study companion
  ai: AIConfig;
  setAI: (patch: Partial<AIConfig>) => void;
  companionSeed: string | null; // a question to auto-send when the companion opens
  setCompanionSeed: (q: string | null) => void;
}

export interface BibleKeys {
  esv: string;
  nlt: string;
  apiBible: string;
}
/** A text on API.Bible that your key can read and you added to the picker. */
export interface ApiBibleChoice {
  id: string; // API.Bible bible id
  abbreviation: string;
  name: string;
  /** The copyright statement API.Bible returned with it. */
  copyright?: string;
}

export type AIProvider = "anthropic" | "openai" | "xai" | "google" | "deepseek" | "ollama" | "custom";
export interface AIConfig {
  provider: AIProvider;
  model: string;
  apiKey: string;
  baseUrl: string; // for ollama / custom OpenAI-compatible
}

export const useUI = create<UIState>()(
  persist(
    (set) => ({
      theme: "light",
      resolvedTheme: "light",
      themeLocation: null,

      setTheme: (mode) =>
        set((s) => ({
          theme: mode,
          // A pin is its own answer, so settle it here and skip a frame of the old
          // theme. The auto modes are worked out by useAutoTheme() on the next tick.
          resolvedTheme: mode === "light" || mode === "dark" ? mode : s.resolvedTheme,
        })),

      /**
       * The quick toggle in the sidebar and the phone's "More" sheet.
       *
       * DECISION: it stays a two-state Light↔Dark PIN, and it pins the opposite of
       * what is ON SCREEN — not the opposite of the stored mode. So from auto-sun
       * after dusk, tapping it gives you light and drops out of auto, which is
       * exactly what a sun-and-moon icon looks like it will do. Cycling all four
       * modes from one unlabelled icon was the alternative and was rejected: a
       * toggle that sometimes doesn't change the colour (dark -> system, when the
       * OS is also dark) reads as broken. Auto belongs in Settings, where it has
       * room to explain itself and show you the sunrise it is using.
       */
      toggleTheme: () =>
        set((s) => {
          const next: ResolvedTheme = s.resolvedTheme === "dark" ? "light" : "dark";
          return { theme: next, resolvedTheme: next };
        }),

      // Returning the untouched state when nothing changed matters: useAutoTheme
      // re-checks on focus and every half hour, and components that subscribe to
      // the whole store would re-render on each of those no-op writes.
      setResolvedTheme: (t) => set((s) => (s.resolvedTheme === t ? s : { resolvedTheme: t })),

      setThemeLocation: (loc) => set({ themeLocation: loc }),

      ho: "JHN",
      chapter: 1,
      portion: null,
      goTo: (ho, chapter, verse, opts) =>
        set({
          ho,
          chapter,
          portion: null,
          target:
            verse != null && verse > 0
              ? { ho, chapter, verse, flash: opts?.flash ?? true, nonce: Date.now() + Math.random() }
              : null,
        }),
      target: null,
      clearTarget: () => set((s) => (s.target ? { target: null } : s)),
      readingPos: null,
      setReadingPos: (p) => set({ readingPos: p }),
      returnTo: null,
      setReturnTo: (r) => set({ returnTo: r }),
      recentSearches: [],
      addRecentSearch: (q) =>
        set((s) => {
          const t = q.trim();
          if (t.length < 2) return s;
          const rest = s.recentSearches.filter((x) => x.toLowerCase() !== t.toLowerCase());
          return { recentSearches: [t, ...rest].slice(0, 8) };
        }),
      clearRecentSearches: () => set({ recentSearches: [] }),
      goToPortion: (ho, chapter, start, end) =>
        set({ ho, chapter, portion: { ho, chapter, start, end } }),

      translation: "BSB",
      setTranslation: (id) => set({ translation: id }),

      parallel: null,
      setParallel: (id) => set({ parallel: id }),

      railOpen: false,
      toggleRail: () => set((s) => ({ railOpen: !s.railOpen, railEverOpened: s.railEverOpened || !s.railOpen })),
      setRailOpen: (open) => set((s) => ({ railOpen: open, railEverOpened: s.railEverOpened || open })),

      railWidth: 360,
      setRailWidth: (px) => set({ railWidth: Math.min(640, Math.max(280, Math.round(px))) }),

      railEverOpened: false,
      bibleOpens: 0,
      noteBibleOpen: () => {
        let n = 0;
        set((s) => {
          n = s.bibleOpens + 1;
          return { bibleOpens: n };
        });
        return n;
      },

      sidebarCollapsed: false,
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
      sidebarCompactPref: null,
      setSidebarCompactPref: (collapsed) => set({ sidebarCompactPref: collapsed }),

      commentarySource: "matthew-henry",
      setCommentarySource: (id) => set({ commentarySource: id }),

      fontScale: 1,
      setFontScale: (n) => set({ fontScale: Math.min(1.5, Math.max(0.85, n)) }),

      readingLayout: "lines",
      setReadingLayout: (l) => set({ readingLayout: l }),

      journalVerseStyle: "blockquote",
      setJournalVerseStyle: (s) => set({ journalVerseStyle: normalizeJournalVerseStyle(s) }),
      journalVerseShowTranslation: true,
      setJournalVerseShowTranslation: (v) => set({ journalVerseShowTranslation: v }),
      journalVerseShowNumbers: true,
      setJournalVerseShowNumbers: (v) => set({ journalVerseShowNumbers: v }),

      selectedVerse: null,
      selectVerse: (n) => set({ selectedVerse: n }),

      railTab: "commentary",
      setRailTab: (t) => set({ railTab: t }),

      activePlanId: null,
      // Enrolling in a plan turns its daily reminder on by default (the user can
      // switch it off in Settings). Un-enrolling leaves the toggle as-is.
      setActivePlan: (id) => set(id ? { activePlanId: id, notifyPlan: true } : { activePlanId: id }),

      notifyPrayers: false,
      setNotifyPrayers: (v) => set({ notifyPrayers: v }),

      devotionalId: "spurgeon-morning-evening",
      setDevotionalId: (id) => set({ devotionalId: id }),

      notifyDevotion: false,
      devotionTime: "07:00",
      setNotifyDevotion: (v) => set({ notifyDevotion: v }),
      setDevotionTime: (t) => set({ devotionTime: t }),

      notifyPlan: false,
      setNotifyPlan: (v) => set({ notifyPlan: v }),
      readingReminderSlots: DEFAULT_READING_SLOTS,
      setReadingReminderSlots: (slots) => set({ readingReminderSlots: slots.slice(0, MAX_READING_SLOTS) }),
      reminderTime: "08:00",
      setReminderTime: (t) => set({ reminderTime: t }),

      notifyMemory: false,
      setNotifyMemory: (v) => set({ notifyMemory: v }),
      memoryStreak: 0,
      memoryLastReviewDay: null,
      recordMemoryReview: () =>
        set((s) => {
          const today = localDayKey();
          if (s.memoryLastReviewDay === today) return s; // already counted today
          const streak = s.memoryLastReviewDay === yesterdayKey() ? s.memoryStreak + 1 : 1;
          return { memoryStreak: streak, memoryLastReviewDay: today };
        }),

      dashboardBg: "still",
      setDashboardBg: (b) => set({ dashboardBg: b }),

      hasOnboarded: false,
      setHasOnboarded: (v) => set({ hasOnboarded: v }),
      syncPromptDismissed: false,
      dismissSyncPrompt: () => set({ syncPromptDismissed: true }),
      readerHintDismissed: false,
      dismissReaderHint: () => set({ readerHintDismissed: true }),

      lastBackupAt: null,
      setLastBackupAt: (ts) => set({ lastBackupAt: ts }),
      backupReminder: true,
      setBackupReminder: (v) => set({ backupReminder: v }),
      backupNudgeSnoozedAt: null,
      snoozeBackupNudge: () => set({ backupNudgeSnoozedAt: Date.now() }),

      bibleKeys: { esv: "", nlt: "", apiBible: "" },
      setBibleKey: (provider, key) => set((s) => ({ bibleKeys: { ...s.bibleKeys, [provider]: key.trim() } })),
      apiBibleBibles: [],
      setApiBibleBibles: (list) => set({ apiBibleBibles: list }),
      keySync: false,
      setKeySync: (on) => set({ keySync: on }),
      keySyncAgreed: {},
      keySetupStep: {},
      setKeySetupStep: (provider, step) =>
        set((s) => {
          const next = { ...s.keySetupStep };
          if (step === null) delete next[provider];
          else next[provider] = step;
          return { keySetupStep: next };
        }),

      ai: { provider: "anthropic", model: "claude-opus-5", apiKey: "", baseUrl: "" },
      setAI: (patch) => set((s) => ({ ai: { ...s.ai, ...patch } })),
      companionSeed: null,
      setCompanionSeed: (q) => set({ companionSeed: q }),
    }),
    {
      name: "bol-ui",
      /**
       * 1: reading reminders became time slots (v0.4). A blob from before that keeps the
       * reading reminder time the user chose (`migrateReminderPrefs`).
       */
      version: 1,
      // Transient navigation state: a pending scroll or a "Back to …" chip must not
      // survive a restart.
      partialize: (s) => {
        const { target: _t, returnTo: _r, ...rest } = s;
        return rest as UIState;
      },
      migrate: (persisted, version) =>
        migrateReminderPrefs(persisted as Record<string, unknown>, version) as unknown as UIState,
      /**
       * `resolvedTheme` is derived, but it is also the first thing painted, so we
       * seed it here — synchronously, while localStorage is being read — rather
       * than waiting for useAutoTheme's effect. Without this a dark-mode user gets
       * a white flash on every launch.
       *
       * `normalizeThemeMode` is the other half of the widening: blobs written
       * before auto mode existed hold "light"/"dark", which are still valid modes
       * and rehydrate as pins; anything unrecognised (a hand-edited or
       * newer-than-us blob) falls back to light instead of resolving to NaN.
       */
      merge: (persisted, current) => {
        const next = { ...current, ...(persisted as Partial<UIState> | undefined) };
        next.bibleKeys = { ...current.bibleKeys, ...next.bibleKeys };
        next.theme = normalizeThemeMode(next.theme);
        next.resolvedTheme = resolveTheme(next.theme, next.themeLocation);
        next.journalVerseStyle = normalizeJournalVerseStyle(next.journalVerseStyle);
        return next;
      },
    },
  ),
);
