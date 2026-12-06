import { useEffect, useRef, useState } from "react";
import { ArrowRight, Brain, Check, NotebookPen, Sparkles } from "lucide-react";
import { verseOfTheDay } from "@/data/bible";
import { addMemoryVerse } from "@/db/repos";
import { refLabel } from "@/lib/osis";
import { useOpenRef } from "@/lib/useOpenRef";
import { CaptureDialog } from "@/components/bible/CaptureDialog";
import { Card, CardContent } from "@/components/ui";

/** The Verse of the Day hero. Deep amber so white text reads at 5:1 or better (A3). */
export function VerseOfTheDay() {
  const openRef = useOpenRef();
  const [votd, setVotd] = useState<{ ho: string; chapter: number; verse: number; text: string } | null>(null);
  const [journalOpen, setJournalOpen] = useState(false);
  const [memorised, setMemorised] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let alive = true;
    verseOfTheDay().then((v) => {
      if (alive) setVotd(v);
    });
    return () => {
      alive = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function saveToMemory() {
    if (!votd) return;
    await addMemoryVerse({
      ho: votd.ho,
      chapter: votd.chapter,
      verse: votd.verse,
      text: votd.text,
      translation: "BSB",
      source: "reader",
    });
    setMemorised(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setMemorised(false), 3000);
  }

  const label = votd ? refLabel(votd.ho, votd.chapter, votd.verse) : "";
  const ghostBtn =
    "inline-flex h-8 items-center gap-1.5 rounded-md bg-white/10 px-2.5 text-sm font-medium text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-primary-700 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:px-3";

  return (
    <>
      <Card className="mb-6 overflow-hidden border-none bg-gradient-to-br from-primary-700 to-primary-800 text-white shadow-card">
        <CardContent className="p-6 sm:p-7">
          <h2 className="mb-2 flex items-center gap-2 text-sm font-medium">
            <Sparkles size={16} aria-hidden /> Verse of the Day
          </h2>
          {votd ? (
            <>
              <p className="font-serif text-xl leading-relaxed">“{votd.text}”</p>
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{label} · BSB</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button type="button" onClick={() => setJournalOpen(true)} className={ghostBtn}>
                    <NotebookPen size={14} aria-hidden /> Journal
                  </button>
                  <button type="button" onClick={() => void saveToMemory()} className={ghostBtn}>
                    {memorised ? <Check size={14} aria-hidden /> : <Brain size={14} aria-hidden />}
                    {memorised ? "Saved to Memory Lane" : "Memorise"}
                  </button>
                  <button
                    type="button"
                    onClick={() => openRef(votd.ho, votd.chapter, votd.verse, { path: "/", label: "Home" })}
                    className="inline-flex h-8 items-center gap-2 rounded-md bg-white px-3 text-sm font-medium text-primary-800 shadow-sm hover:bg-primary-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-primary-700 [@media(pointer:coarse)]:h-11"
                  >
                    Read in context <ArrowRight size={15} aria-hidden />
                  </button>
                </div>
              </div>
            </>
          ) : (
            <p>Loading…</p>
          )}
        </CardContent>
      </Card>

      {journalOpen && votd && (
        <CaptureDialog
          mode="journal"
          ho={votd.ho}
          chapter={votd.chapter}
          verse={votd.verse}
          verseText={votd.text}
          label={label}
          onClose={() => setJournalOpen(false)}
        />
      )}
    </>
  );
}
