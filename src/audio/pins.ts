import { useSyncExternalStore } from "react";

/**
 * Lightweight, localStorage-persisted store for pinned listening moments ("Pin this
 * moment" in Now Playing). Zero Dexie schema changes — pins are a short, transient
 * inbox of moments you want to revisit after a walk or commute (capped at 30).
 */

export const AUDIO_PINS_KEY = "bol-audio-pins";
export const MAX_AUDIO_PINS = 30;

export interface AudioPin {
  id: string;
  ho: string;
  chapter: number;
  label: string;
  positionSec: number;
  durationSec: number;
  estimatedVerse?: number;
  note?: string;
  createdAt: number;
}

export type NewAudioPin = Omit<AudioPin, "id" | "createdAt"> & {
  id?: string;
  createdAt?: number;
};

const EMPTY: AudioPin[] = [];
let cache: AudioPin[] | null = null;
const listeners = new Set<() => void>();
let storageBound = false;

function isValidPin(v: unknown): v is AudioPin {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    p.id.length > 0 &&
    typeof p.ho === "string" &&
    p.ho.length > 0 &&
    typeof p.chapter === "number" &&
    Number.isFinite(p.chapter) &&
    p.chapter > 0 &&
    typeof p.label === "string" &&
    typeof p.positionSec === "number" &&
    Number.isFinite(p.positionSec) &&
    typeof p.durationSec === "number" &&
    Number.isFinite(p.durationSec) &&
    typeof p.createdAt === "number" &&
    Number.isFinite(p.createdAt)
  );
}

function readFromStorage(): AudioPin[] {
  if (typeof localStorage === "undefined") return EMPTY;
  try {
    const raw = localStorage.getItem(AUDIO_PINS_KEY);
    if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return EMPTY;
    const valid = parsed.filter(isValidPin).slice(0, MAX_AUDIO_PINS);
    return valid.length ? valid : EMPTY;
  } catch {
    return EMPTY;
  }
}

function writeToStorage(pins: AudioPin[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (pins.length === 0) localStorage.removeItem(AUDIO_PINS_KEY);
    else localStorage.setItem(AUDIO_PINS_KEY, JSON.stringify(pins));
  } catch {
    /* private mode or quota full — in-memory cache still updates */
  }
}

function emit(): void {
  listeners.forEach((fn) => fn());
}

function ensureStorageListener(): void {
  if (storageBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  storageBound = true;
  window.addEventListener("storage", (e) => {
    if (e.key === AUDIO_PINS_KEY || e.key === null) {
      cache = readFromStorage();
      emit();
    }
  });
}

/**
 * Estimate which verse is being read from the audio track's elapsed progress.
 * Returns `undefined` when duration or verseCount is missing/invalid.
 */
export function estimateVerseFromProgress(
  positionSec: number,
  durationSec: number,
  verseCount: number,
): number | undefined {
  if (
    !Number.isFinite(positionSec) ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0 ||
    !Number.isFinite(verseCount) ||
    verseCount <= 0
  ) {
    return undefined;
  }
  const count = Math.floor(verseCount);
  if (count <= 0) return undefined;
  const ratio = Math.max(0, Math.min(1, positionSec / durationSec));
  return Math.min(count, Math.max(1, Math.floor(ratio * count) + 1));
}

/** Referentially stable snapshot of pinned listening moments (newest first). */
export function getAudioPins(): AudioPin[] {
  if (cache === null) cache = readFromStorage();
  return cache;
}

/** Pin a listening moment (newest first, capped at MAX_AUDIO_PINS). */
export function addAudioPin(input: NewAudioPin): AudioPin {
  const now = input.createdAt ?? Date.now();
  const id = input.id ?? `${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const positionSec = Number.isFinite(input.positionSec) ? Math.max(0, Math.round(input.positionSec)) : 0;
  const durationSec = Number.isFinite(input.durationSec) ? Math.max(0, Math.round(input.durationSec)) : 0;
  const pin: AudioPin = {
    id,
    ho: input.ho,
    chapter: input.chapter,
    label: input.label,
    positionSec,
    durationSec,
    ...(typeof input.estimatedVerse === "number" && Number.isFinite(input.estimatedVerse) && input.estimatedVerse > 0
      ? { estimatedVerse: Math.floor(input.estimatedVerse) }
      : {}),
    ...(input.note ? { note: input.note } : {}),
    createdAt: now,
  };
  const next = [pin, ...getAudioPins().filter((p) => p.id !== id)].slice(0, MAX_AUDIO_PINS);
  cache = next;
  writeToStorage(next);
  emit();
  return pin;
}

/** Dismiss a single pinned moment by id. */
export function removeAudioPin(id: string): void {
  const cur = getAudioPins();
  const next = cur.filter((p) => p.id !== id);
  if (next.length === cur.length) return;
  cache = next.length ? next : EMPTY;
  writeToStorage(cache);
  emit();
}

/** Clear all pinned moments. */
export function clearAudioPins(): void {
  const cur = getAudioPins();
  if (cur.length === 0) {
    writeToStorage(EMPTY);
    return;
  }
  cache = EMPTY;
  writeToStorage(EMPTY);
  emit();
}

/** Subscribe to pin changes (in-tab mutations + cross-tab storage events). */
export function subscribeAudioPins(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive hook returning all pinned listening moments (newest first). */
export function useAudioPins(): AudioPin[] {
  return useSyncExternalStore(subscribeAudioPins, getAudioPins, () => EMPTY);
}

/** Drop the in-memory cache so the next read reloads from localStorage (for tests). */
export function resetAudioPinsCache(): void {
  cache = null;
}
