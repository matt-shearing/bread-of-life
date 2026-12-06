/**
 * Pray-through mode: a calm, full-screen session that walks one prayer at a time
 * (Prayed / Answered… / Skip) and ends with a short summary.
 *
 *  - `scope="due"`  → today's scheduled prayers (`isPrayerDueToday`), plus up to
 *                     1–2 gentle nudges for active prayers not prayed in 14+ days.
 *  - `scope="all"`  → every active prayer, least recently prayed first.
 *
 * The queue is fixed when the session opens (or when the user picks a category),
 * so praying for one prayer (which changes `lastPrayedAt`) never reshuffles what
 * comes next.
 */
import { useEffect, useMemo, useState } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useLiveQuery } from "dexie-react-hooks";
import {
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HandHeart,
  MessageSquarePlus,
  Sparkles,
  X,
} from "lucide-react";
import { db, uid, type Prayer, type PrayerUpdate } from "@/db";
import { markAnswered, prayedFor, updatePrayer } from "@/db/repos";
import { loadChapterFor, translationById, verses as chapterVerses } from "@/data/bible";
import { collapseOsisRanges, type CollapsedOsisChip } from "@/lib/verseLink";
import {
  daysSinceLastPrayed,
  formatCadenceLabel,
  isPrayerDueToday,
  pickGentleNudges,
} from "@/lib/prayerCadence";
import { useUI } from "@/store/ui";
import { Button, Textarea } from "@/components/ui";
import { showUndoToast, useBackGuard } from "@/components/confirm";
import { cn } from "@/lib/cn";

export type PrayThroughScope = "due" | "all";
type Outcome = "prayed" | "answered" | "skipped";

export interface PrayThroughBuildOptions {
  category?: string | null;
  includeNudges?: boolean;
  now?: number;
}

/** Build the ordered queue and mark any gentle 14+ day nudges appended to "due". */
export function buildPrayThroughQueue(
  prayers: Prayer[],
  scope: PrayThroughScope,
  opts: PrayThroughBuildOptions = {},
): { prayers: Prayer[]; nudgeIds: Set<string> } {
  const now = opts.now ?? Date.now();
  const cat = opts.category ?? null;
  const scoped = cat ? prayers.filter((p) => p.category === cat) : prayers;
  const pool = scoped.filter((p) => (scope === "due" ? isPrayerDueToday(p, now) : p.status === "active"));
  const ordered = pool.sort(
    (a, b) => (a.lastPrayedAt ?? 0) - (b.lastPrayedAt ?? 0) || a.createdAt - b.createdAt,
  );
  const nudgeIds = new Set<string>();
  if (scope === "due" && opts.includeNudges !== false) {
    const dueIds = new Set(ordered.map((p) => p.id));
    const nudges = pickGentleNudges(scoped, dueIds, now, 2, 14);
    for (const n of nudges) {
      nudgeIds.add(n.id);
      ordered.push(n);
    }
  }
  return { prayers: ordered, nudgeIds };
}

/** Prayers for a session, in the order they will be shown. */
export function prayThroughQueue(
  prayers: Prayer[],
  scope: PrayThroughScope,
  opts?: PrayThroughBuildOptions,
): Prayer[] {
  return buildPrayThroughQueue(prayers, scope, opts).prayers;
}

/** Live counts for the entry points: due today, and all active. */
export function usePrayThroughCounts(
  category?: string | null,
): { due: number; active: number } | undefined {
  return useLiveQuery(async () => {
    const activeAll = await db.prayers.where("status").equals("active").toArray();
    const active = category ? activeAll.filter((p) => p.category === category) : activeAll;
    return { due: active.filter((p) => isPrayerDueToday(p)).length, active: active.length };
  }, [category ?? ""]);
}

function catLabel(c: string) {
  return c.charAt(0).toUpperCase() + c.slice(1);
}

function shortDayMonth(ts: number) {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/* --------------------------------- entry point -------------------------------- */

/**
 * A button that opens a pray-through session. Shows today's due count when there
 * is one; otherwise offers to pray through every active prayer. Renders nothing
 * when there are no active prayers.
 */
export function PrayThroughButton({
  className,
  variant = "banner",
  category = null,
}: {
  className?: string;
  /** "banner" is a full-width card row; "button" is a compact button. */
  variant?: "banner" | "button";
  /** Optional active category filter from the Prayers page. */
  category?: string | null;
}) {
  const counts = usePrayThroughCounts(category);
  const [session, setSession] = useState<PrayThroughScope | null>(null);
  if (!counts || counts.active === 0) return null;
  const scope: PrayThroughScope = counts.due > 0 ? "due" : "all";
  const n = scope === "due" ? counts.due : counts.active;
  const catText = category ? `${catLabel(category)} ` : "";

  const label =
    scope === "due"
      ? `${n} ${catText}prayer${n === 1 ? "" : "s"} for today`
      : `Pray through your ${n} active ${catText}prayer${n === 1 ? "" : "s"}`;

  return (
    <>
      {variant === "banner" ? (
        <button
          type="button"
          data-testid="pray-through-start"
          onClick={() => setSession(scope)}
          className={cn(
            "flex min-h-[52px] w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
            scope === "due"
              ? "border-primary/40 bg-primary/10 hover:bg-primary/15"
              : "border-border bg-card hover:bg-accent",
            className,
          )}
        >
          <HandHeart size={20} className="shrink-0 text-primary-700 dark:text-primary-400" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold">{label}</span>
            <span className="block text-xs text-muted-foreground">
              One at a time, without distraction.
            </span>
          </span>
          <span className="shrink-0 whitespace-nowrap text-sm font-medium text-primary-700 dark:text-primary-300">
            Pray through →
          </span>
        </button>
      ) : (
        <Button
          variant="outline"
          data-testid="pray-through-start"
          className={cn("whitespace-nowrap", className)}
          onClick={() => setSession(scope)}
        >
          <HandHeart size={16} /> Pray through{scope === "due" ? ` (${n})` : ""}
        </Button>
      )}
      {session && (
        <PrayerSession
          scope={session}
          initialCategory={category}
          onClose={() => setSession(null)}
        />
      )}
    </>
  );
}

/* ----------------------------------- session ---------------------------------- */

export function PrayerSession({
  scope,
  initialCategory = null,
  onClose,
}: {
  scope: PrayThroughScope;
  initialCategory?: string | null;
  onClose: () => void;
}) {
  const translation = useUI((s) => s.translation);
  const [category, setCategory] = useState<string | null>(initialCategory);
  const [availableCats, setAvailableCats] = useState<string[]>([]);
  const [queue, setQueue] = useState<string[] | null>(null);
  const [nudgeIds, setNudgeIds] = useState<Set<string>>(() => new Set());
  const [index, setIndex] = useState(0);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [answering, setAnswering] = useState(false);
  const [note, setNote] = useState("");
  const [addingUpdate, setAddingUpdate] = useState(false);
  const [updateText, setUpdateText] = useState("");
  const [showAllUpdates, setShowAllUpdates] = useState(false);
  const [busy, setBusy] = useState(false);
  const [ended, setEnded] = useState(false);

  // Fix the queue once when the session opens or the user switches category filter.
  useEffect(() => {
    let live = true;
    void db.prayers.toArray().then((all) => {
      if (!live) return;
      const activeCats = [...new Set(all.filter((p) => p.status === "active").map((p) => p.category))].sort();
      setAvailableCats(activeCats);
      const built = buildPrayThroughQueue(all, scope, { category, includeNudges: scope === "due" });
      setQueue(built.prayers.map((p) => p.id));
      setNudgeIds(built.nudgeIds);
      setIndex(0);
      setAnswering(false);
      setAddingUpdate(false);
      setUpdateText("");
      setShowAllUpdates(false);
      setEnded(false);
    });
    return () => {
      live = false;
    };
  }, [scope, category]);

  const currentId = queue && !ended ? queue[index] : undefined;
  const current = useLiveQuery(() => (currentId ? db.prayers.get(currentId) : undefined), [currentId]);
  const done = queue !== null && (ended || index >= queue.length);
  const acted = Object.keys(outcomes).length > 0;

  function advance(outcome: Outcome) {
    if (!currentId) return;
    setOutcomes((o) => ({ ...o, [currentId]: outcome }));
    setAnswering(false);
    setNote("");
    setAddingUpdate(false);
    setUpdateText("");
    setShowAllUpdates(false);
    setIndex((i) => i + 1);
  }

  async function onPrayed() {
    if (!currentId || busy) return;
    setBusy(true);
    try {
      await prayedFor(currentId);
      advance("prayed");
    } finally {
      setBusy(false);
    }
  }

  async function onAnswered() {
    if (!currentId || busy) return;
    setBusy(true);
    try {
      await markAnswered(currentId, note);
      advance("answered");
    } finally {
      setBusy(false);
    }
  }

  async function onSaveUpdate() {
    if (!current || !updateText.trim() || busy) return;
    setBusy(true);
    try {
      const next: PrayerUpdate[] = [
        ...(current.updates ?? []),
        { id: uid(), at: Date.now(), text: updateText.trim() },
      ];
      await updatePrayer(current.id, { updates: next });
      setUpdateText("");
      setAddingUpdate(false);
      showUndoToast({ message: "Update added" });
    } finally {
      setBusy(false);
    }
  }

  /** Escape, the close button and Android back all land here. */
  function requestEnd(): boolean {
    if (addingUpdate) {
      setAddingUpdate(false);
      return true;
    }
    if (answering) {
      setAnswering(false);
      return true;
    }
    if (!done && acted) {
      setEnded(true); // show what was prayed before leaving
      return true;
    }
    onClose();
    return false;
  }
  useBackGuard(true, requestEnd);

  const total = queue?.length ?? 0;
  const summary = useMemo(() => {
    const vals = Object.values(outcomes);
    return {
      prayed: vals.filter((v) => v === "prayed").length,
      answered: vals.filter((v) => v === "answered").length,
      skipped: vals.filter((v) => v === "skipped").length,
      left: Math.max(0, total - vals.length),
    };
  }, [outcomes, total]);

  const sortedUpdates = useMemo(
    () => [...(current?.updates ?? [])].sort((a, b) => b.at - a.at),
    [current?.updates],
  );
  const isNudge = current ? nudgeIds.has(current.id) : false;
  const cadenceLabel = current ? formatCadenceLabel(current) : "";

  return (
    <DialogPrimitive.Root open onOpenChange={(o) => !o && requestEnd()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          data-testid="pray-through"
          aria-describedby={undefined}
          onPointerDownOutside={(e) => e.preventDefault()}
          className="fixed inset-0 z-[55] flex flex-col bg-background pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] animate-fade-in"
        >
          {/* a soft dawn wash behind the top of the screen */}
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-80 bg-gradient-to-b from-primary-100/70 to-transparent dark:from-primary-900/30"
          />
          {/* top bar */}
          <div className="relative flex flex-wrap items-center gap-2 px-4 py-3">
            <DialogPrimitive.Close
              aria-label={done ? "Close" : "End session"}
              className="inline-flex h-11 w-11 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X size={20} />
            </DialogPrimitive.Close>
            <DialogPrimitive.Title className="text-sm font-medium text-muted-foreground">
              {scope === "due" ? "Today's prayers" : "Pray through"}
            </DialogPrimitive.Title>
            {availableCats.length > 1 && !done && (
              <select
                aria-label="Filter pray-through by category"
                value={category ?? ""}
                onChange={(e) => setCategory(e.target.value || null)}
                className="h-8 rounded-full border border-border bg-card/80 px-2.5 text-xs text-foreground [@media(pointer:coarse)]:h-10"
              >
                <option value="">All categories</option>
                {availableCats.map((c) => (
                  <option key={c} value={c}>
                    {catLabel(c)}
                  </option>
                ))}
              </select>
            )}
            {!done && total > 0 && (
              <span className="ml-auto text-sm tabular-nums text-muted-foreground" data-testid="pray-through-progress">
                {Math.min(index + 1, total)} of {total}
              </span>
            )}
          </div>
          {!done && total > 0 && (
            <div className="relative mx-4 h-1 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-500"
                style={{ width: `${(index / total) * 100}%` }}
              />
            </div>
          )}

          <div className="relative flex flex-1 items-center justify-center overflow-y-auto px-5 py-6">
            <div className="w-full max-w-xl">
              {queue === null ? null : done || total === 0 ? (
                <Summary total={total} summary={summary} onClose={onClose} />
              ) : current ? (
                <div key={current.id} className="animate-fade-in">
                  <div className="mb-3 flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-primary-700 dark:text-primary-300">
                      {catLabel(current.category)}
                    </span>
                    {cadenceLabel && !isNudge && (
                      <span className="rounded-full border border-border bg-card/70 px-2 py-0.5 text-[11px] text-muted-foreground">
                        {cadenceLabel}
                      </span>
                    )}
                    {isNudge && (
                      <span
                        data-testid="pray-through-nudge"
                        className="rounded-full border border-amber-400/50 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300"
                      >
                        Quiet nudge · {daysSinceLastPrayed(current)} days since last prayed
                      </span>
                    )}
                  </div>
                  <h2 className="text-2xl font-semibold leading-snug sm:text-3xl" data-testid="pray-through-title">
                    {current.title}
                  </h2>
                  {current.body && (
                    <p className="mt-4 whitespace-pre-line text-base leading-relaxed text-muted-foreground">
                      {current.body}
                    </p>
                  )}

                  {/* Live offline Merriweather scripture promises */}
                  {current.linkedOsis.length > 0 && (
                    <PrayThroughScripture osisList={current.linkedOsis} translationId={translation} />
                  )}

                  {/* Updates / milestones seen so far */}
                  {sortedUpdates.length > 0 && (
                    <div className="mt-4 rounded-lg border border-border/80 bg-card/60 px-3.5 py-2.5">
                      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                        <span className="font-semibold uppercase tracking-wide">
                          {sortedUpdates.length === 1 ? "Latest update" : `${sortedUpdates.length} updates`}
                        </span>
                        {sortedUpdates.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setShowAllUpdates((v) => !v)}
                            className="inline-flex items-center gap-0.5 text-primary-700 hover:underline dark:text-primary-300"
                          >
                            {showAllUpdates ? (
                              <>
                                Show latest <ChevronUp size={13} />
                              </>
                            ) : (
                              <>
                                Show all <ChevronDown size={13} />
                              </>
                            )}
                          </button>
                        )}
                      </div>
                      <ul className="mt-1.5 space-y-1.5 text-sm">
                        {(showAllUpdates ? [...sortedUpdates].reverse() : sortedUpdates.slice(0, 1)).map((u) => (
                          <li key={u.id} className="leading-snug text-foreground/90">
                            <span className="mr-1.5 text-xs font-medium text-primary-700 dark:text-primary-400">
                              {shortDayMonth(u.at)}
                            </span>
                            {u.text}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span>
                      {current.prayedCount === 0
                        ? "First time praying this here."
                        : `Prayed ${current.prayedCount} ${current.prayedCount === 1 ? "time" : "times"} before`}
                      {current.lastPrayedAt ? ` · last on ${new Date(current.lastPrayedAt).toLocaleDateString()}` : ""}
                    </span>
                    {!answering && !addingUpdate && (
                      <button
                        type="button"
                        data-testid="pray-through-add-update"
                        onClick={() => setAddingUpdate(true)}
                        className="inline-flex min-h-[28px] items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-0.5 text-xs font-medium text-muted-foreground hover:border-primary/40 hover:text-foreground [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3"
                      >
                        <MessageSquarePlus size={12} /> Add update
                      </button>
                    )}
                  </div>

                  {/* Quick mid-prayer dated update composer */}
                  {addingUpdate && (
                    <div className="mt-4 space-y-2.5 rounded-lg border border-primary/30 bg-card p-3.5">
                      <label htmlFor="pt-update" className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Record a quick update
                      </label>
                      <Textarea
                        id="pt-update"
                        autoFocus
                        rows={3}
                        value={updateText}
                        onChange={(e) => setUpdateText(e.target.value)}
                        placeholder="A fresh development, encouragement, or next step…"
                      />
                      <div className="flex justify-end gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setAddingUpdate(false);
                            setUpdateText("");
                          }}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          disabled={!updateText.trim() || busy}
                          onClick={() => void onSaveUpdate()}
                        >
                          Save update
                        </Button>
                      </div>
                    </div>
                  )}

                  {answering ? (
                    <div className="mt-8 space-y-3">
                      <label htmlFor="pt-answer" className="block text-sm font-medium">
                        How did God answer?
                      </label>
                      <Textarea
                        id="pt-answer"
                        autoFocus
                        rows={4}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Write it down so you can remember what He has done."
                      />
                      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                        <Button variant="ghost" className="h-12" onClick={() => setAnswering(false)}>
                          Back
                        </Button>
                        <Button variant="success" className="h-12" disabled={busy} onClick={() => void onAnswered()}>
                          <CheckCircle2 size={18} /> Mark answered
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-8 grid gap-2 sm:grid-cols-[1fr_auto_auto]">
                      <Button className="h-14 text-base" disabled={busy} onClick={() => void onPrayed()}>
                        <HandHeart size={18} /> Prayed
                      </Button>
                      <Button
                        variant="outline"
                        className="h-14 border-success/40 text-success hover:bg-success/10"
                        onClick={() => {
                          setAddingUpdate(false);
                          setAnswering(true);
                        }}
                      >
                        <CheckCircle2 size={18} /> Answered…
                      </Button>
                      <Button variant="ghost" className="h-14" onClick={() => advance("skipped")}>
                        Skip
                      </Button>
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/* ----------------------------- live serif scripture --------------------------- */

interface ResolvedPassage {
  chip: CollapsedOsisChip;
  verses: { n: number; text: string }[];
  translationShort: string;
}

function PrayThroughScripture({
  osisList,
  translationId,
}: {
  osisList: string[];
  translationId: string;
}) {
  const chips = useMemo(() => collapseOsisRanges(osisList), [osisList]);
  const [resolved, setResolved] = useState<ResolvedPassage[] | null>(null);
  const chipsKey = chips.map((c) => `${c.key}-${c.verseEnd ?? ""}`).join("|");

  useEffect(() => {
    let alive = true;
    setResolved(null);
    const chosenShort = translationById(translationId)?.short ?? "BSB";
    Promise.all(
      chips.map(async (chip): Promise<ResolvedPassage> => {
        if (!chip.ho || !chip.chapter) {
          return { chip, verses: [], translationShort: chosenShort };
        }
        const res = await loadChapterFor(translationId, chip.ho, chip.chapter);
        const chapterData =
          res.chapter ??
          (translationId !== "BSB"
            ? (await loadChapterFor("BSB", chip.ho, chip.chapter)).chapter
            : null);
        const short = res.chapter ? chosenShort : "BSB";
        if (!chapterData) return { chip, verses: [], translationShort: short };
        const all = chapterVerses(chapterData);
        const start = chip.verseStart;
        const end = chip.verseEnd ?? chip.verseStart;
        const picked =
          start == null
            ? all.slice(0, 6)
            : all.filter((v) => v.n >= start && v.n <= (end ?? start));
        return { chip, verses: picked, translationShort: short };
      }),
    ).then((items) => {
      if (alive) setResolved(items);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chipsKey, translationId]);

  if (!chips.length) return null;

  return (
    <div className="mt-5 space-y-2.5" data-testid="pray-through-scripture">
      {resolved === null ? (
        <div className="flex flex-wrap gap-1.5">
          {chips.map((c) => (
            <span
              key={c.key}
              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs text-primary-700 dark:text-primary-300"
            >
              <BookOpen size={11} /> {c.label}
            </span>
          ))}
        </div>
      ) : (
        resolved.map((p) => (
          <blockquote
            key={p.chip.key}
            className="rounded-r-lg border-l-2 border-primary/50 bg-primary/5 px-4 py-3"
          >
            {p.verses.length > 0 ? (
              <p className="font-serif text-[15px] leading-relaxed text-foreground/90">
                {p.verses.map((v, i) => (
                  <span key={v.n}>
                    {i > 0 && " "}
                    {p.verses.length > 1 && (
                      <sup className="mr-0.5 font-sans text-[10px] font-semibold text-primary-700 dark:text-primary-400">
                        {v.n}
                      </sup>
                    )}
                    {v.text}
                  </span>
                ))}
              </p>
            ) : null}
            <footer className="mt-1.5 flex items-center gap-1.5 font-sans text-xs font-medium text-primary-700 dark:text-primary-300">
              <BookOpen size={12} className="shrink-0" />
              <span>{p.chip.label}</span>
              <span className="font-normal text-muted-foreground">· {p.translationShort}</span>
            </footer>
          </blockquote>
        ))
      )}
    </div>
  );
}

function Summary({
  total,
  summary,
  onClose,
}: {
  total: number;
  summary: { prayed: number; answered: number; skipped: number; left: number };
  onClose: () => void;
}) {
  if (total === 0) {
    return (
      <div className="text-center" data-testid="pray-through-summary">
        <HandHeart size={36} className="mx-auto text-primary-500" />
        <p className="mt-4 text-lg font-semibold">Nothing is waiting today</p>
        <p className="mt-2 text-sm text-muted-foreground">You have prayed for everything on today's list.</p>
        <Button className="mt-8 h-12 px-8" onClick={onClose}>
          Close
        </Button>
      </div>
    );
  }
  const parts: string[] = [];
  if (summary.prayed) parts.push(`You prayed for ${summary.prayed} ${summary.prayed === 1 ? "request" : "requests"}.`);
  if (summary.answered)
    parts.push(`${summary.answered} ${summary.answered === 1 ? "prayer was" : "prayers were"} marked answered — praise God.`);
  if (summary.skipped) parts.push(`${summary.skipped} skipped for now.`);
  if (summary.left) parts.push(`${summary.left} left for later.`);
  return (
    <div className="text-center" data-testid="pray-through-summary">
      <Sparkles size={36} className="mx-auto text-primary-500" />
      <p className="mt-4 text-xl font-semibold">Amen.</p>
      <p className="mx-auto mt-3 max-w-md text-base leading-relaxed text-muted-foreground">
        {parts.length ? parts.join(" ") : "You ended before praying for any of these. They'll be here when you're ready."}
      </p>
      <blockquote className="mx-auto mt-8 max-w-md font-serif text-base italic leading-relaxed text-foreground/80">
        “Be anxious for nothing, but in everything, by prayer and petition, with thanksgiving, present your
        requests to God. And the peace of God, which surpasses all understanding, will guard your hearts and your
        minds in Christ Jesus.”
        <footer className="mt-2 font-sans text-xs not-italic text-muted-foreground">Philippians 4:6–7</footer>
      </blockquote>
      <Button className="mt-8 h-12 px-8" onClick={onClose} data-testid="pray-through-done">
        Done
      </Button>
    </div>
  );
}
