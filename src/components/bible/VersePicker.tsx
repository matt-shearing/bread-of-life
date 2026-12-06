import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  Eye,
  Plus,
  Search,
  TextSelect,
  X,
} from "lucide-react";
import { BOOKS, parseOsis, refLabel, toOsis } from "@/lib/osis";
import { findBook, formatReference, parseReference } from "@/lib/reference";
import {
  allTranslations,
  FREE_TRANSLATIONS,
  loadChapterFor,
  loadIndex,
  translationById,
  verses as chapterVerses,
  type BookIndexEntry,
  type Chapter,
  type ChapterFailure,
} from "@/data/bible";
import { useUI } from "@/store/ui";
import { useCoarsePointer } from "@/lib/layout";
import {
  extractOsisFromPassages,
  formatPassageLabel,
  formatPassagesHtml,
  groupChapterSections,
  groupPickedVerses,
  type JournalVerseStyle,
  type PickedPassage,
  type PickedVerse,
} from "@/lib/verseLink";
import { safeJournalHtml } from "@/lib/safeHtml";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui";
import { cn } from "@/lib/cn";

export interface VerseInsertResult {
  html: string;
  osis: string[];
  passages: PickedPassage[];
  style: JournalVerseStyle;
}

export interface VersePickerProps {
  /**
   * - `"insert"` (default): browse scripture, stack verses/sections, pick inline style, and insert into the journal body (also links OSIS).
   * - `"tag"`: browse scripture and manage the entry's linked OSIS list without inserting text.
   */
  mode?: "insert" | "tag";
  /** Pre-selected OSIS refs (used to seed `"tag"` mode). */
  initial?: string[];
  /** Called when inserting formatted scripture inline (`mode === "insert"`). */
  onInsert?: (result: VerseInsertResult) => void;
  /** Called when confirming verse links without inserting text (`mode === "tag"`, or "Tag only"). */
  onConfirm: (osis: string[]) => void;
  onClose: () => void;
}

const STYLE_OPTIONS: { id: JournalVerseStyle; label: string }[] = [
  { id: "blockquote", label: "Passage quote" },
  { id: "inline", label: "Inline quote" },
  { id: "link", label: "Reference link" },
];

/**
 * Interactive Bible-reader verse picker for the Journal.
 *
 * Lets you read chapters in full Merriweather serif, jump by typed reference,
 * tap individual verses, Shift+click or Range-tap spans, select whole sections
 * or chapters in one tap, stack passages across books, and choose how they
 * appear inline when inserted back into the journal.
 */
export function VersePicker({
  mode = "insert",
  initial = [],
  onInsert,
  onConfirm,
  onClose,
}: VersePickerProps) {
  const {
    ho: uiHo,
    chapter: uiChapter,
    translation: uiTranslation,
    journalVerseStyle,
    setJournalVerseStyle,
    journalVerseShowTranslation,
    setJournalVerseShowTranslation,
    journalVerseShowNumbers,
    setJournalVerseShowNumbers,
  } = useUI();
  // Subscribe to key changes so unlocked licensed translations appear in the translation popover.
  useUI((s) => s.bibleKeys);
  useUI((s) => s.apiBibleBibles);

  const coarse = useCoarsePointer();

  const initialParsed = useMemo(() => parseOsis(initial[0] ?? ""), [initial]);
  const [index, setIndex] = useState<BookIndexEntry[]>([]);
  const [ho, setHo] = useState(() => (mode === "tag" && initialParsed ? initialParsed.ho : uiHo || "JHN"));
  const [chapter, setChapter] = useState(() => (mode === "tag" && initialParsed ? initialParsed.chapter : uiChapter || 1));
  const [translationId, setTranslationId] = useState(() => uiTranslation || "BSB");

  const [ch, setCh] = useState<Chapter | null>(null);
  const [failure, setFailure] = useState<ChapterFailure | undefined>();
  const [loading, setLoading] = useState(true);

  const [picked, setPicked] = useState<PickedVerse[]>([]);
  const [rangeMode, setRangeMode] = useState(false);
  const [rangeAnchor, setRangeAnchor] = useState<number | null>(null);
  const lastClickedVerse = useRef<number | null>(null);

  const [jumpText, setJumpText] = useState("");
  const [scrollTarget, setScrollTarget] = useState<{ ho: string; chapter: number; verse: number; nonce: number } | null>(null);
  const [flashVerse, setFlashVerse] = useState<number | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [transOpen, setTransOpen] = useState(false);

  const readerScrollRef = useRef<HTMLDivElement | null>(null);

  const currentTranslation = translationById(translationId) ?? FREE_TRANSLATIONS[0];
  const translations = allTranslations();

  // Load book index once.
  useEffect(() => {
    loadIndex().then(setIndex).catch(() => {});
  }, []);

  // Seed initial OSIS selection (used in "tag" mode) with real verse text from the current translation / BSB.
  useEffect(() => {
    if (mode !== "tag" || initial.length === 0) return;
    let alive = true;
    const grouped = new Map<string, { ho: string; chapter: number; verses: number[] }>();
    for (const raw of initial) {
      const p = parseOsis(raw);
      if (!p || p.verse == null) continue;
      const k = `${p.ho}.${p.chapter}`;
      const g = grouped.get(k) ?? { ho: p.ho, chapter: p.chapter, verses: [] };
      if (!g.verses.includes(p.verse)) g.verses.push(p.verse);
      grouped.set(k, g);
    }
    const short = currentTranslation.short;
    Promise.all(
      [...grouped.values()].map(async (g) => {
        const res = await loadChapterFor(translationId, g.ho, g.chapter);
        const chapterData = res.chapter ?? (translationId !== "BSB" ? (await loadChapterFor("BSB", g.ho, g.chapter)).chapter : null);
        const map = new Map((chapterData ? chapterVerses(chapterData) : []).map((v) => [v.n, v.text]));
        return g.verses.map<PickedVerse>((v) => ({
          osis: toOsis(g.ho, g.chapter, v),
          ho: g.ho,
          chapter: g.chapter,
          verse: v,
          text: map.get(v) ?? "",
          translationId: res.chapter ? translationId : "BSB",
          translationShort: res.chapter ? short : "BSB",
        }));
      }),
    ).then((batches) => {
      if (!alive) return;
      setPicked(batches.flat());
    });
    return () => {
      alive = false;
    };
    // Seed only on mount for initial selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load the visible chapter.
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailure(undefined);
    setRangeAnchor(null);
    lastClickedVerse.current = null;
    loadChapterFor(translationId, ho, chapter).then(({ chapter: loaded, failure: why }) => {
      if (!alive) return;
      setCh(loaded);
      setFailure(why);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [translationId, ho, chapter]);

  // Scroll to a jumped verse once its chapter finishes rendering.
  useEffect(() => {
    if (!scrollTarget || loading || !ch) return;
    if (scrollTarget.ho !== ho || scrollTarget.chapter !== chapter) return;
    const v = scrollTarget.verse;
    setScrollTarget(null);
    const raf = requestAnimationFrame(() => {
      const el = readerScrollRef.current?.querySelector<HTMLElement>(`[data-picker-verse="${v}"]`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      setFlashVerse(v);
    });
    const timer = window.setTimeout(() => setFlashVerse((cur) => (cur === v ? null : cur)), 2200);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [scrollTarget, loading, ch, ho, chapter]);

  // Reset scroll to top on plain chapter change (when not jumping to a specific verse).
  useEffect(() => {
    if (!scrollTarget && readerScrollRef.current) {
      readerScrollRef.current.scrollTop = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ho, chapter]);

  const sections = useMemo(() => (ch ? groupChapterSections(ch.items) : []), [ch]);
  const allChapterVerses = useMemo(() => (ch ? chapterVerses(ch) : []), [ch]);
  const verseTextByNum = useMemo(() => new Map(allChapterVerses.map((v) => [v.n, v.text])), [allChapterVerses]);

  const selectedOsisSet = useMemo(() => new Set(picked.map((p) => p.osis)), [picked]);
  const passages = useMemo(() => groupPickedVerses(picked), [picked]);
  const totalVerses = picked.length;

  const previewHtml = useMemo(
    () =>
      formatPassagesHtml(passages, {
        style: journalVerseStyle,
        showTranslation: journalVerseShowTranslation,
        showVerseNumbers: journalVerseShowNumbers,
      }),
    [passages, journalVerseStyle, journalVerseShowTranslation, journalVerseShowNumbers],
  );

  const chapterCount = index.find((b) => b.id === ho)?.chapters ?? 1;
  const bookIdx = BOOKS.findIndex((b) => b.ho === ho);

  const goChapter = useCallback(
    (nextHo: string, nextCh: number, targetVerse?: number) => {
      setHo(nextHo);
      setChapter(nextCh);
      if (targetVerse != null && targetVerse > 0) {
        setScrollTarget({ ho: nextHo, chapter: nextCh, verse: targetVerse, nonce: Date.now() });
      }
    },
    [],
  );

  const stepChapter = useCallback(
    (delta: -1 | 1) => {
      if (delta === -1) {
        if (chapter > 1) {
          goChapter(ho, chapter - 1);
        } else if (bookIdx > 0) {
          const prevBook = BOOKS[bookIdx - 1];
          const prevCount = index.find((b) => b.id === prevBook.ho)?.chapters ?? 1;
          goChapter(prevBook.ho, prevCount);
        }
      } else {
        if (chapter < chapterCount) {
          goChapter(ho, chapter + 1);
        } else if (bookIdx >= 0 && bookIdx < BOOKS.length - 1) {
          goChapter(BOOKS[bookIdx + 1].ho, 1);
        }
      }
    },
    [bookIdx, chapter, chapterCount, goChapter, ho, index],
  );

  const canStepPrev = chapter > 1 || bookIdx > 0;
  const canStepNext = chapter < chapterCount || (bookIdx >= 0 && bookIdx < BOOKS.length - 1);

  const addVerses = useCallback(
    (nums: number[], targetHo = ho, targetChapter = chapter, textLookup = verseTextByNum, transId = translationId, transShort = currentTranslation.short) => {
      setPicked((prev) => {
        const existing = new Set(prev.map((x) => x.osis));
        const additions: PickedVerse[] = [];
        for (const n of nums) {
          const osis = toOsis(targetHo, targetChapter, n);
          if (existing.has(osis)) continue;
          const text = textLookup.get(n);
          if (text == null) continue;
          existing.add(osis);
          additions.push({
            osis,
            ho: targetHo,
            chapter: targetChapter,
            verse: n,
            text,
            translationId: transId,
            translationShort: transShort,
          });
        }
        return additions.length > 0 ? [...prev, ...additions] : prev;
      });
    },
    [chapter, currentTranslation.short, ho, translationId, verseTextByNum],
  );

  const removeOsisList = useCallback((osisList: string[]) => {
    const drop = new Set(osisList);
    setPicked((prev) => prev.filter((x) => !drop.has(x.osis)));
  }, []);

  function selectSpan(a: number, b: number) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const nums = allChapterVerses.filter((v) => v.n >= lo && v.n <= hi).map((v) => v.n);
    addVerses(nums);
  }

  function handleVerseClick(n: number, shiftKey: boolean) {
    if (rangeMode) {
      if (rangeAnchor == null) {
        setRangeAnchor(n);
        addVerses([n]);
        lastClickedVerse.current = n;
      } else {
        selectSpan(rangeAnchor, n);
        setRangeAnchor(null);
        setRangeMode(false);
        lastClickedVerse.current = n;
      }
      return;
    }

    if (shiftKey && lastClickedVerse.current != null) {
      selectSpan(lastClickedVerse.current, n);
      lastClickedVerse.current = n;
      return;
    }

    const osis = toOsis(ho, chapter, n);
    if (selectedOsisSet.has(osis)) {
      removeOsisList([osis]);
    } else {
      addVerses([n]);
    }
    lastClickedVerse.current = n;
  }

  function toggleSection(nums: number[]) {
    const osisList = nums.map((n) => toOsis(ho, chapter, n));
    const allSelected = osisList.length > 0 && osisList.every((o) => selectedOsisSet.has(o));
    if (allSelected) removeOsisList(osisList);
    else addVerses(nums);
  }

  const allChapterSelected =
    allChapterVerses.length > 0 && allChapterVerses.every((v) => selectedOsisSet.has(toOsis(ho, chapter, v.n)));

  // Quick-jump reference parsing ("Rom 8:28-39", "ps 23", etc.)
  const parsedJump = useMemo(() => (jumpText.trim() ? parseReference(jumpText.trim()) : null), [jumpText]);

  async function jumpAndOptionallySelect(alsoSelect: boolean) {
    if (!parsedJump) return;
    goChapter(parsedJump.ho, parsedJump.chapter, parsedJump.verse);
    if (alsoSelect) {
      const res = await loadChapterFor(translationId, parsedJump.ho, parsedJump.chapter);
      const loaded = res.chapter ?? (translationId !== "BSB" ? (await loadChapterFor("BSB", parsedJump.ho, parsedJump.chapter)).chapter : null);
      if (loaded) {
        const list = chapterVerses(loaded);
        const lookup = new Map(list.map((v) => [v.n, v.text]));
        const start = parsedJump.verse ?? list[0]?.n ?? 1;
        const end =
          parsedJump.verse != null
            ? parsedJump.chapterEnd == null
              ? (parsedJump.verseEnd ?? parsedJump.verse)
              : (list[list.length - 1]?.n ?? parsedJump.verse)
            : (list[list.length - 1]?.n ?? 1);
        const nums = list.filter((v) => v.n >= start && v.n <= end).map((v) => v.n);
        addVerses(
          nums,
          parsedJump.ho,
          parsedJump.chapter,
          lookup,
          res.chapter ? translationId : "BSB",
          res.chapter ? currentTranslation.short : "BSB",
        );
      }
    }
    setJumpText("");
  }

  function handlePrimarySubmit() {
    if (mode === "insert" && onInsert) {
      onInsert({
        html: previewHtml,
        osis: extractOsisFromPassages(passages),
        passages,
        style: journalVerseStyle,
      });
    } else {
      onConfirm(extractOsisFromPassages(passages));
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        data-testid="verse-picker-dialog"
        className="flex h-[min(90dvh,780px)] max-w-3xl flex-col gap-0 overflow-hidden p-0"
      >
        {/* Sticky top header + Bible navigation */}
        <div className="shrink-0 space-y-2.5 border-b border-border bg-card px-4 pb-3 pt-4 sm:px-5">
          <div className="pr-8">
            <DialogTitle className="text-base sm:text-lg">
              {mode === "insert" ? "Insert scripture" : "Link verses in the Bible"}
            </DialogTitle>
            <DialogDescription className="text-xs sm:text-sm">
              Read and tap verses, select whole sections, or stack passages across chapters.
            </DialogDescription>
          </div>

          {/* Navigation row: prev/next + book/chapter picker + translation + quick jump */}
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-9 w-9 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                disabled={!canStepPrev}
                onClick={() => stepChapter(-1)}
                aria-label="Previous chapter"
              >
                <ChevronLeft size={16} />
              </Button>

              <BookChapterPopover
                open={navOpen}
                onOpenChange={setNavOpen}
                ho={ho}
                chapter={chapter}
                index={index}
                coarse={coarse}
                onSelect={(nextHo, nextCh, v) => {
                  goChapter(nextHo, nextCh, v);
                  setNavOpen(false);
                }}
              />

              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-9 w-9 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                disabled={!canStepNext}
                onClick={() => stepChapter(1)}
                aria-label="Next chapter"
              >
                <ChevronRight size={16} />
              </Button>
            </div>

            {/* Translation switcher */}
            <Popover open={transOpen} onOpenChange={setTransOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-9 gap-1 font-semibold [@media(pointer:coarse)]:h-11"
                  aria-label={`Translation: ${currentTranslation.name}`}
                >
                  {currentTranslation.short}
                  <ChevronDown size={14} className="opacity-60" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="start" className="max-h-72 w-72 overflow-y-auto p-1">
                {translations.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setTranslationId(t.id);
                      setTransOpen(false);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent",
                      t.id === translationId && "bg-accent",
                    )}
                  >
                    <span className="w-11 shrink-0 truncate text-xs font-semibold text-primary-700 dark:text-primary-400">
                      {t.short}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{t.name}</span>
                    {t.id === translationId && <Check size={14} className="text-primary-700 dark:text-primary-400" />}
                  </button>
                ))}
              </PopoverContent>
            </Popover>

            {/* Quick-jump input */}
            <form
              className="relative min-w-[170px] flex-1"
              onSubmit={(e) => {
                e.preventDefault();
                void jumpAndOptionallySelect(false);
              }}
            >
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={jumpText}
                onChange={(e) => setJumpText(e.target.value)}
                placeholder="Jump to e.g. Rom 8:28-39"
                aria-label="Jump to Bible reference"
                className="h-9 pl-8 text-sm [@media(pointer:coarse)]:h-11"
              />
            </form>
          </div>

          {/* Quick-jump suggestion bar */}
          {parsedJump && !parsedJump.bookOnly && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1.5 text-xs">
              <button
                type="button"
                onClick={() => void jumpAndOptionallySelect(false)}
                className="inline-flex items-center gap-1 font-medium text-primary-700 hover:underline dark:text-primary-300"
              >
                <CornerDownLeft size={12} /> Go to {formatReference(parsedJump)}
              </button>
              <span className="text-muted-foreground">·</span>
              <button
                type="button"
                onClick={() => void jumpAndOptionallySelect(true)}
                className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 font-medium text-primary-700 hover:bg-primary/20 dark:text-primary-300"
              >
                <Plus size={12} /> Select {formatReference(parsedJump)}
              </button>
            </div>
          )}

          {/* Selection helpers bar */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => {
                setRangeMode((on) => {
                  if (on) setRangeAnchor(null);
                  return !on;
                });
              }}
              aria-pressed={rangeMode}
              className={cn(
                "inline-flex min-h-[30px] items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium transition-colors [@media(pointer:coarse)]:min-h-[40px]",
                rangeMode
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <TextSelect size={13} />
              {rangeMode
                ? rangeAnchor != null
                  ? `Range from v.${rangeAnchor} — tap end verse`
                  : "Tap start verse…"
                : "Select range"}
            </button>

            {allChapterVerses.length > 0 && (
              <button
                type="button"
                onClick={() => toggleSection(allChapterVerses.map((v) => v.n))}
                className={cn(
                  "inline-flex min-h-[30px] items-center gap-1 rounded-full border px-2.5 py-1 font-medium transition-colors [@media(pointer:coarse)]:min-h-[40px]",
                  allChapterSelected
                    ? "border-primary/40 bg-primary/10 text-primary-700 dark:text-primary-300"
                    : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                {allChapterSelected ? <Check size={12} /> : <Plus size={12} />}
                {allChapterSelected ? "Chapter selected" : "Select chapter"}
              </button>
            )}

            {!coarse && !rangeMode && (
              <span className="ml-auto hidden text-[11px] text-muted-foreground sm:inline">
                Tip: Shift+click a verse to select a span
              </span>
            )}
          </div>
        </div>

        {/* Scrollable Bible Reader body */}
        <div
          ref={readerScrollRef}
          className="min-h-0 flex-1 overflow-y-auto bg-background/70 px-4 py-4 sm:px-6"
          data-testid="verse-picker-reader"
        >
          {loading ? (
            <p className="py-10 text-center font-serif text-sm text-muted-foreground">
              Loading {refLabel(ho, chapter)}…
            </p>
          ) : !ch || sections.length === 0 ? (
            <div className="mx-auto max-w-md space-y-3 py-10 text-center">
              <p className="text-sm text-muted-foreground">
                {failure === "offline"
                  ? `${currentTranslation.name} isn’t cached for ${refLabel(ho, chapter)} while offline.`
                  : `Couldn’t load ${refLabel(ho, chapter)} in ${currentTranslation.short}.`}
              </p>
              {translationId !== "BSB" && (
                <Button type="button" variant="outline" size="sm" onClick={() => setTranslationId("BSB")}>
                  Read in BSB (offline)
                </Button>
              )}
            </div>
          ) : (
            <div className="mx-auto max-w-2xl space-y-5">
              <div className="border-b border-border/60 pb-2">
                <h2 className="font-serif text-xl font-bold tracking-tight">
                  {refLabel(ho, chapter)}
                  <span className="ml-2 font-sans text-xs font-medium text-muted-foreground">
                    {currentTranslation.short}
                  </span>
                </h2>
              </div>

              {sections.map((sec) => {
                const secNums = sec.verses.map((v) => v.n);
                const secAllSelected =
                  secNums.length > 0 && secNums.every((n) => selectedOsisSet.has(toOsis(ho, chapter, n)));
                const secSomeSelected =
                  !secAllSelected && secNums.some((n) => selectedOsisSet.has(toOsis(ho, chapter, n)));

                return (
                  <section key={sec.id} className="space-y-1.5">
                    {sec.heading && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-1 pt-1">
                        <h3 className="font-serif text-sm font-semibold text-foreground/90">{sec.heading}</h3>
                        <button
                          type="button"
                          onClick={() => toggleSection(secNums)}
                          data-testid="select-section-btn"
                          className={cn(
                            "inline-flex min-h-[26px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors [@media(pointer:coarse)]:min-h-[36px]",
                            secAllSelected
                              ? "border-primary/50 bg-primary/15 text-primary-700 dark:text-primary-300"
                              : secSomeSelected
                                ? "border-primary/30 bg-primary/5 text-primary-700 hover:bg-primary/15 dark:text-primary-300"
                                : "border-border bg-card text-muted-foreground hover:border-primary/40 hover:text-foreground",
                          )}
                        >
                          {secAllSelected ? <Check size={11} /> : <Plus size={11} />}
                          {secAllSelected
                            ? `Selected (vv. ${secNums[0]}–${secNums[secNums.length - 1]})`
                            : `Select section (${secNums.length})`}
                        </button>
                      </div>
                    )}

                    <div className="space-y-1">
                      {sec.verses.map((v) => {
                        const osis = toOsis(ho, chapter, v.n);
                        const isSelected = selectedOsisSet.has(osis);
                        const isAnchor = rangeMode && rangeAnchor === v.n;
                        const isFlashing = flashVerse === v.n;

                        return (
                          <button
                            key={v.n}
                            type="button"
                            data-picker-verse={v.n}
                            aria-pressed={isSelected}
                            onClick={(e) => handleVerseClick(v.n, e.shiftKey)}
                            className={cn(
                              "group flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors",
                              isSelected
                                ? "border-primary/50 bg-primary/15 text-foreground"
                                : "border-transparent hover:border-border/70 hover:bg-accent/60",
                              isAnchor && "ring-2 ring-primary",
                              isFlashing && "verse-flash",
                            )}
                          >
                            <span
                              className={cn(
                                "mt-0.5 flex h-5 min-w-[1.5rem] shrink-0 items-center justify-center rounded text-[11px] font-semibold tabular-nums",
                                isSelected
                                  ? "bg-primary text-primary-foreground"
                                  : "text-primary-700/80 group-hover:bg-primary/10 dark:text-primary-400",
                              )}
                            >
                              {v.n}
                            </span>
                            <span className="min-w-0 flex-1 font-serif text-[15px] leading-relaxed">{v.text}</span>
                            {isSelected && (
                              <Check size={14} className="mt-1 shrink-0 text-primary-700 dark:text-primary-300" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                );
              })}
            </div>
          )}
        </div>

        {/* Sticky footer: stacked selection tray + style picker + actions */}
        <div className="shrink-0 space-y-2.5 border-t border-border bg-card px-4 py-3 sm:px-5">
          {/* Stacked passages chips */}
          {passages.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="stacked-passages">
              {passages.map((p) => {
                const first = p.verses[0].n;
                const last = p.verses[p.verses.length - 1].n;
                const osisList = p.verses.map((v) => toOsis(p.ho, p.chapter, v.n));
                const chipKey = `${p.ho}.${p.chapter}.${first}-${last}.${p.translationId}`;
                return (
                  <span
                    key={chipKey}
                    className="inline-flex items-center overflow-hidden rounded-full border border-primary/35 bg-primary/10 text-xs text-primary-700 dark:text-primary-300"
                  >
                    <button
                      type="button"
                      onClick={() => goChapter(p.ho, p.chapter, first)}
                      className="px-2.5 py-1 font-medium hover:bg-primary/15"
                      title="Jump to this passage"
                    >
                      {formatPassageLabel(p, journalVerseShowTranslation)}
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${formatPassageLabel(p, false)}`}
                      onClick={() => removeOsisList(osisList)}
                      className="flex h-full items-center border-l border-primary/25 px-1.5 py-1 hover:bg-primary/20"
                    >
                      <X size={12} />
                    </button>
                  </span>
                );
              })}
              {passages.length > 1 && (
                <button
                  type="button"
                  onClick={() => setPicked([])}
                  className="rounded-full px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  Clear all
                </button>
              )}
            </div>
          )}

          {/* Inline display style controls (insert mode) */}
          {mode === "insert" && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Style:
                </span>
                <div className="inline-flex rounded-md border border-border bg-background/60 p-0.5" role="radiogroup" aria-label="Scripture display style">
                  {STYLE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={journalVerseStyle === opt.id}
                      onClick={() => setJournalVerseStyle(opt.id)}
                      className={cn(
                        "rounded px-2 py-1 text-xs font-medium transition-colors",
                        journalVerseStyle === opt.id
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  aria-pressed={journalVerseShowTranslation}
                  onClick={() => setJournalVerseShowTranslation(!journalVerseShowTranslation)}
                  title="Include translation tag e.g. (BSB)"
                  className={cn(
                    "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                    journalVerseShowTranslation
                      ? "border-primary/40 bg-primary/10 text-primary-700 dark:text-primary-300"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  ({currentTranslation.short})
                </button>

                {journalVerseStyle !== "link" && (
                  <button
                    type="button"
                    aria-pressed={journalVerseShowNumbers}
                    onClick={() => setJournalVerseShowNumbers(!journalVerseShowNumbers)}
                    title="Show superscript verse numbers in multi-verse quotes"
                    className={cn(
                      "rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                      journalVerseShowNumbers
                        ? "border-primary/40 bg-primary/10 text-primary-700 dark:text-primary-300"
                        : "border-border text-muted-foreground hover:text-foreground",
                    )}
                  >
                    ¹⁶ Verse #
                  </button>
                )}

                {passages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowPreview((p) => !p)}
                    aria-expanded={showPreview}
                    className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <Eye size={13} />
                    {showPreview ? "Hide preview" : "Preview"}
                  </button>
                )}
              </div>

              {showPreview && passages.length > 0 && (
                <div
                  className="prose-journal pointer-events-none max-h-28 overflow-y-auto rounded-md border border-border bg-background/70 px-3 py-2 text-xs"
                  dangerouslySetInnerHTML={{ __html: safeJournalHtml(previewHtml) }}
                />
              )}
            </div>
          )}

          {/* Bottom actions */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {mode === "insert" && totalVerses > 0 && (
              <Button
                type="button"
                variant="outline"
                onClick={() => onConfirm(extractOsisFromPassages(passages))}
              >
                Link only
              </Button>
            )}
            <Button
              type="button"
              data-testid="verse-picker-confirm"
              disabled={mode === "insert" && totalVerses === 0}
              onClick={handlePrimarySubmit}
            >
              {mode === "insert"
                ? totalVerses > 0
                  ? `Insert · ${totalVerses} ${totalVerses === 1 ? "verse" : "verses"}`
                  : "Pick verses to insert"
                : totalVerses > 0
                  ? `Link · ${totalVerses} ${totalVerses === 1 ? "verse" : "verses"}`
                  : "Save links"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ----------------------------- book + chapter popover ---------------------------- */

function BookChapterPopover({
  open,
  onOpenChange,
  ho,
  chapter,
  index,
  coarse,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  ho: string;
  chapter: number;
  index: BookIndexEntry[];
  coarse: boolean;
  onSelect: (ho: string, ch: number, verse?: number) => void;
}) {
  const [selBook, setSelBook] = useState(ho);
  const [filter, setFilter] = useState("");
  const bookListRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setSelBook(ho);
    setFilter("");
    const raf = requestAnimationFrame(() => {
      bookListRef.current?.querySelector<HTMLElement>(`[data-book="${ho}"]`)?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [open, ho]);

  const f = filter.trim().toLowerCase();
  const ref = useMemo(() => (f ? parseReference(f) : null), [f]);
  const shown = useMemo(() => {
    if (!f) return BOOKS;
    const alias = findBook(f);
    return BOOKS.filter(
      (b) => b.name.toLowerCase().includes(f) || b.osis.toLowerCase().startsWith(f) || b.ho === alias?.ho,
    );
  }, [f]);

  useEffect(() => {
    if (shown.length === 1) setSelBook(shown[0].ho);
    else if (ref) setSelBook(ref.ho);
  }, [shown, ref]);

  const chapterCount = index.find((b) => b.id === selBook)?.chapters ?? 1;
  const ot = shown.filter((b) => b.testament === "OT");
  const nt = shown.filter((b) => b.testament === "NT");

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-9 gap-1.5 whitespace-nowrap font-serif text-sm [@media(pointer:coarse)]:h-11"
        >
          <BookOpen size={14} />
          {refLabel(ho, chapter)}
          <ChevronDown size={14} className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(480px,calc(100vw-2rem))] p-0"
        onOpenAutoFocus={(e) => {
          if (coarse) e.preventDefault();
        }}
      >
        <form
          className="border-b border-border p-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (ref) onSelect(ref.ho, ref.chapter, ref.verse);
            else if (shown.length === 1) setSelBook(shown[0].ho);
          }}
        >
          <Input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter books, or type “ps 23”"
            aria-label="Filter books or type a reference"
            className="h-9"
          />
          {ref && !ref.bookOnly && (
            <button
              type="submit"
              className="mt-1.5 flex w-full items-center justify-between rounded-md bg-primary/10 px-2.5 py-1.5 text-left text-xs font-medium text-primary-700 hover:bg-primary/15 dark:text-primary-300"
            >
              Go to {formatReference(ref)}
              <CornerDownLeft size={13} />
            </button>
          )}
        </form>
        <div className="grid grid-cols-2">
          <div ref={bookListRef} className="max-h-64 overflow-y-auto border-r border-border p-2">
            {ot.length > 0 && (
              <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Old Testament
              </div>
            )}
            {ot.map((b) => (
              <BookRow key={b.ho} ho={b.ho} name={b.name} active={b.ho === selBook} onClick={() => setSelBook(b.ho)} />
            ))}
            {nt.length > 0 && (
              <div className="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                New Testament
              </div>
            )}
            {nt.map((b) => (
              <BookRow key={b.ho} ho={b.ho} name={b.name} active={b.ho === selBook} onClick={() => setSelBook(b.ho)} />
            ))}
            {shown.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">No book matches.</p>}
          </div>
          <div className="max-h-64 overflow-y-auto p-2.5">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              {BOOKS.find((b) => b.ho === selBook)?.name} · chapter
            </div>
            <div className="grid grid-cols-5 gap-1.5">
              {Array.from({ length: chapterCount }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => onSelect(selBook, n)}
                  className={cn(
                    "flex h-9 items-center justify-center rounded-md text-sm hover:bg-accent",
                    selBook === ho && n === chapter && "bg-primary text-primary-foreground hover:bg-primary-600",
                  )}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function BookRow({ ho, name, active, onClick }: { ho: string; name: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      data-book={ho}
      onClick={onClick}
      className={cn(
        "w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
        active && "bg-accent font-medium",
      )}
    >
      {name}
    </button>
  );
}
