/**
 * Formatting, grouping, and hyperlink helpers for scripture inserted into journal entries.
 *
 * Pure and dependency-free (apart from ./osis.ts), so scripts/test-verse-link.mjs
 * can run directly under Node without a bundler.
 */
import { bookByHo, parseOsis, toOsis } from "./osis.ts";

export type JournalVerseStyle = "link" | "inline" | "blockquote";

export interface JournalVerseOptions {
  style: JournalVerseStyle;
  showTranslation: boolean;
  showVerseNumbers: boolean;
}

export interface PickedVerse {
  osis: string;
  ho: string;
  chapter: number;
  verse: number;
  text: string;
  translationId: string;
  translationShort: string;
}

export interface PickedPassage {
  ho: string;
  chapter: number;
  verses: { n: number; text: string }[];
  translationId: string;
  translationShort: string;
}

export interface ChapterItemLike {
  t: "v" | "h";
  n?: number;
  text: string;
}

export interface ChapterSection {
  id: string;
  heading: string | null;
  verses: { n: number; text: string }[];
}

export interface ParsedVerseHref {
  ho: string;
  chapter: number;
  verse?: number;
  verseEnd?: number;
  osisList: string[];
  label: string;
}

export interface CollapsedOsisChip {
  /** First OSIS in the run (used for keys and opening in the Bible reader). */
  key: string;
  ho: string;
  chapter: number;
  verseStart?: number;
  verseEnd?: number;
  osisList: string[];
  label: string;
}

export const VERSE_HREF_PREFIX = "#bol-verse:";

const MAX_VERSE_SPAN = 200;

const SUPER_DIGITS = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"];

export function toSuperscript(n: number): string {
  return String(Math.trunc(n))
    .split("")
    .map((ch) => {
      const d = ch.charCodeAt(0) - 48;
      return d >= 0 && d <= 9 ? SUPER_DIGITS[d] : ch;
    })
    .join("");
}

export function normalizeJournalVerseStyle(raw: unknown): JournalVerseStyle {
  return raw === "link" || raw === "inline" || raw === "blockquote" ? raw : "blockquote";
}

function displayBookName(ho: string, hasVerse: boolean): string {
  if (ho === "PSA" && hasVerse) return "Psalm";
  return bookByHo(ho)?.name ?? ho;
}

/** Human-friendly passage reference using an en-dash for ranges (e.g. "Psalm 23:1–6"). */
export function formatPassageRef(ho: string, chapter: number, vStart?: number, vEnd?: number): string {
  const name = displayBookName(ho, vStart != null);
  if (vStart == null) return `${name} ${chapter}`;
  if (vEnd == null || vEnd === vStart) return `${name} ${chapter}:${vStart}`;
  return `${name} ${chapter}:${vStart}–${vEnd}`;
}

export function formatPassageLabel(
  p: Pick<PickedPassage, "ho" | "chapter" | "verses" | "translationShort">,
  showTranslation: boolean,
): string {
  const first = p.verses[0]?.n;
  const last = p.verses[p.verses.length - 1]?.n;
  const base = formatPassageRef(p.ho, p.chapter, first, last);
  return showTranslation && p.translationShort ? `${base} (${p.translationShort})` : base;
}

/**
 * Canonical internal fragment href for a scripture link inside journal HTML.
 * Uses `#` so DOMPurify's `ALLOWED_URI_REGEXP` preserves it even on older v0.5 clients.
 */
export function verseHref(ho: string, chapter: number, vStart?: number, vEnd?: number): string {
  if (vStart == null) return `${VERSE_HREF_PREFIX}${toOsis(ho, chapter)}`;
  const start = toOsis(ho, chapter, vStart);
  if (vEnd == null || vEnd <= vStart) return `${VERSE_HREF_PREFIX}${start}`;
  return `${VERSE_HREF_PREFIX}${start}-${vEnd}`;
}

/** Parse a `#bol-verse:...` href back into structured passage info, or null if invalid. */
export function parseVerseHref(href: string | null | undefined): ParsedVerseHref | null {
  if (!href) return null;
  const idx = href.indexOf(VERSE_HREF_PREFIX);
  if (idx < 0) return null;
  const body = href.slice(idx + VERSE_HREF_PREFIX.length).trim();
  if (!body) return null;

  const rangeMatch = /^([^.\s]+\.\d+\.(\d+))-(\d+)$/.exec(body);
  if (rangeMatch) {
    const base = parseOsis(rangeMatch[1]);
    const end = Number(rangeMatch[3]);
    if (!base || base.verse == null || !Number.isInteger(end) || end < base.verse) return null;
    if (base.chapter < 1 || base.verse < 1 || end - base.verse > MAX_VERSE_SPAN) return null;
    const osisList: string[] = [];
    for (let v = base.verse; v <= end; v++) osisList.push(toOsis(base.ho, base.chapter, v));
    return {
      ho: base.ho,
      chapter: base.chapter,
      verse: base.verse,
      verseEnd: end,
      osisList,
      label: formatPassageRef(base.ho, base.chapter, base.verse, end),
    };
  }

  const single = parseOsis(body);
  if (!single || single.chapter < 1) return null;
  if (single.verse != null && single.verse < 1) return null;
  const osisList = single.verse != null ? [toOsis(single.ho, single.chapter, single.verse)] : [toOsis(single.ho, single.chapter)];
  return {
    ho: single.ho,
    chapter: single.chapter,
    verse: single.verse,
    osisList,
    label: formatPassageRef(single.ho, single.chapter, single.verse),
  };
}

/**
 * Group stacked picked verses into contiguous passages.
 * Preserves the order in which chapters were first added, sorts verses within a chapter,
 * and splits non-contiguous verses (e.g. John 3:16 and John 3:36) into separate passages.
 */
export function groupPickedVerses(items: readonly PickedVerse[]): PickedPassage[] {
  const byChapter = new Map<
    string,
    { ho: string; chapter: number; translationId: string; translationShort: string; verses: Map<number, string> }
  >();

  for (const item of items) {
    const key = `${item.ho}.${item.chapter}.${item.translationId}`;
    let bucket = byChapter.get(key);
    if (!bucket) {
      bucket = {
        ho: item.ho,
        chapter: item.chapter,
        translationId: item.translationId,
        translationShort: item.translationShort,
        verses: new Map(),
      };
      byChapter.set(key, bucket);
    }
    bucket.verses.set(item.verse, item.text);
  }

  const out: PickedPassage[] = [];
  for (const bucket of byChapter.values()) {
    const sorted = [...bucket.verses.entries()].sort((a, b) => a[0] - b[0]);
    let run: { n: number; text: string }[] = [];
    for (const [n, text] of sorted) {
      if (run.length > 0 && n !== run[run.length - 1].n + 1) {
        out.push({
          ho: bucket.ho,
          chapter: bucket.chapter,
          translationId: bucket.translationId,
          translationShort: bucket.translationShort,
          verses: run,
        });
        run = [];
      }
      run.push({ n, text });
    }
    if (run.length > 0) {
      out.push({
        ho: bucket.ho,
        chapter: bucket.chapter,
        translationId: bucket.translationId,
        translationShort: bucket.translationShort,
        verses: run,
      });
    }
  }
  return out;
}

/** Split a chapter's flat heading/verse list into pericope sections for 1-click section selection. */
export function groupChapterSections(items: readonly ChapterItemLike[]): ChapterSection[] {
  const sections: ChapterSection[] = [];
  let current: ChapterSection | null = null;

  for (const item of items) {
    if (item.t === "h") {
      if (current && current.verses.length > 0) sections.push(current);
      current = { id: `sec-${sections.length}-${item.text.slice(0, 24)}`, heading: item.text, verses: [] };
    } else if (item.t === "v" && typeof item.n === "number") {
      if (!current) current = { id: `sec-${sections.length}-intro`, heading: null, verses: [] };
      current.verses.push({ n: item.n, text: item.text });
    }
  }
  if (current && current.verses.length > 0) sections.push(current);
  return sections;
}

/** Collapse an array of OSIS strings into clean display chips (merging contiguous verses in the same chapter). */
export function collapseOsisRanges(osisList: readonly string[]): CollapsedOsisChip[] {
  const seen = new Set<string>();
  const orderedGroups: Array<
    | { kind: "chapter"; key: string; ho: string; chapter: number; verses: number[]; chapterRef?: string }
    | { kind: "raw"; raw: string }
  > = [];
  const chapterGroups = new Map<string, { kind: "chapter"; key: string; ho: string; chapter: number; verses: number[]; chapterRef?: string }>();

  for (const raw of osisList) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const p = parseOsis(raw);
    if (!p) {
      orderedGroups.push({ kind: "raw", raw });
      continue;
    }
    const chKey = `${p.ho}.${p.chapter}`;
    let g = chapterGroups.get(chKey);
    if (!g) {
      g = { kind: "chapter", key: chKey, ho: p.ho, chapter: p.chapter, verses: [] };
      chapterGroups.set(chKey, g);
      orderedGroups.push(g);
    }
    if (p.verse != null) g.verses.push(p.verse);
    else g.chapterRef = raw;
  }

  const chips: CollapsedOsisChip[] = [];
  for (const g of orderedGroups) {
    if (g.kind === "raw") {
      chips.push({ key: g.raw, ho: "", chapter: 0, osisList: [g.raw], label: g.raw });
      continue;
    }
    if (g.chapterRef) {
      chips.push({
        key: g.chapterRef,
        ho: g.ho,
        chapter: g.chapter,
        osisList: [g.chapterRef],
        label: formatPassageRef(g.ho, g.chapter),
      });
    }
    if (g.verses.length === 0) continue;
    const sorted = [...g.verses].sort((a, b) => a - b);
    let start = sorted[0];
    let prev = sorted[0];
    const emit = (s: number, e: number) => {
      const list: string[] = [];
      for (let v = s; v <= e; v++) list.push(toOsis(g.ho, g.chapter, v));
      chips.push({
        key: list[0],
        ho: g.ho,
        chapter: g.chapter,
        verseStart: s,
        verseEnd: e > s ? e : undefined,
        osisList: list,
        label: formatPassageRef(g.ho, g.chapter, s, e > s ? e : undefined),
      });
    };
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] === prev + 1) {
        prev = sorted[i];
      } else {
        emit(start, prev);
        start = sorted[i];
        prev = sorted[i];
      }
    }
    emit(start, prev);
  }
  return chips;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatVerseText(verses: readonly { n: number; text: string }[], showVerseNumbers: boolean): string {
  const showNums = showVerseNumbers && verses.length > 1;
  return verses
    .map((v) => {
      const clean = escapeHtml(v.text.trim());
      return showNums ? `${toSuperscript(v.n)}\u00A0${clean}` : clean;
    })
    .join(" ");
}

/** Render one or more stacked passages into clean semantic HTML for Tiptap + DOMPurify. */
export function formatPassagesHtml(passages: readonly PickedPassage[], opts: JournalVerseOptions): string {
  if (passages.length === 0) return "";

  if (opts.style === "link") {
    return passages
      .map((p) => {
        const first = p.verses[0]?.n;
        const last = p.verses[p.verses.length - 1]?.n;
        const href = verseHref(p.ho, p.chapter, first, last);
        const label = escapeHtml(formatPassageLabel(p, opts.showTranslation));
        return `<a href="${href}">${label}</a>`;
      })
      .join("; ");
  }

  if (opts.style === "inline") {
    return passages
      .map((p) => {
        const first = p.verses[0]?.n;
        const last = p.verses[p.verses.length - 1]?.n;
        const href = verseHref(p.ho, p.chapter, first, last);
        const label = escapeHtml(formatPassageLabel(p, opts.showTranslation));
        const body = formatVerseText(p.verses, opts.showVerseNumbers);
        return `“${body}” (<a href="${href}">${label}</a>)`;
      })
      .join(" ");
  }

  // "blockquote"
  return passages
    .map((p) => {
      const first = p.verses[0]?.n;
      const last = p.verses[p.verses.length - 1]?.n;
      const href = verseHref(p.ho, p.chapter, first, last);
      const label = escapeHtml(formatPassageLabel(p, opts.showTranslation));
      const body = formatVerseText(p.verses, opts.showVerseNumbers);
      return `<blockquote><p>${body}</p><p>— <a href="${href}">${label}</a></p></blockquote>`;
    })
    .join("");
}

/** Deduplicated canonical OSIS list for all verses in the given passages. */
export function extractOsisFromPassages(passages: readonly PickedPassage[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of passages) {
    for (const v of p.verses) {
      const osis = toOsis(p.ho, p.chapter, v.n);
      if (!seen.has(osis)) {
        seen.add(osis);
        out.push(osis);
      }
    }
  }
  return out;
}
