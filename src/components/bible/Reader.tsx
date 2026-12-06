import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { Brain, Check, Copy, NotebookPen, HandHeart, Sparkles, StickyNote, TextSelect, X } from "lucide-react";
import { db, type HighlightColor } from "@/db";
import { setHighlight, clearHighlight, saveNote, recordProgress, addMemoryVerse } from "@/db/repos";
import { bookVerseCount, loadChapterFor, translationById, type Chapter, type ChapterFailure, type Translation } from "@/data/bible";
import { reportShown } from "@/data/licensed";
import { refLabel, refRange, bookByHo, parseOsis } from "@/lib/osis";
import { formatPassageRef } from "@/lib/verseLink";
import {
  HIGHLIGHT_COLORS,
  highlightColorLabel,
  highlightColorTooltip,
  useHighlightKey,
  type HighlightKeyMap,
} from "@/lib/highlightKey";
import {
  citation,
  clearLiveSelection,
  hasLiveSelection,
  quoteLabel,
  readVerseSelection,
  type VerseSelection,
} from "@/lib/quote";
import { useUI } from "@/store/ui";
import { TRANSLATION_SETTINGS } from "./TranslationPicker";
import { useChapterNav } from "@/lib/useChapterNav";
import { useCoarsePointer } from "@/lib/layout";
import {
  Button,
  Dialog,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Textarea,
  Tooltip,
} from "@/components/ui";
import { cn } from "@/lib/cn";
import { getMisslerAudio } from "@/data/missler";
import { CaptureDialog, type CaptureVerse } from "./CaptureDialog";
import { AudioPlayer } from "./AudioPlayer";

/** Missler chapter audio (label → URL) merged alongside the BSB narrators, or `{}`
 *  when no local library is configured. Keyed off the current chapter. */
function useMisslerAudio(ho: string, chapter: number): Record<string, string> {
  const [entries, setEntries] = useState<Record<string, string>>({});
  useEffect(() => {
    let alive = true;
    setEntries({}); // drop the previous chapter's entries while the new ones load
    getMisslerAudio(ho, chapter).then((e) => alive && setEntries(e));
    return () => {
      alive = false;
    };
  }, [ho, chapter]);
  return entries;
}

const CLASS_BY_COLOR: Record<HighlightColor, string> = Object.fromEntries(
  HIGHLIGHT_COLORS.map((c) => [c.key, c.className]),
) as Record<HighlightColor, string>;

/** Narrow reload token so changing an unrelated API key or API.Bible list never reloads BSB or other texts. */
function licensedReloadKey(
  id: string | null,
  t: Translation | undefined,
  keys: { esv: string; nlt: string; apiBible: string },
  apiBibles: { id: string }[],
): string {
  if (!id) return "";
  if (t?.source === "bundled" || t?.source === "helloao") return "";
  if (t?.source === "esv" || id === "ESV") return `esv:${keys.esv}`;
  if (t?.source === "nlt" || id === "NLT") return `nlt:${keys.nlt}`;
  if (t?.source === "apibible" || id.startsWith("apibible:")) {
    const remoteId = t?.remoteId ?? id.slice("apibible:".length);
    const has = apiBibles.some((b) => b.id === remoteId);
    return `api:${keys.apiBible}:${has ? "1" : "0"}`;
  }
  return "";
}

/** A run of verses grabbed together (shift+click, or "Select to…" then a tap). */
interface VerseRange {
  start: number;
  end: number;
}

/**
 * `swipeToChapter` (default true) wires touch swipes to next/previous chapter via
 * the GLOBAL ho/chapter. The guided-plan reader drives chapters itself (by plan
 * cursor), so it passes `false` — otherwise a swipe would move the global chapter
 * off-plan while the guided header/cursor stayed put (a desync).
 *
 * `scopeToPortion` (guided reader only) honours a store `portion` verse range:
 * the day's verses stay bright and are scrolled into view, the rest of the
 * chapter is dimmed for context. The Bible page leaves it off.
 *
 * `trackPosition` (default true) makes this reader the keeper of YOUR reading
 * position: the top visible verse is saved as you scroll, and restored when you come
 * back. The guided plan reader passes `false`, so reading a plan never moves
 * "Continue reading" (it still counts towards the streak).
 *
 * `footerSpace` leaves room under the last verse for a floating button bar.
 *
 * `sanctuary` turns the reader into a Reader's Bible: flowing prose, no verse
 * numbers, no annotation or margin icons, and generous whitespace.
 */
export function Reader({
  swipeToChapter = true,
  scopeToPortion = false,
  trackPosition = true,
  footerSpace = false,
  sanctuary = false,
  onListen,
}: {
  swipeToChapter?: boolean;
  scopeToPortion?: boolean;
  trackPosition?: boolean;
  footerSpace?: boolean;
  sanctuary?: boolean;
  /** Override what the chapter audio button queues — see AudioPlayer's `onStart`. */
  onListen?: (label: string) => void;
} = {}) {
  const {
    ho,
    chapter,
    translation,
    parallel,
    fontScale,
    readingLayout,
    selectVerse,
    setCompanionSeed,
    railOpen,
    setRailOpen,
    setRailTab,
    portion,
  } = useUI();
  const target = useUI((s) => s.target);
  const peeking = useUI((s) => s.returnTo != null);
  const highlightKey = useHighlightKey();
  // On touch screens the verse actions open as a bottom sheet with labelled buttons
  // (tooltips never show on touch, and the popover covered the verses above).
  const sheetMode = useCoarsePointer();
  const effectiveLayout = sanctuary ? "flowing" : readingLayout;
  const effectiveParallel = sanctuary ? null : parallel;
  const active =
    scopeToPortion && portion && portion.ho === ho && portion.chapter === chapter ? portion : null;
  const activeKey = active ? `${active.ho}.${active.chapter}.${active.start}.${active.end}` : "";
  const { step } = useChapterNav();
  const navigate = useNavigate();
  const misslerAudio = useMisslerAudio(ho, chapter);
  const [ch, setCh] = useState<Chapter | null>(null);
  const [loadedKey, setLoadedKey] = useState("");
  const [ch2, setCh2] = useState<Chapter | null>(null);
  const [failure, setFailure] = useState<ChapterFailure | undefined>();
  const [failure2, setFailure2] = useState<ChapterFailure | undefined>();
  const [loading, setLoading] = useState(true);
  const [capture, setCapture] = useState<{ mode: "journal" | "prayer"; verses: CaptureVerse[] } | null>(null);
  const [noteVerse, setNoteVerse] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Keyboard: one verse is in the Tab order at a time (roving tabindex); the arrow
  // keys move between verses. Enter/Space opens that verse's actions.
  const [focusN, setFocusN] = useState<number | null>(null);
  // A verse just jumped to, briefly highlighted so the eye finds it.
  const [flashN, setFlashN] = useState<number | null>(null);
  // Touch: the verse whose action sheet is open.
  const [sheet, setSheet] = useState<{ n: number; fragment: { n: number; text: string }[] | null } | null>(null);
  // Parallel view stacks the second translation under each verse when the column is narrow.
  const [narrow, setNarrow] = useState(false);

  // Re-read the translation only when its OWN key or API.Bible entry changes.
  const bibleKeys = useUI((s) => s.bibleKeys);
  const apiBibles = useUI((s) => s.apiBibleBibles);
  const tMain = translationById(translation);
  const tPar = translationById(effectiveParallel);
  const translationShort = tMain?.short ?? translation;
  const copyNotice = tMain?.copyNotice;
  const mainReloadKey = licensedReloadKey(translation, tMain, bibleKeys, apiBibles);
  const parReloadKey = licensedReloadKey(effectiveParallel, tPar, bibleKeys, apiBibles);
  const currentChapterKey = `${translation}:${ho}:${chapter}:${mainReloadKey}`;

  /* ------------------------------ grabbing verses ----------------------------- */

  // A live text selection inside the reader (a phrase, or words spanning verses),
  // and a whole-verse run picked with shift+click / "Select to…". They are mutually
  // exclusive: starting one drops the other, so the tray only ever offers one answer.
  const [selection, setSelection] = useState<VerseSelection | null>(null);
  const [range, setRange] = useState<VerseRange | null>(null);
  // Set while waiting for the second tap of a range — the no-keyboard path.
  const [pickFrom, setPickFrom] = useState<number | null>(null);
  // Where a shift+click measures from: the last verse tapped on its own.
  const anchor = useRef<number | null>(null);
  const [copied, setCopied] = useState(false);
  const [rangeMemorised, setRangeMemorised] = useState(false);

  const clearGrab = useCallback(() => {
    setRange(null);
    setPickFrom(null);
    setSelection(null);
    setRangeMemorised(false);
    clearLiveSelection();
  }, []);

  // A different chapter is a different set of verses; nothing carries over.
  useEffect(() => {
    setRange(null);
    setPickFrom(null);
    setSelection(null);
    setRangeMemorised(false);
    setSheet(null);
    setFocusN(null);
    anchor.current = null;
  }, [ho, chapter]);

  // Watch the native selection. `selectionchange` fires continuously while a drag
  // is in flight, and reading it back walks every verse in the chapter (Psalm 119
  // is 176 of them), so settle first and read once.
  useEffect(() => {
    let timer = 0;
    const onChange = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const found = readVerseSelection(document.getElementById("reader-scroll"));
        setSelection(found);
        if (found) {
          // Dragging across the words is a clear enough statement of intent to
          // drop a verse run that was sitting there.
          setRange(null);
          setPickFrom(null);
          setRangeMemorised(false);
        }
      }, 80);
    };
    document.addEventListener("selectionchange", onChange);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onChange);
    };
  }, []);

  // Esc backs out of a range or a half-made one, as it does everywhere else.
  useEffect(() => {
    if (!range && pickFrom === null && !selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        clearGrab();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [range, pickFrom, selection, clearGrab]);

  // Touch swipe: left → next chapter, right → previous. Only a quick, clearly
  // horizontal one-finger flick counts, so vertical scroll, pinch/parallel
  // gestures, taps, and (slow) text selection are left untouched. A flick that
  // starts at the right bezel opens the study rail instead of paging.
  const swipe = useRef<{ x: number; y: number; t: number; w: number } | null>(null);
  function onTouchStart(e: React.TouchEvent) {
    if (e.touches.length !== 1) {
      swipe.current = null;
      return;
    }
    const t = e.touches[0];
    swipe.current = { x: t.clientX, y: t.clientY, t: Date.now(), w: window.innerWidth };
  }
  function onTouchMove(e: React.TouchEvent) {
    if (e.touches.length > 1) swipe.current = null; // second finger → not a swipe
  }
  function onTouchEnd(e: React.TouchEvent) {
    const s = swipe.current;
    swipe.current = null;
    if (!swipeToChapter) return; // guided reader owns chapter navigation
    // Hauling a selection handle sideways is not a page turn. Without this, widening
    // a phone selection past 60px threw you into the next chapter.
    if (hasLiveSelection()) return;
    const t = e.changedTouches[0];
    if (!s || !t) return;
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;
    const adx = Math.abs(dx);
    if (Date.now() - s.t > 600 || adx < 60 || adx < Math.abs(dy) * 2) return;
    if (!sanctuary && !railOpen && dx < 0 && s.x > s.w - 32) {
      setRailOpen(true); // edge-swipe in from the right opens commentary
      return;
    }
    step(dx < 0 ? 1 : -1);
  }

  useEffect(() => {
    let alive = true;
    setLoading(true);
    loadChapterFor(translation, ho, chapter).then(({ chapter: c, failure: why, fumsToken }) => {
      if (!alive) return;
      setCh(c);
      setLoadedKey(currentChapterKey);
      setFailure(why);
      void reportShown(fumsToken); // API.Bible's FUMS: every display is counted
      setLoading(false);
      const st = useUI.getState();
      const jump = st.target && st.target.ho === ho && st.target.chapter === chapter ? st.target : null;
      let startVerse = jump?.verse ?? 1;
      if (!trackPosition) {
        // A plan reading counts for the streak but is not "your place": lastVerse 0
        // marks the row so Continue reading skips it.
        void recordProgress(ho, chapter, 0).catch(() => {});
        return;
      }
      if (st.returnTo) return; // a peek at a reference — your place stays where it was
      const own = st.readingPos;
      if (!jump && own && own.ho === ho && own.chapter === chapter && own.verse > 1) {
        // Coming back to the chapter you were reading: pick up at the same verse.
        startVerse = own.verse;
        useUI.setState({ target: { ho, chapter, verse: own.verse, flash: false, nonce: Date.now() } });
      }
      st.setReadingPos({ ho, chapter, verse: startVerse, at: Date.now() });
      void recordProgress(ho, chapter, startVerse).catch(() => {});
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [translation, ho, chapter, mainReloadKey]);

  // Some licences cap how much of one book may be on screen (the ESV: half). A chapter
  // that is more than that — only ever in a one- or two-chapter book — is shown a
  // part at a time, with a button to the other part.
  const pageShare = Math.min(tMain?.maxBookShareOnPage ?? 1, effectiveParallel ? (tPar?.maxBookShareOnPage ?? 1) : 1);
  const [bookVersesState, setBookVersesState] = useState<{ ho: string; count: number | undefined } | null>(null);
  useEffect(() => {
    let alive = true;
    if (pageShare >= 1) return;
    bookVerseCount(ho).then((count) => {
      if (alive) setBookVersesState({ ho, count });
    });
    return () => {
      alive = false;
    };
  }, [ho, pageShare]);
  const bookVersesReady = pageShare >= 1 || bookVersesState?.ho === ho;
  const bookVerses = pageShare < 1 && bookVersesState?.ho === ho ? bookVersesState.count : undefined;
  const [part, setPart] = useState(0);
  useEffect(() => setPart(0), [ho, chapter, translation, effectiveParallel]);
  const pages = useMemo(() => {
    if (!ch || pageShare >= 1 || !bookVerses) return null;
    const nums = ch.items.filter((i) => i.t === "v").map((i) => (i as { n: number }).n);
    const limit = Math.max(1, Math.floor(bookVerses * pageShare));
    if (nums.length <= limit) return null;
    // As few parts as the limit allows, evenly sized (Jude: 1–9, 10–18, 19–25).
    const size = Math.ceil(nums.length / Math.ceil(nums.length / limit));
    const out: { start: number; end: number }[] = [];
    for (let i = 0; i < nums.length; i += size) out.push({ start: nums[i], end: nums[Math.min(nums.length, i + size) - 1] });
    return out;
  }, [ch, pageShare, bookVerses]);
  const window_ = pages ? pages[Math.min(part, pages.length - 1)] : null;
  const shown = useMemo(() => {
    if (!ch || !window_) return ch?.items ?? [];
    // Keep a heading only when the verse after it is on this page.
    const out: typeof ch.items = [];
    let pending: (typeof ch.items)[number] | null = null;
    for (const it of ch.items) {
      if (it.t === "h") {
        pending = it;
        continue;
      }
      if (it.n >= window_.start && it.n <= window_.end) {
        if (pending) out.push(pending);
        out.push(it);
      }
      pending = null;
    }
    return out;
  }, [ch, window_]);

  // Land on a requested verse once its chapter (and pagination page, if any) has
  // rendered: scroll it into view, flash it, and give it keyboard focus.
  useEffect(() => {
    if (
      loading ||
      !ch ||
      loadedKey !== currentChapterKey ||
      !bookVersesReady ||
      !target ||
      target.ho !== ho ||
      target.chapter !== chapter
    ) {
      return;
    }
    const { verse, flash } = target;
    if (pages) {
      const idx = pages.findIndex((p) => verse >= p.start && verse <= p.end);
      if (idx >= 0 && idx !== part) {
        setPart(idx);
        return;
      }
    }
    const raf = window.requestAnimationFrame(() => {
      const el = document.getElementById(`rv-${verse}`);
      if (el) {
        el.scrollIntoView({ block: flash ? "center" : "start" });
        setFocusN(verse);
        if (flash) {
          setFlashN(verse);
          el.focus({ preventScroll: true });
        }
      }
      useUI.getState().clearTarget();
    });
    return () => window.cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.nonce, loading, ch, loadedKey, currentChapterKey, ho, chapter, bookVersesReady, pages, part]);

  useEffect(() => {
    if (flashN == null) return;
    const t = window.setTimeout(() => setFlashN(null), 2400);
    return () => window.clearTimeout(t);
  }, [flashN]);

  // When scoped to a verse portion, bring the day's verses into view once the
  // chapter has rendered.
  useEffect(() => {
    if (!active || loading) return;
    const t = window.setTimeout(() => {
      document.getElementById(`rv-${active.start}`)?.scrollIntoView({ block: "center" });
    }, 60);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, loading]);

  /* ---------------------------- your reading position --------------------------- */

  // Save the top visible verse as you read (settled, not on every scroll frame).
  const savePosition = useCallback(() => {
    const el = scrollRef.current;
    const st = useUI.getState();
    if (!el || !trackPosition || st.returnTo) return;
    const n = topVisibleVerse(el);
    if (n == null) return;
    const cur = st.readingPos;
    if (cur && cur.ho === ho && cur.chapter === chapter && cur.verse === n) return;
    st.setReadingPos({ ho, chapter, verse: n, at: Date.now() });
    void recordProgress(ho, chapter, n).catch(() => {});
  }, [trackPosition, ho, chapter]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!trackPosition || loading || !el) return;
    let timer = 0;
    const onScroll = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(savePosition, 900);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", onScroll);
    };
  }, [trackPosition, loading, savePosition]);

  // "Stay here" on the Back chip: this becomes your place.
  const wasPeeking = useRef(peeking);
  useEffect(() => {
    if (wasPeeking.current && !peeking && !loading) savePosition();
    wasPeeking.current = peeking;
  }, [peeking, loading, savePosition]);

  // Parallel columns get cramped beside the study rail on the Fold; stack them there.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !effectiveParallel) return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < 560));
    ro.observe(el);
    return () => ro.disconnect();
  }, [effectiveParallel, loading]);

  useEffect(() => {
    if (!effectiveParallel) {
      setCh2(null);
      setFailure2(undefined);
      return;
    }
    let alive = true;
    loadChapterFor(effectiveParallel, ho, chapter).then(({ chapter: c, failure: why, fumsToken }) => {
      if (!alive) return;
      setCh2(c);
      setFailure2(why);
      void reportShown(fumsToken);
    });
    return () => {
      alive = false;
    };
  }, [effectiveParallel, ho, chapter, parReloadKey]);

  const secMap = useMemo(() => {
    const m = new Map<number, string>();
    if (ch2) for (const it of ch2.items) if (it.t === "v") m.set(it.n, it.text);
    return m;
  }, [ch2]);

  // Verse number → text, for quoting a run of verses in full (a shift+click range
  // takes the whole of every verse it covers, not whatever happens to be on screen).
  const textByVerse = useMemo(() => {
    const m = new Map<number, string>();
    for (const it of shown) if (it.t === "v") m.set(it.n, it.text);
    return m;
  }, [shown]);
  const verseNums = useMemo(() => [...textByVerse.keys()], [textByVerse]);

  // Stable merged audio set (BSB narrators + Missler) — a fresh object literal each
  // render would retrigger AudioPlayer's chapter-reset effect and stall playback.
  const audio = useMemo(() => ({ ...ch?.audio, ...misslerAudio }), [ch, misslerAudio]);

  const order = bookByHo(ho)?.order ?? 0;
  const start = order * 1_000_000 + chapter * 1_000;
  const end = start + 999;

  const highlights = useLiveQuery(
    () => db.highlights.where("bbcccvvv").between(start, end, true, true).toArray(),
    [start, end],
    [],
  );
  const notes = useLiveQuery(
    () => db.notes.where("bbcccvvv").between(start, end, true, true).toArray(),
    [start, end],
    [],
  );
  const memory = useLiveQuery(
    () => db.memory.where("bbcccvvv").between(start, end, true, true).toArray(),
    [start, end],
    [],
  );

  // Living Bible margins: live-query journal entries and prayers referencing verses in this chapter.
  const chapterLinks = useLiveQuery(async () => {
    const journalVerses = new Set<number>();
    const prayerByVerse = new Map<number, "active" | "answered">();
    const [allJournal, allPrayers] = await Promise.all([db.journal.toArray(), db.prayers.toArray()]);
    for (const j of allJournal) {
      for (const osis of j.linkedOsis) {
        const p = parseOsis(osis);
        if (p && p.ho === ho && p.chapter === chapter && p.verse != null) {
          journalVerses.add(p.verse);
        }
      }
    }
    for (const pr of allPrayers) {
      for (const osis of pr.linkedOsis) {
        const p = parseOsis(osis);
        if (p && p.ho === ho && p.chapter === chapter && p.verse != null) {
          if (pr.status === "answered") prayerByVerse.set(p.verse, "answered");
          else if (!prayerByVerse.has(p.verse)) prayerByVerse.set(p.verse, "active");
        }
      }
    }
    return { journalVerses, prayerByVerse };
  }, [ho, chapter]);

  const hlByVerse = useMemo(() => {
    const m = new Map<number, HighlightColor>();
    for (const h of highlights ?? []) m.set(h.bbcccvvv - start, h.color);
    return m;
  }, [highlights, start]);
  const noteByVerse = useMemo(() => {
    const m = new Map<number, string>();
    for (const n of notes ?? []) m.set(n.bbcccvvv - start, n.body);
    return m;
  }, [notes, start]);
  const memByVerse = useMemo(() => {
    const s = new Set<number>();
    for (const c of memory ?? []) s.add(c.bbcccvvv - start);
    return s;
  }, [memory, start]);

  /**
   * A tap on a verse, before the toolbar gets it. Returns true when the tap was
   * spent on building a range, in which case the caller suppresses the toolbar —
   * popping it open over the verse you just reached for would hide the run.
   */
  function claimVerseTap(n: number, shift: boolean): boolean {
    if (pickFrom !== null) {
      setRange({ start: Math.min(pickFrom, n), end: Math.max(pickFrom, n) });
      anchor.current = pickFrom;
      setPickFrom(null);
      setRangeMemorised(false);
      return true;
    }
    if (shift && anchor.current !== null && anchor.current !== n) {
      clearLiveSelection(); // a stray caret selection would win the tray back
      setRange({ start: Math.min(anchor.current, n), end: Math.max(anchor.current, n) });
      setRangeMemorised(false);
      return true;
    }
    // A plain tap is the way out of a range as well as the way into the toolbar.
    if (range) setRange(null);
    anchor.current = n;
    return false;
  }

  /** Arrow keys / Home / End between verses (roving focus). */
  function moveFocus(from: number, key: string) {
    const i = verseNums.indexOf(from);
    if (i < 0) return;
    const j =
      key === "ArrowDown"
        ? Math.min(verseNums.length - 1, i + 1)
        : key === "ArrowUp"
          ? Math.max(0, i - 1)
          : key === "Home"
            ? 0
            : verseNums.length - 1;
    const m = verseNums[j];
    setFocusN(m);
    const el = document.getElementById(`rv-${m}`);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  }

  /** The verses the tray would act on, or null when there is nothing grabbed. */
  const grabbed = useMemo((): { n: number; text: string }[] | null => {
    if (selection) return selection.verses;
    if (!range) return null;
    const out: { n: number; text: string }[] = [];
    for (let n = range.start; n <= range.end; n++) {
      const text = textByVerse.get(n);
      if (text) out.push({ n, text });
    }
    return out.length ? out : null;
  }, [selection, range, textByVerse]);

  /** For QuoteTray highlight swatches: the colour shared by every verse in `grabbed`, if any. */
  const sharedGrabColor = useMemo<HighlightColor | undefined>(() => {
    if (!grabbed || grabbed.length === 0) return undefined;
    const first = hlByVerse.get(grabbed[0].n);
    if (!first) return undefined;
    return grabbed.every((v) => hlByVerse.get(v.n) === first) ? first : undefined;
  }, [grabbed, hlByVerse]);

  function copyGrabbed() {
    if (!grabbed) return;
    void navigator.clipboard?.writeText(citation(ho, chapter, grabbed, translationShort, copyNotice));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  }

  async function highlightGrabbed(color: HighlightColor) {
    if (!grabbed || grabbed.length === 0) return;
    if (sharedGrabColor === color) {
      await Promise.all(grabbed.map((v) => clearHighlight(ho, chapter, v.n)));
    } else {
      await Promise.all(grabbed.map((v) => setHighlight(ho, chapter, v.n, color)));
    }
  }

  function captureGrabbed(mode: "journal" | "prayer") {
    if (!grabbed || grabbed.length === 0) return;
    // Capture whole verse texts when a verse range is active; keep selected words when partial text selection.
    const verses = grabbed.map((v) => ({ n: v.n, text: v.text }));
    setCapture({ mode, verses });
    clearGrab();
  }

  async function memoriseGrabbed() {
    if (!grabbed || grabbed.length === 0 || grabbed.length > 4) return;
    await Promise.all(
      grabbed.map((v) =>
        addMemoryVerse({
          ho,
          chapter,
          verse: v.n,
          text: textByVerse.get(v.n) ?? v.text,
          translation,
        }),
      ),
    );
    setRangeMemorised(true);
    window.setTimeout(() => setRangeMemorised(false), 1600);
  }

  function openMineForVerse(n: number) {
    selectVerse(n);
    setRailTab("references");
    setRailOpen(true);
  }

  /** Everything a verse's actions (popover or sheet) can do, for verse `n`. */
  function handlersFor(n: number, text: string) {
    return {
      onPickRange: () => {
        setSelection(null);
        clearLiveSelection();
        setRange(null);
        setPickFrom(n);
      },
      onNote: () => setNoteVerse(n),
      onMemorise: () => addMemoryVerse({ ho, chapter, verse: n, text, translation }),
      onCapture: (mode: "journal" | "prayer") => setCapture({ mode, verses: [{ n, text }] }),
      onAsk: () => {
        setCompanionSeed(`Help me understand ${refLabel(ho, chapter, n)}: “${text}”`);
        navigate("/companion");
      },
    };
  }

  if (loading) return <div className="p-10 text-muted-foreground">Loading…</div>;
  if (!ch)
    return (
      <div className="space-y-3 p-10 text-muted-foreground">
        <p>{failureMessage(translation, tMain, failure)}</p>
        {needsSettings(failure) && (
          <Button variant="outline" size="sm" onClick={() => navigate(TRANSLATION_SETTINGS)}>
            Open Bible translation settings
          </Button>
        )}
      </div>
    );

  const tabStop = focusN ?? verseNums[0];
  const sheetText = sheet ? textByVerse.get(sheet.n) : undefined;
  const captureLabel = capture
    ? formatPassageRef(
        ho,
        chapter,
        capture.verses[0]?.n,
        capture.verses.length > 1 ? capture.verses[capture.verses.length - 1]?.n : undefined,
      )
    : "";

  return (
    <div
      id="reader-scroll"
      ref={scrollRef}
      className="h-full overflow-y-auto"
      style={{ fontSize: `${fontScale}rem` }}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      // Tapping the margin is the third way out of a range, alongside Esc and
      // tapping a verse. Taps on a verse or on the tray itself are theirs to handle.
      onClick={(e) => {
        const el = e.target as HTMLElement;
        if (el.closest("[data-verse]") || el.closest("[data-quote-tray]") || el.closest("[data-margin-badge]")) return;
        if (range || pickFrom !== null) clearGrab();
      }}
    >
      <QuoteTray
        label={
          pickFrom !== null
            ? `Tap the last verse of the range — from ${refLabel(ho, chapter, pickFrom)}`
            : grabbed
              ? quoteLabel(ho, chapter, grabbed)
              : null
        }
        detail={
          pickFrom !== null || !grabbed
            ? null
            : grabbed.length > 1
              ? `${grabbed.length} verses`
              : selection?.partial
                ? `“${grabbed[0].text}”`
                : null
        }
        copied={copied}
        memorised={rangeMemorised}
        canMemorise={pickFrom === null && !!grabbed && grabbed.length >= 1 && grabbed.length <= 4}
        activeColor={sharedGrabColor}
        highlightKey={highlightKey}
        onCopy={pickFrom !== null ? null : copyGrabbed}
        onHighlight={pickFrom !== null || !grabbed ? null : (c) => void highlightGrabbed(c)}
        onCapture={pickFrom !== null || !grabbed ? null : captureGrabbed}
        onMemorise={pickFrom !== null || !grabbed ? null : () => void memoriseGrabbed()}
        onDismiss={clearGrab}
      />

      <article
        className={cn(
          "mx-auto px-4 md:px-8",
          sanctuary ? "max-w-2xl py-12 md:py-16" : "py-6 md:py-8",
          effectiveParallel && !narrow ? "max-w-4xl" : "max-w-2xl",
        )}
      >
        <div className={cn("mb-6 flex items-center justify-between gap-3", sanctuary && "mb-8 justify-center")}>
          <h2 className={cn("font-serif text-3xl font-bold", sanctuary && "text-center tracking-tight")}>
            {refLabel(ho, chapter)}
          </h2>
          {!sanctuary && <AudioPlayer audio={audio} onStart={onListen} />}
        </div>
        {active && (
          <div className="mb-4 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-sm text-primary-700 dark:text-primary-300">
            Today's portion: <span className="font-semibold">{refRange(ho, chapter, active.start, active.end)}</span>
            <span className="text-muted-foreground"> · the rest of the chapter is dimmed for context</span>
          </div>
        )}
        {effectiveParallel && !narrow && (
          <div className="mb-3 grid grid-cols-2 gap-6 border-b border-border pb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <div>{translationShort}</div>
            <div>
              {tPar?.short ?? effectiveParallel}
              {!ch2 && failure2 && (
                <span className="ml-2 font-normal normal-case tracking-normal">
                  — {failureMessage(effectiveParallel, tPar, failure2)}
                </span>
              )}
            </div>
          </div>
        )}
        {effectiveParallel && narrow && !ch2 && failure2 && (
          <p className="mb-3 text-xs text-muted-foreground">
            {tPar?.short ?? effectiveParallel}: {failureMessage(effectiveParallel, tPar, failure2)}
          </p>
        )}
        {pages && window_ && (
          <PagePart pages={pages} part={Math.min(part, pages.length - 1)} onPart={setPart} />
        )}
        {shown.map((item, i) => {
          if (item.t === "h") {
            return (
              <h3 key={i} className="mb-2 mt-6 font-serif text-lg font-bold text-primary-700 dark:text-primary-300">
                {item.text}
              </h3>
            );
          }
          const dim = !!active && (item.n < active.start || item.n > active.end);
          const noteBody = noteByVerse.get(item.n);
          const hasJournal = !sanctuary && (chapterLinks?.journalVerses.has(item.n) ?? false);
          const prayerStatus = !sanctuary ? chapterLinks?.prayerByVerse.get(item.n) : undefined;
          const verse = (
            <Verse
              ho={ho}
              chapter={chapter}
              n={item.n}
              text={item.text}
              translationShort={translationShort}
              anchorId={`rv-${item.n}`}
              dim={dim}
              sanctuary={sanctuary}
              color={hlByVerse.get(item.n)}
              highlightKey={highlightKey}
              noteBody={noteBody}
              memorised={memByVerse.has(item.n)}
              inRange={!!range && item.n >= range.start && item.n <= range.end}
              isRangeAnchor={pickFrom === item.n}
              tabbable={item.n === tabStop}
              flash={flashN === item.n}
              sheetMode={sheetMode}
              sheetOpen={sheet?.n === item.n}
              onOpenSheet={(fragment) => setSheet({ n: item.n, fragment })}
              onFocusVerse={() => setFocusN(item.n)}
              onArrow={(key) => moveFocus(item.n, key)}
              onTap={(shift) => claimVerseTap(item.n, shift)}
              onSelect={() => selectVerse(item.n)}
              {...handlersFor(item.n, item.text)}
            />
          );
          const marginBadges =
            hasJournal || prayerStatus ? (
              <MarginBadges
                verse={item.n}
                hasJournal={hasJournal}
                prayerStatus={prayerStatus}
                onOpen={() => openMineForVerse(item.n)}
              />
            ) : null;

          if (effectiveParallel && narrow) {
            return (
              <div key={i} className="mb-3">
                <div className="leading-relaxed">
                  {verse}
                  {marginBadges}
                </div>
                <div className="mt-1 border-l-2 border-border pl-3 font-serif text-[0.9em] leading-relaxed text-muted-foreground">
                  <span className="mr-1 font-sans text-[0.7em] font-semibold uppercase tracking-wide">
                    {tPar?.short ?? effectiveParallel}
                  </span>
                  {secMap.get(item.n) ?? "…"}
                </div>
              </div>
            );
          }
          if (effectiveParallel) {
            return (
              <div key={i} className="mb-3 grid grid-cols-2 gap-6">
                <div>
                  {verse}
                  {marginBadges}
                </div>
                <div className="font-serif leading-relaxed text-foreground/90">
                  <sup className="mr-0.5 align-super text-[0.62em] font-sans font-semibold text-primary-700 dark:text-primary-400">
                    {item.n}
                  </sup>
                  {secMap.get(item.n) ?? "…"}
                </div>
              </div>
            );
          }
          return effectiveLayout === "lines" ? (
            <p key={i} className="mb-2 leading-relaxed">
              {verse}
              {marginBadges}
            </p>
          ) : (
            <Fragment key={i}>
              {verse}
              {marginBadges}{" "}
            </Fragment>
          );
        })}
        <div className="mt-10 space-y-1 text-center text-xs text-muted-foreground" data-testid="translation-notice">
          <TranslationNotice t={tMain} chapter={ch} fallback={translation} />
          {effectiveParallel && ch2 && <TranslationNotice t={tPar} chapter={ch2} fallback={effectiveParallel} />}
          {pages && window_ && (
            <PagePart pages={pages} part={Math.min(part, pages.length - 1)} onPart={setPart} />
          )}
        </div>
        {/* Room to scroll the last verses clear of a floating button bar or the action sheet. */}
        {(footerSpace || sheet) && <div aria-hidden style={{ height: sheet ? "50vh" : "7rem" }} />}
      </article>

      {sheet && sheetText !== undefined &&
        createPortal(
          <VerseSheet n={sheet.n} onClose={() => setSheet(null)}>
            {(close) => (
              <VerseActions
                variant="sheet"
                ho={ho}
                chapter={chapter}
                n={sheet.n}
                text={sheetText}
                translationShort={translationShort}
                color={hlByVerse.get(sheet.n)}
                highlightKey={highlightKey}
                noteBody={noteByVerse.get(sheet.n)}
                memorised={memByVerse.has(sheet.n)}
                fragment={sheet.fragment}
                onClose={close}
                {...handlersFor(sheet.n, sheetText)}
              />
            )}
          </VerseSheet>,
          document.body,
        )}

      {capture && (
        <CaptureDialog
          mode={capture.mode}
          ho={ho}
          chapter={chapter}
          verses={capture.verses}
          label={captureLabel}
          translationId={translation}
          translationShort={translationShort}
          onClose={() => setCapture(null)}
        />
      )}

      {noteVerse !== null && (
        <NoteDialog
          ho={ho}
          chapter={chapter}
          verse={noteVerse}
          existing={noteByVerse.get(noteVerse) ?? ""}
          onClose={() => setNoteVerse(null)}
        />
      )}
    </div>
  );
}

/** Quiet, clickable margin indicators for verses linked to your prayers or journal entries. */
function MarginBadges({
  verse,
  hasJournal,
  prayerStatus,
  onOpen,
}: {
  verse: number;
  hasJournal: boolean;
  prayerStatus?: "active" | "answered";
  onOpen: () => void;
}) {
  const parts: string[] = [];
  if (prayerStatus === "answered") parts.push("answered prayer");
  else if (prayerStatus === "active") parts.push("prayer");
  if (hasJournal) parts.push("journal entry");
  const label = `Verse ${verse} linked to ${parts.join(" and ")} — open Mine panel`;

  return (
    <Tooltip label={`Linked to ${parts.join(" & ")} · open Mine`}>
      <button
        type="button"
        data-margin-badge
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
        aria-label={label}
        className="ml-1 inline-flex select-none items-center gap-0.5 rounded px-0.5 py-0.5 align-super opacity-80 transition-opacity hover:bg-accent hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {prayerStatus && (
          <HandHeart
            size={12}
            aria-hidden
            className={
              prayerStatus === "answered"
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-rose-500/85 dark:text-rose-400"
            }
          />
        )}
        {hasJournal && (
          <NotebookPen size={12} aria-hidden className="text-primary-600 dark:text-primary-400" />
        )}
      </button>
    </Tooltip>
  );
}

/** What to tell the reader when a chapter could not be loaded. */
function failureMessage(id: string, t: Translation | undefined, failure: ChapterFailure | undefined): string {
  const name = t?.name ?? id;
  switch (failure) {
    case "no-key":
      return `${name} is read with your own free API key. Add one in Settings → Bible translations.`;
    case "bad-key": {
      const provider = t?.source === "esv" ? "ESV" : t?.source === "nlt" ? "NLT" : "API.Bible";
      return `The ${provider} API did not accept your key. Check it in Settings → Bible translations.`;
    }
    case "not-licensed":
      return `Your API key is not licensed to read ${name}. Check which texts your key can read in Settings → Bible translations.`;
    case "rate-limited":
      return `The ${name} provider says too many passages were asked for just now. Try again in a minute.`;
    case "not-found":
      return `${name} does not include this chapter.`;
    default:
      return id === "BSB"
        ? "Chapter not found."
        : t && t.source !== "helloao"
          ? `Couldn't load ${name} — you may be offline. Only a small number of recent chapters are kept offline, as its licence requires; BSB always works offline.`
          : `Couldn't load ${name} here — you may be offline. It caches after the first online view; BSB always works offline.`;
  }
}

const needsSettings = (f: ChapterFailure | undefined) => f === "no-key" || f === "bad-key" || f === "not-licensed";

/** The copyright or licence line for a translation, linked where the licence asks for it. */
function TranslationNotice({ t, chapter, fallback }: { t: Translation | undefined; chapter: Chapter | null; fallback: string }) {
  if (!t) return <p>{fallback}</p>;
  const notice = (t.preferChapterCopyright && chapter?.copyright) || t.notice;
  const label = notice === "Public Domain" ? `${t.name} · Public Domain` : notice;
  return (
    <p className="mx-auto max-w-xl">
      {t.noticeUrl ? (
        <a href={t.noticeUrl} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
          {label}
        </a>
      ) : (
        label
      )}
      {t.credit && (
        <>
          {" "}
          <a href={t.credit.url} target="_blank" rel="noreferrer" className="underline underline-offset-2">
            {t.credit.label}
          </a>
          .
        </>
      )}
    </p>
  );
}

/** "Verses 1–12 of 25 · Show verses 13–25": a chapter shown in parts, as a licence requires. */
function PagePart({
  pages,
  part,
  onPart,
}: {
  pages: { start: number; end: number }[];
  part: number;
  onPart: (i: number) => void;
}) {
  const cur = pages[part];
  const last = pages[pages.length - 1].end;
  return (
    <div className="my-4 flex flex-wrap items-center justify-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="page-part">
      <span>
        Verses {cur.start}–{cur.end} of {last}. The licence allows only half of a book on screen at once.
      </span>
      {pages.map((p, i) =>
        i === part ? null : (
          <Button key={i} size="sm" variant="outline" onClick={() => onPart(i)}>
            {p.start === p.end ? `Show verse ${p.start}` : `Show verses ${p.start}–${p.end}`}
          </Button>
        ),
      )}
    </div>
  );
}

/** The first verse whose bottom edge is below the top of the reading pane. */
function topVisibleVerse(scroller: HTMLElement): number | null {
  const top = scroller.getBoundingClientRect().top + 8;
  for (const node of scroller.querySelectorAll<HTMLElement>("[data-verse]")) {
    if (node.getBoundingClientRect().bottom > top) return Number(node.dataset.verse);
  }
  return null;
}

/**
 * The floating pill that says what you have hold of and lets you highlight, copy,
 * journal, pray over, or memorise the whole selected range in one tap.
 *
 * It rides at the top of the reading column rather than the bottom: the bottom is
 * where the guided reader's "Mark read & next" button lives, and on a phone it is
 * also where the OS puts its own selection handles. Zero-height and sticky, so it
 * appears over the text without shoving the chapter down the page.
 */
function QuoteTray({
  label,
  detail,
  copied,
  memorised,
  canMemorise,
  activeColor,
  highlightKey,
  onCopy,
  onHighlight,
  onCapture,
  onMemorise,
  onDismiss,
}: {
  label: string | null;
  detail: string | null;
  copied: boolean;
  memorised: boolean;
  canMemorise: boolean;
  activeColor?: HighlightColor;
  highlightKey: HighlightKeyMap;
  onCopy: (() => void) | null;
  onHighlight: ((color: HighlightColor) => void) | null;
  onCapture: ((mode: "journal" | "prayer") => void) | null;
  onMemorise: (() => void) | null;
  onDismiss: () => void;
}) {
  if (!label) return null;
  const hasActions = Boolean(onCopy || onHighlight || onCapture);
  return (
    <div data-quote-tray className="pointer-events-none sticky top-0 z-30 h-0">
      <div className="flex justify-center px-3 pt-3">
        <div
          className={cn(
            "pointer-events-auto flex max-w-[min(46rem,calc(100vw-1.5rem))] flex-wrap items-center gap-x-2 gap-y-1.5 border border-primary/30 bg-card/95 text-sm shadow-card backdrop-blur",
            hasActions ? "rounded-2xl px-3 py-2" : "rounded-full py-1.5 pl-4 pr-1.5",
          )}
        >
          <div className="min-w-0">
            <div className="truncate font-medium">{label}</div>
            {detail && <div className="truncate text-xs text-muted-foreground">{detail}</div>}
          </div>

          {onHighlight && (
            <div
              className="flex items-center gap-1 border-l border-border pl-2"
              role="group"
              aria-label="Highlight selected verses"
            >
              {HIGHLIGHT_COLORS.map((c) => {
                const tip = highlightColorTooltip(c.key, highlightKey);
                const pressed = activeColor === c.key;
                return (
                  <Tooltip key={c.key} label={pressed ? `Clear ${tip}` : `Highlight ${tip}`}>
                    <button
                      type="button"
                      aria-label={pressed ? `Clear ${tip}` : `Highlight ${tip}`}
                      aria-pressed={pressed}
                      title={tip}
                      onClick={() => onHighlight(c.key)}
                      className="flex h-7 w-7 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9"
                    >
                      <span
                        className={cn(
                          "block h-5 w-5 rounded-full border border-border transition-transform hover:scale-110 [@media(pointer:coarse)]:h-6 [@media(pointer:coarse)]:w-6",
                          c.className,
                          pressed && "ring-2 ring-primary ring-offset-1 ring-offset-card",
                        )}
                      />
                    </button>
                  </Tooltip>
                );
              })}
            </div>
          )}

          {hasActions && (
            <div className="flex flex-wrap items-center gap-1">
              {onCopy && (
                <Button size="sm" variant={copied ? "success" : "primary"} className="shrink-0 rounded-full" onClick={onCopy}>
                  {copied ? (
                    <>
                      <Check size={14} /> Copied
                    </>
                  ) : (
                    <>
                      <Copy size={14} /> Copy
                    </>
                  )}
                </Button>
              )}
              {onCapture && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0 rounded-full"
                    onClick={() => onCapture("journal")}
                  >
                    <NotebookPen size={14} /> Journal
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0 rounded-full"
                    onClick={() => onCapture("prayer")}
                  >
                    <HandHeart size={14} /> Pray
                  </Button>
                </>
              )}
              {canMemorise && onMemorise && (
                <Button
                  size="sm"
                  variant={memorised ? "success" : "outline"}
                  className="shrink-0 rounded-full"
                  onClick={onMemorise}
                >
                  {memorised ? (
                    <>
                      <Check size={14} /> Added
                    </>
                  ) : (
                    <>
                      <Brain size={14} /> Memorise
                    </>
                  )}
                </Button>
              )}
            </div>
          )}

          <Button
            size="icon"
            variant="ghost"
            className="ml-auto h-8 w-8 shrink-0 rounded-full"
            onClick={onDismiss}
            aria-label={onCopy ? "Clear selection" : "Cancel"}
          >
            <X size={15} />
          </Button>
        </div>
      </div>
    </div>
  );
}

interface VerseHandlers {
  onPickRange: () => void;
  onNote: () => void;
  onMemorise: () => void;
  onCapture: (mode: "journal" | "prayer") => void;
  onAsk: () => void;
}

interface VerseProps extends VerseHandlers {
  ho: string;
  chapter: number;
  n: number;
  text: string;
  translationShort: string;
  anchorId?: string;
  dim?: boolean;
  sanctuary?: boolean;
  color?: HighlightColor;
  highlightKey: HighlightKeyMap;
  noteBody?: string;
  memorised: boolean;
  inRange: boolean;
  isRangeAnchor: boolean;
  /** This verse is the one in the Tab order (roving tabindex). */
  tabbable: boolean;
  /** Just jumped to — highlight briefly. */
  flash: boolean;
  /** Touch: open the actions as a bottom sheet (owned by the Reader) instead of a popover. */
  sheetMode: boolean;
  sheetOpen: boolean;
  onOpenSheet: (fragment: { n: number; text: string }[] | null) => void;
  onFocusVerse: () => void;
  onArrow: (key: "ArrowUp" | "ArrowDown" | "Home" | "End") => void;
  /** Give the parent first refusal on the tap; true means it used it for a range. */
  onTap: (shift: boolean) => boolean;
  onSelect: () => void;
}

function Verse({
  ho,
  chapter,
  n,
  text,
  translationShort,
  anchorId,
  dim,
  sanctuary,
  color,
  highlightKey,
  noteBody,
  memorised,
  inRange,
  isRangeAnchor,
  tabbable,
  flash,
  sheetMode,
  sheetOpen,
  onOpenSheet,
  onFocusVerse,
  onArrow,
  onTap,
  onSelect,
  ...handlers
}: VerseProps) {
  const [open, setOpen] = useState(false);
  // The words that were selected inside THIS verse when the toolbar opened. Read at
  // open time rather than at copy time so it survives the popover taking focus.
  const [fragment, setFragment] = useState<{ n: number; text: string }[] | null>(null);
  const down = useRef<{ x: number; y: number } | null>(null);
  const hasNote = Boolean(noteBody);

  function readFragment() {
    const live = readVerseSelection(document.getElementById("reader-scroll"));
    const mine = !!live && live.partial && live.verses.length === 1 && live.verses[0].n === n;
    return mine && live ? live.verses : null;
  }

  /** Open this verse's actions: a popover with a mouse, a bottom sheet on touch. */
  function openActions() {
    const frag = readFragment();
    onSelect();
    if (sheetMode) {
      onOpenSheet(frag);
      return;
    }
    setFragment(frag);
    setOpen(true);
  }

  // The verse itself is the trigger: click or right-click pops a floating
  // toolbar anchored to the verse. Nothing is reserved in the text flow, so
  // the reading column stays clean.
  return (
    <Popover
      open={open && !sheetMode}
      onOpenChange={(o) => {
        if (o) openActions();
        else setOpen(false);
      }}
    >
      <PopoverTrigger asChild>
        <span
          id={anchorId}
          data-verse={n}
          role="button"
          tabIndex={tabbable ? 0 : -1}
          onFocus={onFocusVerse}
          onKeyDown={(e) => {
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openActions();
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
              e.preventDefault();
              onArrow(e.key);
            }
          }}
          onPointerDown={(e) => {
            down.current = { x: e.clientX, y: e.clientY };
            // Shift+click is the browser's own "extend the selection to here", and
            // that ran first: the caret dragged out across the verses and the
            // resulting text selection replaced the verse run we were building.
            // Take the gesture for the range instead.
            if (e.shiftKey) e.preventDefault();
          }}
          onClick={(e) => {
            // A click that travelled is the tail of a drag-select. Let the words
            // stay selected and let the tray offer the copy — covering them with
            // the toolbar is exactly what made selecting inside a verse futile.
            const from = down.current;
            const dragged = from ? Math.hypot(e.clientX - from.x, e.clientY - from.y) > 6 : false;
            if (dragged || hasLiveSelection()) {
              e.preventDefault(); // Radix skips its own handler once default is prevented
              return;
            }
            if (onTap(e.shiftKey)) e.preventDefault(); // spent on a range
          }}
          onContextMenu={(e) => {
            // Right-click keeps working over a selection, which is how you reach
            // the toolbar's other actions without losing the phrase you highlighted.
            e.preventDefault();
            openActions();
          }}
          className={cn(
            "cursor-pointer rounded-sm font-serif leading-[2] transition-colors hover:bg-accent/60",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            color && CLASS_BY_COLOR[color],
            color && "px-0.5",
            dim && "opacity-40",
            inRange && "ring-2 ring-primary/45",
            inRange && !color && "bg-primary/10",
            isRangeAnchor && "ring-2 ring-primary/70",
            (open || sheetOpen) && "bg-accent ring-1 ring-primary/40",
            flash && "verse-flash",
          )}
        >
          {!sanctuary && (
            <sup className="mr-0.5 select-none align-super text-[0.62em] font-sans font-semibold text-primary-700 dark:text-primary-400">
              {n}
            </sup>
          )}
          {/* The words, and only the words — see src/lib/quote.ts. `select-text`
              defends the selection against any inherited user-select: none. */}
          <span data-verse-text className="select-text">
            {text}
          </span>
          {!sanctuary && hasNote && (
            <StickyNote
              aria-label="Has a note"
              className="ml-1 inline-block select-none align-super text-primary-500"
              size={12}
            />
          )}
          {!sanctuary && memorised && (
            <Brain
              aria-label="In Memory Lane"
              className="ml-1 inline-block select-none align-super text-primary-500"
              size={12}
            />
          )}
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" sideOffset={4} className="w-auto p-2">
        <VerseActions
          variant="popover"
          ho={ho}
          chapter={chapter}
          n={n}
          text={text}
          translationShort={translationShort}
          color={color}
          highlightKey={highlightKey}
          noteBody={noteBody}
          memorised={memorised}
          fragment={fragment}
          onClose={() => setOpen(false)}
          {...handlers}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * A verse's actions. The same set in two shapes: a compact icon toolbar in a popover
 * (mouse, with tooltips), and a sheet of labelled 44px+ buttons on touch.
 * Note and Journal have their own icons (sticky note vs. the journal's pen).
 */
function VerseActions({
  variant,
  ho,
  chapter,
  n,
  text,
  translationShort,
  color,
  highlightKey,
  noteBody,
  memorised,
  fragment,
  onClose,
  onPickRange,
  onNote,
  onMemorise,
  onCapture,
  onAsk,
}: VerseHandlers & {
  variant: "popover" | "sheet";
  ho: string;
  chapter: number;
  n: number;
  text: string;
  translationShort: string;
  color?: HighlightColor;
  highlightKey: HighlightKeyMap;
  noteBody?: string;
  memorised: boolean;
  fragment: { n: number; text: string }[] | null;
  onClose: () => void;
}) {
  const [justAdded, setJustAdded] = useState(false);
  const copyNotice = useUI((s) => translationById(s.translation)?.copyNotice);
  const inMemory = memorised || justAdded;
  const sheet = variant === "sheet";
  const hasNote = Boolean(noteBody);
  const anyNamedColor = HIGHLIGHT_COLORS.some((c) => Boolean(highlightKey[c.key]));

  const toggleColor = (c: HighlightColor) => {
    if (color === c) clearHighlight(ho, chapter, n);
    else setHighlight(ho, chapter, n, c);
  };
  const copy = () =>
    navigator.clipboard?.writeText(citation(ho, chapter, fragment ?? [{ n, text }], translationShort, copyNotice));

  const actions: { key: string; label: string; icon: ReactNode; active?: boolean; run: () => void }[] = [
    { key: "note", label: hasNote ? "Edit note" : "Note", icon: <StickyNote size={18} />, active: hasNote, run: () => { onClose(); onNote(); } },
    {
      key: "memorise",
      label: inMemory ? "In Memory Lane" : "Memorise",
      icon: <Brain size={18} />,
      active: inMemory,
      run: () => {
        if (inMemory) return;
        onMemorise();
        setJustAdded(true);
        setTimeout(onClose, 550);
      },
    },
    { key: "copy", label: fragment ? "Copy words" : "Copy", icon: <Copy size={18} />, run: () => { void copy(); onClose(); } },
    { key: "range", label: "Select to…", icon: <TextSelect size={18} />, run: () => { onClose(); onPickRange(); } },
    { key: "journal", label: "Journal", icon: <NotebookPen size={18} />, run: () => { onClose(); onCapture("journal"); } },
    { key: "pray", label: "Pray", icon: <HandHeart size={18} />, run: () => { onClose(); onCapture("prayer"); } },
    { key: "ask", label: "Ask", icon: <Sparkles size={18} />, run: () => { onClose(); onAsk(); } },
  ];

  const activeColorCustom = color ? highlightKey[color] : undefined;

  const heading = (
    <>
      {refLabel(ho, chapter, n)}
      {activeColorCustom && (
        <span className="ml-1.5 rounded-full bg-accent px-1.5 py-0.5 font-normal text-[11px] text-foreground/80">
          {activeColorCustom}
        </span>
      )}
      {fragment && <span className="ml-1 font-normal text-primary-700 dark:text-primary-300">· selected words</span>}
    </>
  );

  const notePreview = noteBody ? (
    <button
      type="button"
      onClick={() => {
        onClose();
        onNote();
      }}
      className={cn(
        "mt-2 flex w-full items-start gap-2 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-1.5 text-left transition-colors hover:border-primary/45 hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        sheet ? "min-h-11 py-2 text-xs" : "max-w-[18.5rem] text-xs",
      )}
    >
      <StickyNote size={13} className="mt-0.5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden />
      <span className="line-clamp-2 min-w-0 flex-1 leading-snug text-foreground/85">{noteBody}</span>
    </button>
  ) : null;

  const swatches = (
    <div
      className={cn("flex items-start", sheet ? "gap-1" : "items-center gap-1.5")}
      role="group"
      aria-label="Highlight colour"
    >
      {HIGHLIGHT_COLORS.map((c) => {
        const tip = highlightColorTooltip(c.key, highlightKey);
        const shortLabel = highlightColorLabel(c.key, highlightKey);
        const btn = (
          <button
            key={c.key}
            type="button"
            aria-label={`Highlight ${tip}`}
            aria-pressed={color === c.key}
            title={tip}
            onClick={() => toggleColor(c.key)}
            className={cn(
              "flex flex-col items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              sheet
                ? anyNamedColor
                  ? "min-h-11 min-w-[3.5rem] max-w-[4.75rem] gap-1 px-1 py-1"
                  : "h-11 w-11 rounded-full"
                : "h-7 w-7 rounded-full",
            )}
          >
            <span
              className={cn(
                "block shrink-0 rounded-full border border-border transition-transform hover:scale-110",
                sheet ? "h-8 w-8" : "h-6 w-6",
                c.className,
                color === c.key && "ring-2 ring-primary ring-offset-1 ring-offset-card",
              )}
            />
            {sheet && anyNamedColor && (
              <span className="w-full truncate text-center text-[10px] leading-tight text-muted-foreground">
                {shortLabel}
              </span>
            )}
          </button>
        );
        return sheet ? (
          btn
        ) : (
          <Tooltip key={c.key} label={tip}>
            {btn}
          </Tooltip>
        );
      })}
      {color && (
        <button
          type="button"
          onClick={() => clearHighlight(ho, chapter, n)}
          className={cn(
            "ml-0.5 rounded px-2 text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            sheet ? "min-h-11 text-sm" : "py-1 text-xs",
          )}
        >
          Clear
        </button>
      )}
    </div>
  );

  if (!sheet) {
    return (
      <>
        <div className="mb-1.5 flex items-center px-0.5 text-xs font-semibold text-muted-foreground">{heading}</div>
        {swatches}
        {notePreview}
        <div className="mt-2 flex items-center gap-0.5 border-t border-border pt-2">
          {actions.map((a) => (
            <Tooltip key={a.key} label={a.label === "Ask" ? "Ask companion" : a.label}>
              <button
                onClick={a.run}
                aria-label={a.label === "Ask" ? "Ask companion" : a.label}
                className={cn(
                  "flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  a.active && "text-primary-700 dark:text-primary-400",
                )}
              >
                {a.icon}
              </button>
            </Tooltip>
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="mb-1 flex items-center justify-between gap-2">
        <div className="min-w-0 truncate text-sm font-semibold">{heading}</div>
        <button
          onClick={onClose}
          aria-label="Close verse actions"
          className="-mr-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X size={18} />
        </button>
      </div>
      {swatches}
      {notePreview}
      <div className="mt-2 grid grid-cols-4 gap-1 border-t border-border pt-2 sm:grid-cols-7">
        {actions.map((a) => (
          <button
            key={a.key}
            onClick={a.run}
            className={cn(
              "flex min-h-[3.5rem] flex-col items-center justify-center gap-1 rounded-lg px-1 text-xs font-medium text-foreground/80 hover:bg-accent active:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              a.active && "text-primary-700 dark:text-primary-300",
            )}
          >
            {a.icon}
            <span className="leading-tight">{a.label}</span>
          </button>
        ))}
      </div>
    </>
  );
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Bottom sheet for a verse's actions on touch screens. It scrolls the tapped verse
 * clear of itself (so you can still see what you're acting on), traps keyboard
 * focus inside itself, closes on Esc or a tap outside, and hands focus back.
 */
function VerseSheet({ n, onClose, children }: { n: number; onClose: () => void; children: (close: () => void) => ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);

  const restoreFocus = useCallback(() => {
    // Do not steal focus if a follow-up dialog (NoteDialog / CaptureDialog) just opened.
    if (document.querySelector('[role="dialog"]')) return;
    const verseEl = document.getElementById(`rv-${n}`);
    if (verseEl) {
      verseEl.focus({ preventScroll: true });
      return;
    }
    if (prevFocus.current && prevFocus.current.isConnected) {
      prevFocus.current.focus({ preventScroll: true });
    }
  }, [n]);

  const close = useCallback(() => {
    onClose();
    window.requestAnimationFrame(restoreFocus);
  }, [onClose, restoreFocus]);

  useLayoutEffect(() => {
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const p = panel.current;
    const v = document.getElementById(`rv-${n}`);
    const sc = document.getElementById("reader-scroll");
    if (p && v && sc) {
      // Measure where the sheet will SETTLE: it is mid slide-up animation right now.
      const limit = window.innerHeight - p.offsetHeight - 12;
      const r = v.getBoundingClientRect();
      const scTop = sc.getBoundingClientRect().top + 8;
      if (r.bottom > limit) sc.scrollTop += Math.min(r.bottom - limit, r.top - scTop);
    }
    p?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus({ preventScroll: true });
  }, [n]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === "Tab" && panel.current) {
        const focusables = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.offsetParent !== null,
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!current || current === first || !panel.current.contains(current)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!current || current === last || !panel.current.contains(current)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/10" onClick={close} aria-hidden />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Verse actions"
        className="fixed inset-x-0 bottom-0 z-50 animate-sheet-up rounded-t-2xl border-t border-border bg-card px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2 shadow-2xl motion-reduce:animate-none"
      >
        <div className="mx-auto max-w-2xl">{children(close)}</div>
      </div>
    </>
  );
}

function NoteDialog({
  ho,
  chapter,
  verse,
  existing,
  onClose,
}: {
  ho: string;
  chapter: number;
  verse: number;
  existing: string;
  onClose: () => void;
}) {
  const [body, setBody] = useState(existing);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>Note on {refLabel(ho, chapter, verse)}</DialogTitle>
        <Textarea aria-label="Note" autoFocus rows={5} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Your note…" />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={async () => {
              await saveNote(ho, chapter, verse, body);
              onClose();
            }}
          >
            Save note
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
