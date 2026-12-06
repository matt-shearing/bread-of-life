import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  ArrowLeft,
  BookHeart,
  BookOpen,
  CheckSquare,
  Copy,
  Download,
  FileCode2,
  FileText,
  NotebookPen,
  Printer,
  Share2,
  SlidersHorizontal,
  Sparkles,
  Square,
} from "lucide-react";
import {
  db,
  type Highlight,
  type JournalEntry,
  type MemoryCard,
  type Prayer,
  type ReadingLogEntry,
} from "@/db";
import { isMemorised } from "@/db/repos";
import {
  loadChapterFor,
  loadIndex,
  translationById,
  verses as chapterVerses,
  type BookIndexEntry,
} from "@/data/bible";
import { useUI } from "@/store/ui";
import { useAutoTheme } from "@/lib/useAutoTheme";
import { saveFile } from "@/lib/fileIO";
import { Button, Input, Textarea } from "@/components/ui";
import { htmlToText } from "@/lib/htmlToText";
import { safeJournalHtml } from "@/lib/safeHtml";
import { entryTitle } from "@/components/journal/entryTitle";
import { showUndoToast } from "@/components/confirm";
import { parseOsis, refLabel } from "@/lib/osis";
import { collapseOsisRanges } from "@/lib/verseLink";
import { localDayKey } from "@/lib/day";
import {
  buildKeepsakeHtml,
  buildKeepsakeMarkdown,
  computeReadingPortrait,
  DEFAULT_EPIGRAPH_REF,
  DEFAULT_EPIGRAPH_TEXT,
  DEFAULT_KEEPSAKE_TITLE,
  keepsakeFileName,
  type KeepsakeBookData,
  type KeepsakeVerseItem,
} from "@/lib/keepsakeExport";
import { cn } from "@/lib/cn";
import { AnsweredByMonth } from "@/components/prayers/AnsweredByMonth";

type Mode = "review" | "keepsake";

const CAT_LABEL: Record<string, string> = {
  personal: "Personal",
  family: "Family",
  community: "Community",
  thanksgiving: "Thanksgiving",
  world: "World",
};
function catLabel(c: string): string {
  return CAT_LABEL[c] ?? c.charAt(0).toUpperCase() + c.slice(1);
}

function longDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
}
function shortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
function monthYear(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { month: "long", year: "numeric" });
}
function monthName(m: number): string {
  return new Date(2000, m, 1).toLocaleDateString(undefined, { month: "long" });
}
function osisLabel(osis: string): string {
  const p = parseOsis(osis);
  return p ? refLabel(p.ho, p.chapter, p.verse) : osis;
}

const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
// Android's WebView very likely ignores window.print(), so the phone leads with
// Share / Copy / Export instead (still offering Print in case the device supports it).
const isAndroid = typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";

/** Plain-text (Markdown) version of the record, for sharing or pasting into notes. */
export function faithfulnessMarkdown(
  prayers: Prayer[],
  journal: Map<string, JournalEntry>,
  rangeLabel: string,
): string {
  const out: string[] = ["# A Record of His Faithfulness", ""];
  if (rangeLabel) out.push(`_${rangeLabel}_`, "");
  for (const p of prayers) {
    out.push(`## ${p.title}`);
    const meta = [p.answeredAt ? `Answered ${longDate(p.answeredAt)}` : null, catLabel(p.category)];
    if (p.prayedCount > 0) meta.push(`prayed ${p.prayedCount} time${p.prayedCount === 1 ? "" : "s"}`);
    out.push(meta.filter(Boolean).join(" · "), "");
    if (p.body?.trim()) out.push(`**You prayed:** ${p.body.trim()}`, "");
    const updates = [...(p.updates ?? [])].sort((a, b) => a.at - b.at);
    if (updates.length > 0) {
      out.push("**Along the way:**");
      for (const u of updates) {
        out.push(`- **${shortDate(u.at)}:** ${u.text}`);
      }
      out.push("");
    }
    if (p.answerNote?.trim()) out.push(`**How God answered:** ${p.answerNote.trim()}`, "");
    if (p.linkedOsis.length) {
      out.push(`**Verses:** ${collapseOsisRanges(p.linkedOsis).map((c) => c.label).join("; ")}`, "");
    }
    const entries = (p.linkedJournalIds ?? []).map((id) => journal.get(id)).filter(Boolean) as JournalEntry[];
    if (entries.length) {
      out.push("**Journal:**");
      for (const j of entries) out.push(`- ${entryTitle(j)} (${longDate(j.createdAt)})`);
      out.push("");
    }
  }
  out.push("> Give thanks to the LORD, for He is good; His loving devotion endures forever. — Psalm 107:1", "");
  return out.join("\n");
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** Parse "YYYY-MM-DD" into local start-of-day / end-of-day ms. */
function parseDateBound(ymd: string, endOfDay: boolean): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  return endOfDay
    ? new Date(y, mo, d, 23, 59, 59, 999).getTime()
    : new Date(y, mo, d, 0, 0, 0, 0).getTime();
}

const HIGHLIGHT_BORDER: Record<string, string> = {
  amber: "border-l-amber-500",
  rose: "border-l-rose-500",
  sky: "border-l-sky-500",
  green: "border-l-emerald-500",
  violet: "border-l-violet-500",
};

/**
 * A printable "Record of His Faithfulness" + "Ebenezer" Seasonal / Year-End Keepsake Book.
 * Rendered on a STANDALONE route (outside AppShell) so it prints clean, so it runs
 * `useAutoTheme()` and mirrors `resolvedTheme` onto `html.dark` directly.
 */
export function FaithfulnessPage() {
  const navigate = useNavigate();
  useAutoTheme();
  const resolvedTheme = useUI((s) => s.resolvedTheme);
  const translation = useUI((s) => s.translation);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
  }, [resolvedTheme]);

  const goBack = () => {
    const idx =
      window.history.state && typeof window.history.state.idx === "number"
        ? window.history.state.idx
        : null;
    if (window.history.length <= 1 || idx === 0) navigate("/prayers");
    else navigate(-1);
  };

  const [mode, setMode] = useState<Mode>("review");

  // Review mode filters
  const [year, setYear] = useState<number | "all">("all");
  const [month, setMonth] = useState<number | "all">("all");

  // Keepsake Book controls
  const currentYear = new Date().getFullYear();
  const [bookPeriod, setBookPeriod] = useState<number | "custom">(currentYear);
  const [customFrom, setCustomFrom] = useState(`${currentYear}-01-01`);
  const [customTo, setCustomTo] = useState(() => localDayKey());
  const [bookTitle, setBookTitle] = useState(DEFAULT_KEEPSAKE_TITLE);
  const [epigraphText, setEpigraphText] = useState(DEFAULT_EPIGRAPH_TEXT);
  const [epigraphRef, setEpigraphRef] = useState(DEFAULT_EPIGRAPH_REF);
  const [showPersonalise, setShowPersonalise] = useState(false);
  const [showJournalPicker, setShowJournalPicker] = useState(false);
  const [journalTagFilter, setJournalTagFilter] = useState<string | null>(null);
  const [excludedJournalIds, setExcludedJournalIds] = useState<Set<string>>(() => new Set());
  const [bookIndex, setBookIndex] = useState<BookIndexEntry[]>([]);

  useEffect(() => {
    loadIndex().then(setBookIndex).catch(() => {});
  }, []);

  // Data queries
  const prayers = useLiveQuery(
    () => db.prayers.where("status").equals("answered").toArray(),
    [],
    undefined,
  );
  const allJournal = useLiveQuery(
    () => db.journal.orderBy("createdAt").toArray(),
    [],
    [] as JournalEntry[],
  );
  const allMemory = useLiveQuery(() => db.memory.toArray(), [], [] as MemoryCard[]);
  const allHighlights = useLiveQuery(
    () => db.highlights.orderBy("createdAt").toArray(),
    [],
    [] as Highlight[],
  );
  const allReadingLog = useLiveQuery(
    () => db.readingLog.toArray(),
    [],
    [] as ReadingLogEntry[],
  );

  const journalMap = useMemo(
    () => new Map((allJournal ?? []).map((j) => [j.id, j])),
    [allJournal],
  );

  const all = useMemo(
    () => [...(prayers ?? [])].sort((a, b) => (a.answeredAt ?? 0) - (b.answeredAt ?? 0)),
    [prayers],
  );

  // Years for Review mode
  const years = useMemo(
    () =>
      [...new Set(all.filter((p) => p.answeredAt).map((p) => new Date(p.answeredAt!).getFullYear()))].sort(
        (a, b) => b - a,
      ),
    [all],
  );
  const months = useMemo(
    () =>
      year === "all"
        ? []
        : [
            ...new Set(
              all
                .filter((p) => p.answeredAt && new Date(p.answeredAt).getFullYear() === year)
                .map((p) => new Date(p.answeredAt!).getMonth()),
            ),
          ].sort((a, b) => a - b),
    [all, year],
  );

  // Years available for Keepsake Book (across prayers, journal, memory, highlights, reading log)
  const keepsakeYears = useMemo(() => {
    const set = new Set<number>([currentYear]);
    for (const p of all) if (p.answeredAt) set.add(new Date(p.answeredAt).getFullYear());
    for (const j of allJournal ?? []) set.add(new Date(j.createdAt).getFullYear());
    for (const h of allHighlights ?? []) set.add(new Date(h.createdAt).getFullYear());
    for (const r of allReadingLog ?? []) {
      const y = Number(r.dayKey.slice(0, 4));
      if (Number.isFinite(y) && y > 1970) set.add(y);
    }
    return [...set].sort((a, b) => b - a);
  }, [all, allHighlights, allJournal, allReadingLog, currentYear]);

  // Keepsake Book period bounds
  const bookBounds = useMemo(() => {
    if (bookPeriod === "custom") {
      const start = parseDateBound(customFrom, false) ?? new Date(currentYear, 0, 1).getTime();
      const end = parseDateBound(customTo, true) ?? Date.now();
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      return {
        start: lo,
        end: hi,
        startDay: localDayKey(lo),
        endDay: localDayKey(hi),
        label: `${shortDate(lo)} – ${shortDate(hi)}`,
      };
    }
    const start = new Date(bookPeriod, 0, 1, 0, 0, 0, 0).getTime();
    const end = new Date(bookPeriod, 11, 31, 23, 59, 59, 999).getTime();
    return {
      start,
      end,
      startDay: `${bookPeriod}-01-01`,
      endDay: `${bookPeriod}-12-31`,
      label: String(bookPeriod),
    };
  }, [bookPeriod, customFrom, customTo, currentYear]);

  const inBookRange = (ts: number) => ts >= bookBounds.start && ts <= bookBounds.end;

  // Keepsake Part I — Answered prayers in range
  const bookPrayers = useMemo(
    () => all.filter((p) => inBookRange(p.answeredAt ?? p.createdAt)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [all, bookBounds.start, bookBounds.end],
  );

  // Keepsake Part II — Journal entries in range (filterable by tag + checkboxes)
  const bookJournalCandidates = useMemo(
    () => (allJournal ?? []).filter((j) => inBookRange(j.createdAt)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allJournal, bookBounds.start, bookBounds.end],
  );
  const bookJournalTags = useMemo(() => {
    const s = new Set<string>();
    for (const j of bookJournalCandidates) for (const t of j.tags) s.add(t);
    return [...s].sort();
  }, [bookJournalCandidates]);

  const bookJournalFiltered = useMemo(
    () =>
      journalTagFilter
        ? bookJournalCandidates.filter((j) => j.tags.includes(journalTagFilter))
        : bookJournalCandidates,
    [bookJournalCandidates, journalTagFilter],
  );

  const selectedBookJournal = useMemo(
    () => bookJournalFiltered.filter((j) => !excludedJournalIds.has(j.id)),
    [bookJournalFiltered, excludedJournalIds],
  );

  // Keepsake Part III — Mastered memory verses + period highlights (with resolved real verse text)
  const bookMemoryVerses = useMemo<KeepsakeVerseItem[]>(
    () =>
      (allMemory ?? [])
        .filter((c) => isMemorised(c) && (inBookRange(c.lastReviewedAt ?? c.createdAt) || inBookRange(c.createdAt)))
        .sort((a, b) => a.bbcccvvv - b.bbcccvvv)
        .map((c) => ({
          osis: c.osis,
          reference: c.reference,
          text: c.text,
          translation: c.translation,
          kind: "memory",
          date: c.lastReviewedAt ?? c.createdAt,
        })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allMemory, bookBounds.start, bookBounds.end],
  );

  const periodHighlights = useMemo(
    () =>
      (allHighlights ?? [])
        .filter((h) => inBookRange(h.createdAt))
        .sort((a, b) => a.bbcccvvv - b.bbcccvvv)
        .slice(0, 30),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allHighlights, bookBounds.start, bookBounds.end],
  );

  const [resolvedHighlights, setResolvedHighlights] = useState<KeepsakeVerseItem[]>([]);
  const highlightsKey = periodHighlights.map((h) => `${h.osis}:${h.color}`).join("|");

  useEffect(() => {
    if (mode !== "keepsake" || periodHighlights.length === 0) {
      setResolvedHighlights([]);
      return;
    }
    let alive = true;
    const chosenShort = translationById(translation)?.short ?? "BSB";
    const byChapter = new Map<string, { ho: string; chapter: number; items: { h: Highlight; verse: number }[] }>();
    for (const h of periodHighlights) {
      const p = parseOsis(h.osis);
      if (!p || p.verse == null) continue;
      const k = `${p.ho}.${p.chapter}`;
      const g = byChapter.get(k) ?? { ho: p.ho, chapter: p.chapter, items: [] };
      g.items.push({ h, verse: p.verse });
      byChapter.set(k, g);
    }

    Promise.all(
      [...byChapter.values()].map(async (g) => {
        const res = await loadChapterFor(translation, g.ho, g.chapter);
        const ch =
          res.chapter ??
          (translation !== "BSB" ? (await loadChapterFor("BSB", g.ho, g.chapter)).chapter : null);
        const short = res.chapter ? chosenShort : "BSB";
        const verseMap = new Map((ch ? chapterVerses(ch) : []).map((v) => [v.n, v.text]));
        return g.items
          .map(({ h, verse }): KeepsakeVerseItem | null => {
            const text = verseMap.get(verse);
            if (!text) return null;
            return {
              osis: h.osis,
              reference: refLabel(g.ho, g.chapter, verse),
              text,
              translation: short,
              kind: "highlight",
              color: h.color,
              date: h.createdAt,
            };
          })
          .filter((x): x is KeepsakeVerseItem => x !== null);
      }),
    ).then((batches) => {
      if (!alive) return;
      const order = new Map(periodHighlights.map((h, i) => [h.osis, i]));
      const flat = batches.flat().sort((a, b) => (order.get(a.osis) ?? 0) - (order.get(b.osis) ?? 0));
      setResolvedHighlights(flat);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, highlightsKey, translation]);

  // Keepsake Part IV — Quiet Reading Portrait
  const readingPortrait = useMemo(() => {
    const periodLogs = (allReadingLog ?? []).filter(
      (r) => r.dayKey >= bookBounds.startDay && r.dayKey <= bookBounds.endDay,
    );
    return computeReadingPortrait(periodLogs, bookIndex);
  }, [allReadingLog, bookBounds.startDay, bookBounds.endDay, bookIndex]);

  const keepsakeData = useMemo<KeepsakeBookData>(
    () => ({
      title: bookTitle,
      epigraphText,
      epigraphRef,
      rangeLabel: bookBounds.label,
      generatedAt: Date.now(),
      prayers: bookPrayers,
      journal: selectedBookJournal.map((j) => ({
        id: j.id,
        title: entryTitle(j),
        bodyHtml: j.body,
        bodyText: htmlToText(j.body),
        tags: j.tags,
        linkedOsis: j.linkedOsis,
        createdAt: j.createdAt,
      })),
      memoryVerses: bookMemoryVerses,
      highlights: resolvedHighlights,
      reading: readingPortrait,
    }),
    [
      bookTitle,
      epigraphText,
      epigraphRef,
      bookBounds.label,
      bookPrayers,
      selectedBookJournal,
      bookMemoryVerses,
      resolvedHighlights,
      readingPortrait,
    ],
  );

  const keepsakeHasContent =
    bookPrayers.length > 0 ||
    selectedBookJournal.length > 0 ||
    bookMemoryVerses.length > 0 ||
    resolvedHighlights.length > 0 ||
    readingPortrait.chaptersRead > 0;

  if (prayers === undefined) {
    return <div className="p-10 text-center text-muted-foreground">Gathering His faithfulness…</div>;
  }

  // Review mode filtered prayers
  const answered = all.filter((p) => {
    if (year === "all") return true;
    if (!p.answeredAt) return false;
    const d = new Date(p.answeredAt);
    return d.getFullYear() === year && (month === "all" || d.getMonth() === month);
  });
  const rangeLabel =
    year === "all" ? "" : month === "all" ? String(year) : `${monthName(month)} ${year}`;

  const reviewMarkdown = () => faithfulnessMarkdown(answered, journalMap, rangeLabel);
  const currentMarkdown = () =>
    mode === "keepsake" ? buildKeepsakeMarkdown(keepsakeData) : reviewMarkdown();

  const onShare = async () => {
    try {
      await navigator.share({
        title: mode === "keepsake" ? bookTitle.trim() || DEFAULT_KEEPSAKE_TITLE : "A Record of His Faithfulness",
        text: currentMarkdown(),
      });
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") void onCopy();
    }
  };
  const onCopy = async () => {
    const ok = await copyText(currentMarkdown());
    showUndoToast({
      message: ok
        ? "Copied — paste it into a note, a message or an email."
        : "Couldn't copy on this device.",
    });
  };

  const onExportKeepsakeHtml = async () => {
    try {
      const html = buildKeepsakeHtml(keepsakeData);
      const fileName = keepsakeFileName(bookTitle, bookBounds.label, "html");
      const saved = await saveFile({
        fileName,
        bytes: new TextEncoder().encode(html),
        mime: "text/html;charset=utf-8",
        filter: { name: "HTML Keepsake Book", extensions: ["html"] },
      });
      if (saved) showUndoToast({ message: `Saved ${fileName}` });
    } catch {
      showUndoToast({ message: "Couldn't save the HTML file on this device." });
    }
  };

  const onExportKeepsakeMd = async () => {
    try {
      const md = buildKeepsakeMarkdown(keepsakeData);
      const fileName = keepsakeFileName(bookTitle, bookBounds.label, "md");
      const saved = await saveFile({
        fileName,
        bytes: new TextEncoder().encode(md),
        mime: "text/markdown;charset=utf-8",
        filter: { name: "Markdown", extensions: ["md"] },
      });
      if (saved) showUndoToast({ message: `Saved ${fileName}` });
    } catch {
      showUndoToast({ message: "Couldn't save the Markdown file on this device." });
    }
  };

  const toggleJournalSelected = (id: string) => {
    setExcludedJournalIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const exportDisabled = mode === "keepsake" ? !keepsakeHasContent : answered.length === 0;

  return (
    <div className="min-h-[100dvh] bg-background text-foreground">
      {/* Action bar — hidden when printing. */}
      <div className="sticky top-0 z-10 border-b border-border bg-background/95 px-4 py-3 backdrop-blur print:hidden">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2">
          <Button variant="ghost" size="icon" className="shrink-0" onClick={goBack} aria-label="Back">
            <ArrowLeft size={18} />
          </Button>

          {/* Mode toggle: Review vs Keepsake Book */}
          <div
            className="inline-flex rounded-lg border border-border bg-muted/50 p-0.5"
            role="tablist"
            aria-label="Faithfulness view"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === "review"}
              onClick={() => setMode("review")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-[38px]",
                mode === "review"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Sparkles size={13} /> Review
            </button>
            <button
              type="button"
              role="tab"
              data-testid="keepsake-mode-tab"
              aria-selected={mode === "keepsake"}
              onClick={() => setMode("keepsake")}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-[38px]",
                mode === "keepsake"
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <BookHeart size={13} /> Keepsake Book
            </button>
          </div>

          <div className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
            {mode === "keepsake" && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="export-keepsake-html"
                  onClick={() => void onExportKeepsakeHtml()}
                  disabled={exportDisabled}
                >
                  <FileCode2 size={15} />
                  <span className="hidden sm:inline">HTML Book</span>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  data-testid="export-keepsake-md"
                  onClick={() => void onExportKeepsakeMd()}
                  disabled={exportDisabled}
                >
                  <FileText size={15} />
                  <span className="hidden sm:inline">Markdown</span>
                </Button>
              </>
            )}
            {isAndroid && canShare && (
              <Button size="sm" onClick={() => void onShare()} disabled={exportDisabled}>
                <Share2 size={15} /> Share
              </Button>
            )}
            {mode === "review" && (
              <Button
                size="sm"
                variant={isAndroid && !canShare ? "primary" : "outline"}
                onClick={() => void onCopy()}
                disabled={exportDisabled}
                aria-label="Copy the record as text"
              >
                <Copy size={15} />
                <span className={cn(!isAndroid && "hidden sm:inline")}>Copy text</span>
              </Button>
            )}
            <Button
              size="sm"
              variant={isAndroid ? "ghost" : "primary"}
              onClick={() => window.print()}
              disabled={exportDisabled}
              aria-label={isAndroid ? "Print" : undefined}
            >
              <Printer size={15} />
              {isAndroid ? null : isTauri ? "Save as PDF" : "Print / PDF"}
            </Button>
          </div>
        </div>

        {/* Review filters */}
        {mode === "review" && years.length > 0 && (
          <div className="mx-auto mt-2.5 flex max-w-2xl flex-wrap items-center gap-2 text-sm">
            <label className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Year</span>
              <select
                value={year}
                onChange={(e) => {
                  setYear(e.target.value === "all" ? "all" : Number(e.target.value));
                  setMonth("all");
                }}
                className="h-9 rounded-md border border-input bg-background px-2 [@media(pointer:coarse)]:h-11"
              >
                <option value="all">All years</option>
                {years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Month</span>
              <select
                value={month}
                disabled={year === "all"}
                onChange={(e) => setMonth(e.target.value === "all" ? "all" : Number(e.target.value))}
                className="h-9 rounded-md border border-input bg-background px-2 disabled:opacity-50 [@media(pointer:coarse)]:h-11"
              >
                <option value="all">All months</option>
                {months.map((m) => (
                  <option key={m} value={m}>
                    {monthName(m)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}

        {/* Keepsake Book controls */}
        {mode === "keepsake" && (
          <div className="mx-auto mt-2.5 max-w-3xl space-y-2.5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5">
                <span className="text-xs font-medium text-muted-foreground">Season</span>
                <select
                  aria-label="Keepsake season or year"
                  value={bookPeriod}
                  onChange={(e) =>
                    setBookPeriod(e.target.value === "custom" ? "custom" : Number(e.target.value))
                  }
                  className="h-9 rounded-md border border-input bg-background px-2 text-sm [@media(pointer:coarse)]:h-11"
                >
                  {keepsakeYears.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                  <option value="custom">Custom range…</option>
                </select>
              </label>

              {bookPeriod === "custom" && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <input
                    type="date"
                    aria-label="From date"
                    value={customFrom}
                    onChange={(e) => setCustomFrom(e.target.value)}
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm [@media(pointer:coarse)]:h-11"
                  />
                  <span className="text-muted-foreground">to</span>
                  <input
                    type="date"
                    aria-label="To date"
                    value={customTo}
                    onChange={(e) => setCustomTo(e.target.value)}
                    className="h-9 rounded-md border border-input bg-background px-2 text-sm [@media(pointer:coarse)]:h-11"
                  />
                </div>
              )}

              <button
                type="button"
                onClick={() => setShowPersonalise((v) => !v)}
                aria-expanded={showPersonalise}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors [@media(pointer:coarse)]:h-11",
                  showPersonalise
                    ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                    : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <SlidersHorizontal size={13} /> Title &amp; epigraph
              </button>

              {bookJournalCandidates.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowJournalPicker((v) => !v)}
                  aria-expanded={showJournalPicker}
                  className={cn(
                    "inline-flex h-9 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors [@media(pointer:coarse)]:h-11",
                    showJournalPicker
                      ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  <NotebookPen size={13} /> Reflections ({selectedBookJournal.length}/{bookJournalCandidates.length})
                </button>
              )}
            </div>

            {showPersonalise && (
              <div className="grid gap-2.5 rounded-lg border border-border bg-card p-3 sm:grid-cols-2">
                <div className="grid gap-1 sm:col-span-2">
                  <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Book title
                  </label>
                  <Input
                    value={bookTitle}
                    onChange={(e) => setBookTitle(e.target.value)}
                    placeholder={DEFAULT_KEEPSAKE_TITLE}
                  />
                </div>
                <div className="grid gap-1 sm:col-span-2">
                  <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Opening scripture / epigraph
                  </label>
                  <Textarea
                    rows={2}
                    value={epigraphText}
                    onChange={(e) => setEpigraphText(e.target.value)}
                    placeholder={DEFAULT_EPIGRAPH_TEXT}
                  />
                </div>
                <div className="grid gap-1">
                  <label className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Epigraph reference
                  </label>
                  <Input
                    value={epigraphRef}
                    onChange={(e) => setEpigraphRef(e.target.value)}
                    placeholder={DEFAULT_EPIGRAPH_REF}
                  />
                </div>
              </div>
            )}

            {showJournalPicker && bookJournalCandidates.length > 0 && (
              <div className="space-y-2 rounded-lg border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Choose journal reflections
                  </span>
                  {bookJournalTags.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setJournalTagFilter(null)}
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px]",
                          journalTagFilter === null
                            ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                            : "border-border text-muted-foreground hover:bg-accent",
                        )}
                      >
                        All tags
                      </button>
                      {bookJournalTags.map((t) => (
                        <button
                          key={t}
                          type="button"
                          onClick={() => setJournalTagFilter(journalTagFilter === t ? null : t)}
                          className={cn(
                            "rounded-full border px-2 py-0.5 text-[11px]",
                            journalTagFilter === t
                              ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                              : "border-border text-muted-foreground hover:bg-accent",
                          )}
                        >
                          #{t}
                        </button>
                      ))}
                    </div>
                  )}
                  <div className="ml-auto flex items-center gap-2 text-xs">
                    <button
                      type="button"
                      className="text-primary-700 hover:underline dark:text-primary-300"
                      onClick={() => setExcludedJournalIds(new Set())}
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      className="text-muted-foreground hover:underline"
                      onClick={() =>
                        setExcludedJournalIds(new Set(bookJournalCandidates.map((j) => j.id)))
                      }
                    >
                      Clear
                    </button>
                  </div>
                </div>
                <div className="max-h-48 space-y-1 overflow-y-auto pr-1">
                  {bookJournalFiltered.map((j) => {
                    const checked = !excludedJournalIds.has(j.id);
                    return (
                      <button
                        key={j.id}
                        type="button"
                        onClick={() => toggleJournalSelected(j.id)}
                        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
                      >
                        {checked ? (
                          <CheckSquare size={15} className="shrink-0 text-primary-700 dark:text-primary-400" />
                        ) : (
                          <Square size={15} className="shrink-0 text-muted-foreground" />
                        )}
                        <span className="min-w-0 flex-1 truncate font-medium">{entryTitle(j)}</span>
                        <span className="shrink-0 text-muted-foreground">{shortDate(j.createdAt)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Body: Faithfulness Review OR Keepsake Book */}
      {mode === "review" ? (
        all.length === 0 ? (
          <div className="mx-auto max-w-md p-10 text-center">
            <p className="text-muted-foreground">
              When you mark a prayer answered — with a note on <em>how</em> God answered — it becomes part of
              your record here, ready to look back on and give thanks.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <Button variant="outline" onClick={() => navigate("/prayers")}>
                Back to prayers
              </Button>
              <Button variant="secondary" onClick={() => setMode("keepsake")}>
                <BookHeart size={15} /> Open Keepsake Book
              </Button>
            </div>
          </div>
        ) : (
          <article className="mx-auto max-w-2xl px-6 py-10 print:py-0">
            <header className="mb-10 text-center">
              <div className="mb-3 flex items-center justify-center gap-1.5 text-primary-700 dark:text-primary-400">
                <Sparkles size={16} />
                <span className="text-xs font-semibold uppercase tracking-wider">Bread of Life</span>
              </div>
              <h1 className="font-serif text-4xl font-bold leading-tight">A Record of His Faithfulness</h1>
              <p className="mx-auto mt-5 max-w-lg font-serif text-lg italic leading-relaxed text-muted-foreground">
                “{DEFAULT_EPIGRAPH_TEXT}”
              </p>
              <p className="mt-2 text-sm text-muted-foreground">{DEFAULT_EPIGRAPH_REF}</p>
              <div className="mx-auto mt-6 h-px w-24 bg-border" />
              <p className="mt-6 text-sm text-muted-foreground" data-testid="faith-count">
                {answered.length} answered prayer{answered.length === 1 ? "" : "s"}
                {rangeLabel ? (
                  <> · {rangeLabel}</>
                ) : (
                  answered[0]?.answeredAt && (
                    <>
                      {" "}
                      · {monthYear(answered[0].answeredAt)} –{" "}
                      {monthYear(answered[answered.length - 1].answeredAt ?? Date.now())}
                    </>
                  )
                )}
              </p>
              <AnsweredByMonth prayers={all} year={year === "all" ? new Date().getFullYear() : year} />
            </header>

            {answered.length === 0 ? (
              <p className="text-center text-muted-foreground">No prayers were marked answered in {rangeLabel}.</p>
            ) : (
              <div className="space-y-8">
                {answered.map((p) => (
                  <FaithEntry key={p.id} p={p} journal={journalMap} />
                ))}
              </div>
            )}

            <footer className="mt-12 border-t border-border pt-6 text-center">
              <p className="font-serif italic text-muted-foreground">
                “Give thanks to the LORD, for He is good; His loving devotion endures forever.”
              </p>
              <p className="mt-1 text-xs text-muted-foreground">Psalm 107:1</p>
            </footer>
          </article>
        )
      ) : (
        <KeepsakeBookPreview
          data={keepsakeData}
          hasContent={keepsakeHasContent}
          onExportHtml={() => void onExportKeepsakeHtml()}
          onExportMd={() => void onExportKeepsakeMd()}
        />
      )}
    </div>
  );
}

/* ------------------------------ faithfulness entry ----------------------------- */

function FaithEntry({ p, journal }: { p: Prayer; journal: Map<string, JournalEntry> }) {
  const entries = (p.linkedJournalIds ?? []).map((id) => journal.get(id)).filter(Boolean) as JournalEntry[];
  const updates = useMemo(
    () => [...(p.updates ?? [])].sort((a, b) => a.at - b.at),
    [p.updates],
  );
  const collapsedVerses = useMemo(() => collapseOsisRanges(p.linkedOsis), [p.linkedOsis]);

  return (
    <section
      className={cn("break-inside-avoid rounded-xl border border-border p-5", "print:border-black/10")}
      data-testid="faith-entry"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        {p.answeredAt && (
          <span className="text-xs font-semibold uppercase tracking-wide text-success">{longDate(p.answeredAt)}</span>
        )}
        <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
          {catLabel(p.category)}
        </span>
        {p.prayedCount > 0 && (
          <span className="ml-auto text-[11px] text-muted-foreground">
            prayed {p.prayedCount} time{p.prayedCount === 1 ? "" : "s"}
          </span>
        )}
      </div>
      <h2 className="mt-2 font-serif text-xl font-bold">{p.title}</h2>
      {p.body?.trim() && (
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          <span className="font-semibold text-foreground">
            You prayed{updates.length > 0 ? ` (${shortDate(p.createdAt)})` : ""}:{" "}
          </span>
          {p.body}
        </p>
      )}

      {/* Full testimony arc: dated milestones along the way */}
      {updates.length > 0 && (
        <div className="mt-3 space-y-1.5 border-l-2 border-primary/30 pl-3.5" data-testid="faith-milestones">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            Along the way
          </div>
          <ol className="space-y-1.5">
            {updates.map((u) => (
              <li key={u.id} className="text-sm leading-relaxed text-foreground/90">
                <span className="mr-1.5 text-xs font-semibold text-primary-700 dark:text-primary-400">
                  {shortDate(u.at)}
                </span>
                {u.text}
                {u.osis && (
                  <span className="ml-1 text-xs text-muted-foreground">({osisLabel(u.osis)})</span>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}

      {p.answerNote?.trim() && (
        <div className="mt-3 rounded-lg bg-success/5 p-3 print:bg-transparent print:p-0">
          <p className="text-sm leading-relaxed">
            <span className="font-semibold text-success">How God answered: </span>
            {p.answerNote}
          </p>
        </div>
      )}
      {collapsedVerses.length > 0 && (
        <p className="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
          <BookOpen size={13} className="shrink-0 text-primary-700 dark:text-primary-400" />
          {collapsedVerses.map((c) => c.label).join(" · ")}
        </p>
      )}
      {entries.length > 0 && (
        <div className="mt-3 space-y-2 border-l-2 border-primary/30 pl-3">
          {entries.map((j) => {
            const snippet = htmlToText(j.body);
            return (
              <div key={j.id} className="text-sm">
                <div className="flex items-center gap-1.5 font-medium">
                  <NotebookPen size={13} className="shrink-0 text-primary-700 dark:text-primary-400" />
                  {entryTitle(j)}
                  <span className="text-xs font-normal text-muted-foreground">· {longDate(j.createdAt)}</span>
                </div>
                {snippet && (
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    {snippet.length > 220 ? `${snippet.slice(0, 217).trimEnd()}…` : snippet}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ----------------------------- Ebenezer keepsake book -------------------------- */

function KeepsakeBookPreview({
  data,
  hasContent,
  onExportHtml,
  onExportMd,
}: {
  data: KeepsakeBookData;
  hasContent: boolean;
  onExportHtml: () => void;
  onExportMd: () => void;
}) {
  const title = data.title.trim() || DEFAULT_KEEPSAKE_TITLE;
  const epigraphText = data.epigraphText.trim() || DEFAULT_EPIGRAPH_TEXT;
  const epigraphRef = data.epigraphRef.trim() || DEFAULT_EPIGRAPH_REF;

  return (
    <article className="mx-auto max-w-2xl px-6 py-10 print:py-0" data-testid="keepsake-book">
      {/* Cover */}
      <header className="mb-12 border-b border-border pb-10 text-center">
        <div className="mb-3 flex items-center justify-center gap-1.5 text-primary-700 dark:text-primary-400">
          <BookHeart size={16} />
          <span className="text-xs font-semibold uppercase tracking-widest">Bread of Life · Ebenezer Keepsake</span>
        </div>
        <h1 className="font-serif text-3xl font-bold leading-tight sm:text-4xl">{title}</h1>
        <p className="mt-2 text-sm tracking-wide text-muted-foreground">{data.rangeLabel}</p>
        <p className="mx-auto mt-6 max-w-lg font-serif text-base italic leading-relaxed text-muted-foreground sm:text-lg">
          “{epigraphText}”
        </p>
        <p className="mt-1.5 text-xs text-muted-foreground">{epigraphRef}</p>

        {hasContent && (
          <div className="mt-6 flex flex-wrap justify-center gap-2 text-xs text-primary-700 dark:text-primary-300">
            {data.prayers.length > 0 && (
              <span className="rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5">
                {data.prayers.length} answered prayer{data.prayers.length === 1 ? "" : "s"}
              </span>
            )}
            {data.journal.length > 0 && (
              <span className="rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5">
                {data.journal.length} reflection{data.journal.length === 1 ? "" : "s"}
              </span>
            )}
            {data.memoryVerses.length + data.highlights.length > 0 && (
              <span className="rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5">
                {data.memoryVerses.length + data.highlights.length} treasured verse
                {data.memoryVerses.length + data.highlights.length === 1 ? "" : "s"}
              </span>
            )}
            {data.reading.chaptersRead > 0 && (
              <span className="rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5">
                {data.reading.chaptersRead} chapter{data.reading.chaptersRead === 1 ? "" : "s"} read
              </span>
            )}
          </div>
        )}
      </header>

      {!hasContent ? (
        <div className="rounded-xl border border-border bg-card p-8 text-center">
          <p className="text-sm text-muted-foreground">
            Nothing was recorded in <strong>{data.rangeLabel}</strong> yet. Try another year or custom date range.
          </p>
        </div>
      ) : (
        <div className="space-y-12">
          {/* Part I: Answered Prayers */}
          {data.prayers.length > 0 && (
            <section>
              <div className="text-xs font-semibold uppercase tracking-widest text-primary-700 dark:text-primary-400">
                Part I
              </div>
              <h2 className="mt-1 border-b border-border pb-2 font-serif text-2xl font-bold">
                Answered Prayers
              </h2>
              <div className="mt-6 space-y-6">
                {data.prayers.map((p) => {
                  const updates = [...(p.updates ?? [])].sort((a, b) => a.at - b.at);
                  const verses = collapseOsisRanges(p.linkedOsis);
                  return (
                    <div
                      key={p.id}
                      className="break-inside-avoid rounded-xl border border-border bg-card p-5 print:border-black/10"
                    >
                      <div className="flex flex-wrap items-baseline gap-2 text-xs text-muted-foreground">
                        {p.answeredAt && (
                          <span className="font-semibold uppercase tracking-wide text-success">
                            {longDate(p.answeredAt)}
                          </span>
                        )}
                        <span>· {catLabel(p.category)}</span>
                        {p.prayedCount > 0 && (
                          <span className="ml-auto">
                            prayed {p.prayedCount} time{p.prayedCount === 1 ? "" : "s"}
                          </span>
                        )}
                      </div>
                      <h3 className="mt-1.5 font-serif text-xl font-bold">{p.title}</h3>
                      {p.body?.trim() && (
                        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                          <span className="font-semibold text-foreground">
                            Requested ({shortDate(p.createdAt)}):{" "}
                          </span>
                          {p.body}
                        </p>
                      )}
                      {updates.length > 0 && (
                        <div className="mt-3 space-y-1 border-l-2 border-primary/30 pl-3.5">
                          <div className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                            Along the way
                          </div>
                          <ol className="space-y-1 text-sm">
                            {updates.map((u) => (
                              <li key={u.id}>
                                <span className="mr-1.5 text-xs font-semibold text-primary-700 dark:text-primary-400">
                                  {shortDate(u.at)}
                                </span>
                                {u.text}
                              </li>
                            ))}
                          </ol>
                        </div>
                      )}
                      {p.answerNote?.trim() && (
                        <div className="mt-3 rounded-lg bg-success/5 p-3 text-sm leading-relaxed print:bg-transparent print:p-0">
                          <span className="font-semibold text-success">How God answered: </span>
                          {p.answerNote}
                        </div>
                      )}
                      {verses.length > 0 && (
                        <p className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                          <BookOpen size={12} className="shrink-0 text-primary-700 dark:text-primary-400" />
                          {verses.map((v) => v.label).join(" · ")}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Part II: Selected Journal Reflections */}
          {data.journal.length > 0 && (
            <section>
              <div className="text-xs font-semibold uppercase tracking-widest text-primary-700 dark:text-primary-400">
                Part II
              </div>
              <h2 className="mt-1 border-b border-border pb-2 font-serif text-2xl font-bold">
                Journal Reflections
              </h2>
              <div className="mt-6 space-y-6">
                {data.journal.map((j) => {
                  const verses = collapseOsisRanges(j.linkedOsis);
                  return (
                    <div
                      key={j.id}
                      className="break-inside-avoid rounded-xl border border-border bg-card p-5 print:border-black/10"
                    >
                      <div className="text-xs text-muted-foreground">{longDate(j.createdAt)}</div>
                      <h3 className="mt-1 font-serif text-xl font-bold">{j.title}</h3>
                      {j.bodyHtml && (
                        <div
                          className="prose-journal mt-2.5 text-sm leading-relaxed"
                          dangerouslySetInnerHTML={{ __html: safeJournalHtml(j.bodyHtml) }}
                        />
                      )}
                      {(verses.length > 0 || j.tags.length > 0) && (
                        <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
                          {verses.map((v) => (
                            <span
                              key={v.key}
                              className="rounded-full border border-primary/30 bg-primary/5 px-2 py-0.5 text-primary-700 dark:text-primary-300"
                            >
                              {v.label}
                            </span>
                          ))}
                          {j.tags.map((t) => (
                            <span
                              key={t}
                              className="rounded-full border border-border px-2 py-0.5 text-muted-foreground"
                            >
                              #{t}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Part III: Scripture Hidden in Your Heart */}
          {(data.memoryVerses.length > 0 || data.highlights.length > 0) && (
            <section>
              <div className="text-xs font-semibold uppercase tracking-widest text-primary-700 dark:text-primary-400">
                Part III
              </div>
              <h2 className="mt-1 border-b border-border pb-2 font-serif text-2xl font-bold">
                Scripture Hidden in Your Heart
              </h2>

              {data.memoryVerses.length > 0 && (
                <div className="mt-5 space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Mastered Memory Verses
                  </h3>
                  {data.memoryVerses.map((v) => (
                    <blockquote
                      key={`mem-${v.osis}`}
                      className="break-inside-avoid rounded-r-xl border border-border border-l-4 border-l-primary bg-card px-4 py-3.5"
                    >
                      <p className="font-serif text-[15px] leading-relaxed">“{v.text}”</p>
                      <footer className="mt-1.5 text-xs text-muted-foreground">
                        — <span className="font-medium text-foreground">{v.reference}</span> ({v.translation})
                      </footer>
                    </blockquote>
                  ))}
                </div>
              )}

              {data.highlights.length > 0 && (
                <div className="mt-6 space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Highlighted Verses
                  </h3>
                  {data.highlights.map((v) => (
                    <blockquote
                      key={`hl-${v.osis}`}
                      className={cn(
                        "break-inside-avoid rounded-r-xl border border-border border-l-4 bg-card px-4 py-3.5",
                        HIGHLIGHT_BORDER[v.color ?? "amber"] ?? "border-l-amber-500",
                      )}
                    >
                      <p className="font-serif text-[15px] leading-relaxed">“{v.text}”</p>
                      <footer className="mt-1.5 text-xs text-muted-foreground">
                        — <span className="font-medium text-foreground">{v.reference}</span> ({v.translation})
                      </footer>
                    </blockquote>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* Part IV: Quiet Reading Portrait */}
          {data.reading.chaptersRead > 0 && (
            <section className="break-inside-avoid">
              <div className="text-xs font-semibold uppercase tracking-widest text-primary-700 dark:text-primary-400">
                Part IV
              </div>
              <h2 className="mt-1 border-b border-border pb-2 font-serif text-2xl font-bold">
                Quiet Reading Portrait
              </h2>
              <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <PortraitStat value={data.reading.chaptersRead} label="Chapters read" />
                <PortraitStat value={data.reading.activeDays} label="Days in the Word" />
                <PortraitStat value={data.reading.booksVisited} label="Books opened" />
                <PortraitStat value={data.reading.booksCompleted.length} label="Books completed" />
              </div>
              {data.reading.booksCompleted.length > 0 && (
                <div className="mt-4">
                  <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    Books completed
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {data.reading.booksCompleted.map((b) => (
                      <span
                        key={b}
                        className="rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs font-medium text-primary-700 dark:text-primary-300"
                      >
                        {b}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {data.reading.topBooks.length > 0 && (
                <p className="mt-4 text-xs text-muted-foreground">
                  <span className="font-semibold text-foreground">Most-visited books: </span>
                  {data.reading.topBooks.map((b) => `${b.name} (${b.chapters})`).join(" · ")}
                </p>
              )}
            </section>
          )}

          {/* Portable export callout (hidden when printing) */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/30 bg-primary/5 p-4 print:hidden">
            <div className="min-w-0 flex-1 text-xs text-muted-foreground">
              <div className="font-semibold text-foreground">Keep a portable copy forever</div>
              Export as a self-contained HTML book (opens in any browser, offline) or plain Markdown.
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={onExportHtml}>
                <Download size={14} /> Export HTML
              </Button>
              <Button size="sm" variant="ghost" onClick={onExportMd}>
                <FileText size={14} /> Export Markdown
              </Button>
            </div>
          </div>
        </div>
      )}

      <footer className="mt-14 border-t border-border pt-6 text-center">
        <p className="font-serif italic text-muted-foreground">
          “Give thanks to the LORD, for He is good; His loving devotion endures forever.”
        </p>
        <p className="mt-1 text-xs text-muted-foreground">Psalm 107:1</p>
      </footer>
    </article>
  );
}

function PortraitStat({ value, label }: { value: number; label: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 text-center">
      <div className="font-serif text-2xl font-bold text-primary-700 dark:text-primary-400">{value}</div>
      <div className="mt-0.5 text-xs text-muted-foreground">{label}</div>
    </div>
  );
}
