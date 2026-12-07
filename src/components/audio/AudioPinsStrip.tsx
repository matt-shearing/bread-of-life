import { useState } from "react";
import { Bookmark, BookOpen, Loader2, RotateCcw, X } from "lucide-react";
import { isCurrentChapter, play, playQueue, seekTo } from "@/audio/controller";
import { clearAudioPins, removeAudioPin, useAudioPins, type AudioPin } from "@/audio/pins";
import { trackForChapter } from "@/audio/queue";
import { cn } from "@/lib/cn";
import { formatClock as fmt } from "@/lib/day";
import { useOpenRef, type RefOrigin } from "@/lib/useOpenRef";
import { useUI } from "@/store/ui";

const REPLAY_LEAD_SEC = 15;

function withStartOffset(src: string, seconds: number): string {
  const clean = src.replace(/#t=\d+(?:\.\d+)?$/, "");
  return seconds > 0 ? `${clean}#t=${Math.floor(seconds)}` : clean;
}

/**
 * Quiet, warm, dismissible card showing moments pinned during audio listening
 * ("Moments from listening"). Returns null when no pins are waiting, so it stays
 * completely invisible unless you tapped "Pin moment" in Now Playing.
 */
export function AudioPinsStrip({ origin, className }: { origin?: RefOrigin; className?: string }) {
  const pins = useAudioPins();
  const openRef = useOpenRef();
  const translation = useUI((s) => s.translation);
  const [replayingId, setReplayingId] = useState<string | null>(null);

  if (pins.length === 0) return null;

  async function replayPin(pin: AudioPin) {
    const startSec = Math.max(0, pin.positionSec - REPLAY_LEAD_SEC);
    if (isCurrentChapter(pin.ho, pin.chapter)) {
      seekTo(startSec);
      play();
      return;
    }
    setReplayingId(pin.id);
    try {
      const track = await trackForChapter(translation, pin.ho, pin.chapter);
      if (!track) return;
      playQueue([{ ...track, src: withStartOffset(track.src, startSec) }]);
    } finally {
      setReplayingId((cur) => (cur === pin.id ? null : cur));
    }
  }

  return (
    <section
      aria-label="Moments from listening"
      className={cn(
        "rounded-2xl border border-primary/20 bg-card/90 p-4 shadow-sm dark:border-primary/15",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary-700 dark:text-primary-300">
            <Bookmark style={{ width: 14, height: 14 }} />
          </span>
          <div>
            <h3 className="font-serif text-sm font-bold leading-tight">Moments from listening</h3>
            <p className="text-xs text-muted-foreground">
              {pins.length === 1 ? "1 pinned moment waiting for you" : `${pins.length} pinned moments waiting for you`}
            </p>
          </div>
        </div>
        {pins.length > 1 && (
          <button
            onClick={clearAudioPins}
            className="rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
          >
            Clear all
          </button>
        )}
      </div>

      <ul className="mt-3 space-y-2">
        {pins.map((pin) => {
          const busy = replayingId === pin.id;
          const verseTag = pin.estimatedVerse ? ` (~v. ${pin.estimatedVerse})` : "";
          return (
            <li
              key={pin.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-background/70 px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-serif text-sm font-semibold text-foreground">{pin.label}</div>
                <div className="text-xs tabular-nums text-muted-foreground">
                  {fmt(pin.positionSec)}
                  {verseTag}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  onClick={() => openRef(pin.ho, pin.chapter, pin.estimatedVerse ?? null, origin)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11"
                >
                  <BookOpen style={{ width: 13, height: 13 }} className="text-primary-600 dark:text-primary-400" />
                  Open passage
                </button>
                <button
                  onClick={() => void replayPin(pin)}
                  disabled={busy}
                  aria-label={`Replay ${pin.label} from 15 seconds earlier`}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 [@media(pointer:coarse)]:h-11"
                >
                  {busy ? (
                    <Loader2 style={{ width: 13, height: 13 }} className="animate-spin text-primary-600 dark:text-primary-400" />
                  ) : (
                    <RotateCcw style={{ width: 13, height: 13 }} className="text-primary-600 dark:text-primary-400" />
                  )}
                  Replay −15s
                </button>
                <button
                  onClick={() => removeAudioPin(pin.id)}
                  aria-label={`Dismiss pinned moment ${pin.label}`}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11"
                >
                  <X style={{ width: 15, height: 15 }} />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
