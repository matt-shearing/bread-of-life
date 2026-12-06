import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import { ArrowLeft, BookOpen, Check, CheckCircle2, Eye, EyeOff, Play, Plus, RotateCcw, Star, Trash2 } from "lucide-react";
import { db } from "@/db";
import { addCustomPlan, deleteCustomPlan, setDayDone, startPlan, resetPlan } from "@/db/repos";
import { buildReadingRange, getPlans, type Plan } from "@/data/plans";
import { BOOKS, refRange } from "@/lib/osis";
import { useUI } from "@/store/ui";
import { Badge, Button, Card, Dialog, DialogContent, DialogDescription, DialogTitle, Input, PageHeader } from "@/components/ui";
import { cn } from "@/lib/cn";

function firstIncomplete(total: number, done: number[]): number {
  const set = new Set(done);
  for (let i = 0; i < total; i++) if (!set.has(i)) return i;
  return total; // finished
}

export function PlansPage() {
  const [builtins, setBuiltins] = useState<Plan[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const progress = useLiveQuery(() => db.plans.toArray(), [], []);
  const customs = useLiveQuery(() => db.customPlans.orderBy("createdAt").reverse().toArray(), [], []);

  useEffect(() => {
    getPlans().then(setBuiltins);
  }, []);

  const customPlans: Plan[] = (customs ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    description: c.description,
    days: c.days,
  }));
  const customIds = new Set((customs ?? []).map((c) => c.id));
  const plans = [...customPlans, ...builtins];

  const byId = useMemo(() => new Map((progress ?? []).map((p) => [p.planId, p])), [progress]);
  const selected = plans.find((p) => p.id === selectedId) ?? null;

  if (selected) {
    return (
      <PlanDetail
        key={selected.id}
        plan={selected}
        completed={byId.get(selected.id)?.completedDays ?? []}
        started={byId.has(selected.id)}
        isCustom={customIds.has(selected.id)}
        onBack={() => setSelectedId(null)}
        onDelete={() => {
          deleteCustomPlan(selected.id);
          setSelectedId(null);
        }}
      />
    );
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-6 md:px-8 md:py-8">
        <PageHeader
          title="Reading Plans"
          subtitle="Build a rhythm in the Word. Progress is tracked by chapters read — never by the clock — so you can’t fall behind."
          actions={
            <Button onClick={() => setCreating(true)}>
              <Plus size={16} /> Create plan
            </Button>
          }
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {plans.map((p) => {
            const done = byId.get(p.id)?.completedDays.length ?? 0;
            const pct = Math.round((done / p.days.length) * 100);
            return (
              <button
                type="button"
                key={p.id}
                className="rounded-lg border border-border bg-card p-5 text-left text-card-foreground shadow-card transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setSelectedId(p.id)}
              >
                <div className="flex items-start justify-between gap-2">
                  <h3 className="text-lg font-semibold">{p.name}</h3>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {customIds.has(p.id) && <Badge className="text-muted-foreground">Custom</Badge>}
                    {byId.has(p.id) && (
                      <Badge className="border-primary/30 text-primary-700 dark:text-primary-300">{pct}%</Badge>
                    )}
                  </div>
                </div>
                <p className="mt-1 text-sm text-muted-foreground">{p.description}</p>
                <div className="mt-3 flex items-center gap-2">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                    <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {done}/{p.days.length}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
      {creating && <CreatePlanDialog onClose={() => setCreating(false)} />}
    </div>
  );
}

function PlanDetail({
  plan,
  completed,
  started,
  isCustom,
  onBack,
  onDelete,
}: {
  plan: Plan;
  completed: number[];
  started: boolean;
  isCustom: boolean;
  onBack: () => void;
  onDelete: () => void;
}) {
  const navigate = useNavigate();
  const { activePlanId, setActivePlan } = useUI();
  const doneSet = new Set(completed);
  const today = firstIncomplete(plan.days.length, completed);
  const isActive = activePlanId === plan.id;
  const [hideCompleted, setHideCompleted] = useState(false);
  const nextUpRef = useRef<HTMLDivElement | null>(null);
  const scrolledRef = useRef(false);

  // Auto-scroll to the "Next up" day card on mount/expand when progress is past Day 1.
  useEffect(() => {
    if (scrolledRef.current || today <= 0 || today >= plan.days.length) return;
    const el = nextUpRef.current;
    if (!el) return;
    scrolledRef.current = true;
    const raf = requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [today, plan.days.length]);

  async function makeActive() {
    await startPlan(plan.id);
    setActivePlan(plan.id);
  }

  const visibleDays = plan.days
    .map((readings, day) => ({ readings, day, isDone: doneSet.has(day) }))
    .filter((d) => !hideCompleted || !d.isDone);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-6 md:px-8 md:py-8">
        <Button variant="ghost" size="sm" className="mb-4 -ml-2" onClick={onBack}>
          <ArrowLeft size={16} /> All plans
        </Button>

        <PageHeader
          title={plan.name}
          subtitle={
            <>
              <p>{plan.description}</p>
              <p className="mt-1 text-xs">
                {completed.length} of {plan.days.length} days complete
                {today < plan.days.length ? ` · next up: Day ${today + 1}` : " · finished 🎉"}
              </p>
            </>
          }
          actions={
            <>
              {today < plan.days.length && (
                <Button
                  size="sm"
                  onClick={async () => {
                    await makeActive();
                    navigate(`/guided/${plan.id}/${today}`);
                  }}
                >
                  <Play size={15} /> Start today's reading
                </Button>
              )}
              <Button variant={isActive ? "secondary" : "outline"} size="sm" onClick={makeActive}>
                <Star size={15} /> {isActive ? "Active plan" : "Set as active"}
              </Button>
              {started && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    resetPlan(plan.id);
                    if (isActive) setActivePlan(null);
                  }}
                >
                  <RotateCcw size={15} /> Reset
                </Button>
              )}
              {isCustom && (
                <Button variant="ghost" size="sm" onClick={onDelete}>
                  <Trash2 size={15} /> Delete plan
                </Button>
              )}
            </>
          }
        />

        {completed.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {hideCompleted
                ? `Showing ${visibleDays.length} remaining ${visibleDays.length === 1 ? "day" : "days"}`
                : `${plan.days.length} days total`}
            </span>
            <Button
              variant="ghost"
              size="sm"
              aria-pressed={hideCompleted}
              onClick={() => setHideCompleted((v) => !v)}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:h-11"
            >
              {hideCompleted ? <Eye size={14} aria-hidden /> : <EyeOff size={14} aria-hidden />}
              {hideCompleted ? `Show completed days (${completed.length})` : "Hide completed days"}
            </Button>
          </div>
        )}

        {visibleDays.length === 0 ? (
          <Card className="p-6 text-center text-sm text-muted-foreground">
            <p>All {plan.days.length} days are complete.</p>
            <Button variant="ghost" size="sm" className="mt-2" onClick={() => setHideCompleted(false)}>
              Show completed days
            </Button>
          </Card>
        ) : (
          <div className="space-y-2">
            {visibleDays.map(({ readings, day, isDone }) => {
              const isNextUp = day === today;
              return (
                <div key={day} ref={isNextUp ? nextUpRef : undefined}>
                  <Card
                    data-testid={isNextUp ? "plan-next-up" : undefined}
                    className={cn(
                      "flex items-center gap-3 p-3",
                      isNextUp && "border-primary/50 bg-primary/5",
                      isDone && "opacity-70",
                    )}
                  >
                    <button
                      onClick={() => setDayDone(plan.id, day, !isDone)}
                      aria-label={isDone ? "Mark not done" : "Mark done"}
                      className={cn(
                        "relative flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2 after:absolute after:-inset-2 after:content-['']",
                        isDone ? "border-success bg-success text-success-foreground" : "border-border",
                      )}
                    >
                      {isDone && <Check size={15} />}
                    </button>
                    <div className="w-14 shrink-0 text-sm font-semibold text-muted-foreground">Day {day + 1}</div>
                    <div className="flex flex-1 flex-wrap gap-1.5">
                      {readings.map((r, i) => (
                        <button
                          key={i}
                          onClick={() => navigate(`/guided/${plan.id}/${day}?reading=${i}`)}
                          className="rounded-md border border-border px-2 py-1 text-sm hover:border-primary/40 hover:bg-accent [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-3"
                        >
                          {refRange(r.ho, r.chapter, r.vStart, r.vEnd)}
                        </button>
                      ))}
                    </div>
                    {isNextUp && !isDone && (
                      <span className="hidden shrink-0 items-center gap-1 text-xs font-medium text-primary-700 dark:text-primary-400 sm:flex">
                        <BookOpen size={13} /> Next up
                      </span>
                    )}
                    {isDone && <CheckCircle2 size={16} className="shrink-0 text-success" />}
                  </Card>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function CreatePlanDialog({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [startHo, setStartHo] = useState("MAT");
  const [endHo, setEndHo] = useState("JHN");
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const selectCls = "mt-1 h-10 w-full rounded-md border border-input bg-background px-2 text-sm";

  async function create() {
    setBusy(true);
    const dayBuckets = await buildReadingRange(startHo, endHo, days);
    const sName = BOOKS.find((b) => b.ho === startHo)?.name ?? startHo;
    const eName = BOOKS.find((b) => b.ho === endHo)?.name ?? endHo;
    const range = startHo === endHo ? sName : `${sName}–${eName}`;
    await addCustomPlan(name || range, `${range} in ${dayBuckets.length} days`, dayBuckets);
    setBusy(false);
    onClose();
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>Create a reading plan</DialogTitle>
        <DialogDescription>Choose a book range and how many days to spread it over.</DialogDescription>
        <Input aria-label="Plan name (optional)" placeholder="Plan name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <div className="grid grid-cols-2 gap-2">
          <label className="text-sm text-muted-foreground">
            From
            <select className={selectCls} value={startHo} onChange={(e) => setStartHo(e.target.value)}>
              {BOOKS.map((b) => (
                <option key={b.ho} value={b.ho}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm text-muted-foreground">
            To
            <select className={selectCls} value={endHo} onChange={(e) => setEndHo(e.target.value)}>
              {BOOKS.map((b) => (
                <option key={b.ho} value={b.ho}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="text-sm text-muted-foreground">
          Days
          <Input
            type="number"
            min={1}
            value={days}
            onChange={(e) => setDays(Math.max(1, Number(e.target.value) || 1))}
            className="mt-1"
          />
        </label>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={create} disabled={busy}>
            Create plan
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
