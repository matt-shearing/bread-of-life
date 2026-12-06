/**
 * Unit tests for the "Ebenezer" Keepsake Book HTML & Markdown export builders
 * and Quiet Reading Portrait aggregator.
 *
 * Run: node --test-reporter=spec scripts/test-keepsake.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildKeepsakeHtml,
  buildKeepsakeMarkdown,
  computeReadingPortrait,
  DEFAULT_EPIGRAPH_REF,
  DEFAULT_EPIGRAPH_TEXT,
  keepsakeFileName,
  sanitizeKeepsakeHtml,
} from "../src/lib/keepsakeExport.ts";

function sampleBook() {
  return {
    title: "Ebenezer 2026",
    epigraphText: DEFAULT_EPIGRAPH_TEXT,
    epigraphRef: DEFAULT_EPIGRAPH_REF,
    rangeLabel: "2026",
    generatedAt: new Date(2026, 11, 6, 12, 0, 0).getTime(),
    prayers: [
      {
        id: "p1",
        title: "Provision for <family> & peace",
        body: "Asked God for steady provision.",
        category: "family",
        prayedCount: 14,
        createdAt: new Date(2026, 0, 10, 12).getTime(),
        answeredAt: new Date(2026, 4, 20, 12).getTime(),
        answerNote: "He opened an unexpected door right on time.",
        linkedOsis: ["Phil.4.6", "Phil.4.7"],
        updates: [
          {
            id: "u2",
            at: new Date(2026, 3, 2, 12).getTime(),
            text: "Second interview went well.",
          },
          {
            id: "u1",
            at: new Date(2026, 1, 14, 12).getTime(),
            text: "First encouragement from a friend.",
            osis: "Ps.23.1",
          },
        ],
      },
    ],
    journal: [
      {
        id: "j1",
        title: "Morning mercies",
        bodyHtml:
          '<p>God met me in <strong>Lamentations 3</strong>.</p><blockquote><p>Great is Your faithfulness</p></blockquote><script>alert("xss")</script>',
        tags: ["gratitude"],
        linkedOsis: ["Lam.3.22", "Lam.3.23"],
        createdAt: new Date(2026, 2, 15, 12).getTime(),
      },
    ],
    memoryVerses: [
      {
        osis: "Rom.8.28",
        reference: "Romans 8:28",
        text: "And we know that God works all things together for the good of those who love Him.",
        translation: "BSB",
        kind: "memory",
      },
    ],
    highlights: [
      {
        osis: "Ps.23.1",
        reference: "Psalm 23:1",
        text: "The LORD is my shepherd; I shall not want.",
        translation: "BSB",
        kind: "highlight",
        color: "amber",
      },
    ],
    reading: {
      chaptersRead: 42,
      activeDays: 28,
      booksVisited: 4,
      booksCompleted: ["Ruth", "Philippians"],
      topBooks: [
        { name: "Psalms", chapters: 20 },
        { name: "John", chapters: 14 },
      ],
    },
  };
}

test("buildKeepsakeHtml generates self-contained typographic HTML with all four parts and escapes unsafe HTML", () => {
  const html = buildKeepsakeHtml(sampleBook());
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<title>Ebenezer 2026 — 2026</title>"));
  assert.ok(html.includes("Lamentations 3:22–23"));
  // Escaped title, no raw script injection
  assert.ok(html.includes("Provision for &lt;family&gt; &amp; peace"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('alert("xss")'));
  // Testimony arc: updates sorted chronologically (u1 before u2)
  const idxU1 = html.indexOf("First encouragement from a friend.");
  const idxU2 = html.indexOf("Second interview went well.");
  const idxAns = html.indexOf("He opened an unexpected door right on time.");
  assert.ok(idxU1 > 0 && idxU2 > idxU1 && idxAns > idxU2);
  assert.ok(html.includes("Philippians 4:6–7"));
  // All four parts present
  assert.ok(html.includes("Answered Prayers"));
  assert.ok(html.includes("Journal Reflections"));
  assert.ok(html.includes("Scripture Hidden in Your Heart"));
  assert.ok(html.includes("Quiet Reading Portrait"));
  assert.ok(html.includes("Romans 8:28"));
  assert.ok(html.includes("The LORD is my shepherd"));
  assert.ok(html.includes("Ruth"));
  assert.ok(html.includes("Psalm 107:1"));
});

test("buildKeepsakeMarkdown renders all sections cleanly and omits empty sections", () => {
  const md = buildKeepsakeMarkdown(sampleBook());
  assert.ok(md.startsWith("# Ebenezer 2026"));
  assert.ok(md.includes("## I. Answered Prayers"));
  assert.ok(md.includes("**Along the way:**"));
  assert.ok(md.includes("First encouragement from a friend. (Psalms 23:1)"));
  assert.ok(md.includes("**How God answered:** He opened an unexpected door right on time."));
  assert.ok(md.includes("## II. Journal Reflections"));
  assert.ok(md.includes("## III. Scripture Hidden in Your Heart"));
  assert.ok(md.includes("## IV. Quiet Reading Portrait"));
  assert.ok(md.includes("- **Books completed:** Ruth, Philippians"));

  // Empty book omits Parts I–IV cleanly
  const emptyMd = buildKeepsakeMarkdown({
    title: "Quiet Year",
    epigraphText: DEFAULT_EPIGRAPH_TEXT,
    epigraphRef: DEFAULT_EPIGRAPH_REF,
    rangeLabel: "2025",
    generatedAt: Date.now(),
    prayers: [],
    journal: [],
    memoryVerses: [],
    highlights: [],
    reading: { chaptersRead: 0, activeDays: 0, booksVisited: 0, booksCompleted: [], topBooks: [] },
  });
  assert.ok(!emptyMd.includes("## I."));
  assert.ok(!emptyMd.includes("## II."));
  assert.ok(!emptyMd.includes("## III."));
  assert.ok(!emptyMd.includes("## IV."));
});

test("sanitizeKeepsakeHtml preserves formatting tags and strips scripts and attributes", () => {
  const dirty =
    '<p onclick="evil()">Hello <strong>world</strong></p><img src=x onerror=alert(1)><a href="javascript:alert(1)">John 3:16</a><style>body{display:none}</style>';
  const clean = sanitizeKeepsakeHtml(dirty);
  assert.equal(clean, '<p>Hello <strong>world</strong></p><span class="vref">John 3:16</span>');
});

test("computeReadingPortrait aggregates chapters, days, visited and completed books", () => {
  const logs = [
    { dayKey: "2026-01-01", ho: "RUT", chapter: 1 },
    { dayKey: "2026-01-01", ho: "RUT", chapter: 2 },
    { dayKey: "2026-01-02", ho: "RUT", chapter: 3 },
    { dayKey: "2026-01-02", ho: "RUT", chapter: 4 },
    { dayKey: "2026-01-03", ho: "RUT", chapter: 1 }, // re-read counts in chaptersRead, not double-counting distinct
    { dayKey: "2026-01-04", ho: "JHN", chapter: 1 },
    { dayKey: "2026-01-04", ho: "JHN", chapter: 99 }, // out-of-range ignored for completion
  ];
  const index = [
    { id: "RUT", name: "Ruth", chapters: 4 },
    { id: "JHN", name: "John", chapters: 21 },
  ];
  const portrait = computeReadingPortrait(logs, index);
  assert.equal(portrait.chaptersRead, 7);
  assert.equal(portrait.activeDays, 4);
  assert.equal(portrait.booksVisited, 2);
  assert.deepEqual(portrait.booksCompleted, ["Ruth"]);
  assert.equal(portrait.topBooks[0].name, "Ruth");
  assert.equal(portrait.topBooks[0].chapters, 5);
});

test("keepsakeFileName builds safe slugs", () => {
  assert.equal(keepsakeFileName("Ebenezer — A Record", "2026", "html"), "ebenezer-a-record-2026.html");
  assert.equal(keepsakeFileName("Ebenezer 2026", "2026", "md"), "ebenezer-2026.md");
});
