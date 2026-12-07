import { useEffect, useRef, useState } from "react";
import { RotateCcw, X } from "lucide-react";
import type { HighlightColor } from "@/db";
import {
  HIGHLIGHT_COLORS,
  saveHighlightKey,
  useHighlightKey,
  type HighlightKeyMap,
} from "@/lib/highlightKey";
import { Button, Card, CardContent, CardHeader, CardTitle, Input } from "@/components/ui";
import { cn } from "@/lib/cn";

/**
 * Lets the user assign personal topical meanings to the five highlight colours
 * (stored under synced Dexie setting `ui.highlightKey`).
 */
export function HighlightKeySettings({ bare = false }: { bare?: boolean }) {
  const stored = useHighlightKey();
  const [draft, setDraft] = useState<HighlightKeyMap>({});
  const [savedNotice, setSavedNotice] = useState(false);
  const timerRef = useRef<number | null>(null);
  const noticeRef = useRef<number | null>(null);
  const dirtyRef = useRef(false);

  // Sync external changes (e.g. initial Dexie load or sync pull) when not actively editing.
  useEffect(() => {
    if (!dirtyRef.current) {
      setDraft(stored);
    }
  }, [stored]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      if (noticeRef.current !== null) window.clearTimeout(noticeRef.current);
    };
  }, []);

  function persist(next: HighlightKeyMap) {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    dirtyRef.current = false;
    void saveHighlightKey(next).then(() => {
      setSavedNotice(true);
      if (noticeRef.current !== null) window.clearTimeout(noticeRef.current);
      noticeRef.current = window.setTimeout(() => setSavedNotice(false), 1600);
    });
  }

  function updateColor(color: HighlightColor, value: string) {
    dirtyRef.current = true;
    const next: HighlightKeyMap = { ...draft };
    if (value) next[color] = value;
    else delete next[color];
    setDraft(next);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => persist(next), 450);
  }

  function clearColor(color: HighlightColor) {
    const next: HighlightKeyMap = { ...draft };
    delete next[color];
    setDraft(next);
    persist(next);
  }

  function clearAll() {
    setDraft({});
    persist({});
  }

  const hasAny = HIGHLIGHT_COLORS.some((c) => Boolean(draft[c.key]?.trim()));

  const body = (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Give each highlight colour a personal theme — like promises, prayer, or wisdom. Your labels
        appear in the Bible reader and let you gather matching verses in Threads.
      </p>

      <div className="space-y-2.5">
        {HIGHLIGHT_COLORS.map((c) => {
          const val = draft[c.key] ?? "";
          return (
            <div key={c.key} className="flex items-center gap-3">
              <span
                aria-hidden
                className={cn("h-7 w-7 shrink-0 rounded-full border border-border", c.className)}
              />
              <label
                htmlFor={`hl-key-${c.key}`}
                className="w-14 shrink-0 text-sm font-medium text-foreground/90"
              >
                {c.defaultName}
              </label>
              <div className="relative min-w-0 flex-1">
                <Input
                  id={`hl-key-${c.key}`}
                  value={val}
                  maxLength={48}
                  placeholder={c.placeholder}
                  onChange={(e) => updateColor(c.key, e.target.value)}
                  onBlur={() => {
                    if (dirtyRef.current) persist(draft);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      persist(draft);
                    }
                  }}
                  className={cn(val && "pr-9")}
                />
                {val && (
                  <button
                    type="button"
                    onClick={() => clearColor(c.key)}
                    aria-label={`Clear ${c.defaultName} label`}
                    className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:w-9"
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex min-h-7 items-center justify-between pt-1">
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {savedNotice ? "Saved — syncs with your account." : "Syncs across your devices when sync is on."}
        </span>
        {hasAny && (
          <Button variant="ghost" size="sm" onClick={clearAll} className="text-muted-foreground">
            <RotateCcw size={13} /> Clear all
          </Button>
        )}
      </div>
    </div>
  );

  if (bare) return body;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Highlight colour key</CardTitle>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}
