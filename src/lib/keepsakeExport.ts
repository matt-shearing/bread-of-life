/**
 * Pure builders for the "Ebenezer" Seasonal / Year-End Keepsake Book.
 *
 * Produces:
 *  - A self-contained, single-file typographic HTML heirloom (zero external assets,
 *    warm paper palette, serif typography, print-ready @page rules)
 *  - A clean, readable Markdown export
 *  - A Quiet Reading Portrait computed from reading logs + book chapter counts
 *
 * Pure and DOM/Dexie-free so scripts/test-keepsake.mjs runs directly under Node.
 */
import { bookByHo, parseOsis, refLabel } from "./osis.ts";
import { collapseOsisRanges } from "./verseLink.ts";
import { htmlToText } from "./htmlToText.ts";

export const DEFAULT_KEEPSAKE_TITLE = "Ebenezer — A Record of His Faithfulness";
export const DEFAULT_EPIGRAPH_TEXT =
  "Because of the loving devotion of the LORD we are not consumed, for His mercies never fail. They are new every morning; great is Your faithfulness!";
export const DEFAULT_EPIGRAPH_REF = "Lamentations 3:22–23";

export interface KeepsakePrayerUpdate {
  id: string;
  at: number;
  text: string;
  osis?: string;
}

export interface KeepsakePrayer {
  id: string;
  title: string;
  body: string;
  category: string;
  prayedCount: number;
  createdAt: number;
  answeredAt: number | null;
  answerNote: string | null;
  linkedOsis: string[];
  updates?: KeepsakePrayerUpdate[];
}

export interface KeepsakeJournalEntry {
  id: string;
  title: string;
  bodyHtml: string;
  bodyText?: string;
  tags: string[];
  linkedOsis: string[];
  createdAt: number;
}

export interface KeepsakeVerseItem {
  osis: string;
  reference: string;
  text: string;
  translation: string;
  kind: "memory" | "highlight";
  color?: string;
  date?: number;
}

export interface KeepsakeReadingPortrait {
  chaptersRead: number;
  activeDays: number;
  booksVisited: number;
  booksCompleted: string[];
  topBooks: { name: string; chapters: number }[];
}

export interface KeepsakeBookData {
  title: string;
  subtitle?: string;
  epigraphText: string;
  epigraphRef: string;
  rangeLabel: string;
  generatedAt: number;
  prayers: KeepsakePrayer[];
  journal: KeepsakeJournalEntry[];
  memoryVerses: KeepsakeVerseItem[];
  highlights: KeepsakeVerseItem[];
  reading: KeepsakeReadingPortrait;
}

export interface ReadingLogLike {
  dayKey: string;
  ho: string;
  chapter: number;
}

export interface BookIndexLike {
  id: string;
  name?: string;
  chapters: number;
}

/** Compute the Quiet Reading Portrait for a period's reading log entries. */
export function computeReadingPortrait(
  logs: Iterable<ReadingLogLike>,
  bookIndex: readonly BookIndexLike[],
): KeepsakeReadingPortrait {
  const days = new Set<string>();
  const distinctByBook = new Map<string, Set<number>>();
  const totalByBook = new Map<string, number>();
  let chaptersRead = 0;

  for (const r of logs) {
    chaptersRead++;
    days.add(r.dayKey);
    let set = distinctByBook.get(r.ho);
    if (!set) {
      set = new Set();
      distinctByBook.set(r.ho, set);
    }
    set.add(r.chapter);
    totalByBook.set(r.ho, (totalByBook.get(r.ho) ?? 0) + 1);
  }

  const booksCompleted: string[] = [];
  for (const b of bookIndex) {
    const read = distinctByBook.get(b.id);
    if (!read || b.chapters <= 0) continue;
    let validCount = 0;
    for (const ch of read) {
      if (ch >= 1 && ch <= b.chapters) validCount++;
    }
    if (validCount >= b.chapters) {
      booksCompleted.push(b.name ?? bookByHo(b.id)?.name ?? b.id);
    }
  }

  const topBooks = [...totalByBook.entries()]
    .map(([ho, chapters]) => ({
      name: bookByHo(ho)?.name ?? bookIndex.find((b) => b.id === ho)?.name ?? ho,
      chapters,
    }))
    .sort((a, b) => b.chapters - a.chapters || a.name.localeCompare(b.name))
    .slice(0, 6);

  return {
    chaptersRead,
    activeDays: days.size,
    booksVisited: distinctByBook.size,
    booksCompleted,
    topBooks,
  };
}

/** Build a clean, portable filename such as `ebenezer-2026.html`. */
export function keepsakeFileName(title: string, rangeLabel: string, ext: "html" | "md"): string {
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
  const t = slug(title || "ebenezer") || "ebenezer";
  const r = slug(rangeLabel || "");
  const base = r && !t.includes(r) ? `${t}-${r}` : t;
  return `${base}.${ext}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatLongDate(ts: number): string {
  return new Date(ts).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function formatShortDate(ts: number): string {
  return new Date(ts).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function catLabel(c: string): string {
  if (!c) return "Personal";
  return c.charAt(0).toUpperCase() + c.slice(1);
}

function formatLinkedOsis(osisList: readonly string[]): string[] {
  return collapseOsisRanges(osisList).map((c) => c.label);
}

function singleOsisLabel(osis: string): string {
  const p = parseOsis(osis);
  return p ? refLabel(p.ho, p.chapter, p.verse) : osis;
}

const ALLOWED_TAGS = new Set([
  "p",
  "br",
  "h2",
  "h3",
  "blockquote",
  "ul",
  "ol",
  "li",
  "strong",
  "b",
  "em",
  "i",
]);
const DROP_WITH_CONTENT = new Set(["script", "style", "iframe", "object", "embed", "noscript"]);
const VOID_TAGS = new Set(["br"]);

/**
 * Pure, DOM-free allowlist HTML sanitizer for journal bodies placed inside the
 * self-contained Keepsake HTML export. Strips all attributes and unsafe tags while
 * preserving clean prose formatting (paragraphs, headings, quotes, lists, emphasis).
 */
export function sanitizeKeepsakeHtml(html: string): string {
  if (!html.trim()) return "";
  // Plain text without any HTML tags → wrap paragraphs cleanly.
  if (!/<[a-zA-Z]/.test(html)) {
    return html
      .trim()
      .split(/\n{2,}/)
      .map((para) => `<p>${escapeHtml(para).replace(/\n/g, "<br>")}</p>`)
      .join("");
  }

  // Strip dropped tags along with their inner contents first.
  let cleaned = html;
  for (const tag of DROP_WITH_CONTENT) {
    cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi"), "");
    cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi"), "");
  }
  cleaned = cleaned.replace(/<!--[\s\S]*?-->/g, "");

  const out: string[] = [];
  const openStack: string[] = [];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g;

  for (const m of cleaned.matchAll(re)) {
    if (m[4] !== undefined) {
      // Text node: decode basic entities only to re-escape cleanly, or escape raw < >
      const safe = m[4].replace(/</g, "&lt;").replace(/>/g, "&gt;");
      out.push(safe);
      continue;
    }
    const closing = Boolean(m[1]);
    const tag = m[2].toLowerCase();
    const mapped = tag === "a" ? "span" : tag;

    if (tag === "a") {
      if (!closing) {
        out.push('<span class="vref">');
        openStack.push("span");
      } else {
        const idx = openStack.lastIndexOf("span");
        if (idx >= 0) {
          out.push("</span>");
          openStack.splice(idx, 1);
        }
      }
      continue;
    }

    if (!ALLOWED_TAGS.has(mapped)) continue;

    if (VOID_TAGS.has(mapped)) {
      if (!closing) out.push(`<${mapped}>`);
      continue;
    }

    if (!closing) {
      out.push(`<${mapped}>`);
      openStack.push(mapped);
    } else {
      const idx = openStack.lastIndexOf(mapped);
      if (idx >= 0) {
        for (let i = openStack.length - 1; i >= idx; i--) {
          out.push(`</${openStack[i]}>`);
        }
        openStack.length = idx;
      }
    }
  }

  for (let i = openStack.length - 1; i >= 0; i--) {
    out.push(`</${openStack[i]}>`);
  }

  return out.join("").trim();
}

const HIGHLIGHT_SWATCH: Record<string, string> = {
  amber: "#d97706",
  rose: "#e11d48",
  sky: "#0284c7",
  green: "#16a34a",
  violet: "#7c3aed",
};

/** Build a complete, self-contained single-file typographic HTML Keepsake Book. */
export function buildKeepsakeHtml(data: KeepsakeBookData): string {
  const title = data.title.trim() || DEFAULT_KEEPSAKE_TITLE;
  const epigraphText = data.epigraphText.trim() || DEFAULT_EPIGRAPH_TEXT;
  const epigraphRef = data.epigraphRef.trim() || DEFAULT_EPIGRAPH_REF;

  const summaryBits: string[] = [];
  if (data.prayers.length > 0) {
    summaryBits.push(`${data.prayers.length} answered prayer${data.prayers.length === 1 ? "" : "s"}`);
  }
  if (data.journal.length > 0) {
    summaryBits.push(`${data.journal.length} reflection${data.journal.length === 1 ? "" : "s"}`);
  }
  const scriptureCount = data.memoryVerses.length + data.highlights.length;
  if (scriptureCount > 0) {
    summaryBits.push(`${scriptureCount} treasured verse${scriptureCount === 1 ? "" : "s"}`);
  }
  if (data.reading.chaptersRead > 0) {
    summaryBits.push(`${data.reading.chaptersRead} chapter${data.reading.chaptersRead === 1 ? "" : "s"} read`);
  }

  const sections: string[] = [];

  // Part I — Answered Prayers
  if (data.prayers.length > 0) {
    const items = data.prayers
      .map((p) => {
        const meta: string[] = [];
        if (p.answeredAt) meta.push(`Answered ${formatLongDate(p.answeredAt)}`);
        meta.push(catLabel(p.category));
        if (p.prayedCount > 0) meta.push(`prayed ${p.prayedCount} time${p.prayedCount === 1 ? "" : "s"}`);

        const updates = [...(p.updates ?? [])].sort((a, b) => a.at - b.at);
        const updatesHtml = updates.length
          ? `<div class="milestones"><div class="label">Along the way</div><ol>${updates
              .map(
                (u) =>
                  `<li><span class="mdate">${escapeHtml(formatShortDate(u.at))}</span> — ${escapeHtml(u.text)}${
                    u.osis ? ` <span class="vref">(${escapeHtml(singleOsisLabel(u.osis))})</span>` : ""
                  }</li>`,
              )
              .join("")}</ol></div>`
          : "";

        const verses = formatLinkedOsis(p.linkedOsis);
        const versesHtml = verses.length
          ? `<p class="chips">${verses.map((v) => `<span class="chip">${escapeHtml(v)}</span>`).join("")}</p>`
          : "";

        return `<article class="card">
  <div class="meta">${escapeHtml(meta.join(" · "))}</div>
  <h3>${escapeHtml(p.title)}</h3>
  ${p.body?.trim() ? `<p class="request"><span class="label-inline">Requested (${escapeHtml(formatShortDate(p.createdAt))}):</span> ${escapeHtml(p.body.trim()).replace(/\n/g, "<br>")}</p>` : ""}
  ${updatesHtml}
  ${p.answerNote?.trim() ? `<div class="answer"><span class="answer-label">How God answered:</span> ${escapeHtml(p.answerNote.trim()).replace(/\n/g, "<br>")}</div>` : ""}
  ${versesHtml}
</article>`;
      })
      .join("\n");

    sections.push(`<section class="chapter">
  <div class="chapter-kicker">Part I</div>
  <h2>Answered Prayers</h2>
  <div class="stack">${items}</div>
</section>`);
  }

  // Part II — Selected Journal Reflections
  if (data.journal.length > 0) {
    const items = data.journal
      .map((j) => {
        const safeBody = sanitizeKeepsakeHtml(j.bodyHtml || j.bodyText || "");
        const chips = [
          ...formatLinkedOsis(j.linkedOsis).map((v) => `<span class="chip">${escapeHtml(v)}</span>`),
          ...j.tags.map((t) => `<span class="tag">#${escapeHtml(t)}</span>`),
        ].join("");
        return `<article class="card">
  <div class="meta">${escapeHtml(formatLongDate(j.createdAt))}</div>
  <h3>${escapeHtml(j.title.trim() || "Untitled reflection")}</h3>
  ${safeBody ? `<div class="prose">${safeBody}</div>` : ""}
  ${chips ? `<p class="chips">${chips}</p>` : ""}
</article>`;
      })
      .join("\n");

    sections.push(`<section class="chapter">
  <div class="chapter-kicker">Part II</div>
  <h2>Journal Reflections</h2>
  <div class="stack">${items}</div>
</section>`);
  }

  // Part III — Scripture Hidden in Your Heart
  if (data.memoryVerses.length > 0 || data.highlights.length > 0) {
    const memHtml = data.memoryVerses.length
      ? `<div class="subchapter">
  <h3>Hidden in Your Heart (Memory)</h3>
  <div class="stack">${data.memoryVerses
    .map(
      (v) => `<blockquote class="scripture">
    <p>“${escapeHtml(v.text)}”</p>
    <footer>— ${escapeHtml(v.reference)} <span class="trans">(${escapeHtml(v.translation)})</span></footer>
  </blockquote>`,
    )
    .join("\n")}</div>
</div>`
      : "";

    const hlHtml = data.highlights.length
      ? `<div class="subchapter">
  <h3>Highlighted Verses</h3>
  <div class="stack">${data.highlights
    .map((v) => {
      const swatch = HIGHLIGHT_SWATCH[v.color ?? "amber"] ?? HIGHLIGHT_SWATCH.amber;
      return `<blockquote class="scripture" style="border-left-color:${swatch}">
    <p>“${escapeHtml(v.text)}”</p>
    <footer>— ${escapeHtml(v.reference)} <span class="trans">(${escapeHtml(v.translation)})</span></footer>
  </blockquote>`;
    })
    .join("\n")}</div>
</div>`
      : "";

    sections.push(`<section class="chapter">
  <div class="chapter-kicker">Part III</div>
  <h2>Scripture Hidden in Your Heart</h2>
  ${memHtml}
  ${hlHtml}
</section>`);
  }

  // Part IV — Quiet Reading Portrait
  if (data.reading.chaptersRead > 0) {
    const completedHtml = data.reading.booksCompleted.length
      ? `<div class="completed"><div class="label">Books completed</div><p class="chips">${data.reading.booksCompleted
          .map((b) => `<span class="chip">${escapeHtml(b)}</span>`)
          .join("")}</p></div>`
      : "";

    const topHtml = data.reading.topBooks.length
      ? `<div class="completed"><div class="label">Most-visited books</div><p class="meta">${escapeHtml(
          data.reading.topBooks.map((b) => `${b.name} (${b.chapters})`).join(" · "),
        )}</p></div>`
      : "";

    sections.push(`<section class="chapter">
  <div class="chapter-kicker">Part IV</div>
  <h2>Quiet Reading Portrait</h2>
  <div class="stats">
    <div class="stat"><div class="stat-val">${data.reading.chaptersRead}</div><div class="stat-lbl">Chapters read</div></div>
    <div class="stat"><div class="stat-val">${data.reading.activeDays}</div><div class="stat-lbl">Days in the Word</div></div>
    <div class="stat"><div class="stat-val">${data.reading.booksVisited}</div><div class="stat-lbl">Books opened</div></div>
    <div class="stat"><div class="stat-val">${data.reading.booksCompleted.length}</div><div class="stat-lbl">Books completed</div></div>
  </div>
  ${completedHtml}
  ${topHtml}
</section>`);
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}${data.rangeLabel ? ` — ${escapeHtml(data.rangeLabel)}` : ""}</title>
<style>
  :root {
    --paper: #faf7f2;
    --card: #fffdf9;
    --ink: #292118;
    --muted: #6e6152;
    --accent: #9a6324;
    --accent-soft: #f5ead8;
    --sage: #256045;
    --sage-soft: #eef6f1;
    --rule: #e6dccd;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--paper); color: var(--ink); }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.65;
    -webkit-font-smoothing: antialiased;
  }
  .book {
    max-width: 720px;
    margin: 0 auto;
    padding: 56px 28px 72px;
  }
  .cover {
    text-align: center;
    padding: 28px 0 44px;
    border-bottom: 1px solid var(--rule);
    margin-bottom: 44px;
  }
  .brand {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--accent);
    margin-bottom: 12px;
  }
  h1 {
    font-family: "Merriweather", Georgia, "Charter", "Iowan Old Style", serif;
    font-size: 34px;
    line-height: 1.22;
    margin: 0;
    color: var(--ink);
  }
  .range {
    font-size: 14px;
    color: var(--muted);
    margin-top: 10px;
    letter-spacing: 0.04em;
  }
  .epigraph {
    font-family: "Merriweather", Georgia, serif;
    font-style: italic;
    font-size: 17px;
    line-height: 1.7;
    color: var(--muted);
    max-width: 540px;
    margin: 28px auto 6px;
  }
  .epigraph-ref {
    font-size: 13px;
    color: var(--muted);
    margin: 0;
  }
  .summary {
    margin-top: 24px;
    font-size: 13px;
    color: var(--accent);
    font-weight: 500;
  }
  .chapter {
    margin-bottom: 48px;
  }
  .chapter-kicker {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--accent);
  }
  h2 {
    font-family: "Merriweather", Georgia, serif;
    font-size: 24px;
    margin: 4px 0 20px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--rule);
  }
  h3 {
    font-family: "Merriweather", Georgia, serif;
    font-size: 18px;
    line-height: 1.35;
    margin: 6px 0 8px;
  }
  .subchapter { margin-top: 24px; }
  .subchapter > h3 {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    font-size: 13px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--muted);
    margin-bottom: 12px;
  }
  .stack { display: flex; flex-direction: column; gap: 18px; }
  .card {
    background: var(--card);
    border: 1px solid var(--rule);
    border-radius: 12px;
    padding: 20px 22px;
    break-inside: avoid;
  }
  .meta { font-size: 12px; color: var(--muted); }
  .request { font-size: 14px; color: var(--muted); margin: 10px 0 0; }
  .label, .label-inline {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--muted);
  }
  .label { margin-bottom: 6px; }
  .milestones {
    margin-top: 14px;
    padding-left: 14px;
    border-left: 2px solid var(--rule);
  }
  .milestones ol {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 13.5px;
  }
  .mdate { font-weight: 600; color: var(--accent); }
  .answer {
    margin-top: 14px;
    padding: 12px 14px;
    border-radius: 8px;
    background: var(--sage-soft);
    font-size: 14.5px;
  }
  .answer-label { font-weight: 700; color: var(--sage); }
  .prose { font-size: 14.5px; margin-top: 10px; }
  .prose p { margin: 0 0 10px; }
  .prose p:last-child { margin-bottom: 0; }
  .prose blockquote {
    margin: 10px 0;
    padding: 8px 14px;
    border-left: 3px solid var(--accent);
    background: var(--accent-soft);
    font-family: "Merriweather", Georgia, serif;
    font-style: italic;
  }
  .vref { color: var(--accent); font-weight: 500; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 0; }
  .chip, .tag {
    display: inline-block;
    font-size: 11.5px;
    padding: 2px 9px;
    border-radius: 999px;
    border: 1px solid var(--rule);
  }
  .chip { background: var(--accent-soft); color: var(--accent); border-color: #e4cfa9; }
  .tag { color: var(--muted); }
  .scripture {
    margin: 0;
    padding: 14px 18px;
    background: var(--card);
    border: 1px solid var(--rule);
    border-left: 3px solid var(--accent);
    border-radius: 0 10px 10px 0;
    break-inside: avoid;
  }
  .scripture p {
    font-family: "Merriweather", Georgia, serif;
    font-size: 15.5px;
    line-height: 1.72;
    margin: 0;
  }
  .scripture footer {
    margin-top: 8px;
    font-size: 12.5px;
    color: var(--muted);
  }
  .trans { opacity: 0.8; }
  .stats {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 12px;
    margin-bottom: 18px;
  }
  .stat {
    background: var(--card);
    border: 1px solid var(--rule);
    border-radius: 10px;
    padding: 14px;
    text-align: center;
  }
  .stat-val {
    font-family: "Merriweather", Georgia, serif;
    font-size: 24px;
    font-weight: 700;
    color: var(--accent);
  }
  .stat-lbl { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .completed { margin-top: 14px; }
  .colophon {
    margin-top: 56px;
    padding-top: 24px;
    border-top: 1px solid var(--rule);
    text-align: center;
    color: var(--muted);
  }
  .colophon blockquote {
    font-family: "Merriweather", Georgia, serif;
    font-style: italic;
    margin: 0 0 6px;
  }
  .colophon .small { font-size: 12px; margin-top: 14px; opacity: 0.8; }
  @media (max-width: 560px) {
    .stats { grid-template-columns: repeat(2, 1fr); }
    .book { padding: 32px 18px 48px; }
    h1 { font-size: 28px; }
  }
  @media print {
    @page { margin: 18mm 16mm; }
    body { background: #fff; }
    .book { padding: 0; max-width: none; }
    .card, .scripture, .stat { background: #fff; border-color: #ddd; }
    .chapter { break-before: auto; }
  }
</style>
</head>
<body>
<main class="book">
  <header class="cover">
    <div class="brand">Bread of Life · Ebenezer Keepsake</div>
    <h1>${escapeHtml(title)}</h1>
    ${data.subtitle ? `<p class="range">${escapeHtml(data.subtitle)}</p>` : ""}
    ${data.rangeLabel ? `<p class="range">${escapeHtml(data.rangeLabel)}</p>` : ""}
    <p class="epigraph">“${escapeHtml(epigraphText)}”</p>
    <p class="epigraph-ref">${escapeHtml(epigraphRef)}</p>
    ${summaryBits.length ? `<p class="summary">${escapeHtml(summaryBits.join(" · "))}</p>` : ""}
  </header>
  ${sections.join("\n")}
  <footer class="colophon">
    <blockquote>“Give thanks to the LORD, for He is good; His loving devotion endures forever.”</blockquote>
    <div>Psalm 107:1</div>
    <div class="small">Prepared on ${escapeHtml(formatLongDate(data.generatedAt))} with Bread of Life</div>
  </footer>
</main>
</body>
</html>
`;
}

/** Build a clean Markdown version of the Keepsake Book. */
export function buildKeepsakeMarkdown(data: KeepsakeBookData): string {
  const title = data.title.trim() || DEFAULT_KEEPSAKE_TITLE;
  const epigraphText = data.epigraphText.trim() || DEFAULT_EPIGRAPH_TEXT;
  const epigraphRef = data.epigraphRef.trim() || DEFAULT_EPIGRAPH_REF;

  const out: string[] = [`# ${title}`, ""];
  if (data.rangeLabel) out.push(`_${data.rangeLabel}_`, "");
  out.push(`> “${epigraphText}” — ${epigraphRef}`, "");

  if (data.prayers.length > 0) {
    out.push("## I. Answered Prayers", "");
    for (const p of data.prayers) {
      out.push(`### ${p.title}`);
      const meta: string[] = [];
      if (p.answeredAt) meta.push(`Answered ${formatLongDate(p.answeredAt)}`);
      meta.push(catLabel(p.category));
      if (p.prayedCount > 0) meta.push(`prayed ${p.prayedCount} time${p.prayedCount === 1 ? "" : "s"}`);
      out.push(meta.join(" · "), "");

      if (p.body?.trim()) {
        out.push(`**Requested (${formatShortDate(p.createdAt)}):** ${p.body.trim()}`, "");
      }
      const updates = [...(p.updates ?? [])].sort((a, b) => a.at - b.at);
      if (updates.length > 0) {
        out.push("**Along the way:**");
        for (const u of updates) {
          const ref = u.osis ? ` (${singleOsisLabel(u.osis)})` : "";
          out.push(`- **${formatShortDate(u.at)}:** ${u.text}${ref}`);
        }
        out.push("");
      }
      if (p.answerNote?.trim()) {
        out.push(`**How God answered:** ${p.answerNote.trim()}`, "");
      }
      const verses = formatLinkedOsis(p.linkedOsis);
      if (verses.length > 0) {
        out.push(`**Verses:** ${verses.join("; ")}`, "");
      }
    }
  }

  if (data.journal.length > 0) {
    out.push("## II. Journal Reflections", "");
    for (const j of data.journal) {
      out.push(`### ${j.title.trim() || "Untitled reflection"}`);
      const meta = [formatLongDate(j.createdAt), ...j.tags.map((t) => `#${t}`)];
      out.push(meta.join(" · "), "");
      const body = (j.bodyText ?? htmlToText(j.bodyHtml)).trim();
      if (body) out.push(body, "");
      const verses = formatLinkedOsis(j.linkedOsis);
      if (verses.length > 0) out.push(`**Verses:** ${verses.join("; ")}`, "");
    }
  }

  if (data.memoryVerses.length > 0 || data.highlights.length > 0) {
    out.push("## III. Scripture Hidden in Your Heart", "");
    if (data.memoryVerses.length > 0) {
      out.push("### Memorised Verses", "");
      for (const v of data.memoryVerses) {
        out.push(`> “${v.text}”`, `> — ${v.reference} (${v.translation})`, "");
      }
    }
    if (data.highlights.length > 0) {
      out.push("### Highlighted Verses", "");
      for (const v of data.highlights) {
        out.push(`> “${v.text}”`, `> — ${v.reference} (${v.translation})`, "");
      }
    }
  }

  if (data.reading.chaptersRead > 0) {
    out.push("## IV. Quiet Reading Portrait", "");
    out.push(`- **Chapters read:** ${data.reading.chaptersRead}`);
    out.push(`- **Days in the Word:** ${data.reading.activeDays}`);
    out.push(`- **Books opened:** ${data.reading.booksVisited}`);
    if (data.reading.booksCompleted.length > 0) {
      out.push(`- **Books completed:** ${data.reading.booksCompleted.join(", ")}`);
    }
    if (data.reading.topBooks.length > 0) {
      out.push(
        `- **Most-visited books:** ${data.reading.topBooks.map((b) => `${b.name} (${b.chapters})`).join(", ")}`,
      );
    }
    out.push("");
  }

  out.push(
    "---",
    "",
    "> “Give thanks to the LORD, for He is good; His loving devotion endures forever.” — Psalm 107:1",
    "",
  );
  return out.join("\n");
}
