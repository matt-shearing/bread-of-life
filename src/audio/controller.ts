import { useRef, useSyncExternalStore } from "react";
import { selectEngine, type AudioEngine, type EngineHandlers, type EngineTrack, type RemoteCommand } from "./engine";
import type { NativeQueueItem, NativeSleepTimer, NativeSleepTimerArg } from "./nativeAudio";
import { WebSpeechEngine } from "./speechEngine";
import { parseChapterAudioUrl } from "./audioUrl";
import { carDevotionalId } from "./devotionalIds";
import type { SpeechSegment } from "@/lib/devotionalSpeech";

/**
 * A single, app-wide audio player for scripture narration. It lives OUTSIDE the React
 * tree, so playback survives route changes, and it owns the queue, auto-advance,
 * mark-read and the mini-player's state. The actual playing is done by an engine
 * (engine.ts): the Android native player, the Rust player on the Linux desktop, or an
 * `<audio>` element elsewhere, where the controller also drives the web Media Session
 * (lock-screen / notification controls). A queue lets a plan day play straight through
 * all its readings.
 *
 * Kept as a plain singleton + `useSyncExternalStore` (not a second Zustand store, and not
 * persisted — playback position changes too often to write to localStorage). Components
 * subscribe to just the fields they show with `useAudioSelector`, so the twice-a-second
 * time updates only re-render what displays the time.
 */

export interface Track {
  ho: string;
  chapter: number;
  src: string;
  title: string; // e.g. "John 1"
  subtitle: string; // e.g. "BSB · David"
  /** When this queue is a plan day, the reading's index in that day (for auto-marking read). */
  planReadingIndex?: number;
  /** Which plan day this queue belongs to. Lets the guided reader tell "my day's
   *  narration is playing" from "some other audio is playing" — the two need very
   *  different answers from the Listen button and from the follow-the-audio cursor. */
  planId?: string;
  planDay?: number;
  /** Plan day only: which of the day's readings (passages) this chapter belongs to —
   *  several chapters can make one reading ("Genesis 1–2"). Set by buildReadingQueue. */
  readingGroup?: number;
  /** A spoken devotional (Spurgeon's Morning and Evening), not a Bible chapter. Such a
   *  track has `ho: ""` and `chapter: 0`, so nothing mistakes it for chapter narration. */
  devotional?: DevotionalTrackInfo;
  /** Read aloud by the browser's own speech engine instead of playing `src`. Only set
   *  where the platform has `speechSynthesis` (desktop browsers); see speechEngine.ts. */
  speech?: SpeechSegment[];
}

export interface DevotionalTrackInfo {
  devotionalId: string;
  /** "MM-DD" */
  day: string;
  slot: "morning" | "evening";
  /** The reading's index in its day (0 = Morning, 1 = Evening); the completion key. */
  index: number;
  ref: string;
  /** Whether this is the recording or the device's own voice. */
  voice: "recording" | "device";
}

/** Fires when a track finishes NATURALLY (not on manual skip) — used to mark a plan
 *  reading done once its narration completes. */
type TrackCompleteHandler = (track: Track, index: number) => void;
let onTrackComplete: TrackCompleteHandler | null = null;

export interface AudioState {
  queue: Track[];
  index: number; // -1 = nothing loaded
  playing: boolean;
  currentTime: number;
  duration: number;
  loading: boolean;
  /** Playback speed (1 = normal). Only changeable when `canSetRate` is true. */
  rate: number;
  /** The sleep timer, or null when none is set. See setSleepTimer. */
  sleep: SleepTimer | null;
}

/**
 * A sleep timer: pause at a time (`endsAt`, epoch ms), at the end of the chapter playing,
 * or at the end of the reading playing (a plan day's passage, which can span chapters).
 * The last SLEEP_FADE_MS fade out; playback then PAUSES, so Play carries on from there.
 */
export type SleepTimer = { kind: "time"; endsAt: number } | { kind: "chapter" } | { kind: "reading" };

/** What the listener chooses: minutes from now, or the end of the chapter or reading. */
export type SleepChoice = { minutes: number } | { endOf: "chapter" | "reading" };

/** The minutes offered in Now Playing. */
export const SLEEP_MINUTES = [5, 10, 15, 30, 45, 60] as const;
/** The fade before the pause. Native uses the same length (SLEEP_FADE_MS in the plugin). */
export const SLEEP_FADE_MS = 10_000;

const EMPTY: AudioState = {
  queue: [],
  index: -1,
  playing: false,
  currentTime: 0,
  duration: 0,
  loading: false,
  rate: 1,
  sleep: null,
};

let state: AudioState = EMPTY;
const listeners = new Set<() => void>();

// The playback engine for this platform (see selectEngine). The queue, auto-advance,
// mark-read and the web Media Session all live here in the controller.
const mainEngine: AudioEngine = selectEngine();
// A second engine, created on first use, for tracks read aloud by the browser's
// speechSynthesis (a devotional with no recording on a desktop browser). The controller
// switches `engine` per queue; everything else talks to whichever is active.
let speechEngine: AudioEngine | null = null;
let engine: AudioEngine = mainEngine;

function engineFor(t: Track | undefined): AudioEngine {
  if (t?.speech) {
    if (!speechEngine) {
      speechEngine = new WebSpeechEngine();
      speechEngine.handlers = handlersFor(speechEngine);
      if (state.rate !== 1) speechEngine.setRate?.(state.rate);
    }
    return speechEngine;
  }
  return mainEngine;
}

/** Make `e` the active engine, silencing the other one. */
function activate(e: AudioEngine) {
  if (e === engine) return;
  engine.release();
  engine = e;
}

// HTML5: single-advance guard (a native engine drives its own advancement).
let advancing = false;
// Native queue: the indexes already reported as heard to the end, so each is marked once.
let heard = new Set<number>();

/**
 * Native queue: mark read the tracks native says ran to their end. Only natural ends count:
 * a skip (the app's jump, the car's Next or "Next reading", the lock screen's buttons)
 * moves the index without adding to native's list, so reaching a chapter is never taken as
 * having heard the ones before it. The list covers the whole queue generation, so a run of
 * chapters that finished while the WebView was frozen arrives complete in one late event.
 */
function markHeard(indexes: number[]) {
  for (const k of indexes) {
    if (heard.has(k)) continue;
    heard.add(k);
    const t = state.queue[k];
    if (t && onTrackComplete) {
      try {
        onTrackComplete(t, k); // e.g. mark the plan reading read
      } catch {
        /* mark-read failure must never break playback */
      }
    }
  }
}

/** HTML5 only: mark the current track read + step to the next one. */
function advanceQueue() {
  if (advancing) return;
  advancing = true;
  const finished = state.queue[state.index];
  const idx = state.index;
  if (finished && onTrackComplete) {
    try {
      onTrackComplete(finished, idx);
    } catch {
      /* non-fatal */
    }
  }
  setTimeout(() => next(), 60); // out of the state-callback stack; loadIndex resets the guard
}

/** The controller's reaction to engine events. Events from an engine that is no longer
 *  active (a late "paused" from the one just released) are ignored. */
function handlersFor(e: AudioEngine): EngineHandlers {
  const h = sharedHandlers;
  const live = <A extends unknown[]>(fn: ((...a: A) => void) | undefined) =>
    (...a: A) => {
      if (e === engine) fn?.(...a);
    };
  return {
    onPlay: live(h.onPlay),
    onPause: live(h.onPause),
    onTime: live(h.onTime),
    onDuration: live(h.onDuration),
    onLoading: live(h.onLoading),
    onIndexChange: live(h.onIndexChange),
    onFinished: live(h.onFinished),
    onExternalQueue: live(h.onExternalQueue),
    onRate: live(h.onRate),
    onPendingCompletions: live(h.onPendingCompletions),
    onEnded: live(h.onEnded),
    onRemote: live(h.onRemote),
    onSleepTimer: live(h.onSleepTimer),
  };
}

const sharedHandlers: EngineHandlers = {
  onPlay: () => {
    set({ playing: true });
    setMediaPlaybackState("playing");
  },
  onPause: () => {
    set({ playing: false });
    // The pause that follows stop() finds nothing loaded: the OS controls should say "none".
    setMediaPlaybackState(state.queue.length ? "paused" : "none");
  },
  onTime: (t) => {
    set({ currentTime: t });
    syncPositionState();
    checkSleep(); // timeupdate keeps coming in a background tab, where timers are throttled
  },
  onDuration: (d) => set({ duration: d }),
  onLoading: (b) => set({ loading: b }),
  // NATIVE queue: the player moved to another chapter, by itself or by a skip (works in the
  // background; these events batch and apply when JS resumes). Only the mini-player follows;
  // what was heard arrives separately through onFinished.
  onIndexChange: (index) => {
    set({ index, currentTime: 0, duration: 0 });
    const t = state.queue[index];
    if (t) setMediaMetadata(t);
  },
  onFinished: (indexes) => markHeard(indexes),
  // Android Auto (or the system's resume card) loaded a queue the app did not: take it as
  // ours so the mini-player and Now Playing show it. Its plan chapters are recorded by
  // native (they reach the app through take_completions), so nothing marks here.
  onExternalQueue: (items, index) => {
    const queue = items.map(trackFromNative);
    onTrackComplete = null;
    advancing = false;
    heard = new Set();
    set({ queue, index: Math.max(0, Math.min(index, queue.length - 1)), currentTime: 0, duration: 0 });
    const t = queue[index];
    if (t) setMediaMetadata(t);
  },
  onRate: (rate) => set({ rate }),
  onPendingCompletions: (count) => onNativeCompletions?.(count),
  onSleepTimer: (t) => {
    const next = sleepFromNative(t);
    if (!sameSleep(next, state.sleep)) set({ sleep: next });
  },
  onEnded: () => {
    set({ playing: false });
    // Native: the last track's natural end arrives in onFinished like every other.
    if (engine.supportsNativeQueue) return;
    // A sleep timer that ends with this chapter (or reading): stop at the boundary.
    if (sleepEndsWithCurrentTrack()) pauseAtBoundary();
    else advanceQueue(); // HTML5: one track ended, step forward
  },
  // Media keys and the desktop's media widget (Linux MPRIS, from Rust).
  onRemote: (c: RemoteCommand) => {
    if (c.action === "seek") seekTo(c.position);
    else if (c.action === "seekBy") seekBy(c.offset);
    else if (c.action === "previous") prev();
    else if (c.action === "stop") stop();
    else ({ play, pause, toggle, next })[c.action]();
  },
};
mainEngine.handlers = handlersFor(mainEngine);

/** Plan chapters or devotionals native heard to the end are waiting to be recorded (see src/audio/nativeCompletions.ts). */
let onNativeCompletions: ((count: number) => void) | null = null;
export function setNativeCompletionsHandler(fn: ((count: number) => void) | null) {
  onNativeCompletions = fn;
}

function emit() {
  listeners.forEach((l) => l());
}
/** Apply `patch`, and tell subscribers only when something in it actually changed. Native
 *  events repeat most fields every time, and a new state object re-renders every reader. */
function set(patch: Partial<AudioState>) {
  let changed = false;
  for (const k in patch) {
    if (!Object.is(state[k as keyof AudioState], patch[k as keyof AudioState])) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  state = { ...state, ...patch };
  emit();
}

function trackFromNative(item: NativeQueueItem): Track {
  return {
    ho: item.ho ?? "",
    chapter: item.chapter ?? 0,
    src: item.src,
    title: item.title,
    subtitle: item.subtitle,
    planId: item.planId,
    planDay: item.planDay,
    planReadingIndex: item.planReadingIndex,
    readingGroup: item.readingGroup,
  };
}

/**
 * The name the native player (and Android Auto's Recent and Continue listening) knows a
 * track by: a plan day's chapter as "plan/<plan>/<day>/<reading>/<book>/<chapter>", any
 * other Bible chapter as "ch/<book>/<chapter>", a spoken devotional as "dev/<car id>".
 * Mirrors MediaIds in CarData.kt. Native records a plan chapter or devotional that plays to
 * its end under this id, so it is marked done even if the app is gone by then. Missler
 * audio has none.
 */
export function nativeMediaId(t: Track): string | undefined {
  const d = t.devotional;
  if (d) return `dev/${encodeURIComponent(carDevotionalId(d.devotionalId, d.day, d.slot))}`;
  const parsed = parseChapterAudioUrl(t.src);
  if (!parsed || parsed.ho !== t.ho || parsed.chapter !== t.chapter) return undefined;
  if (t.planId != null && t.planDay != null && t.planReadingIndex != null) {
    return `plan/${encodeURIComponent(t.planId)}/${t.planDay}/${t.planReadingIndex}/${t.ho}/${t.chapter}`;
  }
  return `ch/${t.ho}/${t.chapter}`;
}

function toEngineTrack(t: Track): EngineTrack {
  return {
    src: t.src,
    title: t.title,
    subtitle: t.subtitle,
    speech: t.speech,
    mediaId: nativeMediaId(t),
    group: t.readingGroup,
  };
}

/* -------------------------------- media session ------------------------------- */

function mediaSession(): MediaSession | null {
  // A native engine provides its own OS controls (foreground MediaSessionService), so
  // skip the web Media Session there to avoid two controllers fighting.
  if (!engine.usesWebMediaSession) return null;
  return typeof navigator !== "undefined" && "mediaSession" in navigator ? navigator.mediaSession : null;
}
function setMediaPlaybackState(s: "playing" | "paused" | "none") {
  const ms = mediaSession();
  if (ms) ms.playbackState = s;
}
function syncPositionState() {
  const ms = mediaSession();
  const dur = engine.duration();
  if (!ms || !Number.isFinite(dur) || dur <= 0) return;
  try {
    ms.setPositionState({ duration: dur, position: Math.min(engine.currentTime(), dur), playbackRate: state.rate });
  } catch {
    /* Safari/older WebViews may throw on bad values — non-fatal */
  }
}
function setMediaMetadata(t: Track) {
  const ms = mediaSession();
  if (!ms) return;
  try {
    if ("MediaMetadata" in window) {
      ms.metadata = new MediaMetadata({ title: t.title, artist: t.subtitle, album: "Bread of Life" });
    }
    ms.setActionHandler("play", () => play());
    ms.setActionHandler("pause", () => pause());
    ms.setActionHandler("previoustrack", () => prev());
    ms.setActionHandler("nexttrack", () => next());
    ms.setActionHandler("seekto", (d) => {
      if (typeof d.seekTime === "number") seekTo(d.seekTime);
    });
    ms.setActionHandler("seekbackward", (d) => seekBy(-(d.seekOffset ?? 10)));
    ms.setActionHandler("seekforward", (d) => seekBy(d.seekOffset ?? 10));
  } catch {
    /* some handlers unsupported on some platforms — non-fatal */
  }
}

/* --------------------------------- controls ---------------------------------- */

function loadIndex(index: number, autoplay: boolean) {
  const t = state.queue[index];
  if (!t) return;
  advancing = false; // new track — allow the next advance
  activate(engineFor(t));
  engine.load(toEngineTrack(t));
  set({ index, currentTime: 0, duration: 0, loading: true });
  setMediaMetadata(t);
  if (autoplay) engine.play();
}

/** Start a fresh queue at `startIndex` and play. `onComplete` fires each time a track
 *  finishes (used by the plan reader to mark readings done). On a native-queue engine the
 *  whole playlist is handed to the OS player so it advances itself, even in the background;
 *  on HTML5 the controller steps through track by track. */
export function playQueue(tracks: Track[], opts?: { startIndex?: number; onComplete?: TrackCompleteHandler }) {
  if (!tracks.length) return;
  // A new queue starts without a sleep timer (native clears its own with set_queue).
  clearSleep();
  onTrackComplete = opts?.onComplete ?? null;
  const start = Math.max(0, Math.min(opts?.startIndex ?? 0, tracks.length - 1));
  set({ queue: tracks });
  activate(engineFor(tracks[start]));
  if (engine.supportsNativeQueue) {
    heard = new Set(); // a new queue: native's list starts empty with it
    set({ index: start, currentTime: 0, duration: 0, loading: true });
    setMediaMetadata(tracks[start]);
    engine.loadQueue?.(tracks.map(toEngineTrack), start);
  } else {
    loadIndex(start, true);
  }
}

export function play() {
  engine.play();
}
export function pause() {
  engine.pause();
}
export function toggle() {
  if (state.playing) pause();
  else play();
}
export function next() {
  if (engine.supportsNativeQueue) {
    engine.queueNext?.(); // native player advances; onIndexChange updates us
    return;
  }
  if (state.index < state.queue.length - 1) loadIndex(state.index + 1, true);
  else {
    // End of queue. Clear the advance guard here too — only loadIndex used to do it,
    // so a queue that ran to its end left `advancing` stuck true and the NEXT track
    // to finish was never marked read or advanced past.
    advancing = false;
    set({ playing: false });
  }
}
export function prev() {
  if (engine.supportsNativeQueue) {
    engine.queuePrev?.();
    return;
  }
  // restart current if we're >3s in, else go to the previous track
  if (engine.currentTime() > 3) {
    seekTo(0);
  } else if (state.index > 0) {
    loadIndex(state.index - 1, true);
  } else {
    seekTo(0);
  }
}
export function jumpTo(index: number) {
  if (index < 0 || index >= state.queue.length) return;
  if (engine.supportsNativeQueue) {
    // The native player holds the whole playlist: skip within it. A skip is not listening,
    // so nothing between is marked, and the chapters already heard stay heard.
    set({ index, currentTime: 0, duration: 0, loading: true });
    setMediaMetadata(state.queue[index]);
    engine.queueSkipTo?.(index, state.queue.map(toEngineTrack));
    return;
  }
  loadIndex(index, true);
}

/** Whether the active engine can change playback speed (the Linux desktop one can't).
 *  The speeds offered are src/audio/speeds.json, shared with Android Auto's speed button. */
export const canSetRate = !!mainEngine.supportsRate;

export function setRate(rate: number) {
  if (!canSetRate || !Number.isFinite(rate) || rate <= 0) return;
  mainEngine.setRate?.(rate);
  speechEngine?.setRate?.(rate);
  set({ rate });
}
export function seekTo(sec: number) {
  engine.seekTo(sec);
  set({ currentTime: engine.currentTime() });
}
export function seekBy(delta: number) {
  seekTo(engine.currentTime() + delta);
}
export function stop() {
  clearSleep(); // native's stop clears its own
  engine.release();
  setMediaPlaybackState("none");
  const ms = mediaSession();
  if (ms) ms.metadata = null;
  onTrackComplete = null;
  advancing = false;
  heard = new Set();
  set({ ...EMPTY, rate: state.rate }); // the chosen speed outlives the queue
}

/* -------------------------------- sleep timer --------------------------------- */

/*
 * On Android the timer runs natively (`set_sleep_timer`): the WebView's timers are frozen in
 * the background, while the playback service keeps running. Everywhere else it runs here,
 * checked on every time update (which a playing <audio> element keeps firing in a background
 * tab) and on a one-second interval (which covers a paused player).
 */

let sleepInterval: ReturnType<typeof setInterval> | null = null;
/** The volume the JS timer last set (1 = untouched). */
let sleepVolume = 1;

function sameSleep(a: SleepTimer | null, b: SleepTimer | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && (a.kind !== "time" || a.endsAt === (b as { endsAt: number }).endsAt);
}

function sleepFromNative(t: NativeSleepTimer | null): SleepTimer | null {
  if (!t) return null;
  if (t.mode === "item") return { kind: "chapter" };
  if (t.mode === "group") return { kind: "reading" };
  if (typeof t.endsAtEpochMs === "number") return { kind: "time", endsAt: t.endsAtEpochMs };
  if (typeof t.remainingMs === "number") return { kind: "time", endsAt: Date.now() + t.remainingMs };
  return null;
}

function sleepToNative(t: SleepTimer | null): NativeSleepTimerArg | null {
  if (!t) return null;
  if (t.kind === "chapter") return { endOfItem: true };
  if (t.kind === "reading") return { endOfGroup: true };
  return { atEpochMs: Math.round(t.endsAt) };
}

/** Is queue[index] the last chapter of its reading (or not part of a plan day's reading)? */
export function isLastOfReading(queue: Track[], index: number): boolean {
  const t = queue[index];
  if (!t || t.readingGroup == null) return true;
  const n = queue[index + 1];
  return !n || n.readingGroup !== t.readingGroup || n.planId !== t.planId || n.planDay !== t.planDay;
}

/** Whether "End of this reading" means more than "End of this chapter": a plan day's queue. */
export function hasReadings(s: AudioState): boolean {
  return s.queue[s.index]?.readingGroup != null;
}

/**
 * Milliseconds until the sleep timer pauses playback, or null when that is not known yet (a
 * chapter whose length is unknown, or a reading with chapters still to come). At normal speed
 * for the time left in a chapter, so 1.5× speed ends a chapter sooner.
 */
export function sleepRemainingMs(s: AudioState, now = Date.now()): number | null {
  const t = s.sleep;
  if (!t) return null;
  if (t.kind === "time") return Math.max(0, t.endsAt - now);
  if (t.kind === "reading" && !isLastOfReading(s.queue, s.index)) return null;
  if (!(s.duration > 0)) return null;
  return Math.max(0, ((s.duration - s.currentTime) / (s.rate > 0 ? s.rate : 1)) * 1000);
}

function sleepEndsWithCurrentTrack(): boolean {
  const t = state.sleep;
  if (!t || t.kind === "time") return false;
  return t.kind === "chapter" || isLastOfReading(state.queue, state.index);
}

function setEngineVolume(v: number) {
  if (Math.abs(v - sleepVolume) < 0.01 && !(v === 1 && sleepVolume !== 1)) return;
  sleepVolume = v;
  engine.setVolume?.(v);
}

/** Forget the timer and put the volume back. Native's own timer is cleared by the caller. */
function clearSleep() {
  if (sleepInterval !== null) clearInterval(sleepInterval);
  sleepInterval = null;
  if (sleepVolume !== 1) {
    sleepVolume = 1;
    engine.setVolume?.(1);
  }
  if (state.sleep) set({ sleep: null });
}

/** JS timer: fade as the end nears, and pause when it comes. */
function checkSleep() {
  const t = state.sleep;
  if (!t || engine.supportsNativeSleepTimer) return;
  const remaining = sleepRemainingMs(state);
  if (t.kind === "time" && remaining !== null && remaining <= 0) {
    // Pause first, then restore the volume: the engine applies them in that order.
    if (state.playing) pause();
    clearSleep();
    return;
  }
  if (t.kind !== "time" && !sleepEndsWithCurrentTrack()) return setEngineVolume(1);
  setEngineVolume(remaining === null ? 1 : Math.max(0, Math.min(1, remaining / SLEEP_FADE_MS)));
}

/** The chapter (or reading) the timer ends with has just ended: record it as heard, load the
 *  next chapter paused (so Play carries on with it), and clear the timer. */
function pauseAtBoundary() {
  const finished = state.queue[state.index];
  const idx = state.index;
  if (finished && onTrackComplete) {
    try {
      onTrackComplete(finished, idx);
    } catch {
      /* non-fatal */
    }
  }
  if (idx < state.queue.length - 1) {
    loadIndex(idx + 1, false);
    // Nothing asked the next chapter to play, so nothing will say it has stopped loading.
    set({ loading: false, playing: false });
  }
  clearSleep();
}

/**
 * Start, replace or cancel (null) the sleep timer. It pauses (never stops) playback after a
 * fade, keeps going while the app is in the background, and is cleared by stop and by a new
 * queue. "reading" is the end of a plan day's passage; outside a plan day it is the chapter.
 */
export function setSleepTimer(choice: SleepChoice | null) {
  if (!state.queue.length) return;
  let next: SleepTimer | null = null;
  if (choice && "minutes" in choice) {
    if (!Number.isFinite(choice.minutes) || choice.minutes <= 0) return;
    next = { kind: "time", endsAt: Date.now() + Math.round(choice.minutes * 60_000) };
  } else if (choice) {
    next = { kind: choice.endOf === "reading" && hasReadings(state) ? "reading" : "chapter" };
  }
  if (engine.supportsNativeSleepTimer) {
    set({ sleep: next });
    engine.setSleepTimer?.(sleepToNative(next));
    return;
  }
  clearSleep();
  if (!next) return;
  set({ sleep: next });
  sleepInterval = setInterval(checkSleep, 1000);
  checkSleep();
}

/* ---------------------------------- react ------------------------------------ */

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** The whole audio state. Re-renders on every change, the time included: prefer
 *  `useAudioSelector` for anything that does not show the time. */
export function useAudio(): AudioState {
  return useSyncExternalStore(subscribe, () => state, () => EMPTY);
}

/** Equal when both are the same value, or objects with the same keys holding the same values. */
export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ka = Object.keys(a) as (keyof T)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && Object.is(a[k], b[k]));
}

/** The current audio snapshot, for one-shot reads (e.g. pinning a timestamp without subscribing). */
export function getAudioState(): AudioState {
  return state;
}

/**
 * Part of the audio state: the component re-renders only when what `select` returns
 * changes (compared shallowly), not on every time update.
 *
 *   const { playing, loading } = useAudioSelector((s) => ({ playing: s.playing, loading: s.loading }));
 */
export function useAudioSelector<T>(select: (s: AudioState) => T, isEqual: (a: T, b: T) => boolean = shallowEqual): T {
  const last = useRef<{ from: AudioState; select: (s: AudioState) => T; value: T } | null>(null);
  const read = () => {
    const prev = last.current;
    if (prev && prev.from === state && prev.select === select) return prev.value;
    const value = select(state);
    // Same selection from a newer state (or re-rendered selector): keep the old value so React sees no change.
    const kept = prev && isEqual(prev.value, value) ? prev.value : value;
    last.current = { from: state, select, value: kept };
    return kept;
  };
  return useSyncExternalStore(subscribe, read, read);
}

/** For tests: how many components (or hooks) are subscribed. */
export function audioSubscriberCount(): number {
  return listeners.size;
}

/** Is the given chapter the one currently loaded in the player? */
export function isCurrentChapter(ho: string, chapter: number): boolean {
  const t = state.queue[state.index];
  return !!t && t.ho === ho && t.chapter === chapter;
}
