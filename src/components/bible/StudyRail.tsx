import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import {
  BookMarked,
  CheckCircle2,
  HandHeart,
  Languages,
  Link2,
  Notebook,
  NotebookPen,
  Pencil,
  StickyNote,
  X,
} from "lucide-react";
import { useUI } from "@/store/ui";
import { db } from "@/db";
import { saveNote } from "@/db/repos";
import { bookByHo, parseOsis, refLabel } from "@/lib/osis";
import { getChapterFor, verses } from "@/data/bible";
import { htmlToText } from "@/lib/htmlToText";
import { CommentarySourceSelect, CommentaryView, useCommentarySources } from "@/components/bible/CommentaryView";
import {
  getCrossRefs,
  getHebrewVerse,
  getStrongsVerse,
  loadHebLexicon,
  loadLexicon,
  type LexEntry,
  type StrongToken,
  type XrefEntry,
} from "@/data/study";
import { Button, Textarea } from "@/components/ui";
import { cn } from "@/lib/cn";
import { useRailLayout } from "@/lib/layout";
import { useOpenRef } from "@/lib/useOpenRef";

type RailTab = "commentary" | "xref" | "strongs" | "references";
const RAIL_TABS: { id: RailTab; label: string; icon: typeof BookMarked }[] = [
  { id: "commentary", label: "Commentary", icon: BookMarked },
  { id: "xref", label: "Cross-refs", icon: Link2 },
  { id: "strongs", label: "Strong's", icon: Languages },
  { id: "references", label: "Mine", icon: Notebook },
];
/** Below this rail width only the active tab keeps its label; the others show an icon. */
const ALL_LABELS_MIN_PX = 460;

/** Live count of the user's own notes, journal entries, and prayers linked to the current chapter. */
function useChapterMineCount(ho: string, chapter: number): number {
  const order = bookByHo(ho)?.order ?? 0;
  const start = order * 1_000_000 + chapter * 1_000;
  const end = start + 999;

  return (
    useLiveQuery(async () => {
      const [notesCount, journal, prayers] = await Promise.all([
        db.notes.where("bbcccvvv").between(start, end, true, true).count(),
        db.journal.toArray(),
        db.prayers.toArray(),
      ]);
      const inChapter = (osis: string) => {
        const p = parseOsis(osis);
        return p != null && p.ho === ho && p.chapter === chapter;
      };
      let total = notesCount;
      for (const j of journal) if (j.linkedOsis.some(inChapter)) total += 1;
      for (const p of prayers) if (p.linkedOsis.some(inChapter)) total += 1;
      return total;
    }, [ho, chapter, start, end]) ?? 0
  );
}

/**
 * The study rail. Its size and placement come from `useRailLayout` (src/lib/layout.ts),
 * the one place that knows how much room the rail may take:
 *  - phone: a full-screen sheet with a close button;
 *  - Fold / narrow window: a panel floating over the right of the reader (≤ 40%);
 *  - desktop: docked beside the reader, drag its edge to resize (≤ 40%).
 * The parent must be `relative` and pad its reading column by `reserve`.
 */
export function StudyRail() {
  const { ho, chapter, railTab, setRailTab, setRailOpen } = useUI();
  const { mode, width } = useRailLayout();
  const allLabels = width >= ALL_LABELS_MIN_PX;
  const mineCount = useChapterMineCount(ho, chapter);

  // Escape closes the floating panel/sheet (the docked rail stays put on desktop,
  // where Esc also clears a verse range in the reader).
  useEffect(() => {
    if (mode === "docked") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector("[role=dialog][data-state=open], [data-radix-popper-content-wrapper]")) return;
      setRailOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, setRailOpen]);

  return (
    <aside
      data-study-rail={mode}
      aria-label="Study panel"
      style={mode === "sheet" ? undefined : { width }}
      className={cn(
        "flex flex-col bg-card",
        mode === "sheet" && "fixed inset-0 z-40 w-full pt-[env(safe-area-inset-top)]",
        mode === "overlay" && "absolute inset-y-0 right-0 z-30 border-l border-border shadow-2xl",
        mode === "docked" && "absolute inset-y-0 right-0 z-20 border-l border-border",
      )}
    >
      {mode === "docked" && <ResizeHandle />}
      <div className="flex items-stretch border-b border-border">
        <div role="tablist" aria-label="Study tools" className="flex min-w-0 flex-1 overflow-x-auto px-1 [scrollbar-width:none]">
          {RAIL_TABS.map((t) => {
            const Icon = t.icon;
            const active = railTab === t.id;
            const badge = t.id === "references" && mineCount > 0 ? mineCount : undefined;
            return (
              <TabButton
                key={t.id}
                active={active}
                showLabel={allLabels || active}
                label={t.label}
                badge={badge}
                onClick={() => setRailTab(t.id)}
                icon={<Icon size={16} />}
              />
            );
          })}
        </div>
        {/* Close sits OUTSIDE the scrolling tab strip, so it can never be pushed off the edge. */}
        <button
          onClick={() => setRailOpen(false)}
          aria-label="Close study panel"
          title="Close study panel"
          className="flex w-11 shrink-0 items-center justify-center border-l border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <X size={18} />
        </button>
      </div>
      <div role="tabpanel" className="min-h-0 flex-1 overflow-y-auto">
        {railTab === "commentary" && <CommentaryPanel />}
        {railTab === "xref" && <XrefPanel />}
        {railTab === "strongs" && <StrongsPanel />}
        {railTab === "references" && <MinePanel />}
      </div>
    </aside>
  );
}

/**
 * Draggable left-edge divider — docked (desktop) only. The rail is the right-most
 * element, so its right edge sits at the viewport edge; the new width is simply
 * the distance from the pointer to that edge. The store clamps to 280–640px and
 * useRailLayout caps what is shown at 40% of the main column.
 */
function ResizeHandle() {
  const setRailWidth = useUI((s) => s.setRailWidth);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  function onPointerDown(e: ReactPointerEvent) {
    e.preventDefault();
    cleanupRef.current?.();
    const move = (ev: PointerEvent) => setRailWidth(window.innerWidth - ev.clientX);
    const finish = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (cleanupRef.current === finish) cleanupRef.current = null;
    };
    cleanupRef.current = finish;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  return (
    <div
      onPointerDown={onPointerDown}
      onDoubleClick={() => setRailWidth(360)}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize study panel"
      className="group absolute inset-y-0 left-0 z-10 w-2 -translate-x-1/2 cursor-col-resize touch-none"
      title="Drag to resize · double-click to reset"
    >
      <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover:bg-primary/60 group-active:bg-primary" />
    </div>
  );
}

function TabButton({
  active,
  showLabel,
  label,
  badge,
  onClick,
  icon,
}: {
  active: boolean;
  showLabel: boolean;
  label: string;
  badge?: number;
  onClick: () => void;
  icon: ReactNode;
}) {
  return (
    <button
      role="tab"
      aria-selected={active}
      aria-label={badge ? `${label} (${badge})` : label}
      title={showLabel ? undefined : badge ? `${label} (${badge})` : label}
      onClick={onClick}
      className={cn(
        "relative flex min-h-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        showLabel ? "flex-auto" : "flex-none",
        active ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      <span className="relative inline-flex items-center">
        {icon}
        {!showLabel && badge != null && (
          <span
            aria-hidden
            className="absolute -right-1 -top-1 h-2 w-2 rounded-full bg-primary ring-2 ring-card"
          />
        )}
      </span>
      {showLabel && <span>{label}</span>}
      {showLabel && badge != null && (
        <span className="rounded-full bg-primary/15 px-1.5 py-px text-[10px] font-semibold tabular-nums text-primary-700 dark:text-primary-300">
          {badge}
        </span>
      )}
    </button>
  );
}

/* -------------------------------- Commentary -------------------------------- */

function CommentaryPanel() {
  const { ho, chapter, selectedVerse } = useUI();
  const openXref = useOpenXref();
  const sources = useCommentarySources();
  return (
    <div>
      <div className="border-b border-border px-3 py-2">
        <CommentarySourceSelect sources={sources} hideLabel />
      </div>
      <div className="px-4 py-3 text-sm leading-relaxed">
        <CommentaryView
          ho={ho}
          chapter={chapter}
          sources={sources}
          onOpenRef={openXref}
          selectedVerse={selectedVerse}
          compact
        />
      </div>
    </div>
  );
}

/* ------------------------------ Cross-references ------------------------------ */

type XrefOpener = (ho: string, chapter: number, verse?: number) => void;

/**
 * Following a cross-reference is a peek: land on the verse, and offer "Back to"
 * the verse you came from (or to today's plan reading, from the guided reader).
 */
function useOpenXref(): XrefOpener {
  const openRef = useOpenRef();
  const { pathname, search } = useLocation();
  return (hoT, chT, vT) => {
    const s = useUI.getState();
    const guided = pathname.startsWith("/guided");
    const label = guided ? "today's reading" : refLabel(s.ho, s.chapter, s.selectedVerse ?? undefined);
    openRef(hoT, chT, vT, { path: guided ? pathname + search : "/bible", label });
  };
}

function osisLabel(osis: string): string {
  const [start] = osis.split("-");
  const p = parseOsis(start);
  const base = p ? refLabel(p.ho, p.chapter, p.verse) : osis;
  return osis.includes("-") ? `${base} ff.` : base;
}

function XrefPanel() {
  const { ho, chapter, selectedVerse } = useUI();
  const openXref = useOpenXref();
  const verse = selectedVerse ?? 1;
  const [refs, setRefs] = useState<XrefEntry[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    getCrossRefs(ho, chapter, verse).then((r) => {
      if (!alive) return;
      setRefs(r);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [ho, chapter, verse]);

  return (
    <div className="px-4 py-3">
      <div className="mb-3 text-sm">
        Cross-references for <span className="font-semibold">{refLabel(ho, chapter, verse)}</span>
        {selectedVerse == null && <span className="ml-1 text-xs text-muted-foreground">(click a verse to change)</span>}
      </div>
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : refs.length === 0 ? (
        <p className="text-sm text-muted-foreground">No cross-references for this verse.</p>
      ) : (
        <div className="space-y-1.5">
          {refs.map((x, i) => (
            <XrefRow key={i} osis={x.r} onOpen={openXref} />
          ))}
          <p className="pt-2 text-center text-[11px] text-muted-foreground">
            OpenBible.info cross-references · CC-BY
          </p>
        </div>
      )}
    </div>
  );
}

function XrefRow({ osis, onOpen }: { osis: string; onOpen: XrefOpener }) {
  const [text, setText] = useState<string>("");
  // Memoised so the effect below re-runs when the reference changes, not every render.
  const p = useMemo(() => parseOsis(osis.split("-")[0]), [osis]);

  useEffect(() => {
    if (!p) return;
    let alive = true;
    getChapterFor("BSB", p.ho, p.chapter).then((ch) => {
      if (!alive || !ch || p.verse == null) return;
      const v = verses(ch).find((x) => x.n === p.verse);
      if (v) setText(v.text);
    });
    return () => {
      alive = false;
    };
  }, [p]);

  if (!p) return null;
  return (
    <button
      onClick={() => onOpen(p.ho, p.chapter, p.verse)}
      className="block w-full rounded-md border border-border p-2.5 text-left hover:border-primary/40 hover:bg-accent/40"
    >
      <div className="text-xs font-semibold text-primary-700 dark:text-primary-400">{osisLabel(osis)}</div>
      {text && <div className="mt-0.5 line-clamp-2 font-serif text-[13px] text-foreground/90">{text}</div>}
    </button>
  );
}

/* ---------------------------------- Mine ---------------------------------- */

type MineItem =
  | {
      key: string;
      kind: "note";
      verse: number;
      body: string;
      exact: boolean;
    }
  | {
      key: string;
      kind: "journal";
      id: string;
      title: string;
      snippet: string;
      osis: string[];
      exact: boolean;
    }
  | {
      key: string;
      kind: "prayer";
      id: string;
      title: string;
      snippet: string;
      answered: boolean;
      answerNote: string | null;
      osis: string[];
      exact: boolean;
    };

/** Unified personal margin view for the current chapter: verse notes, journal
 *  entries, and prayers (with answered prayers celebrated in emerald). Exact
 *  matches for `selectedVerse` float to the top. */
function MinePanel() {
  const { ho, chapter, selectedVerse, goTo, selectVerse } = useUI();
  const navigate = useNavigate();
  const order = bookByHo(ho)?.order ?? 0;
  const start = order * 1_000_000 + chapter * 1_000;
  const end = start + 999;

  const notes = useLiveQuery(
    () => db.notes.where("bbcccvvv").between(start, end, true, true).sortBy("bbcccvvv"),
    [start, end],
    [],
  );
  const journal = useLiveQuery(() => db.journal.toArray(), [], []);
  const prayers = useLiveQuery(() => db.prayers.toArray(), [], []);
  const [editingVerse, setEditingVerse] = useState<number | null>(null);
  const [draftNote, setDraftNote] = useState("");

  useEffect(() => {
    setEditingVerse(null);
  }, [ho, chapter]);

  const items = useMemo<MineItem[]>(() => {
    const inChapter = (osis: string) => {
      const p = parseOsis(osis);
      return p != null && p.ho === ho && p.chapter === chapter;
    };
    const out: MineItem[] = [];

    for (const n of notes ?? []) {
      const v = n.bbcccvvv - start;
      if (v <= 0) continue;
      out.push({
        key: `n:${n.id}`,
        kind: "note",
        verse: v,
        body: n.body,
        exact: selectedVerse != null && v === selectedVerse,
      });
    }
    for (const j of journal ?? []) {
      const hits = j.linkedOsis.filter(inChapter);
      if (!hits.length) continue;
      out.push({
        key: `j:${j.id}`,
        kind: "journal",
        id: j.id,
        title: j.title,
        snippet: htmlToText(j.body).slice(0, 140),
        osis: hits,
        exact: selectedVerse != null && hits.some((o) => parseOsis(o)?.verse === selectedVerse),
      });
    }
    for (const p of prayers ?? []) {
      const hits = p.linkedOsis.filter(inChapter);
      if (!hits.length) continue;
      out.push({
        key: `p:${p.id}`,
        kind: "prayer",
        id: p.id,
        title: p.title,
        snippet: p.body.slice(0, 140),
        answered: p.status === "answered",
        answerNote: p.answerNote,
        osis: hits,
        exact: selectedVerse != null && hits.some((o) => parseOsis(o)?.verse === selectedVerse),
      });
    }
    return out.sort((a, b) => Number(b.exact) - Number(a.exact));
  }, [notes, journal, prayers, ho, chapter, start, selectedVerse]);

  return (
    <div className="px-4 py-3">
      <div className="mb-3 text-sm">
        Yours in <span className="font-semibold">{refLabel(ho, chapter)}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No notes, journal entries, or prayers for this chapter yet. Tap any verse to add a margin
          note, start a reflection, or pray over it.
        </p>
      ) : (
        <div className="space-y-2">
          {items.map((item) => {
            if (item.kind === "note") {
              const editing = editingVerse === item.verse;
              return (
                <div
                  key={item.key}
                  className={cn(
                    "rounded-md border p-2.5 transition-colors",
                    item.exact ? "border-primary/50 bg-primary/5" : "border-border",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        selectVerse(item.verse);
                        goTo(ho, chapter, item.verse);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-primary-700 dark:hover:text-primary-300"
                    >
                      <StickyNote size={13} className="shrink-0 text-primary-600 dark:text-primary-400" />
                      <span className="text-xs font-semibold uppercase tracking-wide text-primary-700 dark:text-primary-400">
                        Verse {item.verse}
                      </span>
                    </button>
                    {!editing && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingVerse(item.verse);
                          setDraftNote(item.body);
                        }}
                        aria-label={`Edit note on verse ${item.verse}`}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground [@media(pointer:coarse)]:h-10 [@media(pointer:coarse)]:w-10"
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                  </div>
                  {editing ? (
                    <div className="mt-2 space-y-2">
                      <Textarea
                        aria-label={`Note on verse ${item.verse}`}
                        rows={3}
                        value={draftNote}
                        onChange={(e) => setDraftNote(e.target.value)}
                        autoFocus
                      />
                      <div className="flex justify-end gap-1.5">
                        <Button size="sm" variant="ghost" onClick={() => setEditingVerse(null)}>
                          Cancel
                        </Button>
                        <Button
                          size="sm"
                          onClick={async () => {
                            await saveNote(ho, chapter, item.verse, draftNote);
                            setEditingVerse(null);
                          }}
                        >
                          Save
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <p className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-foreground/90">
                      {item.body}
                    </p>
                  )}
                </div>
              );
            }

            if (item.kind === "prayer") {
              const verseNums = item.osis
                .map((o) => parseOsis(o)?.verse)
                .filter(Boolean)
                .join(", ");
              return (
                <button
                  key={item.key}
                  onClick={() => navigate(`/prayers?focus=${item.id}`)}
                  className={cn(
                    "block w-full rounded-md border p-2.5 text-left transition-colors",
                    item.answered
                      ? "border-emerald-500/40 bg-emerald-500/5 hover:border-emerald-500/60 hover:bg-emerald-500/10"
                      : item.exact
                        ? "border-primary/50 hover:bg-accent/40"
                        : "border-border hover:border-primary/40 hover:bg-accent/40",
                  )}
                >
                  <div className="flex items-center gap-1.5">
                    <HandHeart
                      size={13}
                      className={cn(
                        "shrink-0",
                        item.answered ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500",
                      )}
                    />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.title}</span>
                    {item.answered && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 size={10} /> Answered
                      </span>
                    )}
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {verseNums ? `v.${verseNums}` : "ch."}
                    </span>
                  </div>
                  {item.answered && item.answerNote ? (
                    <div className="mt-1 line-clamp-2 text-[13px] text-emerald-800 dark:text-emerald-200/90">
                      {item.answerNote}
                    </div>
                  ) : item.snippet ? (
                    <div className="mt-0.5 line-clamp-2 text-[13px] text-muted-foreground">{item.snippet}</div>
                  ) : null}
                </button>
              );
            }

            const verseNums = item.osis
              .map((o) => parseOsis(o)?.verse)
              .filter(Boolean)
              .join(", ");
            return (
              <button
                key={item.key}
                onClick={() => navigate(`/journal?open=${item.id}`)}
                className={cn(
                  "block w-full rounded-md border p-2.5 text-left hover:bg-accent/40",
                  item.exact ? "border-primary/50" : "border-border hover:border-primary/40",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <NotebookPen size={13} className="shrink-0 text-primary-700 dark:text-primary-400" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{item.title}</span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">
                    {verseNums ? `v.${verseNums}` : "ch."}
                  </span>
                </div>
                {item.snippet && (
                  <div className="mt-0.5 line-clamp-2 text-[13px] text-muted-foreground">{item.snippet}</div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* --------------------------------- Strong's --------------------------------- */

function StrongsPanel() {
  const { ho, chapter, selectedVerse } = useUI();
  const verse = selectedVerse ?? 1;
  const [tokens, setTokens] = useState<StrongToken[]>([]);
  const [lex, setLex] = useState<Record<string, LexEntry>>({});
  const [active, setActive] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const isOT = (bookByHo(ho)?.order ?? 40) <= 39;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setActive(null);
    // The verse's words first, then just the lexicon entries they use.
    const loader = (isOT ? getHebrewVerse(ho, chapter, verse) : getStrongsVerse(ho, chapter, verse)).then(
      async (t) => [t, await (isOT ? loadHebLexicon : loadLexicon)(t.map((w) => w.s))] as const,
    );
    loader.then(([t, l]) => {
      if (!alive) return;
      setTokens(t);
      setLex(l);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [ho, chapter, verse, isOT]);

  const entry = active ? lex[active] : null;

  return (
    <div className="px-4 py-3">
      <div className="mb-2 text-sm">
        Word study · <span className="font-semibold">{refLabel(ho, chapter, verse)}</span>
        {selectedVerse == null && <span className="ml-1 text-xs text-muted-foreground">(click a verse)</span>}
      </div>
      <p className="mb-3 text-[11px] text-muted-foreground">
        {isOT ? "Hebrew — Westminster Leningrad Codex (OSHB)" : "Greek — BSB word tags"}
      </p>
      {loading ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : tokens.length === 0 ? (
        <p className="text-sm text-muted-foreground">No word-study data for this verse.</p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1" dir={isOT ? "rtl" : "ltr"}>
            {tokens.map((t, i) => (
              <button
                key={i}
                onClick={() => setActive(t.s)}
                className={cn(
                  "rounded border px-1.5 py-0.5 font-serif transition-colors",
                  isOT ? "text-lg" : "text-sm",
                  active === t.s ? "border-primary bg-primary/10" : "border-border hover:bg-accent",
                )}
                title={t.s}
              >
                {t.w}
              </button>
            ))}
          </div>
          {entry && (
            <div className="mt-4 rounded-md border border-border p-3">
              <div className="flex items-baseline gap-2">
                <span className="font-serif text-lg">{entry.lemma}</span>
                {entry.xlit && <span className="text-sm italic text-muted-foreground">{entry.xlit}</span>}
                <span className="ml-auto rounded-full bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
                  {active}
                </span>
              </div>
              {entry.gloss && <div className="mt-1 text-sm font-medium">{entry.gloss}</div>}
              {entry.def && <p className="mt-1.5 text-[13px] text-foreground/85">{entry.def}</p>}
            </div>
          )}
          {!entry && <p className="mt-3 text-xs text-muted-foreground">Tap a word to see its Strong's entry.</p>}
        </>
      )}
    </div>
  );
}
