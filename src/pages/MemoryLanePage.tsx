import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { Brain, Check, Eye, Flame, Lightbulb, PenLine, Sparkles, Trash2 } from "lucide-react";
import { db, type MemoryCard } from "@/db";
import { addMemoryVerse, gradeReview, isMemorised, removeMemoryVerse, type Grade } from "@/db/repos";
import { getChapterFor } from "@/data/bible";
import { MEMORY_STARTERS } from "@/data/memoryStarters";
import { useUI } from "@/store/ui";
import { useOpenRef } from "@/lib/useOpenRef";
import { Button, Card, CardContent, PageHeader } from "@/components/ui";
import { showUndoToast } from "@/components/confirm";
import { cn } from "@/lib/cn";

const GRADES: { grade: Grade; key: string; label: string; hint: string; className: string }[] = [
  { grade: "again", key: "1", label: "Again", hint: "blanked out", className: "border-rose-300 text-rose-700 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-950/40" },
  { grade: "hard", key: "2", label: "Hard", hint: "a struggle", className: "border-amber-300 text-amber-700 hover:bg-amber-50 dark:text-amber-300 dark:hover:bg-amber-950/40" },
  { grade: "good", key: "3", label: "Good", hint: "got it", className: "border-sky-300 text-sky-700 hover:bg-sky-50 dark:text-sky-300 dark:hover:bg-sky-950/40" },
  { grade: "easy", key: "4", label: "Easy", hint: "effortless", className: "border-green-300 text-green-700 hover:bg-green-50 dark:text-green-300 dark:hover:bg-green-950/40" },
];

/** Keep only the first letter of each word (plus punctuation/whitespace) as a gentle recall cue. */
function firstLettersVerse(text: string): string {
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (!tok || /^\s+$/.test(tok)) return tok;
      const lead = tok.match(/^[^A-Za-z]*/)?.[0] ?? "";
      const trail = tok.match(/[^A-Za-z]*$/)?.[0] ?? "";
      const core = tok.slice(lead.length, tok.length - trail.length);
      if (!core) return tok;
      return `${lead}${core[0]}${"_".repeat(Math.max(0, core.length - 1))}${trail}`;
    })
    .join("");
}

/** Blank out ~1 in 3 of the longer words for a fill-in-the-blank test card. */
function blankVerse(text: string): { display: string; blanks: number } {
  const tokens = text.split(/(\s+)/); // keep whitespace tokens
  const wordIdx = tokens
    .map((t, i) => ({ t, i }))
    .filter((x) => /[A-Za-z]/.test(x.t) && x.t.replace(/[^A-Za-z]/g, "").length >= 4);
  if (!wordIdx.length) return { display: text, blanks: 0 };
  // Deterministic-ish spread: blank every 3rd eligible word (at least one).
  const chosen = new Set<number>();
  for (let k = 0; k < wordIdx.length; k += 3) chosen.add(wordIdx[k].i);
  const out = tokens.map((tok, i) => {
    if (!chosen.has(i)) return tok;
    const lead = tok.match(/^[^A-Za-z]*/)?.[0] ?? "";
    const trail = tok.match(/[^A-Za-z]*$/)?.[0] ?? "";
    const core = tok.slice(lead.length, tok.length - trail.length);
    return `${lead}${"_".repeat(Math.max(3, core.length))}${trail}`;
  });
  return { display: out.join(""), blanks: chosen.size };
}

export function MemoryLanePage() {
  const navigate = useNavigate();
  const openRef = useOpenRef();
  const { memoryStreak, recordMemoryReview } = useUI();
  const cards = useLiveQuery(() => db.memory.orderBy("dueAt").toArray(), [], undefined);

  // Session state — a local queue snapshotted when a review starts, so grading
  // (which reschedules dueAt) doesn't reshuffle the deck mid-session.
  const [queue, setQueue] = useState<MemoryCard[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [reviewedCount, setReviewedCount] = useState(0);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [done, setDone] = useState(false);
  const [addingStarters, setAddingStarters] = useState(false);

  // Snapshot `now` in state so `useMemo` only recomputes when cards change or the clock ticks.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const id = window.setInterval(tick, 60_000);
    const onVis = () => {
      if (document.visibilityState === "visible") tick();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  const due = useMemo(() => (cards ?? []).filter((c) => c.dueAt <= now), [cards, now]);

  function startReview() {
    if (!due.length) return;
    const shuffled = [...due].sort(() => Math.random() - 0.5);
    setQueue(shuffled);
    setSessionTotal(shuffled.length);
    setReviewedCount(0);
    setRevealed(false);
    setDone(false);
  }

  function exitReview() {
    setQueue(null);
    setDone(false);
    setNow(Date.now());
  }

  const grading = useRef(false);
  async function grade(g: Grade) {
    if (grading.current) return; // ignore a rapid second tap before the first resolves
    if (!queue || !queue.length) return;
    grading.current = true;
    try {
      const [current, ...rest] = queue;
      await gradeReview(current.id, g);
      setReviewedCount((c) => c + 1);
      setRevealed(false);
      if (g === "again") {
        // Relearn this session: send it to the back of the queue.
        setQueue([...rest, current]);
      } else if (rest.length) {
        setQueue(rest);
      } else {
        // Deck cleared.
        setQueue([]);
        setDone(true);
        setNow(Date.now());
        recordMemoryReview();
      }
    } finally {
      grading.current = false;
    }
  }

  async function addStarters() {
    setAddingStarters(true);
    try {
      for (const s of MEMORY_STARTERS) {
        const ch = await getChapterFor("BSB", s.ho, s.chapter);
        const item = ch?.items.find((it) => it.t === "v" && it.n === s.verse);
        if (item && item.t === "v") {
          await addMemoryVerse({ ho: s.ho, chapter: s.chapter, verse: s.verse, text: item.text, source: "starter" });
        }
      }
      setNow(Date.now());
    } catch (e) {
      console.warn("Adding starter verses failed", e);
    } finally {
      setAddingStarters(false);
    }
  }

  // ------------------------------- render -------------------------------

  if (cards === undefined) {
    return <div className="p-10 text-muted-foreground">Loading…</div>;
  }

  // Active review session.
  if (queue && (queue.length || done)) {
    const current = queue[0];
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto max-w-2xl px-4 py-6 md:px-8 md:py-10">
          <div className="mb-6 flex items-center justify-between">
            <button
              onClick={exitReview}
              className="text-sm text-muted-foreground hover:text-foreground"
            >
              ← Memory Lane
            </button>
            <StreakBadge streak={memoryStreak} />
          </div>

          {/* progress */}
          <div className="mb-6 h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${sessionTotal ? (reviewedCount / (reviewedCount + queue.length)) * 100 : 100}%` }}
            />
          </div>

          {done || !current ? (
            <SessionDone streak={memoryStreak} reviewed={reviewedCount} onBack={exitReview} />
          ) : (
            <ReviewCard
              key={`${current.id}-${reviewedCount}`}
              card={current}
              // A test card every 3rd review (deterministic within the session).
              test={reviewedCount % 3 === 2}
              revealed={revealed}
              onReveal={() => setRevealed(true)}
              onGrade={grade}
            />
          )}
        </div>
      </div>
    );
  }

  // Pool / overview.
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 py-6 md:px-8 md:py-8">
        <PageHeader
          icon={<Brain size={26} className="shrink-0 text-primary-700 dark:text-primary-400" aria-hidden />}
          title="Memory Lane"
          subtitle="Hide His word in your heart — a short daily review deck."
          actions={<StreakBadge streak={memoryStreak} />}
        />

        {cards.length === 0 ? (
          <Card className="p-8 text-center">
            <Brain size={40} className="mx-auto mb-3 text-primary-400" />
            <h2 className="font-serif text-xl font-semibold">Your memory pool is empty</h2>
            <p className="mx-auto mt-2 max-w-sm text-sm text-muted-foreground">
              Add verses as you read — tap a verse and choose <span className="font-medium">Memorise</span> — or
              start with a handful of classics.
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-2">
              <Button onClick={addStarters} disabled={addingStarters}>
                <Sparkles size={16} />
                {addingStarters ? "Adding…" : "Add starter verses"}
              </Button>
              <Button variant="outline" onClick={() => navigate("/bible")}>
                Open the Bible
              </Button>
            </div>
          </Card>
        ) : (
          <>
            <Card className="mb-6">
              <CardContent className="flex flex-col items-center gap-4 p-6 sm:flex-row sm:justify-between">
                <div>
                  <div className="text-2xl font-bold">
                    {due.length > 0 ? (
                      <>
                        {due.length} verse{due.length === 1 ? "" : "s"} due today
                      </>
                    ) : (
                      "All caught up 🎉"
                    )}
                  </div>
                  <div className="text-sm text-muted-foreground">
                    {cards.length} verse{cards.length === 1 ? "" : "s"} in your pool
                  </div>
                </div>
                <Button size="lg" onClick={startReview} disabled={!due.length}>
                  {due.length ? "Start review" : "Come back later"}
                </Button>
              </CardContent>
            </Card>

            <div className="space-y-2">
              {cards.map((c) => (
                <PoolRow
                  key={c.id}
                  card={c}
                  now={now}
                  onOpen={() => openRef(c.ho, c.chapter, c.verse, { path: "/memory", label: "Memory Lane" })}
                />
              ))}
            </div>

            <div className="mt-6 text-center">
              <Button variant="outline" size="sm" onClick={addStarters} disabled={addingStarters}>
                <Sparkles size={15} />
                {addingStarters ? "Adding…" : "Add starter verses"}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function StreakBadge({ streak }: { streak: number }) {
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-semibold",
        streak > 0
          ? "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700/50 dark:bg-amber-950/40 dark:text-amber-300"
          : "border-border text-muted-foreground",
      )}
    >
      <Flame size={16} className={streak > 0 ? "text-amber-500" : ""} />
      {streak} day{streak === 1 ? "" : "s"}
    </div>
  );
}

function ReviewCard({
  card,
  test,
  revealed,
  onReveal,
  onGrade,
}: {
  card: MemoryCard;
  test: boolean;
  revealed: boolean;
  onReveal: () => void;
  onGrade: (g: Grade) => void;
}) {
  const firstLetters = useMemo(() => firstLettersVerse(card.text), [card.text]);
  const blanked = useMemo(() => blankVerse(card.text), [card.text]);
  const isTest = test && blanked.blanks > 0;
  // Progressive hint ladder: 0 = prompt, 1 = first letters, 2 = fill-in-the-blanks.
  const [hintLevel, setHintLevel] = useState<0 | 1 | 2>(0);

  // Desktop keyboard shortcuts: Space to reveal, 1–4 to grade when revealed.
  const actionsRef = useRef({ revealed, onReveal, onGrade });
  actionsRef.current = { revealed, onReveal, onGrade };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest("input, textarea, select, [contenteditable]")) return;
      const { revealed: isRevealed, onReveal: reveal, onGrade: gradeCard } = actionsRef.current;
      if (!isRevealed) {
        if (e.key === " " || e.code === "Space") {
          if (target && target.closest("button, a")) return;
          e.preventDefault();
          reveal();
        }
        return;
      }
      const match = GRADES.find((g) => g.key === e.key);
      if (match) {
        e.preventDefault();
        gradeCard(match.grade);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const showBlanks = isTest || hintLevel === 2;
  const showFirstLetters = !isTest && hintLevel === 1;
  const nextHintLabel =
    isTest
      ? null
      : hintLevel === 0
        ? "Hint: First letters"
        : hintLevel === 1 && blanked.blanks > 0
          ? "Hint: Fill-in-the-blanks"
          : null;

  function stepHint() {
    if (hintLevel === 0) setHintLevel(1);
    else if (hintLevel === 1 && blanked.blanks > 0) setHintLevel(2);
  }

  return (
    <Card className="p-6 sm:p-8">
      <div className="mb-4 flex flex-wrap items-center justify-center gap-2 text-center">
        <span className="font-serif text-xl font-bold text-primary-700 dark:text-primary-300">{card.reference}</span>
        {showBlanks && !revealed && (
          <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary-700 dark:text-primary-300">
            <PenLine size={12} />
            fill the blanks
          </span>
        )}
        {showFirstLetters && !revealed && (
          <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary-700 dark:text-primary-300">
            <Lightbulb size={12} />
            first letters
          </span>
        )}
      </div>

      {!revealed ? (
        <div className="text-center">
          {showBlanks ? (
            <p className="mx-auto max-w-lg whitespace-pre-wrap font-serif text-lg leading-loose text-foreground/90">
              {blanked.display}
            </p>
          ) : showFirstLetters ? (
            <p className="mx-auto max-w-lg whitespace-pre-wrap font-serif text-lg leading-loose tracking-wide text-foreground/90">
              {firstLetters}
            </p>
          ) : (
            <p className="text-muted-foreground">Recall the verse from memory, then reveal it.</p>
          )}
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            {nextHintLabel && (
              <Button variant="outline" onClick={stepHint}>
                <Lightbulb size={16} />
                {nextHintLabel}
              </Button>
            )}
            <Button onClick={onReveal}>
              <Eye size={16} />
              Reveal verse
            </Button>
          </div>
          <p className="mt-3 hidden text-xs text-muted-foreground [@media(pointer:fine)]:block">
            Press <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[11px]">Space</kbd> to reveal
          </p>
        </div>
      ) : (
        <>
          <p className="mx-auto max-w-lg text-center font-serif text-lg leading-loose">{card.text}</p>
          <p className="mt-6 text-center text-sm text-muted-foreground">How well did you recall it?</p>
          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {GRADES.map((g) => (
              <button
                key={g.grade}
                onClick={() => onGrade(g.grade)}
                className={cn(
                  "flex flex-col items-center gap-0.5 rounded-lg border bg-background px-3 py-2.5 transition-colors [@media(pointer:coarse)]:min-h-[44px]",
                  g.className,
                )}
              >
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  {g.label}
                  <kbd className="hidden rounded border border-current/25 px-1 text-[10px] font-mono opacity-60 [@media(pointer:fine)]:inline">
                    {g.key}
                  </kbd>
                </span>
                <span className="text-[11px] opacity-70">{g.hint}</span>
              </button>
            ))}
          </div>
          <p className="mt-3 hidden text-center text-xs text-muted-foreground [@media(pointer:fine)]:block">
            Press <kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[11px]">1</kbd>–<kbd className="rounded border border-border bg-muted px-1 py-0.5 font-mono text-[11px]">4</kbd> to grade
          </p>
        </>
      )}
    </Card>
  );
}

function SessionDone({ streak, reviewed, onBack }: { streak: number; reviewed: number; onBack: () => void }) {
  return (
    <Card className="p-10 text-center">
      <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-primary/10">
        <Check size={32} className="text-primary-700 dark:text-primary-400" />
      </div>
      <h2 className="font-serif text-2xl font-bold">Well done!</h2>
      <p className="mt-2 text-muted-foreground">
        You reviewed {reviewed} verse{reviewed === 1 ? "" : "s"} today.
      </p>
      <div className="mt-4 flex items-center justify-center gap-2 text-amber-600 dark:text-amber-400">
        <Flame size={18} />
        <span className="font-semibold">{streak}-day streak</span>
      </div>
      <Button className="mt-6" onClick={onBack}>
        Back to Memory Lane
      </Button>
    </Card>
  );
}

function PoolRow({ card, now, onOpen }: { card: MemoryCard; now: number; onOpen: () => void }) {
  const mastered = isMemorised(card);
  const dueLabel =
    card.dueAt <= now
      ? "due now"
      : `due ${new Date(card.dueAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;

  async function remove() {
    const snapshot: MemoryCard = { ...card };
    await removeMemoryVerse(card.id);
    showUndoToast({
      message: `Removed ${card.reference} from Memory Lane`,
      onUndo: async () => {
        await db.memory.put(snapshot);
      },
    });
  }

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-card px-4 py-3">
      <button onClick={onOpen} className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-2">
          <span className="font-medium">{card.reference}</span>
          {mastered && (
            <span className="rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-semibold text-green-700 dark:bg-green-900/40 dark:text-green-300">
              memorised
            </span>
          )}
        </div>
        <div className="truncate text-sm text-muted-foreground">{card.text}</div>
      </button>
      <span className="shrink-0 text-xs text-muted-foreground">{dueLabel}</span>
      <button
        onClick={() => void remove()}
        aria-label="Remove from Memory Lane"
        className="flex shrink-0 items-center justify-center rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-destructive [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
      >
        <Trash2 size={16} />
      </button>
    </div>
  );
}
