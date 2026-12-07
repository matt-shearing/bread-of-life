import { useEffect, useMemo, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Input,
  Textarea,
} from "@/components/ui";
import { addJournalEntry, addPrayer } from "@/db/repos";
import { translationById } from "@/data/bible";
import { toOsis } from "@/lib/osis";
import { formatPassagesHtml, type PickedPassage } from "@/lib/verseLink";
import { useUI } from "@/store/ui";

export interface CaptureVerse {
  n: number;
  text: string;
}

interface Props {
  mode: "journal" | "prayer" | null;
  ho: string;
  chapter: number;
  /** Single-verse convenience props (used when `verses` is omitted). */
  verse?: number;
  verseEnd?: number;
  verseText?: string;
  /** One or more verses captured together (takes precedence over `verse`/`verseText`). */
  verses?: CaptureVerse[];
  label: string; // e.g. "John 3:16" or "John 3:16–18"
  translationId?: string;
  translationShort?: string;
  onClose: () => void;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function plainTextToHtml(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  return trimmed
    .split(/\n{2,}/)
    .map((para) => `<p>${para.split("\n").map(escapeHtml).join("<br>")}</p>`)
    .join("");
}

/** Universal capture: turn a verse or passage into a journal entry or a prayer.
 *  This is the cross-module connective tissue the "homebase" idea is built on. */
export function CaptureDialog({
  mode,
  ho,
  chapter,
  verse,
  verseEnd,
  verseText,
  verses,
  label,
  translationId,
  translationShort,
  onClose,
}: Props) {
  const {
    translation,
    journalVerseStyle,
    journalVerseShowTranslation,
    journalVerseShowNumbers,
  } = useUI();

  const activeTransId = translationId ?? translation;
  const activeTransShort = translationShort ?? translationById(activeTransId)?.short ?? activeTransId;

  const verseList = useMemo<CaptureVerse[]>(() => {
    if (verses && verses.length > 0) return verses;
    if (verse != null) return [{ n: verse, text: verseText ?? "" }];
    return [];
  }, [verses, verse, verseText]);

  const linkedOsis = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (n: number) => {
      const osis = toOsis(ho, chapter, n);
      if (!seen.has(osis)) {
        seen.add(osis);
        out.push(osis);
      }
    };
    if (verses && verses.length > 0) {
      for (const v of verses) add(v.n);
    } else if (verse != null) {
      const end = verseEnd != null && verseEnd > verse ? verseEnd : verse;
      for (let n = verse; n <= end; n++) add(n);
    }
    return out;
  }, [ho, chapter, verses, verse, verseEnd]);

  const [title, setTitle] = useState(mode === "journal" ? `Reflection on ${label}` : "");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTitle(mode === "journal" ? `Reflection on ${label}` : "");
    setBody("");
  }, [mode, label]);

  async function submit() {
    setBusy(true);
    try {
      if (mode === "journal") {
        let passageHtml = "";
        if (verseList.length > 0) {
          const passage: PickedPassage = {
            ho,
            chapter,
            verses: verseList,
            translationId: activeTransId,
            translationShort: activeTransShort,
          };
          const formatted = formatPassagesHtml([passage], {
            style: journalVerseStyle,
            showTranslation: journalVerseShowTranslation,
            showVerseNumbers: journalVerseShowNumbers,
          });
          passageHtml =
            journalVerseStyle === "blockquote" ? formatted : formatted ? `<p>${formatted}</p>` : "";
        }
        const userHtml = plainTextToHtml(body);
        const fullBody = [passageHtml, userHtml].filter(Boolean).join("");
        await addJournalEntry({
          title,
          body: fullBody,
          linkedOsis,
          tags: ["scripture"],
          source: "bible",
        });
      } else if (mode === "prayer") {
        await addPrayer({
          title: title || label,
          body,
          linkedOsis,
          category: "personal",
        });
      }
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={mode !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>{mode === "journal" ? "New journal entry" : "Pray about this"}</DialogTitle>
        <DialogDescription>
          Linked to <span className="font-medium text-foreground">{label}</span> ({activeTransShort})
        </DialogDescription>

        {verseList.length > 0 && (
          <blockquote className="max-h-40 overflow-y-auto rounded-md border-l-2 border-primary bg-primary-50 px-3 py-2 font-serif text-sm italic text-foreground dark:bg-primary/10">
            {verseList.length === 1 ? (
              <>“{verseList[0].text}”</>
            ) : (
              <span className="leading-relaxed">
                “
                {verseList.map((v, idx) => (
                  <span key={v.n}>
                    {idx > 0 && " "}
                    <sup className="mr-0.5 not-italic font-sans text-[0.7em] font-semibold text-primary-700 dark:text-primary-400">
                      {v.n}
                    </sup>
                    {v.text}
                  </span>
                ))}
                ”
              </span>
            )}
          </blockquote>
        )}

        <div className="space-y-2">
          <Input
            aria-label={mode === "journal" ? "Title" : "Prayer"}
            placeholder={mode === "journal" ? "Title" : "What are you praying for?"}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <Textarea
            aria-label={mode === "journal" ? "Reflection" : "Details (optional)"}
            placeholder={mode === "journal" ? "Write your reflection…" : "Add any details (optional)"}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={4}
          />
        </div>

        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || (mode === "prayer" && !title.trim())}>
            {mode === "journal" ? "Save entry" : "Add prayer"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
