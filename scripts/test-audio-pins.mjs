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
globalThis.localStorage = {
  getItem: (k) => (backing.has(k) ? backing.get(k) : null),
  setItem: (k, v) => void backing.set(k, String(v)),
  removeItem: (k) => void backing.delete(k),
  clear: () => backing.clear(),
};

const {
  AUDIO_PINS_KEY,
  MAX_AUDIO_PINS,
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

test("addAudioPin persists to localStorage, orders newest first, and caps at 30", () => {
  reset();
  for (let i = 1; i <= MAX_AUDIO_PINS + 5; i++) {
    addAudioPin({
      id: `pin-${i}`,
      ho: "ROM",
      chapter: 8,
      label: `Romans 8 (#${i})`,
      positionSec: i * 3,
      durationSec: 240,
      estimatedVerse: estimateVerseFromProgress(i * 3, 240, 39),
      createdAt: 1_000_000 + i,
    });
  }
  const pins = getAudioPins();
  assert.equal(pins.length, MAX_AUDIO_PINS);
  assert.equal(pins[0].id, `pin-${MAX_AUDIO_PINS + 5}`, "newest pin is first");
  assert.equal(pins.at(-1).id, "pin-6", "oldest pins beyond cap are dropped");

  // Referentially stable snapshot across reads (required by useSyncExternalStore).
  assert.equal(getAudioPins(), pins);

  // Survives a reload from localStorage.
  resetAudioPinsCache();
  const reloaded = getAudioPins();
  assert.equal(reloaded.length, MAX_AUDIO_PINS);
  assert.equal(reloaded[0].id, `pin-${MAX_AUDIO_PINS + 5}`);
});

test("removeAudioPin, clearAudioPins, and reactive subscriptions work cleanly", () => {
  reset();
  let notifications = 0;
  const unsub = subscribeAudioPins(() => notifications++);

  const a = addAudioPin({ id: "a", ho: "JHN", chapter: 1, label: "John 1", positionSec: 45, durationSec: 180, estimatedVerse: 13 });
  const b = addAudioPin({ id: "b", ho: "PSA", chapter: 23, label: "Psalm 23", positionSec: 15, durationSec: 60, estimatedVerse: 2 });
  assert.equal(notifications, 2);
  assert.deepEqual(
    useAudioPins().map((p) => p.id),
    [b.id, a.id],
  );

  removeAudioPin("nonexistent");
  assert.equal(notifications, 2, "no-op removal does not notify");

  removeAudioPin(a.id);
  assert.equal(notifications, 3);
  assert.deepEqual(
    getAudioPins().map((p) => p.id),
    [b.id],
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
