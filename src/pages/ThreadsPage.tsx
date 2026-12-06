import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  ArrowUpRight,
  BookOpen,
  Brain,
  CheckCircle2,
  HandHeart,
  NotebookPen,
  Palette,
  Search,
  Sparkles,
  StickyNote,
  Tag,
  X,
} from "lucide-react";
import { db, type HighlightColor, type JournalEntry, type MemoryCard, type Prayer } from "@/db";
import { addJournalEntry, isMemorised } from "@/db/repos";
import { getChapterFor, translationById, verses as extractVerses } from "@/data/bible";
import { BOOKS, bookByHo, parseOsis, refLabel } from "@/lib/osis";
import { htmlToText } from "@/lib/htmlToText";
import {
  collapseOsisRanges,
  extractOsisFromPassages,
  formatPassagesHtml,
  groupPickedVerses,
  type PickedVerse,
} from "@/lib/verseLink";
import {
  HIGHLIGHT_COLORS,
  HIGHLIGHT_COLOR_BY_KEY,
  highlightColorLabel,
  useHighlightKey,
} from "@/lib/highlightKey";
import { HighlightKeySettings } from "@/components/settings/HighlightKeySettings";
import { useOpenRef } from "@/lib/useOpenRef";
import { useUI } from "@/store/ui";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogTitle,
  Input,
  PageBody,
  PageHeader,
} from "@/components/ui";
import { cn } from "@/lib/cn";

interface ScriptureThreadItem {
  osis: string;
  bbcccvvv: number;
  ho: string;
  chapter: number;
  verse: number;
  color?: HighlightColor;
  note?: string;
}

const INITIAL_LIMIT = 12;

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatShortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/**
 * Living Topical "Threads" / Commonplace Book.
 *
 * Unites highlighted verses (with real Merriweather scripture text & margin notes),
 * journal reflections, active & answered prayers, and Memory Lane verses under
 * colour, tag, book, and keyword filters — and lets you gather a thread straight
 * into a new journal reflection.
 */
export function ThreadsPage() {
  const navigate = useNavigate();
  const openRef = useOpenRef();
  const {
    translation,
    journalVerseStyle,
    journalVerseShowTranslation,
    journalVerseShowNumbers,
  } = useUI();
  const translationShort = translationById(translation)?.short ?? translation;
  const highlightKey = useHighlightKey();

  const highlights = useLiveQuery(() => db.highlights.orderBy("bbcccvvv").toArray(), [], []);
  const notes = useLiveQuery(() => db.notes.orderBy("bbcccvvv").toArray(), [], []);
  const journal = useLiveQuery(() => db.journal.orderBy("updatedAt").reverse().toArray(), [], []);
  const prayers = useLiveQuery(() => db.prayers.orderBy("createdAt").reverse().toArray(), [], []);
  const memory = useLiveQuery(() => db.memory.orderBy("bbcccvvv").toArray(), [], []);

  const [selectedColor, setSelectedColor] = useState<HighlightColor | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedBook, setSelectedBook] = useState<string>("");
  const [query, setQuery] = useState("");
  const [keyDialogOpen, setKeyDialogOpen] = useState(false);
  const [gathering, setGathering] = useState(false);
  const [showAllVerses, setShowAllVerses] = useState(false);
  const [showAllJournal, setShowAllJournal] = useState(false);
  const [showAllPrayers, setShowAllPrayers] = useState(false);

  // Merge highlights and margin notes into a single canonical verse list.
  const allScripture = useMemo<ScriptureThreadItem[]>(() => {
    const byOsis = new Map<string, ScriptureThreadItem>();
    for (const h of highlights ?? []) {
      const p = parseOsis(h.osis);
      if (!p || p.verse == null) continue;
      byOsis.set(h.osis, {
        osis: h.osis,
        bbcccvvv: h.bbcccvvv,
        ho: p.ho,
        chapter: p.chapter,
        verse: p.verse,
        color: h.color,
      });
    }
    for (const n of notes ?? []) {
      const existing = byOsis.get(n.osis);
      if (existing) {
        existing.note = n.body;
        continue;
      }
      const p = parseOsis(n.osis);
      if (!p || p.verse == null) continue;
      byOsis.set(n.osis, {
        osis: n.osis,
        bbcccvvv: n.bbcccvvv,
        ho: p.ho,
        chapter: p.chapter,
        verse: p.verse,
        note: n.body,
      });
    }
    return [...byOsis.values()].sort((a, b) => a.bbcccvvv - b.bbcccvvv);
  }, [highlights, notes]);

  // Load real offline scripture text for every highlighted/noted verse.
  const [verseTexts, setVerseTexts] = useState<Record<string, string>>({});
  const chapterKeys = useMemo(() => {
    const seen = new Set<string>();
    const list: { ho: string; chapter: number }[] = [];
    for (const item of allScripture) {
      const k = `${item.ho}.${item.chapter}`;
      if (seen.has(k)) continue;
      seen.add(k);
      list.push({ ho: item.ho, chapter: item.chapter });
    }
    return list;
  }, [allScripture]);
  const chapterKeySig = useMemo(
    () => `${translation}|${chapterKeys.map((c) => `${c.ho}.${c.chapter}`).join(",")}`,
    [translation, chapterKeys],
  );

  useEffect(() => {
    let alive = true;
    if (chapterKeys.length === 0) {
      setVerseTexts({});
      return;
    }
    Promise.all(
      chapterKeys.map(async ({ ho, chapter }) => {
        const ch = (await getChapterFor(translation, ho, chapter)) ?? (await getChapterFor("BSB", ho, chapter));
        return { ho, chapter, ch };
      }),
    ).then((loaded) => {
      if (!alive) return;
      const map: Record<string, string> = {};
      for (const { ho, chapter, ch } of loaded) {
        if (!ch) continue;
        for (const v of extractVerses(ch)) {
          map[`${ho}.${chapter}.${v.n}`] = v.text;
        }
      }
      setVerseTexts(map);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapterKeySig]);

  // Counts per highlight colour.
  const colorCounts = useMemo(() => {
    const counts: Record<HighlightColor, number> = {
      amber: 0,
      rose: 0,
      sky: 0,
      green: 0,
      violet: 0,
    };
    for (const h of highlights ?? []) counts[h.color] += 1;
    return counts;
  }, [highlights]);

  // Available tags (from journal entries) & books (present anywhere in the commonplace book).
  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const j of journal ?? []) for (const t of j.tags) set.add(t);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [journal]);

  const presentBooks = useMemo(() => {
    const hos = new Set<string>();
    for (const s of allScripture) hos.add(s.ho);
    for (const m of memory ?? []) hos.add(m.ho);
    for (const j of journal ?? []) {
      for (const o of j.linkedOsis) {
        const p = parseOsis(o);
        if (p) hos.add(p.ho);
      }
    }
    for (const pr of prayers ?? []) {
      for (const o of pr.linkedOsis) {
        const p = parseOsis(o);
        if (p) hos.add(p.ho);
      }
    }
    return BOOKS.filter((b) => hos.has(b.ho));
  }, [allScripture, memory, journal, prayers]);

  // Reset expansion limits whenever filters change.
  useEffect(() => {
    setShowAllVerses(false);
    setShowAllJournal(false);
    setShowAllPrayers(false);
  }, [selectedColor, selectedTag, selectedBook, query]);

  const q = query.trim().toLowerCase();
  const customColorTerm = selectedColor ? (highlightKey[selectedColor]?.toLowerCase() ?? "") : "";

  // Compute the cross-linked thread across all four sections.
  const { filteredScripture, filteredJournal, filteredPrayers, filteredMemory } = useMemo(() => {
    const osisInBook = (osis: string, ho: string) => parseOsis(osis)?.ho === ho;

    // 1. Verses matching the selected highlight colour (used to pull in linked entries/prayers/memory).
    const colorOsisSet = new Set<string>();
    if (selectedColor) {
      for (const item of allScripture) {
        if (item.color === selectedColor) colorOsisSet.add(item.osis);
      }
    }

    // 2. Journal entries matching tag (used to pull in linked verses/prayers/memory when filtering by tag).
    const taggedJournalIds = new Set<string>();
    const taggedOsisSet = new Set<string>();
    if (selectedTag) {
      for (const j of journal ?? []) {
        if (j.tags.includes(selectedTag)) {
          taggedJournalIds.add(j.id);
          for (const o of j.linkedOsis) taggedOsisSet.add(o);
        }
      }
    }
    const tagLower = selectedTag?.toLowerCase() ?? "";

    // Filter scripture items.
    const sc = allScripture.filter((item) => {
      if (selectedColor && item.color !== selectedColor) return false;
      if (selectedBook && item.ho !== selectedBook) return false;
      const text = verseTexts[`${item.ho}.${item.chapter}.${item.verse}`] ?? "";
      const ref = refLabel(item.ho, item.chapter, item.verse);
      const colorName = item.color ? highlightColorLabel(item.color, highlightKey) : "";
      if (selectedTag) {
        const linked = taggedOsisSet.has(item.osis);
        const mentioned =
          (item.note && item.note.toLowerCase().includes(tagLower)) ||
          text.toLowerCase().includes(tagLower) ||
          colorName.toLowerCase().includes(tagLower);
        if (!linked && !mentioned) return false;
      }
      if (q) {
        const hay = `${ref} ${text} ${item.note ?? ""} ${colorName}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Filter journal entries.
    const jr = (journal ?? []).filter((j: JournalEntry) => {
      if (selectedTag && !j.tags.includes(selectedTag)) return false;
      if (selectedBook && !j.linkedOsis.some((o) => osisInBook(o, selectedBook))) return false;
      const plain = htmlToText(j.body);
      if (selectedColor) {
        const touchesColorVerse = j.linkedOsis.some((o) => colorOsisSet.has(o));
        const mentionsTheme =
          Boolean(customColorTerm) &&
          (j.title.toLowerCase().includes(customColorTerm) ||
            plain.toLowerCase().includes(customColorTerm) ||
            j.tags.some((t) => t.toLowerCase().includes(customColorTerm)));
        if (!touchesColorVerse && !mentionsTheme) return false;
      }
      if (q) {
        const hay = `${j.title} ${plain} ${j.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Filter prayers (active & answered; exclude archived unless searched directly).
    const pr = (prayers ?? []).filter((p: Prayer) => {
      if (p.status === "archived" && !q) return false;
      if (selectedBook && !p.linkedOsis.some((o) => osisInBook(o, selectedBook))) return false;
      if (selectedColor) {
        const touchesColorVerse = p.linkedOsis.some((o) => colorOsisSet.has(o));
        const mentionsTheme =
          Boolean(customColorTerm) &&
          `${p.title} ${p.body} ${p.answerNote ?? ""} ${p.category}`.toLowerCase().includes(customColorTerm);
        if (!touchesColorVerse && !mentionsTheme) return false;
      }
      if (selectedTag) {
        const linkedToJournal = (p.linkedJournalIds ?? []).some((jid) => taggedJournalIds.has(jid));
        const sharesOsis = p.linkedOsis.some((o) => taggedOsisSet.has(o));
        const mentionsTag = `${p.title} ${p.body} ${p.answerNote ?? ""} ${p.category}`.toLowerCase().includes(tagLower);
        if (!linkedToJournal && !sharesOsis && !mentionsTag) return false;
      }
      if (q) {
        const hay = `${p.title} ${p.body} ${p.answerNote ?? ""} ${p.category}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Filter memory verses.
    const mem = (memory ?? []).filter((m: MemoryCard) => {
      if (selectedBook && m.ho !== selectedBook) return false;
      if (selectedColor) {
        const inColor = colorOsisSet.has(m.osis);
        const mentionsTheme =
          Boolean(customColorTerm) && `${m.reference} ${m.text}`.toLowerCase().includes(customColorTerm);
        if (!inColor && !mentionsTheme) return false;
      }
      if (selectedTag) {
        const inTagged = taggedOsisSet.has(m.osis);
        const mentionsTag = `${m.reference} ${m.text}`.toLowerCase().includes(tagLower);
        if (!inTagged && !mentionsTag) return false;
      }
      if (q) {
        const hay = `${m.reference} ${m.text}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return {
      filteredScripture: sc,
      filteredJournal: jr,
      filteredPrayers: pr,
      filteredMemory: mem,
    };
  }, [
    allScripture,
    journal,
    prayers,
    memory,
    verseTexts,
    selectedColor,
    selectedTag,
    selectedBook,
    q,
    highlightKey,
    customColorTerm,
  ]);

  const hasFilters = Boolean(selectedColor || selectedTag || selectedBook || q);
  const hasAnyData =
    allScripture.length > 0 ||
    (journal?.length ?? 0) > 0 ||
    (prayers?.length ?? 0) > 0 ||
    (memory?.length ?? 0) > 0;
  const totalFiltered =
    filteredScripture.length + filteredJournal.length + filteredPrayers.length + filteredMemory.length;

  function clearFilters() {
    setSelectedColor(null);
    setSelectedTag(null);
    setSelectedBook("");
    setQuery("");
  }

  /** Gather the filtered verses (and any margin notes) into a fresh journal reflection. */
  async function gatherIntoJournal() {
    if (filteredScripture.length === 0 || gathering) return;
    setGathering(true);
    try {
      const picked: PickedVerse[] = [];
      for (const item of filteredScripture) {
        let text = verseTexts[`${item.ho}.${item.chapter}.${item.verse}`];
        if (!text) {
          const ch = (await getChapterFor(translation, item.ho, item.chapter)) ?? (await getChapterFor("BSB", item.ho, item.chapter));
          text = ch ? extractVerses(ch).find((v) => v.n === item.verse)?.text ?? "" : "";
        }
        picked.push({
          osis: item.osis,
          ho: item.ho,
          chapter: item.chapter,
          verse: item.verse,
          text,
          translationId: translation,
          translationShort,
        });
      }

      const passages = groupPickedVerses(picked);
      const linkedOsis = extractOsisFromPassages(passages);
      const formatted = formatPassagesHtml(passages, {
        style: journalVerseStyle,
        showTranslation: journalVerseShowTranslation,
        showVerseNumbers: journalVerseShowNumbers,
      });
      const passageHtml =
        journalVerseStyle === "blockquote" ? formatted : formatted ? `<p>${formatted}</p>` : "";

      const notedItems = filteredScripture.filter((s) => Boolean(s.note?.trim()));
      const notesHtml =
        notedItems.length > 0
          ? `<h3>Margin notes</h3><ul>${notedItems
              .map(
                (s) =>
                  `<li><strong>${escapeHtml(refLabel(s.ho, s.chapter, s.verse))}:</strong> ${escapeHtml(s.note!.trim())}</li>`,
              )
              .join("")}</ul>`
          : "";

      const titleParts: string[] = [];
      if (selectedColor) titleParts.push(highlightColorLabel(selectedColor, highlightKey));
      if (selectedTag) titleParts.push(`#${selectedTag}`);
      if (selectedBook) titleParts.push(bookByHo(selectedBook)?.name ?? selectedBook);
      if (query.trim()) titleParts.push(`“${query.trim()}”`);
      const title = titleParts.length > 0 ? `Thread: ${titleParts.join(" · ")}` : "Scripture thread";

      const tags = new Set<string>(["thread"]);
      if (selectedTag) tags.add(selectedTag);
      if (selectedColor && highlightKey[selectedColor]) {
        tags.add(highlightKey[selectedColor]!.toLowerCase());
      }

      const id = await addJournalEntry({
        title,
        body: [passageHtml, notesHtml].filter(Boolean).join(""),
        linkedOsis,
        tags: [...tags],
        source: "threads",
      });
      navigate(`/journal?open=${id}`);
    } finally {
      setGathering(false);
    }
  }

  const visibleScripture = showAllVerses ? filteredScripture : filteredScripture.slice(0, INITIAL_LIMIT);
  const visibleJournal = showAllJournal ? filteredJournal : filteredJournal.slice(0, INITIAL_LIMIT);
  const visiblePrayers = showAllPrayers ? filteredPrayers : filteredPrayers.slice(0, INITIAL_LIMIT);

  return (
    <PageBody width="lg">
      <PageHeader
        title="Threads"
        subtitle="Your commonplace book — highlights, margin notes, reflections, prayers, and memory verses gathered by theme."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setKeyDialogOpen(true)}>
              <Palette size={15} /> Colour key
            </Button>
            <Button
              size="sm"
              disabled={filteredScripture.length === 0 || gathering}
              onClick={() => void gatherIntoJournal()}
              title={
                filteredScripture.length === 0
                  ? "Filter or highlight verses to gather them into a journal entry"
                  : `Gather ${filteredScripture.length} ${filteredScripture.length === 1 ? "verse" : "verses"} into a new journal reflection`
              }
            >
              <Sparkles size={15} />
              {gathering
                ? "Gathering…"
                : `Gather into journal${filteredScripture.length > 0 ? ` (${filteredScripture.length})` : ""}`}
            </Button>
          </div>
        }
      />

      {!hasAnyData ? (
        <Card>
          <CardContent className="flex flex-col items-center gap-3 py-12 text-center">
            <BookOpen size={32} className="text-primary-600 dark:text-primary-400" />
            <div className="max-w-md space-y-1">
              <h2 className="font-serif text-lg font-semibold">Your commonplace book begins with a verse</h2>
              <p className="text-sm text-muted-foreground">
                Highlight verses in the Bible reader, jot margin notes, write journal reflections, or
                link prayers to scripture — they will gather here into living topical threads.
              </p>
            </div>
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <Button onClick={() => navigate("/bible")}>Open Bible</Button>
              <Button variant="outline" onClick={() => setKeyDialogOpen(true)}>
                Name highlight colours
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-6">
          {/* ----------------------------- Filter Bar ----------------------------- */}
          <Card>
            <CardContent className="space-y-3 pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[12rem] flex-1">
                  <Search
                    size={15}
                    aria-hidden
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                  />
                  <Input
                    aria-label="Filter threads by keyword"
                    placeholder="Filter by keyword, verse, note, or prayer…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    className={cn("pl-9", query && "pr-9")}
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label="Clear keyword"
                      className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {presentBooks.length > 0 && (
                  <select
                    aria-label="Filter by book"
                    value={selectedBook}
                    onChange={(e) => setSelectedBook(e.target.value)}
                    className="h-10 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
                  >
                    <option value="">All books</option>
                    {presentBooks.map((b) => (
                      <option key={b.ho} value={b.ho}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}

                {hasFilters && (
                  <Button variant="ghost" size="sm" onClick={clearFilters}>
                    <X size={14} /> Clear
                  </Button>
                )}
              </div>

              {/* Highlight colour pills */}
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by highlight colour">
                <button
                  type="button"
                  onClick={() => setSelectedColor(null)}
                  aria-pressed={selectedColor === null}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3.5",
                    selectedColor === null
                      ? "border-primary/50 bg-primary/10 text-primary-700 dark:text-primary-300"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  All colours
                </button>
                {HIGHLIGHT_COLORS.map((c) => {
                  const active = selectedColor === c.key;
                  const count = colorCounts[c.key];
                  const label = highlightColorLabel(c.key, highlightKey);
                  return (
                    <button
                      key={c.key}
                      type="button"
                      onClick={() => setSelectedColor(active ? null : c.key)}
                      aria-pressed={active}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3.5",
                        active
                          ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/30"
                          : "border-border text-foreground/80 hover:bg-accent",
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn("h-3.5 w-3.5 rounded-full border border-border", c.className)}
                      />
                      <span>{label}</span>
                      <span className="text-[11px] tabular-nums text-muted-foreground">{count}</span>
                    </button>
                  );
                })}
              </div>

              {/* Journal tag pills (only when tags exist) */}
              {allTags.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5" role="group" aria-label="Filter by tag">
                  <Tag size={13} className="mr-0.5 text-muted-foreground" aria-hidden />
                  {allTags.map((t) => {
                    const active = selectedTag === t;
                    return (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSelectedTag(active ? null : t)}
                        aria-pressed={active}
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 text-xs transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3",
                          active
                            ? "border-primary bg-primary/15 font-medium text-primary-700 dark:text-primary-300"
                            : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                        )}
                      >
                        #{t}
                      </button>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>

          {totalFiltered === 0 ? (
            <Card>
              <CardContent className="py-10 text-center">
                <p className="text-sm text-muted-foreground">Nothing matches those filters yet.</p>
                <Button variant="outline" size="sm" onClick={clearFilters} className="mt-3">
                  Clear filters
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-8">
              {/* ------------------- Highlighted Verses & Margin Notes ------------------- */}
              {filteredScripture.length > 0 && (
                <section aria-labelledby="threads-verses-heading" className="space-y-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 id="threads-verses-heading" className="font-serif text-xl font-semibold">
                      Highlighted verses &amp; margin notes
                    </h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {filteredScripture.length} {filteredScripture.length === 1 ? "verse" : "verses"}
                    </span>
                  </div>

                  <div className="space-y-2.5">
                    {visibleScripture.map((item) => {
                      const text = verseTexts[`${item.ho}.${item.chapter}.${item.verse}`];
                      const meta = item.color ? HIGHLIGHT_COLOR_BY_KEY[item.color] : null;
                      return (
                        <Card
                          key={item.osis}
                          className={cn("overflow-hidden border-l-4", meta ? meta.accentBorderClass : "border-l-primary/50")}
                        >
                          <CardContent className="space-y-2 p-4">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  openRef(item.ho, item.chapter, item.verse, { path: "/threads", label: "Threads" })
                                }
                                className="inline-flex items-center gap-1 text-sm font-semibold text-primary-700 hover:underline dark:text-primary-400 [@media(pointer:coarse)]:min-h-11"
                              >
                                {refLabel(item.ho, item.chapter, item.verse)}
                                <ArrowUpRight size={13} aria-hidden />
                              </button>
                              {item.color && meta && (
                                <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/70 px-2 py-0.5 text-[11px] font-medium text-foreground/85">
                                  <span aria-hidden className={cn("h-2.5 w-2.5 rounded-full border border-border", meta.className)} />
                                  {highlightColorLabel(item.color, highlightKey)}
                                </span>
                              )}
                              <span className="ml-auto text-[11px] text-muted-foreground">{translationShort}</span>
                            </div>

                            <p className="font-serif text-[15px] leading-relaxed text-foreground">
                              {text ?? "Loading verse…"}
                            </p>

                            {item.note && (
                              <div className="flex items-start gap-2 rounded-md border border-border/80 bg-muted/40 px-3 py-2 text-xs text-foreground/90">
                                <StickyNote
                                  size={13}
                                  className="mt-0.5 shrink-0 text-primary-600 dark:text-primary-400"
                                  aria-hidden
                                />
                                <p className="whitespace-pre-wrap leading-relaxed">{item.note}</p>
                              </div>
                            )}
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>

                  {filteredScripture.length > INITIAL_LIMIT && (
                    <div className="text-center">
                      <Button variant="ghost" size="sm" onClick={() => setShowAllVerses((v) => !v)}>
                        {showAllVerses ? "Show fewer verses" : `Show all ${filteredScripture.length} verses`}
                      </Button>
                    </div>
                  )}
                </section>
              )}

              {/* --------------------------- Journal Reflections --------------------------- */}
              {filteredJournal.length > 0 && (
                <section aria-labelledby="threads-journal-heading" className="space-y-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 id="threads-journal-heading" className="font-serif text-xl font-semibold">
                      Journal reflections
                    </h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {filteredJournal.length} {filteredJournal.length === 1 ? "entry" : "entries"}
                    </span>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {visibleJournal.map((j) => {
                      const snippet = htmlToText(j.body).slice(0, 180);
                      const chips = collapseOsisRanges(j.linkedOsis).slice(0, 3);
                      return (
                        <button
                          key={j.id}
                          type="button"
                          onClick={() => navigate(`/journal?open=${j.id}`)}
                          className="flex flex-col rounded-lg border border-border bg-card p-4 text-left shadow-card transition-colors hover:border-primary/45 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <div className="flex items-center gap-2">
                            <NotebookPen size={14} className="shrink-0 text-primary-700 dark:text-primary-400" aria-hidden />
                            <span className="min-w-0 flex-1 truncate font-medium">{j.title}</span>
                            <span className="shrink-0 text-[11px] text-muted-foreground">{formatShortDate(j.updatedAt)}</span>
                          </div>
                          {snippet && (
                            <p className="mt-1.5 line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                              {snippet}
                            </p>
                          )}
                          {(chips.length > 0 || j.tags.length > 0) && (
                            <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
                              {chips.map((c) => (
                                <Badge key={c.key} className="border-primary/30 bg-primary/5 text-[11px] text-primary-700 dark:text-primary-300">
                                  {c.label}
                                </Badge>
                              ))}
                              {j.tags.slice(0, 3).map((t) => (
                                <Badge key={t} className="text-[11px] text-muted-foreground">
                                  #{t}
                                </Badge>
                              ))}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {filteredJournal.length > INITIAL_LIMIT && (
                    <div className="text-center">
                      <Button variant="ghost" size="sm" onClick={() => setShowAllJournal((v) => !v)}>
                        {showAllJournal ? "Show fewer entries" : `Show all ${filteredJournal.length} entries`}
                      </Button>
                    </div>
                  )}
                </section>
              )}

              {/* ------------------------ Active & Answered Prayers ------------------------ */}
              {filteredPrayers.length > 0 && (
                <section aria-labelledby="threads-prayers-heading" className="space-y-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 id="threads-prayers-heading" className="font-serif text-xl font-semibold">
                      Prayers
                    </h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {filteredPrayers.length} {filteredPrayers.length === 1 ? "prayer" : "prayers"}
                    </span>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {visiblePrayers.map((p) => {
                      const answered = p.status === "answered";
                      const chips = collapseOsisRanges(p.linkedOsis).slice(0, 3);
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => navigate(`/prayers?focus=${p.id}`)}
                          className={cn(
                            "flex flex-col rounded-lg border p-4 text-left shadow-card transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            answered
                              ? "border-emerald-500/40 bg-emerald-500/5 hover:border-emerald-500/60 hover:bg-emerald-500/10"
                              : "border-border bg-card hover:border-primary/45 hover:bg-accent/30",
                          )}
                        >
                          <div className="flex items-center gap-2">
                            <HandHeart
                              size={14}
                              aria-hidden
                              className={cn(
                                "shrink-0",
                                answered ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500",
                              )}
                            />
                            <span className="min-w-0 flex-1 truncate font-medium">{p.title}</span>
                            {answered && (
                              <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 size={11} /> Answered
                              </span>
                            )}
                          </div>
                          {answered && p.answerNote ? (
                            <p className="mt-1.5 line-clamp-3 text-sm leading-relaxed text-emerald-900 dark:text-emerald-200/90">
                              {p.answerNote}
                            </p>
                          ) : p.body ? (
                            <p className="mt-1.5 line-clamp-3 text-sm leading-relaxed text-muted-foreground">
                              {p.body}
                            </p>
                          ) : null}
                          <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
                            {chips.map((c) => (
                              <Badge key={c.key} className="border-primary/30 bg-primary/5 text-[11px] text-primary-700 dark:text-primary-300">
                                {c.label}
                              </Badge>
                            ))}
                            <span className="ml-auto text-[11px] capitalize text-muted-foreground">
                              {p.category} · {formatShortDate(answered && p.answeredAt ? p.answeredAt : p.createdAt)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {filteredPrayers.length > INITIAL_LIMIT && (
                    <div className="text-center">
                      <Button variant="ghost" size="sm" onClick={() => setShowAllPrayers((v) => !v)}>
                        {showAllPrayers ? "Show fewer prayers" : `Show all ${filteredPrayers.length} prayers`}
                      </Button>
                    </div>
                  )}
                </section>
              )}

              {/* ------------------------------ Memory Verses ------------------------------ */}
              {filteredMemory.length > 0 && (
                <section aria-labelledby="threads-memory-heading" className="space-y-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <h2 id="threads-memory-heading" className="font-serif text-xl font-semibold">
                      Memory Lane
                    </h2>
                    <span className="text-xs tabular-nums text-muted-foreground">
                      {filteredMemory.length} {filteredMemory.length === 1 ? "verse" : "verses"}
                    </span>
                  </div>

                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {filteredMemory.map((m) => {
                      const learned = isMemorised(m);
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => navigate("/memory")}
                          className="flex flex-col rounded-lg border border-border bg-card p-4 text-left shadow-card transition-colors hover:border-primary/45 hover:bg-accent/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <div className="flex items-center gap-2">
                            <Brain size={14} className="shrink-0 text-primary-700 dark:text-primary-400" aria-hidden />
                            <span className="font-medium text-primary-700 dark:text-primary-400">{m.reference}</span>
                            <span className="text-[11px] text-muted-foreground">({m.translation})</span>
                            <Badge
                              className={cn(
                                "ml-auto text-[11px]",
                                learned
                                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                                  : "text-muted-foreground",
                              )}
                            >
                              {learned ? "Memorised" : "Learning"}
                            </Badge>
                          </div>
                          <p className="mt-1.5 font-serif text-sm leading-relaxed text-foreground/90">{m.text}</p>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      )}

      <Dialog open={keyDialogOpen} onOpenChange={setKeyDialogOpen}>
        <DialogContent>
          <DialogTitle>Highlight colour key</DialogTitle>
          <HighlightKeySettings bare />
        </DialogContent>
      </Dialog>
    </PageBody>
  );
}
