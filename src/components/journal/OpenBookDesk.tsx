/**
 * Two-page "Open Bible + Journal Desk" (md+ screens: unfolded Fold & desktop).
 *
 * Lives inside src/components/journal/ so RichEditor / @tiptap stays strictly
 * within ESLint's journal-only import boundary.
 *
 *  - Left page:  Live interactive Bible reader (Book/Chapter popover, Prev/Next,
 *                Quick Jump, translation switcher, Merriweather serif sections).
 *                Tapping any verse or "Insert section" drops it straight into
 *                the right-hand editor using `journalVerseStyle` and links its
 *                OSIS automatically.
 *  - Right page: Full Journal RichEditor, title, tags, linked verse chips
 *                (clicking a chip turns the left Bible page to that passage!),
 *                autosave draft, and Save.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import {
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  History,
  Plus,
  Save,
  Search,
  X,
} from "lucide-react";
import type { JournalEntry } from "@/db";
import { addJournalEntry, updateJournalEntry } from "@/db/repos";
import { BOOKS, refLabel, toOsis } from "@/lib/osis";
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
import {
  collapseOsisRanges,
  formatPassagesHtml,
  groupChapterSections,
  type JournalVerseStyle,
  type PickedPassage,
} from "@/lib/verseLink";
import { useUI } from "@/store/ui";
import { useCoarsePointer } from "@/lib/layout";
import { Button, Input, Popover, PopoverContent, PopoverTrigger } from "@/components/ui";
import { RichEditor, type RichEditorHandle } from "@/components/journal/RichEditor";
import { clearDraft, loadDraft, saveDraft } from "@/components/journal/drafts";
import { COARSE_H, showUndoToast, useBackGuard, useConfirm } from "@/components/confirm";
import { cn } from "@/lib/cn";

export interface OpenBookDeskProps {
  entry?: JournalEntry | null;
  onSaved: (id: string) => void;
  onClose: () => void;
}

type DeskFields = { title: string; body: string; tags: string; linkedOsis: string[] };

function sameBody(a: string, b: string) {
  if (a === b) return true;
  const empty = (h: string) => h.replace(/<p>\s*<\/p>/g, "").trim() === "";
  return empty(a) && empty(b);
}

function sameFields(a: DeskFields, b: DeskFields) {
  return (
    a.title === b.title &&
    a.tags === b.tags &&
    sameBody(a.body, b.body) &&
    a.linkedOsis.join("|") === b.linkedOsis.join("|")
  );
}

const STYLE_OPTIONS: { id: JournalVerseStyle; label: string }[] = [
  { id: "blockquote", label: "Quote" },
  { id: "inline", label: "Inline" },
  { id: "link", label: "Link" },
];

export function OpenBookDesk({ entry = null, onSaved, onClose }: OpenBookDeskProps) {
  const isNew = entry === null;
  const draftId = entry?.id ?? null;

  const {
    ho: uiHo,
    chapter: uiChapter,
    translation: uiTranslation,
    journalVerseStyle,
    setJournalVerseStyle,
    journalVerseShowTranslation,
    journalVerseShowNumbers,
  } = useUI();
  useUI((s) => s.bibleKeys);
  useUI((s) => s.apiBibleBibles);
  const coarse = useCoarsePointer();

  // ---------------- Left Page (Bible Reader) state ----------------
  const [index, setIndex] = useState<BookIndexEntry[]>([]);
  const [ho, setHo] = useState(() => uiHo || "JHN");
  const [chapter, setChapter] = useState(() => uiChapter || 1);
  const [translationId, setTranslationId] = useState(() => uiTranslation || "BSB");
  const [ch, setCh] = useState<Chapter | null>(null);
  const [failure, setFailure] = useState<ChapterFailure | undefined>();
  const [loading, setLoading] = useState(true);
  const [navOpen, setNavOpen] = useState(false);
  const [transOpen, setTransOpen] = useState(false);
  const [jumpText, setJumpText] = useState("");
  const [scrollTarget, setScrollTarget] = useState<{ ho: string; chapter: number; verse: number; nonce: number } | null>(null);
  const [flashVerse, setFlashVerse] = useState<number | null>(null);
  const [justInserted, setJustInserted] = useState<string | null>(null);
  const readerScrollRef = useRef<HTMLDivElement | null>(null);

  const currentTranslation = translationById(translationId) ?? FREE_TRANSLATIONS[0];
  const translations = allTranslations();

  useEffect(() => {
    loadIndex().then(setIndex).catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setFailure(undefined);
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

  useEffect(() => {
    if (!scrollTarget || loading || !ch) return;
    if (scrollTarget.ho !== ho || scrollTarget.chapter !== chapter) return;
    const v = scrollTarget.verse;
    setScrollTarget(null);
    const raf = requestAnimationFrame(() => {
      const el = readerScrollRef.current?.querySelector<HTMLElement>(`[data-desk-verse="${v}"]`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      setFlashVerse(v);
    });
    const timer = window.setTimeout(() => setFlashVerse((cur) => (cur === v ? null : cur)), 2000);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [scrollTarget, loading, ch, ho, chapter]);

  useEffect(() => {
    if (!scrollTarget && readerScrollRef.current) {
      readerScrollRef.current.scrollTop = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ho, chapter]);

  const sections = useMemo(() => (ch ? groupChapterSections(ch.items) : []), [ch]);
  const allVerses = useMemo(() => (ch ? chapterVerses(ch) : []), [ch]);
  const chapterCount = index.find((b) => b.id === ho)?.chapters ?? 1;
  const bookIdx = BOOKS.findIndex((b) => b.ho === ho);

  const goChapter = useCallback((nextHo: string, nextCh: number, targetVerse?: number) => {
    setHo(nextHo);
    setChapter(nextCh);
    if (targetVerse != null && targetVerse > 0) {
      setScrollTarget({ ho: nextHo, chapter: nextCh, verse: targetVerse, nonce: Date.now() });
    }
  }, []);

  const stepChapter = useCallback(
    (delta: -1 | 1) => {
      if (delta === -1) {
        if (chapter > 1) goChapter(ho, chapter - 1);
        else if (bookIdx > 0) {
          const prevBook = BOOKS[bookIdx - 1];
          const prevCount = index.find((b) => b.id === prevBook.ho)?.chapters ?? 1;
          goChapter(prevBook.ho, prevCount);
        }
      } else {
        if (chapter < chapterCount) goChapter(ho, chapter + 1);
        else if (bookIdx >= 0 && bookIdx < BOOKS.length - 1) {
          goChapter(BOOKS[bookIdx + 1].ho, 1);
        }
      }
    },
    [bookIdx, chapter, chapterCount, goChapter, ho, index],
  );

  const canStepPrev = chapter > 1 || bookIdx > 0;
  const canStepNext = chapter < chapterCount || (bookIdx >= 0 && bookIdx < BOOKS.length - 1);
  const parsedJump = useMemo(() => (jumpText.trim() ? parseReference(jumpText.trim()) : null), [jumpText]);

  // ---------------- Right Page (Journal Editor) state ----------------
  const [initial] = useState<DeskFields>(() => ({
    title: entry?.title ?? "",
    body: entry?.body ?? "",
    tags: entry ? entry.tags.join(", ") : "",
    linkedOsis: entry?.linkedOsis ?? [],
  }));
  const [restored, setRestored] = useState(() => {
    const d = loadDraft(draftId);
    return d && !sameFields(d, initial) ? d : null;
  });
  const start = restored ?? initial;
  const [title, setTitle] = useState(start.title);
  const [body, setBody] = useState(start.body);
  const [tags, setTags] = useState(start.tags);
  const [linkedOsis, setLinkedOsis] = useState<string[]>(start.linkedOsis);
  const [editorKey, setEditorKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const editorRef = useRef<RichEditorHandle | null>(null);
  const { confirm, confirmElement } = useConfirm();
  const titleId = useId();
  const tagsId = useId();

  const linkedSet = useMemo(() => new Set(linkedOsis), [linkedOsis]);
  const collapsedChips = useMemo(() => collapseOsisRanges(linkedOsis), [linkedOsis]);

  const current: DeskFields = { title, body, tags, linkedOsis };
  const dirty = !sameFields(current, initial);

  // Autosave draft (identical contract to EntryEditor)
  const latest = useRef({ current, dirty });
  latest.current = { current, dirty };
  const settled = useRef(false);
  const flush = useCallback(() => {
    if (settled.current) return;
    if (latest.current.dirty) saveDraft(draftId, latest.current.current);
    else clearDraft(draftId);
  }, [draftId]);

  useEffect(() => {
    const t = setTimeout(flush, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, body, tags, linkedOsis.join("|"), flush]);

  useEffect(() => {
    const onHide = () => document.visibilityState === "hidden" && flush();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);

  function mergeLinkedOsis(additions: string[]) {
    setLinkedOsis((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const o of additions) {
        if (!seen.has(o)) {
          seen.add(o);
          next.push(o);
        }
      }
      return next;
    });
  }

  /** Insert one verse or a whole pericope section straight into the Journal editor & link OSIS. */
  function insertVerses(versesList: { n: number; text: string }[], feedbackKey: string) {
    if (versesList.length === 0) return;
    const passage: PickedPassage = {
      ho,
      chapter,
      verses: versesList,
      translationId,
      translationShort: currentTranslation.short,
    };
    const html = formatPassagesHtml([passage], {
      style: journalVerseStyle,
      showTranslation: journalVerseShowTranslation,
      showVerseNumbers: journalVerseShowNumbers,
    });
    const osisAdditions = versesList.map((v) => toOsis(ho, chapter, v.n));
    mergeLinkedOsis(osisAdditions);
    editorRef.current?.insertVerseHtml(html, journalVerseStyle);
    setJustInserted(feedbackKey);
    window.setTimeout(() => {
      setJustInserted((cur) => (cur === feedbackKey ? null : cur));
    }, 1200);
  }

  async function save() {
    if (saving) return;
    setSaving(true);
    const tagList = tags
      .split(",")
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    try {
      let savedId: string;
      if (isNew) {
        savedId = await addJournalEntry({ title, body, tags: tagList, linkedOsis, source: "bible" });
      } else {
        await updateJournalEntry(entry.id, {
          title: title.trim() || "Untitled entry",
          body,
          tags: tagList,
          linkedOsis,
        });
        savedId = entry.id;
      }
      settled.current = true;
      clearDraft(draftId);
      showUndoToast({ message: "Journal entry saved" });
      onSaved(savedId);
    } finally {
      setSaving(false);
    }
  }

  function discard() {
    settled.current = true;
    clearDraft(draftId);
    onClose();
  }

  const confirmOpen = useRef(false);
  async function requestClose() {
    if (!latest.current.dirty) {
      discard();
      return;
    }
    if (confirmOpen.current) return;
    confirmOpen.current = true;
    const choice = await confirm({
      title: "Save your changes?",
      description: "Your writing is kept as a draft on this device until you save or discard it.",
      confirmLabel: "Save",
      extraLabel: "Discard",
      extraDestructive: true,
      cancelLabel: "Keep writing",
    });
    confirmOpen.current = false;
    if (choice === "confirm") await save();
    else if (choice === "extra") discard();
  }

  useBackGuard(true, () => {
    if (confirmOpen.current) return true;
    const wasDirty = latest.current.dirty;
    void requestClose();
    return wasDirty;
  });

  function dropRestored() {
    setTitle(initial.title);
    setBody(initial.body);
    setTags(initial.tags);
    setLinkedOsis(initial.linkedOsis);
    setEditorKey((k) => k + 1);
    setRestored(null);
    clearDraft(draftId);
  }

  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && void requestClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          data-testid="open-book-desk"
          aria-describedby={undefined}
          onPointerDownOutside={(e) => e.preventDefault()}
          className="fixed inset-0 z-[55] flex flex-col bg-[#f1e9dc] pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] text-foreground dark:bg-[#181410] animate-fade-in"
        >
          {/* Desk top bar */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border/80 bg-card/95 px-3 py-2 backdrop-blur lg:px-5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1.5 [@media(pointer:coarse)]:h-11"
              onClick={() => void requestClose()}
            >
              <X size={16} /> Close
            </Button>
            <DialogPrimitive.Title className="flex items-center gap-1.5 text-sm font-semibold">
              <BookOpen size={15} className="text-primary-700 dark:text-primary-400" />
              Open Bible + Journal
            </DialogPrimitive.Title>

            {/* Quick verse-insert style selector */}
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <div
                className="hidden items-center gap-1 rounded-md border border-border bg-background/70 p-0.5 sm:inline-flex"
                role="radiogroup"
                aria-label="Inserted verse style"
              >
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
              {dirty && (
                <span className="hidden text-xs text-muted-foreground lg:inline" aria-live="polite">
                  Draft saved
                </span>
              )}
              <Button
                type="button"
                size="sm"
                className={COARSE_H}
                disabled={saving}
                data-testid="desk-save-btn"
                onClick={() => void save()}
              >
                <Save size={15} /> Save entry
              </Button>
            </div>
          </div>

          {/* Two-page wooden-desk book spread */}
          <div className="min-h-0 flex-1 overflow-hidden p-0 lg:p-4">
            <div className="mx-auto grid h-full max-w-7xl grid-cols-1 overflow-hidden bg-background shadow-md md:grid-cols-2 lg:rounded-2xl lg:border lg:border-border/80">
              {/* LEFT PAGE — Live Interactive Bible Reader */}
              <section
                aria-label="Bible reader"
                data-testid="desk-bible-pane"
                className="relative flex min-h-0 flex-col border-b border-border md:border-b-0 md:border-r md:border-border/80"
              >
                {/* subtle inner book-spine shadow on right edge */}
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 right-0 hidden w-4 bg-gradient-to-l from-black/[0.04] to-transparent dark:from-black/25 md:block"
                />

                {/* Bible navigation bar */}
                <div className="shrink-0 space-y-2 border-b border-border/70 bg-card/60 px-3 py-2.5 lg:px-4">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-8 w-8 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                        disabled={!canStepPrev}
                        onClick={() => stepChapter(-1)}
                        aria-label="Previous chapter"
                      >
                        <ChevronLeft size={15} />
                      </Button>

                      <DeskBookChapterPopover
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
                        className="h-8 w-8 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                        disabled={!canStepNext}
                        onClick={() => stepChapter(1)}
                        aria-label="Next chapter"
                      >
                        <ChevronRight size={15} />
                      </Button>
                    </div>

                    <Popover open={transOpen} onOpenChange={setTransOpen}>
                      <PopoverTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-8 gap-1 px-2 text-xs font-semibold [@media(pointer:coarse)]:h-11"
                          aria-label={`Translation: ${currentTranslation.name}`}
                        >
                          {currentTranslation.short}
                          <ChevronDown size={13} className="opacity-60" />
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
                            {t.id === translationId && (
                              <Check size={14} className="text-primary-700 dark:text-primary-400" />
                            )}
                          </button>
                        ))}
                      </PopoverContent>
                    </Popover>

                    <form
                      className="relative min-w-[130px] flex-1"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (parsedJump) {
                          goChapter(parsedJump.ho, parsedJump.chapter, parsedJump.verse);
                          setJumpText("");
                        }
                      }}
                    >
                      <Search
                        size={13}
                        className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
                      />
                      <Input
                        value={jumpText}
                        onChange={(e) => setJumpText(e.target.value)}
                        placeholder="Jump e.g. Ps 23:1"
                        aria-label="Quick jump to Bible reference"
                        className="h-8 pl-7 text-xs [@media(pointer:coarse)]:h-11"
                      />
                    </form>
                  </div>

                  {parsedJump && !parsedJump.bookOnly && (
                    <button
                      type="button"
                      onClick={() => {
                        goChapter(parsedJump.ho, parsedJump.chapter, parsedJump.verse);
                        setJumpText("");
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1 text-xs font-medium text-primary-700 hover:bg-primary/15 dark:text-primary-300"
                    >
                      <CornerDownLeft size={12} /> Go to {formatReference(parsedJump)}
                    </button>
                  )}

                  <p className="text-[11px] text-muted-foreground">
                    Tap any verse — or <strong>Insert section</strong> — to drop it into your journal on the right.
                  </p>
                </div>

                {/* Scrollable chapter text */}
                <div ref={readerScrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-6 lg:py-5">
                  {loading ? (
                    <p className="py-12 text-center font-serif text-sm text-muted-foreground">
                      Loading {refLabel(ho, chapter)}…
                    </p>
                  ) : !ch || sections.length === 0 ? (
                    <div className="mx-auto max-w-sm space-y-3 py-12 text-center">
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
                    <div className="space-y-5">
                      <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/60 pb-2">
                        <h2 className="font-serif text-xl font-bold tracking-tight">
                          {refLabel(ho, chapter)}
                          <span className="ml-2 font-sans text-xs font-medium text-muted-foreground">
                            {currentTranslation.short}
                          </span>
                        </h2>
                        {allVerses.length > 0 && sections.length === 1 && !sections[0].heading && (
                          <button
                            type="button"
                            onClick={() => insertVerses(allVerses, `ch-${ho}-${chapter}`)}
                            className="inline-flex min-h-[26px] items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground"
                          >
                            {justInserted === `ch-${ho}-${chapter}` ? (
                              <>
                                <Check size={11} className="text-success" /> Inserted
                              </>
                            ) : (
                              <>
                                <Plus size={11} /> Insert chapter
                              </>
                            )}
                          </button>
                        )}
                      </div>

                      {sections.map((sec) => {
                        const secKey = `sec-${sec.id}`;
                        const secDone = justInserted === secKey;
                        return (
                          <div key={sec.id} className="space-y-1">
                            {sec.heading && (
                              <div className="flex flex-wrap items-center justify-between gap-2 pb-1 pt-1">
                                <h3 className="font-serif text-sm font-semibold text-foreground/90">
                                  {sec.heading}
                                </h3>
                                <button
                                  type="button"
                                  data-testid="desk-insert-section-btn"
                                  onClick={() => insertVerses(sec.verses, secKey)}
                                  className={cn(
                                    "inline-flex min-h-[26px] items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors [@media(pointer:coarse)]:min-h-[36px]",
                                    secDone
                                      ? "border-success/50 bg-success/10 text-success"
                                      : "border-primary/30 bg-primary/5 text-primary-700 hover:bg-primary/15 dark:text-primary-300",
                                  )}
                                >
                                  {secDone ? <Check size={11} /> : <Plus size={11} />}
                                  {secDone ? "Inserted" : `Insert section (${sec.verses.length})`}
                                </button>
                              </div>
                            )}

                            <div className="space-y-0.5">
                              {sec.verses.map((v) => {
                                const osis = toOsis(ho, chapter, v.n);
                                const isLinked = linkedSet.has(osis);
                                const vKey = `v-${osis}`;
                                const vDone = justInserted === vKey;
                                const isFlashing = flashVerse === v.n;
                                return (
                                  <button
                                    key={v.n}
                                    type="button"
                                    data-desk-verse={v.n}
                                    onClick={() => insertVerses([v], vKey)}
                                    title="Tap to insert into journal"
                                    className={cn(
                                      "group flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors",
                                      isLinked
                                        ? "border-primary/30 bg-primary/5"
                                        : "border-transparent hover:border-border/70 hover:bg-accent/60",
                                      isFlashing && "verse-flash",
                                    )}
                                  >
                                    <span className="mt-0.5 flex h-5 min-w-[1.4rem] shrink-0 items-center justify-center rounded text-[11px] font-semibold tabular-nums text-primary-700/80 group-hover:bg-primary/10 dark:text-primary-400">
                                      {v.n}
                                    </span>
                                    <span className="min-w-0 flex-1 font-serif text-[15px] leading-relaxed">
                                      {v.text}
                                    </span>
                                    <span
                                      className={cn(
                                        "mt-1 shrink-0 text-[11px] transition-opacity",
                                        vDone
                                          ? "text-success opacity-100"
                                          : isLinked
                                            ? "text-primary-700 opacity-75 dark:text-primary-300"
                                            : "text-muted-foreground opacity-0 group-hover:opacity-100",
                                      )}
                                    >
                                      {vDone ? <Check size={13} /> : <Plus size={13} />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {/* RIGHT PAGE — Full Journal Editor */}
              <section
                aria-label="Journal editor"
                data-testid="desk-journal-pane"
                className="flex min-h-0 flex-col bg-card/30"
              >
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-4 lg:px-6 lg:py-5">
                  {restored && (
                    <div className="flex flex-wrap items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
                      <History size={14} className="shrink-0 text-primary-700 dark:text-primary-400" />
                      <span className="min-w-0 flex-1">
                        Restored unsaved draft from{" "}
                        {new Date(restored.savedAt).toLocaleString(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        })}
                        .
                      </span>
                      <button
                        type="button"
                        onClick={dropRestored}
                        className="font-medium text-muted-foreground underline hover:text-foreground"
                      >
                        {isNew ? "Start fresh" : "Discard"}
                      </button>
                    </div>
                  )}

                  <div className="grid gap-1">
                    <label
                      htmlFor={titleId}
                      className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      Title
                    </label>
                    <Input
                      id={titleId}
                      placeholder="Give this reflection a title…"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      className="font-serif text-base font-medium"
                    />
                  </div>

                  <div className="flex min-h-0 flex-1 flex-col">
                    <RichEditor
                      ref={editorRef}
                      key={editorKey}
                      value={body}
                      onChange={setBody}
                      label="Journal reflection"
                    />
                  </div>

                  <div className="grid gap-1">
                    <label
                      htmlFor={tagsId}
                      className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"
                    >
                      Tags
                    </label>
                    <Input
                      id={tagsId}
                      placeholder="Comma separated, e.g. grace, study"
                      value={tags}
                      onChange={(e) => setTags(e.target.value)}
                    />
                  </div>

                  <div>
                    <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                      Linked verses {collapsedChips.length > 0 ? `(${collapsedChips.length})` : ""}
                    </div>
                    {collapsedChips.length === 0 ? (
                      <p className="text-xs text-muted-foreground">
                        Verses you tap on the left page link here automatically.
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5" data-testid="desk-linked-chips">
                        {collapsedChips.map((chip) => (
                          <span
                            key={chip.key}
                            className="inline-flex items-center overflow-hidden rounded-full border border-primary/35 bg-primary/10 text-xs text-primary-700 dark:text-primary-300"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                if (chip.ho && chip.chapter) {
                                  goChapter(chip.ho, chip.chapter, chip.verseStart);
                                }
                              }}
                              title="Turn Bible page to this passage"
                              className="px-2.5 py-1 font-medium hover:bg-primary/15"
                            >
                              {chip.label}
                            </button>
                            <button
                              type="button"
                              aria-label={`Remove ${chip.label}`}
                              onClick={() => {
                                const drop = new Set(chip.osisList);
                                setLinkedOsis((prev) => prev.filter((x) => !drop.has(x)));
                              }}
                              className="flex h-full items-center border-l border-primary/25 px-1.5 py-1 hover:bg-primary/20"
                            >
                              <X size={11} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            </div>
          </div>

          {confirmElement}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/* ----------------------------- book + chapter popover ---------------------------- */

function DeskBookChapterPopover({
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
          className="h-8 gap-1.5 whitespace-nowrap font-serif text-xs sm:text-sm [@media(pointer:coarse)]:h-11"
        >
          <BookOpen size={13} />
          {refLabel(ho, chapter)}
          <ChevronDown size={13} className="opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-[min(460px,calc(100vw-2rem))] p-0"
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
              <button
                key={b.ho}
                type="button"
                data-book={b.ho}
                onClick={() => setSelBook(b.ho)}
                className={cn(
                  "w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
                  b.ho === selBook && "bg-accent font-medium",
                )}
              >
                {b.name}
              </button>
            ))}
            {nt.length > 0 && (
              <div className="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                New Testament
              </div>
            )}
            {nt.map((b) => (
              <button
                key={b.ho}
                type="button"
                data-book={b.ho}
                onClick={() => setSelBook(b.ho)}
                className={cn(
                  "w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent",
                  b.ho === selBook && "bg-accent font-medium",
                )}
              >
                {b.name}
              </button>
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
