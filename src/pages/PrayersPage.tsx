import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useLiveQuery } from "dexie-react-hooks";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  Archive,
  ArchiveRestore,
  ArrowUpDown,
  Bell,
  BellRing,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  HandHeart,
  MessageSquarePlus,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  db,
  uid,
  type JournalEntry,
  type Prayer,
  type PrayerCadence,
  type PrayerCategory,
  type PrayerUpdate,
} from "@/db";
import {
  addCustomPrayerCategory,
  addPrayer,
  archivePrayer,
  deletePrayer,
  getCustomPrayerCategories,
  linkJournalPrayer,
  markAnswered,
  prayedFor,
  removeCustomPrayerCategory,
  reopenPrayer,
  restorePrayer,
  toggleRemind,
  unlinkJournalPrayer,
  updatePrayer,
} from "@/db/repos";
import { syncNow, getSyncStatus } from "@/db/sync";
import {
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  PageHeader,
  Tabs,
  Textarea,
} from "@/components/ui";
import { cn } from "@/lib/cn";
import { localDayKey } from "@/lib/day";
import { collapseOsisRanges } from "@/lib/verseLink";
import { useOpenRef } from "@/lib/useOpenRef";
import { useUI } from "@/store/ui";
import {
  formatCadenceLabel,
  normalizeCadence,
  ordinal,
  resolveDayOfMonth,
  resolveDayOfWeek,
  WEEKDAY_SHORT,
} from "@/lib/prayerCadence";
import { VersePicker } from "@/components/bible/VersePicker";
import { COARSE_H, showUndoToast, useConfirm } from "@/components/confirm";
import { PrayThroughButton } from "@/components/prayers/PrayThrough";
import { entryTitle } from "@/components/journal/entryTitle";

type Tab = "active" | "answered" | "archived";
type SortMode = "newest" | "least-recent";

/** Touch screens get 44px targets; mouse users keep the compact size. */
const CHIP_TOUCH = "[@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-3.5";

function prayedToday(p: Prayer) {
  return !!p.lastPrayedAt && localDayKey(p.lastPrayedAt) === localDayKey();
}

function shortDayMonth(ts: number) {
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

const BUILTIN_CATEGORIES: { key: string; label: string }[] = [
  { key: "personal", label: "Personal" },
  { key: "family", label: "Family" },
  { key: "community", label: "Community" },
  { key: "thanksgiving", label: "Thanksgiving" },
  { key: "world", label: "World" },
];

const CAT_COLOR: Record<string, string> = {
  personal: "border-primary/40 text-primary-700 dark:text-primary-300",
  family: "border-rose-300 text-rose-600",
  community: "border-sky-300 text-sky-600",
  thanksgiving: "border-emerald-300 text-emerald-600",
  world: "border-violet-300 text-violet-600",
};

/** Built-ins get their signature colour; custom categories fall back to a warm neutral. */
function catColor(category: string): string {
  return CAT_COLOR[category] ?? "border-amber-300 text-amber-700 dark:text-amber-300";
}

/** Title-case a raw category key for display (custom ones are stored as typed). */
function catLabel(category: string): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

function daysSince(ts: number) {
  return Math.max(1, Math.round((Date.now() - ts) / 86_400_000));
}

const PULL_THRESHOLD = 64; // px pulled before a release triggers a sync
const PULL_MAX = 96;

export function PrayersPage() {
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>("active");
  const [categoryFilter, setCategoryFilter] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("newest");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Prayer | null>(null);
  const [answering, setAnswering] = useState<Prayer | null>(null);
  const { confirm, confirmElement } = useConfirm();
  // Guards against a double tap counting twice before the first write lands.
  const lastPrayedTap = useRef<Record<string, number>>({});
  const [params, setParams] = useSearchParams();
  const [focusId, setFocusId] = useState<string | null>(null);

  // Lightweight touch pull-to-refresh (mobile): pull down at the top to force a sync.
  const scrollRef = useRef<HTMLDivElement>(null);
  const pullStartY = useRef<number | null>(null);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const onTouchStart = (e: React.TouchEvent) => {
    const el = scrollRef.current;
    if (!el || el.scrollTop > 0 || refreshing) {
      pullStartY.current = null;
      return;
    }
    pullStartY.current = e.touches[0].clientY;
  };
  const onTouchMove = (e: React.TouchEvent) => {
    if (pullStartY.current == null) return;
    const dy = e.touches[0].clientY - pullStartY.current;
    setPull(dy > 0 ? Math.min(PULL_MAX, dy * 0.5) : 0);
  };
  const onTouchEnd = async () => {
    if (pullStartY.current == null) return;
    pullStartY.current = null;
    if (pull >= PULL_THRESHOLD && !refreshing) {
      if ((await getSyncStatus()).mode === "off") {
        setPull(0);
        return;
      }
      setRefreshing(true);
      setPull(PULL_THRESHOLD);
      try {
        await syncNow();
      } finally {
        setRefreshing(false);
        setPull(0);
      }
    } else {
      setPull(0);
    }
  };

  const prayers = useLiveQuery(() => db.prayers.orderBy("createdAt").reverse().toArray(), [], []);
  const customCategories = useLiveQuery(() => getCustomPrayerCategories(), [], []);

  // Deep-link: /prayers?new=1 opens the new-prayer dialog (the Ctrl+K palette's "New prayer").
  useEffect(() => {
    if (!params.get("new")) return;
    setAdding(true);
    params.delete("new");
    setParams(params, { replace: true });
  }, [params, setParams]);

  // Deep-link: /prayers?focus=<id> scrolls to and highlights that prayer (used by
  // cross-references from journal entries and the Bible study rail).
  useEffect(() => {
    const focus = params.get("focus");
    if (!focus) return;
    const target = prayers?.find((p) => p.id === focus);
    if (!target) return; // wait until prayers load
    setTab(target.status === "answered" ? "answered" : target.status === "archived" ? "archived" : "active");
    setCategoryFilter(null);
    setFocusId(focus);
    params.delete("focus");
    setParams(params, { replace: true });
    const t = setTimeout(() => {
      document.getElementById(`prayer-${focus}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    return () => clearTimeout(t);
  }, [params, prayers, setParams]);

  // Fade the highlight ring a couple of seconds after it appears.
  useEffect(() => {
    if (!focusId) return;
    const clear = setTimeout(() => setFocusId(null), 2400);
    return () => clearTimeout(clear);
  }, [focusId]);

  const stats = useMemo(() => {
    const all = prayers ?? [];
    const answered = all.filter((p) => p.status === "answered");
    const active = all.filter((p) => p.status === "active");
    const archived = all.filter((p) => p.status === "archived");
    const earliest = all.length ? Math.min(...all.map((p) => p.createdAt)) : Date.now();
    return {
      active: active.length,
      answered: answered.length,
      archived: archived.length,
      daysPraying: daysSince(earliest),
      answeredRate: all.length ? Math.round((answered.length / (active.length + answered.length || 1)) * 100) : 0,
    };
  }, [prayers]);

  // Leave the Archived tab once the last archived prayer is restored or deleted.
  useEffect(() => {
    if (tab === "archived" && prayers && stats.archived === 0) setTab("active");
  }, [tab, prayers, stats.archived]);

  // Build the scrollable category filter chip options (built-in + custom + any category used on a prayer).
  const filterCategories = useMemo(() => {
    const seen = new Set<string>();
    const list: { key: string; label: string }[] = [];
    for (const c of BUILTIN_CATEGORIES) {
      seen.add(c.key);
      list.push(c);
    }
    for (const c of customCategories ?? []) {
      if (!seen.has(c)) {
        seen.add(c);
        list.push({ key: c, label: catLabel(c) });
      }
    }
    for (const p of prayers ?? []) {
      if (p.category && !seen.has(p.category)) {
        seen.add(p.category);
        list.push({ key: p.category, label: catLabel(p.category) });
      }
    }
    return list;
  }, [customCategories, prayers]);

  const tabPrayers = useMemo(() => (prayers ?? []).filter((p) => p.status === tab), [prayers, tab]);

  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of tabPrayers) {
      counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
    }
    return counts;
  }, [tabPrayers]);

  const list = useMemo(() => {
    const filtered = categoryFilter ? tabPrayers.filter((p) => p.category === categoryFilter) : tabPrayers;
    if (sortMode === "least-recent") {
      return [...filtered].sort(
        (a, b) => (a.lastPrayedAt ?? 0) - (b.lastPrayedAt ?? 0) || a.createdAt - b.createdAt,
      );
    }
    return [...filtered].sort((a, b) => b.createdAt - a.createdAt);
  }, [tabPrayers, categoryFilter, sortMode]);

  async function onPrayed(p: Prayer) {
    const now = Date.now();
    if (now - (lastPrayedTap.current[p.id] ?? 0) < 1500) return; // an accidental double tap
    lastPrayedTap.current[p.id] = now;
    const again = prayedToday(p);
    const previous = await prayedFor(p.id);
    if (!previous) return;
    const count = previous.prayedCount + 1;
    showUndoToast({
      message: again
        ? `Prayed again — ${count} times in all`
        : `Prayed for “${p.title}” · ${count} ${count === 1 ? "time" : "times"}`,
      onUndo: () => updatePrayer(p.id, previous),
    });
  }

  async function onArchive(p: Prayer) {
    await archivePrayer(p.id);
    showUndoToast({
      message: `Archived “${p.title}”. Find it under Archived.`,
      onUndo: () => updatePrayer(p.id, { status: "active" }),
    });
  }

  async function onRestore(p: Prayer) {
    await updatePrayer(p.id, { status: "active" });
    showUndoToast({
      message: `“${p.title}” is back in your active prayers`,
      onUndo: () => updatePrayer(p.id, { status: "archived" }),
    });
  }

  async function onReopen(p: Prayer) {
    const previous = { status: p.status, answeredAt: p.answeredAt, answerNote: p.answerNote };
    await reopenPrayer(p.id);
    showUndoToast({
      message: `“${p.title}” is active again`,
      onUndo: () => updatePrayer(p.id, previous),
    });
  }

  async function onDelete(p: Prayer) {
    const canArchive = p.status === "active";
    const choice = await confirm({
      title: "Delete this prayer?",
      description: canArchive
        ? "It will be removed along with its history. To keep it but put it out of sight, archive it instead."
        : p.status === "answered"
          ? "It will be removed from your answered-prayer log along with how God answered it."
          : "It will be removed along with its history.",
      confirmLabel: "Delete",
      destructive: true,
      extraLabel: canArchive ? "Archive instead" : undefined,
    });
    if (choice === "extra") return onArchive(p);
    if (choice !== "confirm") return;
    const snapshot = (await db.prayers.get(p.id)) ?? p;
    await deletePrayer(p.id);
    showUndoToast({ message: "Prayer deleted", onUndo: () => restorePrayer(snapshot) });
  }

  return (
    <div
      ref={scrollRef}
      className="relative h-full overflow-y-auto"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={() => void onTouchEnd()}
    >
      {/* pull-to-refresh indicator */}
      <div
        className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center overflow-hidden"
        style={{ height: pull }}
      >
        <div className="flex items-end pb-1 text-muted-foreground">
          <RotateCcw
            style={{ width: 18, height: 18, transform: `rotate(${pull * 3}deg)` }}
            className={cn(refreshing && "animate-spin", pull >= PULL_THRESHOLD && "text-primary")}
          />
        </div>
      </div>
      <div
        className="mx-auto max-w-4xl px-4 py-6 md:px-8 md:py-8"
        style={{
          transform: pull ? `translateY(${pull}px)` : undefined,
          transition: refreshing || pull === 0 ? "transform 0.2s ease" : undefined,
        }}
      >
        <PageHeader
          title="Prayers"
          subtitle="Bring your requests to God — and look back on what He has done."
          actions={
            <Button onClick={() => setAdding(true)}>
              <Plus size={16} /> New prayer
            </Button>
          }
        />

        {/* stats — only once there is something to count */}
        {stats.active + stats.answered > 0 && (
          <div className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="prayer-stats">
            <Stat label="Active" value={stats.active} />
            <Stat label="Answered" value={stats.answered} accent />
            <Stat label="Days praying" value={stats.daysPraying} />
            <Stat label="Answered %" value={`${stats.answeredRate}%`} />
          </div>
        )}

        <PrayThroughButton className="mb-4" category={categoryFilter} />

        {/* tabs (the panel below is the list; Radix Tabs gives the roles and arrow keys) */}
        <Tabs
          label="Prayer lists"
          value={tab}
          onValueChange={setTab}
          listClassName="mb-3"
          tabs={[
            { value: "active" as Tab, label: `Active (${stats.active})`, icon: <HandHeart size={16} className="hidden min-[400px]:block" /> },
            { value: "answered" as Tab, label: `Answered (${stats.answered})`, icon: <Sparkles size={16} className="hidden min-[400px]:block" /> },
            ...(stats.archived > 0 || tab === "archived"
              ? [{ value: "archived" as Tab, label: `Archived (${stats.archived})`, icon: <Archive size={16} className="hidden min-[400px]:block" /> }]
              : []),
          ]}
        >
          {/* Calm scrollable category filter bar + subtle sort control */}
          {tabPrayers.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="prayer-filters">
              <div
                className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto pb-0.5"
                role="group"
                aria-label="Filter prayers by category"
              >
                <button
                  type="button"
                  aria-pressed={categoryFilter === null}
                  onClick={() => setCategoryFilter(null)}
                  className={cn(
                    "inline-flex min-h-[28px] shrink-0 items-center rounded-full border px-3 py-0.5 text-xs font-medium transition-colors",
                    CHIP_TOUCH,
                    categoryFilter === null
                      ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                      : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                  )}
                >
                  All
                </button>
                {filterCategories.map((c) => {
                  const count = categoryCounts.get(c.key) ?? 0;
                  const selected = categoryFilter === c.key;
                  return (
                    <button
                      key={c.key}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setCategoryFilter(selected ? null : c.key)}
                      className={cn(
                        "inline-flex min-h-[28px] shrink-0 items-center gap-1 rounded-full border px-3 py-0.5 text-xs font-medium transition-colors",
                        CHIP_TOUCH,
                        selected
                          ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                          : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {c.label}
                      {count > 0 && <span className="opacity-65">({count})</span>}
                    </button>
                  );
                })}
              </div>

              {tabPrayers.length > 1 && (
                <label className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <ArrowUpDown size={13} className="shrink-0" />
                  <select
                    aria-label="Sort prayers"
                    data-testid="prayer-sort"
                    value={sortMode}
                    onChange={(e) => setSortMode(e.target.value as SortMode)}
                    className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground [@media(pointer:coarse)]:h-11"
                  >
                    <option value="newest">Newest</option>
                    <option value="least-recent">Least recently prayed</option>
                  </select>
                </label>
              )}
            </div>
          )}

          {tab === "answered" && stats.answered > 0 && (
            <button
              onClick={() => navigate("/faithfulness")}
              className="mb-4 flex w-full items-center gap-2 rounded-lg border border-success/30 bg-success/5 px-4 py-2.5 text-sm font-medium text-success hover:bg-success/10"
            >
              <Sparkles size={16} />
              Faithfulness review &amp; Keepsake Book — look back over how God has answered
              <span className="ml-auto shrink-0 text-xs opacity-70">Open →</span>
            </button>
          )}

          {list.length === 0 ? (
            categoryFilter && tabPrayers.length > 0 ? (
              <Card className="flex flex-col items-center gap-3 p-8 text-center">
                <p className="text-sm text-muted-foreground">
                  No {tab} prayers in <strong>{catLabel(categoryFilter)}</strong>.
                </p>
                <Button variant="outline" size="sm" onClick={() => setCategoryFilter(null)}>
                  Show all categories
                </Button>
              </Card>
            ) : (
              <EmptyState tab={tab} onAdd={() => setAdding(true)} />
            )
          ) : (
            <div className="space-y-3">
              {list.map((p) => (
                <PrayerCard
                  key={p.id}
                  p={p}
                  focused={focusId === p.id}
                  onPrayed={() => void onPrayed(p)}
                  onAnswer={() => setAnswering(p)}
                  onReopen={() => void onReopen(p)}
                  onArchive={() => void onArchive(p)}
                  onRestore={() => void onRestore(p)}
                  onEdit={() => setEditing(p)}
                  onDelete={() => void onDelete(p)}
                />
              ))}
            </div>
          )}
        </Tabs>
      </div>

      {adding && <PrayerDialog onClose={() => setAdding(false)} />}
      {editing && <PrayerDialog prayer={editing} onClose={() => setEditing(null)} />}
      {confirmElement}
      {answering && <AnswerDialog prayer={answering} onClose={() => setAnswering(null)} />}
    </div>
  );
}

function Stat({ label, value, accent }: { label: string; value: number | string; accent?: boolean }) {
  return (
    <Card className={cn("p-4", accent && "border-success/40 bg-success/5")}>
      <div className={cn("text-2xl font-bold", accent && "text-success")}>{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </Card>
  );
}

function PrayerCard({
  p,
  focused,
  onPrayed,
  onAnswer,
  onReopen,
  onArchive,
  onRestore,
  onEdit,
  onDelete,
}: {
  p: Prayer;
  focused?: boolean;
  onPrayed: () => void;
  onAnswer: () => void;
  onReopen: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const navigate = useNavigate();
  const openRef = useOpenRef();
  const selectVerse = useUI((s) => s.selectVerse);
  const [linking, setLinking] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [addingUpdate, setAddingUpdate] = useState(false);
  const [updateText, setUpdateText] = useState("");
  const [savingUpdate, setSavingUpdate] = useState(false);

  const answered = p.status === "answered";
  const archived = p.status === "archived";
  const active = p.status === "active";
  const doneToday = active && prayedToday(p);

  const linkedJournals = useLiveQuery(
    () =>
      p.linkedJournalIds?.length
        ? db.journal.where("id").anyOf(p.linkedJournalIds).toArray()
        : Promise.resolve([] as JournalEntry[]),
    [p.linkedJournalIds?.join(",")],
    [] as JournalEntry[],
  );

  const collapsedVerses = useMemo(() => collapseOsisRanges(p.linkedOsis), [p.linkedOsis]);
  const updates = useMemo(
    () => [...(p.updates ?? [])].sort((a, b) => a.at - b.at),
    [p.updates],
  );
  const latestUpdate = updates[updates.length - 1];
  const cadenceLabel = formatCadenceLabel(p);

  async function saveUpdate() {
    const trimmed = updateText.trim();
    if (!trimmed || savingUpdate) return;
    setSavingUpdate(true);
    try {
      const prev = p.updates ?? [];
      const next: PrayerUpdate[] = [...prev, { id: uid(), at: Date.now(), text: trimmed }];
      await updatePrayer(p.id, { updates: next });
      setUpdateText("");
      setAddingUpdate(false);
      setUpdatesOpen(true);
      showUndoToast({
        message: "Update added",
        onUndo: () => updatePrayer(p.id, { updates: prev }),
      });
    } finally {
      setSavingUpdate(false);
    }
  }

  async function removeUpdate(updateId: string) {
    const prev = p.updates ?? [];
    const next = prev.filter((u) => u.id !== updateId);
    await updatePrayer(p.id, { updates: next });
    showUndoToast({
      message: "Update removed",
      onUndo: () => updatePrayer(p.id, { updates: prev }),
    });
  }

  return (
    <Card
      id={`prayer-${p.id}`}
      data-testid="prayer-card"
      className={cn(
        "p-4 transition-shadow",
        answered && "border-success/30 bg-success/5",
        archived && "bg-muted/40",
        focused && "ring-2 ring-primary ring-offset-2 ring-offset-background",
      )}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 break-words font-semibold">{p.title}</h3>
            <Badge className={cn("bg-transparent", catColor(p.category))}>{catLabel(p.category)}</Badge>
            {active && p.remind && p.cadence && p.cadence !== "daily" && (
              <Badge className="border-primary/25 bg-primary/5 text-primary-700 dark:text-primary-300">
                {cadenceLabel}
              </Badge>
            )}
          </div>
        </div>
        {active && (
          <button
            type="button"
            onClick={() => toggleRemind(p.id, !p.remind)}
            aria-label={
              p.remind
                ? `${cadenceLabel || "Daily"} reminder on for ${p.title}. Turn off`
                : `Remind me daily about ${p.title}`
            }
            aria-pressed={!!p.remind}
            title={p.remind ? `${cadenceLabel || "Daily"} reminder on` : "Remind me daily"}
            className="-my-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
          >
            {p.remind ? (
              <BellRing size={16} className="text-primary-700 dark:text-primary-400" />
            ) : (
              <Bell size={16} className="text-muted-foreground" />
            )}
          </button>
        )}
        <PrayerMenu
          p={p}
          onEdit={onEdit}
          onArchive={onArchive}
          onReopen={onReopen}
          onRestore={onRestore}
          onDelete={onDelete}
        />
      </div>

      {p.body && <p className="mt-1 whitespace-pre-line break-words text-sm text-muted-foreground">{p.body}</p>}

      {/* Clickable linked scripture verses */}
      {collapsedVerses.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-testid="prayer-linked-verses">
          {collapsedVerses.map((chip) => (
            <button
              key={chip.key}
              type="button"
              onClick={() => {
                if (!chip.ho || !chip.chapter) return;
                if (chip.verseStart) selectVerse(chip.verseStart);
                openRef(chip.ho, chip.chapter, chip.verseStart ?? null, {
                  path: "/prayers",
                  label: "prayers",
                });
              }}
              className={cn(
                "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-primary/35 bg-primary/5 px-2.5 py-0.5 text-xs font-medium text-primary-700 hover:bg-primary/15 dark:text-primary-300",
                CHIP_TOUCH,
              )}
            >
              <BookOpen size={11} className="shrink-0" />
              {chip.label}
            </button>
          ))}
        </div>
      )}

      {/* Dated updates disclosure + quick inline composer */}
      {(updates.length > 0 || addingUpdate) && (
        <div className="mt-3 rounded-lg border border-border/70 bg-background/60 px-3 py-2">
          {updates.length > 0 && (
            <button
              type="button"
              data-testid="prayer-updates-toggle"
              aria-expanded={updatesOpen}
              onClick={() => setUpdatesOpen((o) => !o)}
              className="flex min-h-[28px] w-full items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-[40px]"
            >
              {updatesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="font-medium text-foreground/80">
                {updates.length} {updates.length === 1 ? "update" : "updates"}
              </span>
              {latestUpdate && <span>· last {shortDayMonth(latestUpdate.at)}</span>}
            </button>
          )}
          {updatesOpen && updates.length > 0 && (
            <ol className="mt-2 space-y-2 border-l-2 border-primary/25 pl-3" data-testid="prayer-updates-list">
              {updates.map((u) => (
                <li key={u.id} className="group flex items-start gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <span className="mr-1.5 font-semibold text-primary-700 dark:text-primary-400">
                      {shortDayMonth(u.at)}
                    </span>
                    <span className="whitespace-pre-line break-words text-foreground/90">{u.text}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Remove update"
                    onClick={() => void removeUpdate(u.id)}
                    className="shrink-0 rounded p-0.5 text-muted-foreground opacity-50 hover:bg-accent hover:text-destructive hover:opacity-100"
                  >
                    <X size={12} />
                  </button>
                </li>
              ))}
            </ol>
          )}
          {addingUpdate && (
            <div className={cn("space-y-2", updates.length > 0 && "mt-2 border-t border-border/60 pt-2")}>
              <Textarea
                autoFocus
                rows={2}
                value={updateText}
                onChange={(e) => setUpdateText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void saveUpdate();
                  }
                }}
                placeholder="Write a brief dated update…"
                aria-label="Prayer update"
                className="text-sm"
              />
              <div className="flex justify-end gap-1.5">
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
                  disabled={!updateText.trim() || savingUpdate}
                  onClick={() => void saveUpdate()}
                >
                  Save update
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {answered ? (
        <div className="mt-3 rounded-md border border-success/30 bg-success/10 p-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-success">
            <Sparkles size={14} /> Answered · {new Date(p.answeredAt!).toLocaleDateString()}
          </div>
          {p.answerNote && <p className="mt-1 whitespace-pre-line text-sm">{p.answerNote}</p>}
        </div>
      ) : (
        <div className="mt-2 text-xs text-muted-foreground" data-testid="prayed-count">
          {archived && "Archived · "}
          Prayed {p.prayedCount} {p.prayedCount === 1 ? "time" : "times"}
          {p.lastPrayedAt ? ` · last ${new Date(p.lastPrayedAt).toLocaleDateString()}` : ""}
        </div>
      )}

      {/* journal cross-references & quiet add-update trigger */}
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {(linkedJournals ?? []).map((j: JournalEntry) => (
          <button
            key={j.id}
            type="button"
            onClick={() => navigate(`/journal?open=${j.id}`)}
            className={cn(
              "inline-flex min-h-[28px] max-w-full items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs text-primary-700 hover:bg-primary/10 dark:text-primary-300",
              CHIP_TOUCH,
            )}
          >
            <NotebookPen size={11} className="shrink-0" />
            <span className="truncate">{entryTitle(j)}</span>
          </button>
        ))}
        {!archived && (
          <>
            <button
              type="button"
              onClick={() => setLinking(true)}
              className={cn(
                "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-accent",
                CHIP_TOUCH,
              )}
            >
              <Plus size={11} /> Link a journal entry
            </button>
            {!addingUpdate && (
              <button
                type="button"
                data-testid="add-prayer-update-btn"
                onClick={() => setAddingUpdate(true)}
                className={cn(
                  "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-0.5 text-xs text-muted-foreground hover:bg-accent",
                  CHIP_TOUCH,
                )}
              >
                <MessageSquarePlus size={11} /> Add update
              </button>
            )}
          </>
        )}
      </div>

      {/* actions — a row under the text, so the title keeps the card's full width */}
      {!answered && (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          {active ? (
            <>
              <Button
                size="sm"
                variant={doneToday ? "outline" : "secondary"}
                className={cn(COARSE_H, doneToday && "border-success/40 text-success")}
                onClick={onPrayed}
                data-testid="prayed-button"
                aria-label={doneToday ? `Prayed today for ${p.title}. Pray again` : `Prayed for ${p.title}`}
              >
                {doneToday ? (
                  <>
                    <Check size={14} /> Prayed today
                  </>
                ) : (
                  <>
                    <HandHeart size={14} /> Prayed
                  </>
                )}
              </Button>
              <Button size="sm" variant="success" className={COARSE_H} onClick={onAnswer}>
                <CheckCircle2 size={14} /> Answered
              </Button>
            </>
          ) : (
            <Button size="sm" variant="outline" className={COARSE_H} onClick={onRestore} data-testid="restore-button">
              <ArchiveRestore size={14} /> Restore
            </Button>
          )}
        </div>
      )}

      {linking && (
        <JournalLinkPicker
          prayerId={p.id}
          linkedIds={p.linkedJournalIds ?? []}
          onClose={() => setLinking(false)}
        />
      )}
    </Card>
  );
}

const MENU_ITEM =
  "flex cursor-pointer select-none items-center gap-2 rounded-sm px-2.5 py-2 text-sm outline-none data-[highlighted]:bg-accent [@media(pointer:coarse)]:min-h-[44px]";

function PrayerMenu({
  p,
  onEdit,
  onArchive,
  onReopen,
  onRestore,
  onDelete,
}: {
  p: Prayer;
  onEdit: () => void;
  onArchive: () => void;
  onReopen: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  return (
    // Non-modal so a dialog opened from an item gets focus and pointer events cleanly.
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger
        aria-label={`More actions for ${p.title}`}
        data-testid="prayer-menu"
        className="-my-1 -mr-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
      >
        <MoreHorizontal size={18} />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-50 min-w-[11rem] rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg animate-fade-in"
        >
          <DropdownMenu.Item className={MENU_ITEM} onSelect={onEdit}>
            <Pencil size={15} /> Edit
          </DropdownMenu.Item>
          {p.status === "active" && (
            <DropdownMenu.Item className={MENU_ITEM} onSelect={onArchive}>
              <Archive size={15} /> Archive
            </DropdownMenu.Item>
          )}
          {p.status === "answered" && (
            <DropdownMenu.Item className={MENU_ITEM} onSelect={onReopen}>
              <RotateCcw size={15} /> Reopen as active
            </DropdownMenu.Item>
          )}
          {p.status === "archived" && (
            <DropdownMenu.Item className={MENU_ITEM} onSelect={onRestore}>
              <ArchiveRestore size={15} /> Restore
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Separator className="my-1 h-px bg-border" />
          <DropdownMenu.Item className={cn(MENU_ITEM, "text-destructive")} onSelect={onDelete}>
            <Trash2 size={15} /> Delete…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

function JournalLinkPicker({
  prayerId,
  linkedIds,
  onClose,
}: {
  prayerId: string;
  linkedIds: string[];
  onClose: () => void;
}) {
  const entries = useLiveQuery(() => db.journal.orderBy("updatedAt").reverse().toArray(), [], []);
  const linked = new Set(linkedIds);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogTitle>Link a journal entry</DialogTitle>
        {(entries ?? []).length === 0 ? (
          <p className="text-sm text-muted-foreground">You have no journal entries yet.</p>
        ) : (
          <div className="max-h-[50vh] space-y-1.5 overflow-y-auto">
            {(entries ?? []).map((j) => {
              const on = linked.has(j.id);
              return (
                <button
                  key={j.id}
                  onClick={() =>
                    on ? unlinkJournalPrayer(j.id, prayerId) : linkJournalPrayer(j.id, prayerId)
                  }
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md border p-2.5 text-left transition-colors",
                    on ? "border-primary bg-primary/5" : "border-border hover:bg-accent",
                  )}
                >
                  <NotebookPen
                    size={15}
                    className={on ? "text-primary-700 dark:text-primary-400" : "text-muted-foreground"}
                  />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{entryTitle(j)}</span>
                  {on && <span className="text-xs text-primary-700 dark:text-primary-400">Linked</span>}
                </button>
              );
            })}
          </div>
        )}
        <div className="flex justify-end">
          <Button onClick={onClose}>Done</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function EmptyState({ tab, onAdd }: { tab: Tab; onAdd: () => void }) {
  return (
    <Card className="flex flex-col items-center gap-3 p-10 text-center">
      {tab === "active" ? (
        <>
          <HandHeart size={32} className="text-primary-500" />
          <p className="text-muted-foreground">No active prayers yet.</p>
          <Button onClick={onAdd}>
            <Plus size={16} /> Add your first prayer
          </Button>
        </>
      ) : tab === "archived" ? (
        <>
          <Archive size={32} className="text-muted-foreground" />
          <p className="text-muted-foreground">Nothing archived.</p>
        </>
      ) : (
        <>
          <Sparkles size={32} className="text-success" />
          <p className="text-muted-foreground">
            When God answers a prayer, mark it answered — this is where you’ll see what He has done.
          </p>
        </>
      )}
    </Card>
  );
}

const CADENCE_OPTIONS: { value: PrayerCadence; label: string }[] = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
];

/** New prayer, or edit an existing one when `prayer` is given. */
function PrayerDialog({ prayer, onClose }: { prayer?: Prayer; onClose: () => void }) {
  const editing = !!prayer;
  const now = Date.now();
  const [title, setTitle] = useState(prayer?.title ?? "");
  const [body, setBody] = useState(prayer?.body ?? "");
  const [category, setCategory] = useState<PrayerCategory>(prayer?.category ?? "personal");
  const [remind, setRemind] = useState(prayer?.remind ?? false);
  const [cadence, setCadence] = useState<PrayerCadence>(() => normalizeCadence(prayer?.cadence));
  const [dayOfWeek, setDayOfWeek] = useState<number>(() =>
    resolveDayOfWeek(prayer?.dayOfWeek, prayer?.createdAt ?? now),
  );
  const [dayOfMonth, setDayOfMonth] = useState<number>(() =>
    resolveDayOfMonth(prayer?.dayOfMonth, prayer?.createdAt ?? now),
  );
  const [linkedOsis, setLinkedOsis] = useState<string[]>(prayer?.linkedOsis ?? []);
  const [pickingVerses, setPickingVerses] = useState(false);
  const [answerNote, setAnswerNote] = useState(prayer?.answerNote ?? "");
  const [saving, setSaving] = useState(false);
  const titleId = useId();
  const bodyId = useId();
  const noteId = useId();
  const [addingCat, setAddingCat] = useState(false);
  const [newCat, setNewCat] = useState("");
  const newCatRef = useRef<HTMLInputElement>(null);

  const customCategories = useLiveQuery(() => getCustomPrayerCategories(), [], []);
  const categories: { key: string; label: string; custom: boolean }[] = [
    ...BUILTIN_CATEGORIES.map((c) => ({ ...c, custom: false })),
    ...(customCategories ?? []).map((c) => ({ key: c, label: catLabel(c), custom: true })),
  ];
  // A prayer can carry a custom category that has since been removed from the list.
  if (!categories.some((c) => c.key === category)) {
    categories.push({ key: category, label: catLabel(category), custom: false });
  }

  const collapsedVerses = useMemo(() => collapseOsisRanges(linkedOsis), [linkedOsis]);

  async function submit() {
    if (!title.trim() || saving) return;
    setSaving(true);
    const cadencePatch: Partial<Prayer> = remind
      ? {
          cadence,
          dayOfWeek: cadence === "weekly" ? dayOfWeek : undefined,
          dayOfMonth: cadence === "monthly" ? dayOfMonth : undefined,
        }
      : {
          cadence: undefined,
          dayOfWeek: undefined,
          dayOfMonth: undefined,
        };
    try {
      if (prayer) {
        await updatePrayer(prayer.id, {
          title: title.trim(),
          body: body.trim(),
          category,
          remind,
          linkedOsis,
          ...cadencePatch,
          ...(prayer.status === "answered" ? { answerNote: answerNote.trim() || null } : {}),
        });
        showUndoToast({ message: "Prayer updated" });
      } else {
        const id = await addPrayer({ title, body, category, remind, linkedOsis });
        if (remind && cadence !== "daily") {
          await updatePrayer(id, cadencePatch);
        }
      }
      onClose();
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    if (addingCat) newCatRef.current?.focus();
  }, [addingCat]);

  const commitNewCat = async () => {
    const name = newCat.trim();
    if (!name) {
      setAddingCat(false);
      return;
    }
    const next = await addCustomPrayerCategory(name);
    const match = next.find((c) => c.toLowerCase() === name.toLowerCase());
    if (match) setCategory(match);
    setNewCat("");
    setAddingCat(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto">
        <DialogTitle>{editing ? "Edit prayer" : "New prayer"}</DialogTitle>
        <DialogDescription>
          {editing ? "Change the wording, verses, category or reminder." : "What would you like to bring before God?"}
        </DialogDescription>
        <div className="grid gap-1.5">
          <label htmlFor={titleId} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Prayer
          </label>
          <Input
            id={titleId}
            autoFocus
            placeholder="What are you praying for?"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submit();
            }}
          />
        </div>
        <div className="grid gap-1.5">
          <label htmlFor={bodyId} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Details <span className="font-normal normal-case">(optional)</span>
          </label>
          <Textarea id={bodyId} value={body} onChange={(e) => setBody(e.target.value)} rows={3} />
        </div>
        {prayer?.status === "answered" && (
          <div className="grid gap-1.5">
            <label htmlFor={noteId} className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              How God answered
            </label>
            <Textarea id={noteId} value={answerNote} onChange={(e) => setAnswerNote(e.target.value)} rows={3} />
          </div>
        )}

        {/* Linked scripture promises */}
        <div>
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Scripture promises
            </span>
            <button
              type="button"
              data-testid="prayer-attach-verses-btn"
              onClick={() => setPickingVerses(true)}
              className={cn(
                "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-primary/35 bg-primary/5 px-2.5 py-0.5 text-xs font-medium text-primary-700 hover:bg-primary/15 dark:text-primary-300",
                CHIP_TOUCH,
              )}
            >
              <BookOpen size={12} /> Attach verses
            </button>
          </div>
          {collapsedVerses.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {collapsedVerses.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  aria-label={`Remove ${chip.label}`}
                  onClick={() => {
                    const drop = new Set(chip.osisList);
                    setLinkedOsis((prev) => prev.filter((x) => !drop.has(x)));
                  }}
                  className={cn(
                    "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-primary/30 bg-primary/5 px-2.5 py-0.5 text-xs text-primary-700 hover:bg-primary/10 dark:text-primary-300",
                    CHIP_TOUCH,
                  )}
                >
                  {chip.label}
                  <X size={11} />
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Category */}
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Category">
          {categories.map((c) => (
            <button
              key={c.key}
              type="button"
              aria-pressed={category === c.key}
              onClick={() => setCategory(c.key)}
              className={cn(
                "group inline-flex min-h-[28px] items-center gap-1 rounded-full border px-3 py-1 text-xs",
                CHIP_TOUCH,
                category === c.key
                  ? "border-primary bg-primary/10 text-primary-700 dark:text-primary-300"
                  : "border-border text-muted-foreground",
              )}
            >
              {c.label}
              {c.custom && (
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={`Remove ${c.label} category`}
                  onClick={async (e) => {
                    e.stopPropagation();
                    await removeCustomPrayerCategory(c.key);
                    if (category === c.key) setCategory("personal");
                  }}
                  className="rounded-full opacity-50 hover:opacity-100"
                >
                  <X size={12} />
                </span>
              )}
            </button>
          ))}
          {addingCat ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-primary px-2 py-0.5">
              <input
                ref={newCatRef}
                value={newCat}
                onChange={(e) => setNewCat(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitNewCat();
                  if (e.key === "Escape") {
                    setNewCat("");
                    setAddingCat(false);
                  }
                }}
                onBlur={() => void commitNewCat()}
                placeholder="New category"
                aria-label="New category name"
                maxLength={24}
                className="w-24 bg-transparent text-xs outline-none placeholder:text-muted-foreground"
              />
              <button type="button" aria-label="Add category" onClick={() => void commitNewCat()} className="text-primary">
                <Check size={12} />
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setAddingCat(true)}
              className={cn(
                "inline-flex min-h-[28px] items-center gap-1 rounded-full border border-dashed border-border px-3 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary",
                CHIP_TOUCH,
              )}
            >
              <Plus size={12} /> Add
            </button>
          )}
        </div>

        {/* Humane reminder cadence */}
        <div className="space-y-2.5 rounded-lg border border-border/70 bg-background/50 p-3">
          <button
            type="button"
            role="switch"
            aria-checked={remind}
            onClick={() => setRemind((r) => !r)}
            className="flex min-h-[36px] w-full items-center gap-2 text-left text-sm text-foreground [@media(pointer:coarse)]:min-h-[44px]"
          >
            {remind ? (
              <BellRing size={16} className="shrink-0 text-primary-700 dark:text-primary-400" />
            ) : (
              <Bell size={16} className="shrink-0 text-muted-foreground" />
            )}
            <span className="flex-1">Remind me until answered</span>
            <span className="text-xs text-muted-foreground">{remind ? "On" : "Off"}</span>
          </button>

          {remind && (
            <div className="space-y-2.5 border-t border-border/60 pt-2.5" data-testid="prayer-cadence-picker">
              <div className="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Reminder cadence">
                {CADENCE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={cadence === opt.value}
                    onClick={() => setCadence(opt.value)}
                    className={cn(
                      "inline-flex min-h-[30px] items-center rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                      CHIP_TOUCH,
                      cadence === opt.value
                        ? "border-primary bg-primary/15 text-primary-700 dark:text-primary-300"
                        : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {cadence === "weekly" && (
                <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Day of week">
                  {WEEKDAY_SHORT.map((lbl, idx) => (
                    <button
                      key={lbl}
                      type="button"
                      role="radio"
                      aria-checked={dayOfWeek === idx}
                      onClick={() => setDayOfWeek(idx)}
                      className={cn(
                        "inline-flex min-h-[32px] min-w-[2.5rem] items-center justify-center rounded-md border px-2 text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-[44px]",
                        dayOfWeek === idx
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
                      )}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              )}

              {cadence === "monthly" && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <label className="inline-flex items-center gap-2">
                    <span>Every month on the</span>
                    <select
                      aria-label="Day of month"
                      value={dayOfMonth}
                      onChange={(e) => setDayOfMonth(Number(e.target.value))}
                      className="h-9 rounded-md border border-input bg-background px-2 text-sm text-foreground [@media(pointer:coarse)]:h-11"
                    >
                      {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                        <option key={d} value={d}>
                          {ordinal(d)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {dayOfMonth >= 29 && (
                    <span className="text-[11px]">Uses the last day in shorter months.</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="ghost" className={COARSE_H} onClick={onClose}>
            Cancel
          </Button>
          <Button className={COARSE_H} disabled={!title.trim() || saving} onClick={() => void submit()}>
            {editing ? "Save changes" : "Add prayer"}
          </Button>
        </div>
      </DialogContent>

      {pickingVerses && (
        <VersePicker
          mode="tag"
          initial={linkedOsis}
          onConfirm={(osis) => {
            setLinkedOsis(osis);
            setPickingVerses(false);
          }}
          onClose={() => setPickingVerses(false)}
        />
      )}
    </Dialog>
  );
}

function AnswerDialog({ prayer, onClose }: { prayer: Prayer; onClose: () => void }) {
  const [note, setNote] = useState("");
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>God answered “{prayer.title}”</DialogTitle>
        <DialogDescription>
          Record how He answered — so you can look back and remember what He has done.
        </DialogDescription>
        <Textarea
          autoFocus
          rows={4}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="How did God answer this prayer?"
          aria-label="How did God answer this prayer?"
        />
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="success"
            onClick={async () => {
              await markAnswered(prayer.id, note);
              onClose();
            }}
          >
            <CheckCircle2 size={16} /> Mark answered
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
