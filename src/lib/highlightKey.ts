import { useMemo } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db, type HighlightColor } from "@/db";
import { setSetting } from "@/db/repos";

/**
 * Synced setting key for the user's personal highlight colour meanings.
 * Because `syncSchema.ts` syncs all `ui.*` settings automatically, this travels
 * across devices without touching the Zustand UI store or sync schema.
 */
export const HIGHLIGHT_KEY_SETTING = "ui.highlightKey";

export type HighlightKeyMap = Partial<Record<HighlightColor, string>>;

export interface HighlightColorMeta {
  key: HighlightColor;
  defaultName: string;
  placeholder: string;
  className: string;
  accentBorderClass: string;
}

export const HIGHLIGHT_COLORS: HighlightColorMeta[] = [
  {
    key: "amber",
    defaultName: "Amber",
    placeholder: "e.g. Promises of God",
    className: "hl-amber",
    accentBorderClass: "border-l-amber-400",
  },
  {
    key: "rose",
    defaultName: "Rose",
    placeholder: "e.g. Love & Grace",
    className: "hl-rose",
    accentBorderClass: "border-l-rose-400",
  },
  {
    key: "sky",
    defaultName: "Sky",
    placeholder: "e.g. Prayer & Faith",
    className: "hl-sky",
    accentBorderClass: "border-l-sky-400",
  },
  {
    key: "green",
    defaultName: "Green",
    placeholder: "e.g. Wisdom & Obedience",
    className: "hl-green",
    accentBorderClass: "border-l-emerald-400",
  },
  {
    key: "violet",
    defaultName: "Violet",
    placeholder: "e.g. Prophecy & Kingdom",
    className: "hl-violet",
    accentBorderClass: "border-l-violet-400",
  },
];

export const HIGHLIGHT_COLOR_BY_KEY: Record<HighlightColor, HighlightColorMeta> = Object.fromEntries(
  HIGHLIGHT_COLORS.map((c) => [c.key, c]),
) as Record<HighlightColor, HighlightColorMeta>;

const MAX_LABEL_LEN = 48;

export function normalizeHighlightKey(raw: unknown): HighlightKeyMap {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  const out: HighlightKeyMap = {};
  for (const c of HIGHLIGHT_COLORS) {
    const v = obj[c.key];
    if (typeof v !== "string") continue;
    const trimmed = v.trim().slice(0, MAX_LABEL_LEN);
    if (trimmed) out[c.key] = trimmed;
  }
  return out;
}

/** Reactive read of the user's custom highlight colour labels from Dexie. */
export function useHighlightKey(): HighlightKeyMap {
  const row = useLiveQuery(() => db.settings.get(HIGHLIGHT_KEY_SETTING), [], undefined);
  return useMemo(() => normalizeHighlightKey(row?.value), [row?.value]);
}

export async function saveHighlightKey(map: HighlightKeyMap): Promise<void> {
  await setSetting(HIGHLIGHT_KEY_SETTING, normalizeHighlightKey(map));
}

export async function setHighlightColorLabel(color: HighlightColor, label: string): Promise<void> {
  const row = await db.settings.get(HIGHLIGHT_KEY_SETTING);
  const next = normalizeHighlightKey(row?.value);
  const trimmed = label.trim().slice(0, MAX_LABEL_LEN);
  if (trimmed) next[color] = trimmed;
  else delete next[color];
  await setSetting(HIGHLIGHT_KEY_SETTING, next);
}

/** Display label for a colour: the user's custom meaning if set, otherwise the default colour name. */
export function highlightColorLabel(color: HighlightColor, keyMap: HighlightKeyMap): string {
  return keyMap[color] || HIGHLIGHT_COLOR_BY_KEY[color].defaultName;
}

/** Accessible / tooltip label: includes both custom meaning and colour name when named. */
export function highlightColorTooltip(color: HighlightColor, keyMap: HighlightKeyMap): string {
  const meta = HIGHLIGHT_COLOR_BY_KEY[color];
  const custom = keyMap[color];
  return custom ? `${custom} (${meta.defaultName})` : meta.defaultName;
}
