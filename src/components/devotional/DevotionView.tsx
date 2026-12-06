import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { ArrowRight, BookHeart, BookOpen, CalendarCheck, Check, HandHeart, NotebookPen, Sunrise, Sunset } from "lucide-react";
import { db } from "@/db";
import { isDueToday, setDevotionDone } from "@/db/repos";
import { getAnyPlan, type Plan } from "@/data/plans";
import type { Devotional, DevotionDay, DevotionReading } from "@/data/devotional";
import { useUI } from "@/store/ui";
import { Button, Tabs } from "@/components/ui";
import { CaptureDialog } from "@/components/bible/CaptureDialog";
import { loadDraft, saveDraft } from "@/components/journal/drafts";
import { ListenButton } from "./ListenButton";
import { cn } from "@/lib/cn";
import { localDayKey } from "@/lib/day";
import { devotionDoneId } from "@/lib/devotionDone";

function labelIcon(label: string) {
  if (label === "Morning") return <Sunrise size={15} />;
  if (label === "Evening") return <Sunset size={15} />;
  return <BookHeart size={15} />;
}

/** Pull the opening verse quote from a devotional reading, stripped of outer quotation marks. */
function openingVerseText(text: string): string {
  const first = text.split(/\n\n+/)[0]?.trim() ?? "";
  return first.replace(/^[“"]+|[”"]+$/g, "").trim();
}

export function DevotionView({
  dev,
  dayKey,
  day,
  index,
  setIndex,
  onOpenVerse,
  onNavigate,
}: {
  dev: Devotional;
  dayKey: string;
  day: DevotionDay;
  index: number;
  setIndex: (i: number) => void;
  onOpenVerse: (e: DevotionReading) => void;
  /** Optional hook for modals (e.g. TodayCard) to close before navigating away. */
  onNavigate?: () => void;
}) {
  const navigate = useNavigate();
  const activePlanId = useUI((s) => s.activePlanId);
  const reading = day.readings[Math.min(index, day.readings.length - 1)];
  const doneId = devotionDoneId(dev.id, dayKey, index);
  const done = useLiveQuery(() => db.devotions.get(doneId), [doneId]);
  const isDone = !!done;
  const [capture, setCapture] = useState<"journal" | "prayer" | null>(null);

  // Quiet-time next steps shown gently once this devotional is marked complete.
  const [plan, setPlan] = useState<Plan | null>(null);
  useEffect(() => {
    let alive = true;
    if (isDone && activePlanId) {
      getAnyPlan(activePlanId).then((p) => {
        if (alive) setPlan(p ?? null);
      });
    } else {
      setPlan(null);
    }
    return () => {
      alive = false;
    };
  }, [isDone, activePlanId]);

  const planProg = useLiveQuery(
    async () => (isDone && activePlanId ? await db.plans.get(activePlanId) : undefined),
    [isDone, activePlanId],
  );
  const duePrayers = useLiveQuery(
    async () => {
      if (!isDone) return 0;
      const active = await db.prayers.where("status").equals("active").toArray();
      return active.filter(isDueToday).length;
    },
    [isDone],
    0,
  );

  let nextPlanDay: number | null = null;
  if (isDone && activePlanId && plan) {
    const completed = planProg?.completedDays ?? [];
    const doneSet = new Set(completed);
    const todayKey = localDayKey();
    const doneToday = Object.entries(planProg?.completedAt ?? {}).some(
      ([d, at]) => doneSet.has(Number(d)) && localDayKey(at) === todayKey,
    );
    if (!doneToday) {
      let next = 0;
      while (next < plan.days.length && doneSet.has(next)) next++;
      if (next < plan.days.length) nextPlanDay = next;
    }
  }

  function openCapture(mode: "journal" | "prayer") {
    if (reading.ho && reading.chapter) {
      setCapture(mode);
      return;
    }
    if (mode === "journal") {
      if (!loadDraft(null)) {
        const excerpt = openingVerseText(reading.text);
        saveDraft(null, {
          title: reading.ref ? `${reading.ref} · ${dev.name}` : dev.name,
          body: excerpt ? `<blockquote><p>${excerpt}</p></blockquote><p></p>` : "",
          tags: "devotional",
          linkedOsis: [],
        });
      }
      onNavigate?.();
      navigate("/journal?new=1");
    } else {
      onNavigate?.();
      navigate("/prayers?new=1");
    }
  }

  function go(path: string) {
    onNavigate?.();
    navigate(path);
  }

  const captureLabel = reading.ref ? `${reading.ref} · ${dev.name}` : dev.name;
  const verseExcerpt = openingVerseText(reading.text);
  const hasNextSteps = isDone && (nextPlanDay !== null || (duePrayers ?? 0) > 0);

  const body = (
    <>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        {reading.ref ? (
          <button
            onClick={() => onOpenVerse(reading)}
            disabled={!reading.ho}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-sm font-medium [@media(pointer:coarse)]:min-h-11",
              reading.ho
                ? "bg-primary/10 text-primary-700 hover:bg-primary/20 dark:text-primary-300"
                : "bg-muted text-muted-foreground",
            )}
          >
            <BookOpen size={14} />
            {reading.ref}
          </button>
        ) : (
          <span />
        )}
        <ListenButton devotionalId={dev.id} dayKey={dayKey} index={index} reading={reading} />
      </div>

      <div className="space-y-3 font-serif text-[15px] leading-relaxed text-foreground/90">
        {reading.text.split(/\n\n+/).map((p, i) => (
          <p key={i}>{p}</p>
        ))}
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button variant={isDone ? "secondary" : "success"} onClick={() => setDevotionDone(doneId, !isDone)}>
          <Check size={16} />
          {isDone ? "Completed" : "Mark complete"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => openCapture("journal")}>
          <NotebookPen size={15} aria-hidden /> Journal
        </Button>
        <Button variant="ghost" size="sm" onClick={() => openCapture("prayer")}>
          <HandHeart size={15} aria-hidden /> Pray
        </Button>
        <span className="ml-auto text-xs text-muted-foreground">
          {dev.name} · {dev.author} · Public Domain
        </span>
      </div>

      {hasNextSteps && (
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3.5 text-sm">
          <span className="text-xs font-medium text-muted-foreground">Continue your quiet time:</span>
          {nextPlanDay !== null && activePlanId && plan && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => go(`/guided/${activePlanId}/${nextPlanDay}`)}
            >
              <CalendarCheck size={14} aria-hidden />
              Day {nextPlanDay + 1} · {plan.name}
              <ArrowRight size={13} aria-hidden />
            </Button>
          )}
          {(duePrayers ?? 0) > 0 && (
            <Button variant="outline" size="sm" onClick={() => go("/prayers")}>
              <HandHeart size={14} aria-hidden />
              Prayer ({duePrayers} due)
              <ArrowRight size={13} aria-hidden />
            </Button>
          )}
        </div>
      )}

      {capture && reading.ho && reading.chapter && (
        <CaptureDialog
          key={`${capture}-${dayKey}-${index}`}
          mode={capture}
          ho={reading.ho}
          chapter={reading.chapter}
          verse={reading.verse ?? 1}
          verseText={verseExcerpt}
          label={captureLabel}
          onClose={() => setCapture(null)}
        />
      )}
    </>
  );

  // Morning and Evening are tabs over the one reading panel.
  if (day.readings.length < 2) return <div>{body}</div>;
  return (
    <Tabs
      label="Reading"
      value={String(index)}
      onValueChange={(v) => setIndex(Number(v))}
      listClassName="mb-4"
      tabs={day.readings.map((r, i) => ({ value: String(i), label: r.label || `Reading ${i + 1}`, icon: labelIcon(r.label) }))}
    >
      {body}
    </Tabs>
  );
}
