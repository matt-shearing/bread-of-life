import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  AlertCircle,
  BookmarkPlus,
  BookOpen,
  Check,
  ChevronDown,
  ChevronsRight,
  Gauge,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Sunrise,
  Sunset,
  X,
} from "lucide-react";
import {
  canSetRate,
  getAudioState,
  jumpTo,
  next,
  prev,
  seekBy,
  seekTo,
  setRate,
  toggle,
  useAudioSelector,
  type Track,
} from "@/audio/controller";
import { addAudioPin, estimateVerseFromProgress } from "@/audio/pins";
import { speeds as SPEEDS } from "@/audio/speeds.json";
import { groupDayReadings, type ReadingGroup } from "@/audio/readingGroups";
import { playDevotionalReading } from "@/audio/devotionalAudio";
import { getChapter, loadChapterFor, translationById, verses, type Chapter } from "@/data/bible";
import { mmdd } from "@/data/devotional";
import { getAnyPlan, type Plan } from "@/data/plans";
import { db } from "@/db";
import { bookByHo, refRange } from "@/lib/osis";
import { useUI } from "@/store/ui";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui";
import { SleepControl } from "./SleepTimer";
import { cn } from "@/lib/cn";
import { formatClock as fmt, MONTH_NAMES } from "@/lib/day";

/**
 * Now Playing — the full view behind the mini-player. A full-screen sheet on a phone
 * (one column) and on a fold's unfolded inner screen or a small tablet (two columns:
 * player beside the day's list); swipe it down, press back, or tap the chevron to
 * close. On a large screen it is a centred panel over the dimmed page.
 *
 * It is an overlay, not a route. Opening it pushes `?np=1` onto the CURRENT location,
 * so the Android back button and browser back close it, while the page underneath
 * stays mounted — the guided reader keeps its place and its leave-guard (which watches
 * the pathname) is not tripped by opening the player.
 */

const PARAM = "np";

/** Open the Now Playing sheet over whatever page is showing. */
export function useOpenNowPlaying() {
  const navigate = useNavigate();
  const location = useLocation();
  return useCallback(() => {
    const params = new URLSearchParams(location.search);
    if (params.get(PARAM) === "1") return;
    params.set(PARAM, "1");
    navigate({ pathname: location.pathname, search: `?${params}` }, { state: { npPushed: true } });
  }, [navigate, location.pathname, location.search]);
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Below `lg` the player is a full-screen sheet (phones, and a fold's near-square inner
 *  screen, where a dimmed page around a floating panel only wastes room); from `lg` up
 *  it is a floating panel. The sheet swipes down to close. */
function isSheetLayout(): boolean {
  return typeof window !== "undefined" && !window.matchMedia?.("(min-width: 1024px)").matches;
}

/** Below `md` the player and the list share one scroller (single column). */
function isPhoneWidth(): boolean {
  return typeof window !== "undefined" && !window.matchMedia?.("(min-width: 768px)").matches;
}

/* ================================== sheet ================================== */

export function NowPlaying() {
  const location = useLocation();
  const navigate = useNavigate();
  const track = useAudioSelector((s) => s.queue[s.index]);
  const open = new URLSearchParams(location.search).get(PARAM) === "1";

  const close = useCallback(() => {
    if ((location.state as { npPushed?: boolean } | null)?.npPushed) {
      navigate(-1);
    } else {
      // Arrived with ?np=1 already in the URL (a reload): drop it in place.
      const params = new URLSearchParams(location.search);
      params.delete(PARAM);
      const search = params.toString();
      navigate({ pathname: location.pathname, search: search ? `?${search}` : "" }, { replace: true });
    }
  }, [location.state, location.search, location.pathname, navigate]);

  // Nothing playing any more (the mini-player's ✕, or the queue was cleared): close.
  useEffect(() => {
    if (open && !track) close();
  }, [open, track, close]);

  if (!open || !track) return null;
  return <NowPlayingSheet track={track} onClose={close} />;
}

function NowPlayingSheet({ track, onClose }: { track: Track; onClose: () => void }) {
  const { queue, index, playing, loading } = useAudioSelector((s) => ({
    queue: s.queue,
    index: s.index,
    playing: s.playing,
    loading: s.loading,
  }));
  const navigate = useNavigate();
  const goTo = useUI((s) => s.goTo);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [rightTab, setRightTab] = useState<"queue" | "text">("queue");

  const devo = track.devotional;
  const isDay = !devo && track.planId != null && track.planDay != null;
  const day = useDayReadings(isDay ? track.planId! : null, isDay ? track.planDay! : null);

  // Escape closes, Tab cycles inside the modal, and focus restores on the way out.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const active = document.activeElement as HTMLElement | null;
        // Let an open Radix popover (Speed / Sleep) manage its own focus while inside it.
        if (active?.closest("[data-radix-popper-content-wrapper]")) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => !el.hasAttribute("disabled") && el.getAttribute("aria-hidden") !== "true" && el.offsetParent !== null);
        if (!focusables.length) {
          e.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (!active || active === first || !root.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !root.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      before?.focus?.({ preventScroll: true });
    };
  }, [onClose]);

  const drag = useSwipeDown(onClose);

  // "Next reading": the first track of the next passage that has narration.
  const nextReadingIndex = useMemo(() => {
    if (!isDay || track.readingGroup == null) return -1;
    return queue.findIndex(
      (t, i) =>
        i > index &&
        t.planId === track.planId &&
        t.planDay === track.planDay &&
        t.readingGroup != null &&
        t.readingGroup > track.readingGroup!,
    );
  }, [isDay, queue, index, track]);

  function openInReader() {
    if (devo) {
      navigate(`/devotional?day=${devo.day}&r=${devo.index}`, { replace: true });
    } else if (isDay) {
      const r = track.planReadingIndex != null ? `?reading=${track.planReadingIndex}` : "";
      navigate(`/guided/${track.planId}/${track.planDay}${r}`, { replace: true });
    } else {
      goTo(track.ho, track.chapter);
      navigate("/bible", { replace: true });
    }
  }

  const book = bookByHo(track.ho);
  const group = day.groups?.[track.readingGroup ?? -1];
  const context = devo
    ? "Morning and Evening · C. H. Spurgeon"
    : isDay
      ? [day.plan?.name, `Day ${(track.planDay ?? 0) + 1}`].filter(Boolean).join(" · ")
      : track.subtitle;
  // While today's Morning reading plays, offer the Evening one (nothing more: no list).
  const eveningLater = devo?.slot === "morning" && devo.day === mmdd();
  const hasList = isDay ? (day.groups?.length ?? 0) > 0 : queue.length > 1;
  const canReadText = !devo && !!track.ho && track.chapter > 0;
  const hasRightPane = hasList || canReadText;
  const activeRightTab = !hasList ? "text" : !canReadText ? "queue" : rightTab;

  return (
    <div
      ref={dialogRef}
      className="fixed inset-0 z-40 lg:flex lg:items-center lg:justify-center lg:p-8"
      role="dialog"
      aria-modal="true"
      aria-label={`Now playing: ${track.title}`}
    >
      {/* Backdrop — only visible (and clickable) around the desktop panel. */}
      <div
        className="absolute inset-0 hidden bg-black/40 backdrop-blur-sm motion-safe:animate-fade-in lg:block"
        onClick={onClose}
        aria-hidden="true"
      />

      <div
        ref={drag.sheetRef}
        className={cn(
          "relative flex h-full w-full flex-col overflow-hidden bg-background",
          "motion-safe:animate-sheet-up lg:motion-safe:animate-panel-in",
          "lg:h-[min(720px,calc(100dvh-4rem))] lg:rounded-2xl lg:border lg:border-border lg:shadow-2xl",
          hasRightPane ? "lg:max-w-5xl" : "lg:max-w-md",
        )}
      >
        {/* Warm amber glow from the top — the app's primary, nothing new. */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 h-[55%] bg-[radial-gradient(ellipse_80%_70%_at_50%_0%,hsl(var(--primary)/0.20),transparent_70%)] dark:bg-[radial-gradient(ellipse_80%_70%_at_50%_0%,hsl(var(--primary)/0.14),transparent_70%)]"
          aria-hidden="true"
        />

        {/* Top bar: the grab handle + close. Dragging here pulls the sheet down. */}
        <div
          className="relative shrink-0 touch-none select-none px-3 pt-[calc(env(safe-area-inset-top)+0.5rem)] lg:touch-auto lg:pt-3"
          {...drag.handleProps}
        >
          <div className="mx-auto mb-1 h-1.5 w-10 rounded-full bg-muted-foreground/30 lg:hidden" aria-hidden="true" />
          <div className="flex items-center gap-2">
            <button
              ref={closeRef}
              onClick={onClose}
              aria-label="Close Now Playing"
              className="flex h-10 w-10 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
            >
              <ChevronDown className="lg:hidden" style={{ width: 24, height: 24 }} />
              <X className="hidden lg:block" style={{ width: 20, height: 20 }} />
            </button>
            <div className="min-w-0 flex-1 text-center">
              <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-primary-700 dark:text-primary-300">
                {devo ? `${devo.slot === "morning" ? "Morning" : "Evening"} devotional` : isDay ? "Daily reading" : "Now playing"}
              </div>
              <div className="truncate text-xs text-muted-foreground">{context}</div>
            </div>
            <button
              onClick={openInReader}
              aria-label={devo ? "Open the devotional" : isDay ? "Open today's reading" : `Open ${track.title} in the Bible`}
              title={devo ? "Open the devotional" : isDay ? "Open today's reading" : "Open in the Bible"}
              className="flex h-10 w-10 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
            >
              <BookOpen style={{ width: 20, height: 20 }} />
            </button>
          </div>
        </div>

        <div
          data-np-scroll
          className={cn(
            "relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(env(safe-area-inset-bottom)+1rem)]",
            hasRightPane && "md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:overflow-hidden lg:pb-0",
          )}
        >
          {/* ------------------------------- player ------------------------------ */}
          <section className="flex flex-col items-center px-6 pb-6 pt-2 md:justify-center md:overflow-y-auto md:px-10 md:py-8">
            {devo ? (
              <DevotionalCover slot={devo.slot} day={devo.day} reference={devo.ref} playing={playing} {...drag.handleProps} />
            ) : (
              <Cover
                bookName={book?.name ?? track.ho}
                chapter={track.chapter}
                kicker={group?.kicker ?? (book?.testament === "NT" ? "New Testament" : "Old Testament")}
                playing={playing}
                {...drag.handleProps}
              />
            )}

            <div className="mt-6 w-full max-w-sm text-center">
              <h2 className="font-serif text-2xl font-bold leading-tight">{track.title}</h2>
              <p className="mt-1 truncate text-sm text-muted-foreground">
                {isDay && group && group.items.length > 1 ? `${group.label} · ` : ""}
                {track.subtitle}
              </p>
            </div>

            <Scrubber />

            {/* Transport */}
            <div className="mt-4 flex w-full max-w-sm items-center justify-between">
              <RoundButton label="Back 10 seconds" onClick={() => seekBy(-10)}>
                <SkipIcon dir="back" n={10} />
              </RoundButton>
              <RoundButton label="Previous chapter" onClick={prev}>
                <SkipBack style={{ width: 24, height: 24 }} fill="currentColor" />
              </RoundButton>
              <button
                onClick={toggle}
                aria-label={playing ? "Pause" : "Play"}
                className="flex h-[72px] w-[72px] items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg shadow-primary/30 transition-transform hover:bg-primary-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background motion-safe:active:scale-95"
              >
                {loading ? (
                  <Loader2 className="motion-safe:animate-spin" style={{ width: 30, height: 30 }} />
                ) : playing ? (
                  <Pause style={{ width: 30, height: 30 }} fill="currentColor" />
                ) : (
                  <Play className="translate-x-0.5" style={{ width: 30, height: 30 }} fill="currentColor" />
                )}
              </button>
              <RoundButton label="Next chapter" onClick={next} disabled={index >= queue.length - 1}>
                <SkipForward style={{ width: 24, height: 24 }} fill="currentColor" />
              </RoundButton>
              <RoundButton label="Forward 30 seconds" onClick={() => seekBy(30)}>
                <SkipIcon dir="forward" n={30} />
              </RoundButton>
            </div>

            {/* Secondary: pin moment, speed, sleep timer, next reading */}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              {canReadText && <PinMomentButton track={track} />}
              {canSetRate && <SpeedControl />}
              <SleepControl />
              {eveningLater && (
                <button
                  onClick={() => void playDevotionalReading(devo.devotionalId, devo.day, 1)}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card/70 px-3.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
                >
                  <Sunset style={{ width: 16, height: 16 }} className="text-primary-600 dark:text-primary-400" />
                  Later today: Evening
                </button>
              )}
              {isDay && (
                <button
                  onClick={() => nextReadingIndex >= 0 && jumpTo(nextReadingIndex)}
                  disabled={nextReadingIndex < 0}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card/70 px-3.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 [@media(pointer:coarse)]:h-11"
                >
                  <ChevronsRight style={{ width: 17, height: 17 }} className="text-primary-600 dark:text-primary-400" />
                  Next reading
                </button>
              )}
            </div>
          </section>

          {/* ---------------------- up next / chapter text ----------------------- */}
          {hasRightPane && (
            <section className="flex flex-col border-t border-border/70 md:min-h-0 md:border-l md:border-t-0 md:bg-card/40">
              {hasList && canReadText && (
                <div className="shrink-0 border-b border-border/60 px-4 py-3 md:px-6">
                  <div
                    role="tablist"
                    aria-label="Follow along or view queue"
                    className="grid grid-cols-2 rounded-full border border-border bg-muted/60 p-1"
                  >
                    <button
                      role="tab"
                      aria-selected={activeRightTab === "queue"}
                      onClick={() => setRightTab("queue")}
                      className={cn(
                        "rounded-full px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-9",
                        activeRightTab === "queue"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Up next
                    </button>
                    <button
                      role="tab"
                      aria-selected={activeRightTab === "text"}
                      onClick={() => setRightTab("text")}
                      className={cn(
                        "rounded-full px-3 py-1.5 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-9",
                        activeRightTab === "text"
                          ? "bg-card text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      Chapter text
                    </button>
                  </div>
                </div>
              )}
              <div className="md:min-h-0 md:flex-1 md:overflow-y-auto">
                {activeRightTab === "text" ? (
                  <ChapterFollowAlong track={track} onOpenInReader={openInReader} />
                ) : isDay ? (
                  <DayList track={track} day={day} />
                ) : (
                  <UpNextList queue={queue} index={index} />
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/* ================================= pieces ================================== */

/** The "artwork": a warm book-cover card with the book and a large chapter numeral. */
function Cover({
  bookName,
  chapter,
  kicker,
  playing,
  ...rest
}: {
  bookName: string;
  chapter: number;
  kicker: string;
  playing: boolean;
} & HTMLAttributes<HTMLDivElement>) {
  return (
    <CoverFrame playing={playing} {...rest}>
      <BookOpen
        className="absolute -bottom-6 -right-6 text-primary-600/10 dark:text-primary-300/10"
        style={{ width: 150, height: 150 }}
        aria-hidden="true"
      />
      <div className="text-[11px] font-semibold uppercase tracking-[0.2em] text-primary-700/80 dark:text-primary-300/80">
        {kicker}
      </div>
      <div className="mt-2 px-4 text-center font-serif text-xl font-bold leading-tight">{bookName}</div>
      <div className="mt-1 font-serif text-[5.5rem] font-bold leading-none tabular-nums text-primary-700 dark:text-primary-400">
        {chapter}
      </div>
      <div className="mt-3 h-4">{playing && <EqBars className="text-primary-600 dark:text-primary-400" />}</div>
    </CoverFrame>
  );
}

/** The devotional's "artwork": sunrise or sunset, the date, and the key reference. */
function DevotionalCover({
  slot,
  day,
  reference,
  playing,
  ...rest
}: {
  slot: "morning" | "evening";
  day: string;
  reference: string;
  playing: boolean;
} & HTMLAttributes<HTMLDivElement>) {
  const [m, d] = day.split("-").map(Number);
  const Icon = slot === "morning" ? Sunrise : Sunset;
  return (
    <CoverFrame playing={playing} {...rest}>
      <Icon
        className="absolute -bottom-6 -right-6 text-primary-600/10 dark:text-primary-300/10"
        style={{ width: 150, height: 150 }}
        aria-hidden="true"
      />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.2em] text-primary-700/80 dark:text-primary-300/80">
        <Icon style={{ width: 14, height: 14 }} aria-hidden="true" />
        {slot === "morning" ? "Morning" : "Evening"}
      </div>
      <div className="mt-1 font-serif text-[5.5rem] font-bold leading-none tabular-nums text-primary-700 dark:text-primary-400">
        {d}
      </div>
      <div className="font-serif text-xl font-bold leading-tight">{MONTH_NAMES[m - 1]}</div>
      {reference && <div className="mt-1 px-4 text-center text-sm text-primary-800/80 dark:text-primary-200/80">{reference}</div>}
      <div className="mt-2 h-4">{playing && <EqBars className="text-primary-600 dark:text-primary-400" />}</div>
    </CoverFrame>
  );
}

/** The square "artwork" both covers share: a warm tile with a glow while playing. */
function CoverFrame({ playing, children, ...rest }: { playing: boolean; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className="relative aspect-square w-full max-w-[clamp(7.5rem,calc(100dvh-26rem),18rem)] touch-none select-none md:max-w-[clamp(10rem,calc(100dvh-25rem),22rem)] lg:max-w-[18rem] lg:touch-auto"
      {...rest}
    >
      <div
        className={cn(
          "absolute inset-0 rounded-[28px] bg-primary/25 blur-2xl transition-opacity duration-700 dark:bg-primary/20",
          playing ? "opacity-100" : "opacity-40",
        )}
        aria-hidden="true"
      />
      <div className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden rounded-[28px] border border-primary-200/70 bg-gradient-to-br from-primary-50 via-primary-100 to-primary-200 text-primary-900 shadow-xl dark:border-primary-500/20 dark:from-[hsl(30_22%_17%)] dark:via-[hsl(28_20%_14%)] dark:to-[hsl(26_18%_11%)] dark:text-primary-100">
        {children}
      </div>
    </div>
  );
}

function EqBars({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex h-4 items-end gap-[3px]", className)} aria-hidden="true">
      {[0, 180, 360, 90].map((d) => (
        <span
          key={d}
          className="h-full w-[3px] origin-bottom rounded-full bg-current motion-safe:animate-np-bar motion-reduce:scale-y-75"
          style={{ animationDelay: `${d}ms` }}
        />
      ))}
    </span>
  );
}

function RoundButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className="flex h-12 w-12 items-center justify-center rounded-full text-foreground/80 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-35"
    >
      {children}
    </button>
  );
}

/** A circular-arrow icon with the jump size written inside it. */
function SkipIcon({ dir, n }: { dir: "back" | "forward"; n: number }) {
  const Icon = dir === "back" ? RotateCcw : RotateCw;
  return (
    <span className="relative flex items-center justify-center">
      <Icon style={{ width: 28, height: 28 }} strokeWidth={1.75} />
      <span className="absolute pt-[2px] text-[9px] font-bold tabular-nums">{n}</span>
    </span>
  );
}

/** Large scrubber: drag or click to seek, arrow keys ±5 s. Shows elapsed and remaining. */
function Scrubber() {
  const { currentTime, duration } = useAudioSelector((s) => ({ currentTime: s.currentTime, duration: s.duration }));
  const barRef = useRef<HTMLDivElement>(null);
  const [dragAt, setDragAt] = useState<number | null>(null);
  const shown = dragAt ?? currentTime;
  const pct = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0;

  const timeAt = (clientX: number) => {
    const r = barRef.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * duration;
  };

  function onDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (!duration) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragAt(timeAt(e.clientX));
  }
  function onMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (dragAt === null) return;
    setDragAt(timeAt(e.clientX));
  }
  function onUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (dragAt === null) return;
    seekTo(timeAt(e.clientX));
    setDragAt(null);
  }

  return (
    <div className="mt-6 w-full max-w-sm">
      <div
        ref={barRef}
        role="slider"
        tabIndex={0}
        aria-label="Seek"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={`${fmt(shown)} of ${fmt(duration)}`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={() => setDragAt(null)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft") seekBy(-5);
          else if (e.key === "ArrowRight") seekBy(5);
          else return;
          e.preventDefault();
        }}
        className="group relative flex h-8 cursor-pointer touch-none items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-foreground/10 transition-[height] group-hover:h-2">
          <div className="absolute inset-y-0 left-0 rounded-full bg-primary" style={{ width: `${pct}%` }} />
        </div>
        <div
          className={cn(
            "absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-background bg-primary shadow-md transition-transform",
            dragAt !== null ? "scale-125" : "scale-100",
          )}
          style={{ left: `${pct}%` }}
          aria-hidden="true"
        />
      </div>
      <div className="mt-1 flex justify-between text-xs tabular-nums text-muted-foreground">
        <span>{fmt(shown)}</span>
        <span>{duration > 0 ? `-${fmt(duration - shown)}` : "--:--"}</span>
      </div>
    </div>
  );
}

function PinMomentButton({ track }: { track: Track }) {
  const [status, setStatus] = useState<"idle" | "pinned" | "error">("idle");
  const [errorText, setErrorText] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  async function onPin() {
    // Capture the exact timestamp synchronously without pausing playback.
    const { currentTime, duration } = getAudioState();
    const ch = await getChapter(track.ho, track.chapter).catch(() => null);
    const verseCount = ch ? verses(ch).length : 0;
    const estimatedVerse = estimateVerseFromProgress(currentTime, duration, verseCount);
    const res = addAudioPin({
      ho: track.ho,
      chapter: track.chapter,
      label: track.title,
      positionSec: currentTime,
      durationSec: duration,
      estimatedVerse,
    });
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    if (res.ok) {
      setStatus("pinned");
      setErrorText(null);
      timerRef.current = setTimeout(() => setStatus("idle"), 2000);
    } else {
      setStatus("error");
      setErrorText(res.error);
      timerRef.current = setTimeout(() => {
        setStatus("idle");
        setErrorText(null);
      }, 4000);
    }
  }

  return (
    <button
      onClick={() => void onPin()}
      title={status === "error" ? (errorText ?? "Couldn’t save pin") : undefined}
      aria-label={
        status === "pinned"
          ? `Pinned ${track.title}`
          : status === "error"
            ? "Couldn’t save pin"
            : `Pin this moment in ${track.title}`
      }
      className={cn(
        "inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11",
        status === "pinned"
          ? "border-primary/50 bg-primary/15 text-primary-800 dark:text-primary-200"
          : status === "error"
            ? "border-destructive/50 bg-destructive/10 text-destructive"
            : "border-border bg-card/70 text-foreground hover:border-primary/40 hover:bg-primary/5",
      )}
    >
      {status === "pinned" ? (
        <Check style={{ width: 15, height: 15 }} className="text-primary-700 dark:text-primary-300" strokeWidth={2.5} />
      ) : status === "error" ? (
        <AlertCircle style={{ width: 15, height: 15 }} className="text-destructive" />
      ) : (
        <BookmarkPlus style={{ width: 15, height: 15 }} className="text-primary-600 dark:text-primary-400" />
      )}
      <span aria-live="polite">
        {status === "pinned" ? "Pinned ✓" : status === "error" ? "Couldn’t save pin" : "Pin moment"}
      </span>
    </button>
  );
}

function SpeedControl() {
  const rate = useAudioSelector((s) => s.rate);
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          aria-label={`Playback speed ${rate}×`}
          className="inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-card/70 px-3.5 text-sm font-medium tabular-nums shadow-sm transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
        >
          <Gauge style={{ width: 16, height: 16 }} className="text-primary-600 dark:text-primary-400" />
          {rate}×
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-1.5" side="top">
        <div className="text-center text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Speed</div>
        <div className="mt-1 grid grid-cols-3 gap-1">
          {SPEEDS.map((s) => (
            <button
              key={s}
              onClick={() => {
                setRate(s);
                setOpen(false);
              }}
              aria-pressed={s === rate}
              className={cn(
                "h-9 min-w-14 rounded-md px-2 text-sm font-medium tabular-nums transition-colors",
                s === rate ? "bg-primary text-primary-foreground" : "hover:bg-accent",
              )}
            >
              {s}×
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/* ============================== day's readings ============================== */

interface DayData {
  plan: Plan | null | undefined;
  groups: ReadingGroup[] | null;
  readings: { ho: string; chapter: number; vStart?: number; vEnd?: number }[];
  done: Set<number>;
}

/** The plan day behind the queue, its passages, and which plan readings are done (live). */
function useDayReadings(planId: string | null, day: number | null): DayData {
  const [plan, setPlan] = useState<Plan | null | undefined>(undefined);
  useEffect(() => {
    if (!planId) return;
    let alive = true;
    getAnyPlan(planId).then((p) => alive && setPlan(p ?? null));
    return () => {
      alive = false;
    };
  }, [planId]);

  // Live: narration marks each chapter read as it finishes, and this list follows.
  const progress = useLiveQuery(() => (planId ? db.plans.get(planId) : undefined), [planId]);

  return useMemo(() => {
    const readings = plan && day != null ? (plan.days[day] ?? []) : [];
    const groups = readings.length ? groupDayReadings(readings) : null;
    const done = new Set<number>();
    if (day != null && progress) {
      if (progress.completedDays?.includes(day)) readings.forEach((_, i) => done.add(i));
      for (const i of progress.chapterProgress?.[day] ?? []) done.add(i);
    }
    return { plan, groups, readings, done };
  }, [plan, day, progress]);
}

type RowStatus = "playing" | "done" | "next" | "later" | "unread";

function DayList({ track, day }: { track: Track; day: DayData }) {
  const { queue, index } = useAudioSelector((s) => ({ queue: s.queue, index: s.index }));
  const groups = day.groups ?? [];
  const cur = track.readingGroup ?? -1;
  const doneCount = groups.filter((g) => g.items.every((i) => day.done.has(i))).length;
  const listRef = useScrollCurrentIntoView(cur);

  // First queue index for each passage (only tracks from this same plan day).
  const firstTrack = useMemo(() => {
    const m = new Map<number, number>();
    queue.forEach((t, i) => {
      if (t.planId !== track.planId || t.planDay !== track.planDay || t.readingGroup == null) return;
      if (!m.has(t.readingGroup)) m.set(t.readingGroup, i);
    });
    return m;
  }, [queue, track.planId, track.planDay]);

  const firstAfter = groups.find((g) => g.index > cur && firstTrack.has(g.index))?.index;

  return (
    <div className="px-4 py-5 md:px-6 md:py-7" ref={listRef}>
      <div className="flex items-end justify-between gap-3 px-1">
        <div>
          <h3 className="font-serif text-lg font-bold">Today's readings</h3>
          <p className="text-xs text-muted-foreground">
            {doneCount} of {groups.length} read
          </p>
        </div>
        <div className="mb-1 flex gap-1" aria-hidden="true">
          {groups.map((g) => (
            <span
              key={g.index}
              className={cn(
                "h-1.5 w-5 rounded-full transition-colors",
                g.index === cur
                  ? "bg-primary"
                  : g.items.every((i) => day.done.has(i))
                    ? "bg-success"
                    : "bg-foreground/10",
              )}
            />
          ))}
        </div>
      </div>

      <ol className="mt-4 space-y-2">
        {groups.map((g) => {
          const allDone = g.items.every((i) => day.done.has(i));
          const status: RowStatus =
            g.index === cur
              ? "playing"
              : allDone
                ? "done"
                : g.index === firstAfter
                  ? "next"
                  : g.index > cur
                    ? "later"
                    : "unread";
          const target = firstTrack.get(g.index);
          return (
            <li key={g.index}>
              <ReadingRow
                group={g}
                status={status}
                readings={day.readings}
                done={day.done}
                playingReading={g.index === cur ? queue[index]?.planReadingIndex : undefined}
                onPlay={target != null ? () => jumpTo(target) : undefined}
              />
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const STATUS_TEXT: Record<RowStatus, string> = {
  playing: "Playing",
  done: "Read",
  next: "Up next",
  later: "",
  unread: "Not read",
};

function ReadingRow({
  group,
  status,
  readings,
  done,
  playingReading,
  onPlay,
}: {
  group: ReadingGroup;
  status: RowStatus;
  readings: DayData["readings"];
  done: Set<number>;
  playingReading: number | undefined;
  onPlay?: () => void;
}) {
  const playing = status === "playing";
  const multi = group.items.length > 1;
  const sameBook = group.items.every((i) => readings[i]?.ho === readings[group.items[0]]?.ho);
  return (
    <button
      onClick={onPlay}
      disabled={!onPlay}
      data-current={playing || undefined}
      data-status={status}
      aria-current={playing ? "true" : undefined}
      aria-label={`${group.kicker}: ${group.label}${STATUS_TEXT[status] ? `, ${STATUS_TEXT[status]}` : ""}${onPlay ? "" : ", no narration"}`}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl border px-3 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        playing
          ? "border-primary/40 bg-primary/10 shadow-sm dark:bg-primary/[0.12]"
          : "border-transparent hover:border-border hover:bg-card",
        !onPlay && "cursor-default opacity-60",
      )}
    >
      <StatusDot status={status} n={group.index + 1} />
      <span className="min-w-0 flex-1">
        <span className="block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">
          {group.kicker}
        </span>
        <span
          className={cn(
            "block truncate font-serif text-[15px] font-bold",
            status === "done" && "text-muted-foreground",
            playing && "text-primary-800 dark:text-primary-200",
          )}
        >
          {group.label}
        </span>
        {multi && (
          <span className="mt-1.5 flex flex-wrap gap-1">
            {group.items.map((i) => {
              const r = readings[i];
              if (!r) return null;
              const isNow = i === playingReading;
              const isDone = done.has(i);
              const text = sameBook
                ? r.vStart != null
                  ? `${r.chapter}:${r.vStart}-${r.vEnd ?? r.vStart}`
                  : `Ch ${r.chapter}`
                : refRange(r.ho, r.chapter, r.vStart, r.vEnd);
              return (
                <span
                  key={i}
                  className={cn(
                    "inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium tabular-nums",
                    isNow
                      ? "bg-primary text-primary-foreground"
                      : isDone
                        ? "bg-success/15 text-success"
                        : "bg-foreground/[0.06] text-muted-foreground",
                  )}
                >
                  {isDone && !isNow && <Check style={{ width: 11, height: 11 }} strokeWidth={3} />}
                  {text}
                </span>
              );
            })}
          </span>
        )}
      </span>
      <span
        className={cn(
          "shrink-0 text-xs font-medium",
          playing ? "text-primary-700 dark:text-primary-300" : status === "done" ? "text-success" : "text-muted-foreground",
        )}
      >
        {onPlay ? STATUS_TEXT[status] : "No audio"}
      </span>
    </button>
  );
}

function StatusDot({ status, n }: { status: RowStatus; n: number }) {
  if (status === "done")
    return (
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-success text-success-foreground">
        <Check style={{ width: 17, height: 17 }} strokeWidth={3} />
      </span>
    );
  if (status === "playing")
    return (
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm shadow-primary/30">
        <EqBars />
      </span>
    );
  return (
    <span
      className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-full border text-sm font-semibold tabular-nums",
        status === "next"
          ? "border-primary/50 text-primary-700 dark:text-primary-300"
          : "border-border text-muted-foreground",
      )}
    >
      {n}
    </span>
  );
}

/* ======================== continuous Bible: up next ========================= */

const UP_NEXT = 12;

function UpNextList({ queue, index }: { queue: Track[]; index: number }) {
  const upcoming = queue.slice(index + 1, index + 1 + UP_NEXT);
  const more = queue.length - (index + 1 + upcoming.length);
  const current = queue[index];
  return (
    <div className="px-4 py-5 md:px-6 md:py-7">
      <h3 className="px-1 font-serif text-lg font-bold">Up next</h3>
      <p className="px-1 text-xs text-muted-foreground">
        {queue.length - index - 1 > 0
          ? `${queue.length - index - 1} more chapter${queue.length - index - 1 === 1 ? "" : "s"} queued`
          : "This is the last chapter"}
      </p>
      <ol className="mt-4 space-y-1">
        {current && (
          <li>
            <div
              data-current
              className="flex items-center gap-3 rounded-xl border border-primary/40 bg-primary/10 px-3 py-2.5"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                <EqBars />
              </span>
              <span className="min-w-0 flex-1 truncate font-serif text-[15px] font-bold text-primary-800 dark:text-primary-200">
                {current.title}
              </span>
              <span className="text-xs font-medium text-primary-700 dark:text-primary-300">Playing</span>
            </div>
          </li>
        )}
        {upcoming.map((t, k) => {
          const i = index + 1 + k;
          return (
            <li key={`${t.ho}-${t.chapter}-${i}`}>
              <button
                onClick={() => jumpTo(i)}
                aria-label={`Play ${t.title}`}
                className="flex w-full items-center gap-3 rounded-xl border border-transparent px-3 py-2.5 text-left transition-colors hover:border-border hover:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-xs font-semibold tabular-nums text-muted-foreground">
                  {k + 1}
                </span>
                <span className="min-w-0 flex-1 truncate font-serif text-[15px] font-semibold">{t.title}</span>
                {k === 0 && <span className="text-xs text-muted-foreground">Up next</span>}
              </button>
            </li>
          );
        })}
      </ol>
      {more > 0 && (
        <p className="mt-3 px-1 text-xs text-muted-foreground">
          …and {more} more{queue[queue.length - 1] ? `, through to ${queue[queue.length - 1].title}` : ""}.
        </p>
      )}
    </div>
  );
}

/* ============================ chapter text follow ============================ */

function ChapterFollowAlong({ track, onOpenInReader }: { track: Track; onOpenInReader: () => void }) {
  const translation = useUI((s) => s.translation);
  const fontScale = useUI((s) => s.fontScale);
  const [loaded, setLoaded] = useState<{
    key: string;
    chapter: Chapter | null;
    shownTranslation: string;
    fellBack: boolean;
  } | null>(null);

  const key = `${translation}:${track.ho}:${track.chapter}`;

  useEffect(() => {
    let alive = true;
    void (async () => {
      const primary = await loadChapterFor(translation, track.ho, track.chapter);
      if (!alive) return;
      if (primary.chapter) {
        setLoaded({ key, chapter: primary.chapter, shownTranslation: translation, fellBack: false });
        return;
      }
      if (translation !== "BSB") {
        const fallback = await loadChapterFor("BSB", track.ho, track.chapter);
        if (!alive) return;
        setLoaded({ key, chapter: fallback.chapter, shownTranslation: "BSB", fellBack: !!fallback.chapter });
        return;
      }
      setLoaded({ key, chapter: null, shownTranslation: translation, fellBack: false });
    })();
    return () => {
      alive = false;
    };
  }, [key, translation, track.ho, track.chapter]);

  const isCurrent = loaded?.key === key;
  const chapter = isCurrent ? loaded.chapter : null;
  const shownTranslation = isCurrent ? loaded.shownTranslation : translation;
  const fellBack = isCurrent ? loaded.fellBack : false;
  const verseCount = useMemo(() => (chapter ? verses(chapter).length : 0), [chapter]);
  const approxVerse = useAudioSelector((s) => estimateVerseFromProgress(s.currentTime, s.duration, verseCount));
  const transMeta = translationById(shownTranslation);
  const notice = chapter?.copyright ?? (transMeta && transMeta.notice !== "Public Domain" ? transMeta.notice : undefined);

  return (
    <div className="px-5 py-5 md:px-7 md:py-6">
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-serif text-lg font-bold">{track.title}</h3>
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary-700 dark:text-primary-300">
              {transMeta?.short ?? shownTranslation}
            </span>
          </div>
          {fellBack && (
            <p className="mt-0.5 text-xs text-muted-foreground">Showing BSB offline while your chosen translation is unavailable.</p>
          )}
        </div>
        <button
          onClick={onOpenInReader}
          className="shrink-0 rounded-full border border-border bg-card/70 px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
        >
          Open in Bible
        </button>
      </div>

      {!isCurrent ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 style={{ width: 16, height: 16 }} className="animate-spin" />
          Loading chapter…
        </div>
      ) : !chapter ? (
        <p className="py-10 text-center text-sm text-muted-foreground">Chapter text is unavailable for this track.</p>
      ) : (
        <article
          className="mt-4 space-y-2.5 font-serif leading-[1.85] text-foreground/95"
          style={{ fontSize: `${Math.round(16 * Math.max(0.85, Math.min(1.25, fontScale)))}px` }}
        >
          {chapter.items.map((item, i) =>
            item.t === "h" ? (
              <h4
                key={`h-${i}`}
                className="pt-3 font-sans text-xs font-semibold uppercase tracking-[0.11em] text-primary-700 first:pt-0 dark:text-primary-300"
              >
                {item.text}
              </h4>
            ) : (
              <p
                key={`v-${item.n}-${i}`}
                className={cn(
                  "rounded-md px-1.5 py-0.5 -mx-1.5 transition-colors",
                  approxVerse === item.n && "bg-primary/[0.08] dark:bg-primary/[0.14]",
                )}
              >
                <sup className="mr-1.5 select-none font-sans text-[11px] font-semibold tabular-nums text-primary-700/80 dark:text-primary-400/80">
                  {item.n}
                </sup>
                {item.text}
              </p>
            ),
          )}
          {notice && <p className="pt-4 font-sans text-[11px] leading-relaxed text-muted-foreground">{notice}</p>}
        </article>
      )}
    </div>
  );
}

/* ================================== hooks =================================== */

/**
 * Keep the playing row in view as playback moves through the list. On desktop the list
 * scrolls in its own column. On a phone the list shares one scroller with the player,
 * so only follow along once the listener has scrolled down to the list — otherwise a
 * track change would push the artwork and controls up under the header.
 */
function useScrollCurrentIntoView(key: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>("[data-current]");
    if (!el) return;
    const scroller = el.closest<HTMLElement>("[data-np-scroll]");
    if (isPhoneWidth() && (!scroller || scroller.scrollTop === 0)) return;
    el.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [key]);
  return ref;
}

/**
 * Swipe-down-to-close for the full-screen sheet (phone or unfolded fold). Drag from the top bar or the cover; let go
 * past ~a fifth of the screen (or with a quick flick) and the sheet closes, otherwise
 * it springs back. Off from `lg` up, where the player is a centred panel.
 */
function useSwipeDown(onClose: () => void) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const start = useRef<{ y: number; t: number; id: number } | null>(null);
  const dy = useRef(0);

  const setOffset = (px: number, animate: boolean) => {
    const el = sheetRef.current;
    if (!el) return;
    el.style.transition = animate && !prefersReducedMotion() ? "transform 220ms cubic-bezier(0.32,0.72,0,1)" : "none";
    el.style.transform = px ? `translateY(${px}px)` : "";
  };

  const handleProps = {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (!isSheetLayout() || (e.target as HTMLElement).closest("button")) return;
      start.current = { y: e.clientY, t: performance.now(), id: e.pointerId };
      dy.current = 0;
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      if (!start.current || e.pointerId !== start.current.id) return;
      dy.current = Math.max(0, e.clientY - start.current.y);
      setOffset(dy.current, false);
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const s = start.current;
      if (!s || e.pointerId !== s.id) return;
      start.current = null;
      const velocity = dy.current / Math.max(1, performance.now() - s.t); // px/ms
      if (dy.current > window.innerHeight * 0.2 || (dy.current > 40 && velocity > 0.6)) {
        setOffset(window.innerHeight, true);
        window.setTimeout(onClose, prefersReducedMotion() ? 0 : 200);
      } else {
        setOffset(0, true);
      }
    },
    onPointerCancel: () => {
      start.current = null;
      setOffset(0, true);
    },
  };

  return { sheetRef, handleProps };
}
