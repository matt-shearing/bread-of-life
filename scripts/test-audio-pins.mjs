/**
 * Unit tests for pinned listening moments (src/audio/pins.ts).
 *
 * Run: node --test-reporter=spec scripts/test-audio-pins.mjs
 */
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

const STUBS = {
  react: "data:text/javascript," + encodeURIComponent(`
    export function useSyncExternalStore(subscribe, get) {
      globalThis.__pinsCapture?.(subscribe, get);
      return get();
    }`),
};

registerHooks({
  resolve(specifier, context, next) {
    if (specifier in STUBS) return { url: STUBS[specifier], shortCircuit: true };
    return next(specifier, context);
  },
});

// Minimal in-memory localStorage for Node.
const backing = new Map();
let failNextSetItem = null;
globalThis.localStorage = {
  getItem: (k) => (backing.has(k) ? backing.get(k) : null),
  setItem: (k, v) => {
    if (failNextSetItem) {
      const err = failNextSetItem;
      failNextSetItem = null;
      throw err;
    }
    backing.set(k, String(v));
  },
  removeItem: (k) => void backing.delete(k),
  clear: () => backing.clear(),
};

const {
  AUDIO_PINS_KEY,
  addAudioPin,
  clearAudioPins,
  estimateVerseFromProgress,
  getAudioPins,
  removeAudioPin,
  resetAudioPinsCache,
  subscribeAudioPins,
  useAudioPins,
} = await import("../src/audio/pins.ts");

function reset() {
  failNextSetItem = null;
  backing.clear();
  resetAudioPinsCache();
}

test("estimateVerseFromProgress maps playback progress onto chapter verses", () => {
  assert.equal(estimateVerseFromProgress(0, 120, 39), 1);
  assert.equal(estimateVerseFromProgress(60, 120, 39), 20);
  assert.equal(estimateVerseFromProgress(120, 120, 39), 39);
  assert.equal(estimateVerseFromProgress(999, 120, 39), 39, "clamps past duration");
  assert.equal(estimateVerseFromProgress(-5, 120, 39), 1, "clamps negative position");
  assert.equal(estimateVerseFromProgress(10, 100, 1), 1, "single-verse chapter");
  assert.equal(estimateVerseFromProgress(10, 0, 39), undefined, "unknown duration");
  assert.equal(estimateVerseFromProgress(10, 120, 0), undefined, "unknown verse count");
  assert.equal(estimateVerseFromProgress(Number.NaN, 120, 39), undefined);
});

test("addAudioPin persists to localStorage, orders newest first, and preserves >30 pins without eviction", () => {
  reset();
  const total = 45;
  for (let i = 1; i <= total; i++) {
    const res = addAudioPin({
      id: `pin-${i}`,
      ho: "ROM",
      chapter: 8,
      label: `Romans 8 (#${i})`,
      positionSec: i * 3,
      durationSec: 240,
      estimatedVerse: estimateVerseFromProgress(i * 3, 240, 39),
      createdAt: 1_000_000 + i,
    });
    assert.equal(res.ok, true);
    assert.equal(res.pin.id, `pin-${i}`);
  }
  const pins = getAudioPins();
  assert.equal(pins.length, total, "no silent eviction beyond 30 pins");
  assert.equal(pins[0].id, `pin-${total}`, "newest pin is first");
  assert.equal(pins.at(-1).id, "pin-1", "oldest pin is preserved");

  // Referentially stable snapshot across reads (required by useSyncExternalStore).
  assert.equal(getAudioPins(), pins);

  // Survives a reload from localStorage without truncation.
  resetAudioPinsCache();
  const reloaded = getAudioPins();
  assert.equal(reloaded.length, total);
  assert.equal(reloaded[0].id, `pin-${total}`);
  assert.equal(reloaded.at(-1).id, "pin-1");
});

test("addAudioPin reports storage failure and leaves existing pins untouched", () => {
  reset();
  let notifications = 0;
  const unsub = subscribeAudioPins(() => notifications++);

  const first = addAudioPin({
    id: "keep-me",
    ho: "JHN",
    chapter: 3,
    label: "John 3",
    positionSec: 30,
    durationSec: 180,
    createdAt: 100,
  });
  assert.equal(first.ok, true);
  assert.equal(notifications, 1);
  const before = getAudioPins();

  const quotaErr = new Error("QuotaExceededError: storage full");
  quotaErr.name = "QuotaExceededError";
  failNextSetItem = quotaErr;

  const failed = addAudioPin({
    id: "should-not-save",
    ho: "PSA",
    chapter: 119,
    label: "Psalm 119",
    positionSec: 90,
    durationSec: 600,
    createdAt: 200,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /QuotaExceededError/);
  assert.equal(notifications, 1, "failed write must not notify listeners");
  assert.equal(getAudioPins(), before, "in-memory snapshot stays untouched");
  assert.deepEqual(
    getAudioPins().map((p) => p.id),
    ["keep-me"],
  );

  // Reload confirms persisted storage is also untouched.
  resetAudioPinsCache();
  assert.deepEqual(
    getAudioPins().map((p) => p.id),
    ["keep-me"],
  );
  unsub();
});

test("removeAudioPin, clearAudioPins, and reactive subscriptions work cleanly", () => {
  reset();
  let notifications = 0;
  const unsub = subscribeAudioPins(() => notifications++);

  const a = addAudioPin({ id: "a", ho: "JHN", chapter: 1, label: "John 1", positionSec: 45, durationSec: 180, estimatedVerse: 13 });
  const b = addAudioPin({ id: "b", ho: "PSA", chapter: 23, label: "Psalm 23", positionSec: 15, durationSec: 60, estimatedVerse: 2 });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(notifications, 2);
  assert.deepEqual(
    useAudioPins().map((p) => p.id),
    [b.pin.id, a.pin.id],
  );

  removeAudioPin("nonexistent");
  assert.equal(notifications, 2, "no-op removal does not notify");

  removeAudioPin(a.pin.id);
  assert.equal(notifications, 3);
  assert.deepEqual(
    getAudioPins().map((p) => p.id),
    [b.pin.id],
  );

  clearAudioPins();
  assert.equal(notifications, 4);
  assert.deepEqual(getAudioPins(), []);
  assert.equal(backing.has(AUDIO_PINS_KEY), false, "storage key removed when empty");
  unsub();
});

test("corrupt localStorage payload degrades cleanly to an empty list", () => {
  reset();
  backing.set(AUDIO_PINS_KEY, "{not valid json");
  assert.deepEqual(getAudioPins(), []);

  reset();
  backing.set(AUDIO_PINS_KEY, JSON.stringify([{ bad: true }, { id: "ok", ho: "GEN", chapter: 1, label: "Genesis 1", positionSec: 10, durationSec: 100, createdAt: 1 }]));
  assert.deepEqual(
    getAudioPins().map((p) => p.id),
    ["ok"],
  );
});
