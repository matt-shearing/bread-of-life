/**
 * Unit tests for journal verse linking, stacking, section grouping, HTML formatting,
 * and Markdown export handling of internal `#bol-verse:` hyperlinks.
 *
 * Run: node --test-reporter=spec scripts/test-verse-link.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collapseOsisRanges,
  extractOsisFromPassages,
  formatPassageLabel,
  formatPassagesHtml,
  groupChapterSections,
  groupPickedVerses,
  normalizeJournalVerseStyle,
  parseVerseHref,
  toSuperscript,
  verseHref,
} from "../src/lib/verseLink.ts";

test("verseHref and parseVerseHref round-trip single verses, ranges, and chapters", () => {
  assert.equal(verseHref("JHN", 3, 16), "#bol-verse:John.3.16");
  assert.equal(verseHref("JHN", 3, 16, 16), "#bol-verse:John.3.16");
  assert.equal(verseHref("JHN", 3, 16, 18), "#bol-verse:John.3.16-18");
  assert.equal(verseHref("PSA", 23), "#bol-verse:Ps.23");

  assert.deepEqual(parseVerseHref("#bol-verse:John.3.16"), {
    ho: "JHN",
    chapter: 3,
    verse: 16,
    osisList: ["John.3.16"],
    label: "John 3:16",
  });
  assert.deepEqual(parseVerseHref("#bol-verse:John.3.16-18"), {
    ho: "JHN",
    chapter: 3,
    verse: 16,
    verseEnd: 18,
    osisList: ["John.3.16", "John.3.17", "John.3.18"],
    label: "John 3:16–18",
  });
  assert.deepEqual(parseVerseHref("#bol-verse:Ps.23.1-3"), {
    ho: "PSA",
    chapter: 23,
    verse: 1,
    verseEnd: 3,
    osisList: ["Ps.23.1", "Ps.23.2", "Ps.23.3"],
    label: "Psalm 23:1–3",
  });
  assert.deepEqual(parseVerseHref("#bol-verse:Ps.23"), {
    ho: "PSA",
    chapter: 23,
    verse: undefined,
    osisList: ["Ps.23"],
    label: "Psalms 23",
  });
});

test("parseVerseHref rejects malformed, reversed, and oversized spans", () => {
  assert.equal(parseVerseHref(""), null);
  assert.equal(parseVerseHref("https://example.com"), null);
  assert.equal(parseVerseHref("#bol-verse:"), null);
  assert.equal(parseVerseHref("#bol-verse:FakeBook.1.1"), null);
  assert.equal(parseVerseHref("#bol-verse:John.3.18-16"), null);
  assert.equal(parseVerseHref("#bol-verse:Ps.119.1-999999"), null);
  assert.equal(parseVerseHref("#bol-verse:John.0.1"), null);
});

test("groupPickedVerses merges contiguous verses, splits gaps, and preserves multi-chapter stack order", () => {
  const passages = groupPickedVerses([
    { osis: "John.3.17", ho: "JHN", chapter: 3, verse: 17, text: "For God did not send...", translationId: "BSB", translationShort: "BSB" },
    { osis: "Rom.8.28", ho: "ROM", chapter: 8, verse: 28, text: "And we know...", translationId: "BSB", translationShort: "BSB" },
    { osis: "John.3.16", ho: "JHN", chapter: 3, verse: 16, text: "For God so loved...", translationId: "BSB", translationShort: "BSB" },
    { osis: "John.3.36", ho: "JHN", chapter: 3, verse: 36, text: "Whoever believes...", translationId: "BSB", translationShort: "BSB" },
    { osis: "Rom.8.29", ho: "ROM", chapter: 8, verse: 29, text: "For those God foreknew...", translationId: "BSB", translationShort: "BSB" },
  ]);

  assert.equal(passages.length, 3);
  assert.equal(formatPassageLabel(passages[0], true), "John 3:16–17 (BSB)");
  assert.equal(formatPassageLabel(passages[1], true), "John 3:36 (BSB)");
  assert.equal(formatPassageLabel(passages[2], false), "Romans 8:28–29");
  assert.deepEqual(extractOsisFromPassages(passages), [
    "John.3.16",
    "John.3.17",
    "John.3.36",
    "Rom.8.28",
    "Rom.8.29",
  ]);
});

test("groupChapterSections splits pericopes cleanly including intro verses without a heading", () => {
  const sections = groupChapterSections([
    { t: "v", n: 1, text: "Intro verse." },
    { t: "h", text: "First Section" },
    { t: "v", n: 2, text: "Verse two." },
    { t: "v", n: 3, text: "Verse three." },
    { t: "h", text: "Second Section" },
    { t: "v", n: 4, text: "Verse four." },
  ]);
  assert.equal(sections.length, 3);
  assert.equal(sections[0].heading, null);
  assert.deepEqual(sections[0].verses.map((v) => v.n), [1]);
  assert.equal(sections[1].heading, "First Section");
  assert.deepEqual(sections[1].verses.map((v) => v.n), [2, 3]);
  assert.equal(sections[2].heading, "Second Section");
  assert.deepEqual(sections[2].verses.map((v) => v.n), [4]);
});

test("collapseOsisRanges merges long linked sections into readable chips", () => {
  const chips = collapseOsisRanges([
    "Rom.8.28",
    "Rom.8.29",
    "Rom.8.30",
    "John.3.16",
    "Rom.8.38",
    "Rom.8.39",
  ]);
  assert.deepEqual(
    chips.map((c) => c.label),
    ["Romans 8:28–30", "Romans 8:38–39", "John 3:16"],
  );
  assert.deepEqual(chips[0].osisList, ["Rom.8.28", "Rom.8.29", "Rom.8.30"]);
});

test("formatPassagesHtml renders all three styles cleanly and escapes HTML", () => {
  const stacked = groupPickedVerses([
    { osis: "John.3.16", ho: "JHN", chapter: 3, verse: 16, text: "For God <loved> the world.", translationId: "BSB", translationShort: "BSB" },
    { osis: "John.3.17", ho: "JHN", chapter: 3, verse: 17, text: "He sent His Son.", translationId: "BSB", translationShort: "BSB" },
    { osis: "Ps.23.1", ho: "PSA", chapter: 23, verse: 1, text: "The LORD is my shepherd.", translationId: "BSB", translationShort: "BSB" },
  ]);

  const linkHtml = formatPassagesHtml(stacked, { style: "link", showTranslation: true, showVerseNumbers: true });
  assert.equal(
    linkHtml,
    '<a href="#bol-verse:John.3.16-17">John 3:16–17 (BSB)</a>; <a href="#bol-verse:Ps.23.1">Psalm 23:1 (BSB)</a>',
  );

  const inlineHtml = formatPassagesHtml(stacked, { style: "inline", showTranslation: false, showVerseNumbers: true });
  assert.ok(inlineHtml.includes("&lt;loved&gt;"));
  assert.ok(inlineHtml.includes(`${toSuperscript(16)}\u00A0For God`));
  assert.ok(inlineHtml.includes('(<a href="#bol-verse:John.3.16-17">John 3:16–17</a>)'));
  // Single-verse passage omits superscript number even when showVerseNumbers is true.
  assert.ok(inlineHtml.includes('“The LORD is my shepherd.” (<a href="#bol-verse:Ps.23.1">Psalm 23:1</a>)'));

  const quoteHtml = formatPassagesHtml(stacked, { style: "blockquote", showTranslation: true, showVerseNumbers: false });
  assert.ok(quoteHtml.startsWith("<blockquote><p>For God &lt;loved&gt; the world. He sent His Son.</p>"));
  assert.ok(quoteHtml.includes('<p>— <a href="#bol-verse:John.3.16-17">John 3:16–17 (BSB)</a></p></blockquote>'));
  assert.ok(!quoteHtml.includes(toSuperscript(16)));
});

test("normalizeJournalVerseStyle falls back safely", () => {
  assert.equal(normalizeJournalVerseStyle("link"), "link");
  assert.equal(normalizeJournalVerseStyle("inline"), "inline");
  assert.equal(normalizeJournalVerseStyle("blockquote"), "blockquote");
  assert.equal(normalizeJournalVerseStyle("unknown"), "blockquote");
});
