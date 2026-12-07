import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import {
  DEVOTIONALS,
  currentReadingIndex,
  devotionKeys,
  devotionalById,
  getDevotionDay,
  mmdd,
  type DevotionDay,
  type DevotionReading,
} from "@/data/devotional";
import { useUI } from "@/store/ui";
import { useOpenRef } from "@/lib/useOpenRef";
import { Button, Card, Popover, PopoverContent, PopoverTrigger } from "@/components/ui";
import { DevotionView } from "@/components/devotional/DevotionView";
import { cn } from "@/lib/cn";
import { MONTH_NAMES } from "@/lib/day";

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isValidDayKey(key: string | null): key is string {
  if (!key || !/^\d\d-\d\d$/.test(key)) return false;
  const [m, d] = key.split("-").map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= DAYS_IN_MONTH[m - 1];
}

function label(key: string): string {
  const [m, d] = key.split("-").map(Number);
  const month = MONTH_NAMES[m - 1];
  return month && Number.isFinite(d) ? `${month} ${d}` : key;
}

export function DevotionalPage() {
  const { devotionalId, setDevotionalId } = useUI();
  const openRef = useOpenRef();
  const dev = devotionalById(devotionalId);
  const [keys, setKeys] = useState<string[]>([]);
  // `?day=MM-DD&r=<index>` opens a given reading (Now Playing links here).
  const [params] = useSearchParams();
  const linkedDay = params.get("day");
  const linkedIndex = params.get("r");
  const [dayKey, setDayKey] = useState(isValidDayKey(linkedDay) ? linkedDay : mmdd());
  const [day, setDay] = useState<DevotionDay | null>(null);
  const [index, setIndex] = useState(0);
  const [loading, setLoading] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    devotionKeys(dev).then((k) => {
      if (alive) setKeys(k);
    });
    return () => {
      alive = false;
    };
  }, [dev]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    getDevotionDay(dev, dayKey).then((d) => {
      if (!alive) return;
      setDay(d);
      const linked = dayKey === linkedDay && linkedIndex != null ? Number(linkedIndex) : NaN;
      setIndex(d ? (Number.isInteger(linked) && linked >= 0 && linked < d.readings.length ? linked : currentReadingIndex(d)) : 0);
      setLoading(false);
    });
    return () => {
      alive = false;
    };
    // The link is read when the day loads, not on every change to it.
  }, [dev, dayKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // A link followed while this page is already open (from Now Playing over it).
  useEffect(() => {
    if (!isValidDayKey(linkedDay)) return;
    setDayKey(linkedDay);
    const r = Number(linkedIndex);
    if (linkedDay === dayKey && day && Number.isInteger(r) && r >= 0 && r < day.readings.length) setIndex(r);
  }, [linkedDay, linkedIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  function step(delta: number) {
    if (!keys.length) return;
    const i = keys.indexOf(dayKey);
    setDayKey(keys[(i + delta + keys.length) % keys.length]);
  }

  function openVerse(e: DevotionReading) {
    if (e.ho && e.chapter) openRef(e.ho, e.chapter, e.verse, { path: "/devotional", label: "the devotional" });
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 py-6 md:px-8 md:py-8">
        {/* B13: the title and its picker share one row; the date sits below it, so neither squeezes. */}
        <header className="mb-5">
          <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
            <PopoverTrigger asChild>
              <button className="-mx-2 max-w-full rounded-md px-2 py-1 text-left hover:bg-accent/60" aria-label={`${dev.name} by ${dev.author}. Choose a devotional`}>
                <h1 className="flex items-center gap-1.5 text-balance font-serif text-2xl font-bold sm:text-3xl">
                  <span className="min-w-0">{dev.name}</span>
                  <ChevronDown size={20} className="shrink-0 opacity-60" aria-hidden />
                </h1>
                <p className="text-sm text-muted-foreground">Daily readings by {dev.author}</p>
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-1">
              {DEVOTIONALS.map((d) => (
                <button
                  key={d.id}
                  onClick={() => {
                    setDevotionalId(d.id);
                    setPickerOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-accent [@media(pointer:coarse)]:min-h-11",
                    d.id === devotionalId && "bg-accent",
                  )}
                >
                  <div className="flex-1">
                    <div className="font-medium">{d.name}</div>
                    <div className="text-xs text-muted-foreground">{d.author}</div>
                  </div>
                  {d.id === devotionalId && <Check size={15} className="text-primary-700 dark:text-primary-400" />}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <div className="mt-2 flex items-center gap-1" role="group" aria-label="Day">
            <Button variant="ghost" size="icon" onClick={() => step(-1)} aria-label="Previous day">
              <ChevronLeft size={18} />
            </Button>
            <span className="min-w-24 text-center text-sm font-medium" aria-live="polite">
              {label(dayKey)}
            </span>
            <Button variant="ghost" size="icon" onClick={() => step(1)} aria-label="Next day">
              <ChevronRight size={18} />
            </Button>
            {dayKey !== mmdd() && (
              <Button variant="ghost" size="sm" onClick={() => setDayKey(mmdd())}>
                Today
              </Button>
            )}
          </div>
        </header>

        {/* A card on wider screens; on a phone the reading uses the full width. */}
        <Card className="p-6 max-sm:border-0 max-sm:bg-transparent max-sm:p-0 max-sm:shadow-none">
          {loading ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : day && day.readings.length ? (
            <DevotionView dev={dev} dayKey={dayKey} day={day} index={index} setIndex={setIndex} onOpenVerse={openVerse} />
          ) : (
            <p className="text-muted-foreground">This devotional isn’t available yet for {label(dayKey)}.</p>
          )}
        </Card>
      </div>
    </div>
  );
}
