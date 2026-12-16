import type { CompactCard } from '../types/card.js';

export interface SubtypeIndexEntry {
  readonly label: string;
  readonly lower: string;
}

export type SubtypeSearchIndex = readonly SubtypeIndexEntry[];

export interface SubtypeSuggestionsResult {
  readonly startsWith: readonly string[];
  readonly includes: readonly string[];
  readonly all: readonly string[];
}

/**
 * Extracts every unique subtype from a list of cards' `typeLine` strings.
 *
 * - Handles multi-face type lines (`" // "`) and extracts tokens after the em-dash (`"—"`).
 * - Preserves Magic's multi-word subtype (`"Time Lord"`).
 * - Deduplicates case-insensitively while preserving canonical Scryfall casing.
 * - Returns a deterministic A-to-Z sorted list.
 */
export function extractCatalogSubtypes(
  cards: readonly Pick<CompactCard, 'typeLine'>[],
): string[] {
  const seenTypeLines = new Set<string>();
  const canonicalByLower = new Map<string, string>();

  for (let i = 0; i < cards.length; i++) {
    const typeLine = cards[i]!.typeLine;
    if (!typeLine || seenTypeLines.has(typeLine)) continue;
    seenTypeLines.add(typeLine);

    if (typeLine.indexOf('—') < 0) continue;

    let faceStart = 0;
    const totalLen = typeLine.length;
    while (faceStart < totalLen) {
      const nextSplit = typeLine.indexOf(' // ', faceStart);
      const faceEnd = nextSplit < 0 ? totalLen : nextSplit;
      const dashIdx = typeLine.indexOf('—', faceStart);

      if (dashIdx >= 0 && dashIdx < faceEnd) {
        const subSlice = typeLine.slice(dashIdx + 1, faceEnd).trim();
        if (subSlice.length > 0) {
          const words = subSlice.split(/\s+/);
          for (let w = 0; w < words.length; w++) {
            const word = words[w];
            if (!word) continue;

            // CR 205.3m: "Time Lord" is a single two-word creature subtype.
            const nextWord = words[w + 1];
            let subtype = word;
            if (
              nextWord !== undefined &&
              word.length === 4 &&
              nextWord.length === 4 &&
              word.toLowerCase() === 'time' &&
              nextWord.toLowerCase() === 'lord'
            ) {
              subtype = `${word} ${nextWord}`;
              w += 1;
            }

            const lower = subtype.toLowerCase();
            if (!canonicalByLower.has(lower)) {
              canonicalByLower.set(lower, subtype);
            }
          }
        }
      }

      if (nextSplit < 0) break;
      faceStart = nextSplit + 4;
    }
  }

  return Array.from(canonicalByLower.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((entry) => entry[1]);
}

/**
 * Builds a pre-lowercased, alphabetically sorted index for sub-millisecond
 * subtype autocomplete queries on every keystroke.
 */
export function buildSubtypeSearchIndex(subtypes: readonly string[]): SubtypeSearchIndex {
  const seen = new Set<string>();
  const entries: SubtypeIndexEntry[] = [];

  for (let i = 0; i < subtypes.length; i++) {
    const raw = subtypes[i]?.trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    entries.push({ label: raw, lower });
  }

  entries.sort((a, b) => (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0));
  return entries;
}

const EMPTY_SUGGESTIONS: SubtypeSuggestionsResult = {
  startsWith: [],
  includes: [],
  all: [],
};

/**
 * Queries all matching subtypes for a typed input:
 * - Returns empty results for empty / whitespace-only input.
 * - Excludes already-selected subtypes (case-insensitive).
 * - Places ALL `startsWith` matches first (A-to-Z), followed by ALL
 *   non-`startsWith` `includes` matches (A-to-Z), with no truncation cap.
 */
export function querySubtypeSuggestions(
  index: SubtypeSearchIndex,
  rawQuery: string,
  selectedSubtypes: readonly string[] = [],
): SubtypeSuggestionsResult {
  const query = rawQuery.trim().toLowerCase();
  if (query.length === 0) return EMPTY_SUGGESTIONS;

  let selectedSet: Set<string> | null = null;
  if (selectedSubtypes.length > 0) {
    selectedSet = new Set<string>();
    for (let i = 0; i < selectedSubtypes.length; i++) {
      const normalized = selectedSubtypes[i]?.trim().toLowerCase();
      if (normalized) selectedSet.add(normalized);
    }
  }

  const startsWith: string[] = [];
  const includes: string[] = [];

  for (let i = 0; i < index.length; i++) {
    const entry = index[i]!;
    if (selectedSet !== null && selectedSet.has(entry.lower)) continue;

    if (entry.lower.startsWith(query)) {
      startsWith.push(entry.label);
    } else if (entry.lower.includes(query)) {
      includes.push(entry.label);
    }
  }

  const all =
    startsWith.length === 0
      ? includes
      : includes.length === 0
        ? startsWith
        : [...startsWith, ...includes];

  return { startsWith, includes, all };
}

/**
 * Resolves canonical casing for a typed subtype when it matches an indexed subtype
 * exactly (case-insensitively), otherwise returns the trimmed input.
 */
export function resolveCanonicalSubtype(
  index: SubtypeSearchIndex,
  rawInput: string,
): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  for (let i = 0; i < index.length; i++) {
    const entry = index[i]!;
    if (entry.lower === lower) return entry.label;
  }
  return trimmed;
}

/**
 * Checks whether a space-separated lowercase subtype string (`"human pirate"`,
 * `"time lord doctor"`, `"urza's power-plant"`) contains `wantedLower` on whole-token
 * space boundaries — preventing collisions like `"rat"` matching `"pirate"` or
 * `"ox"` matching `"fox"` while still matching multi-word subtypes like `"time lord"`.
 */
export function matchesSubtypeToken(subtypesLower: string, wantedLower: string): boolean {
  const subLen = subtypesLower.length;
  const wantLen = wantedLower.length;
  if (subLen === 0 || wantLen === 0 || wantLen > subLen) return false;

  let pos = subtypesLower.indexOf(wantedLower);
  while (pos >= 0) {
    const leftOk = pos === 0 || subtypesLower.charCodeAt(pos - 1) <= 32;
    const endPos = pos + wantLen;
    const rightOk = endPos === subLen || subtypesLower.charCodeAt(endPos) <= 32;
    if (leftOk && rightOk) return true;
    pos = subtypesLower.indexOf(wantedLower, pos + 1);
  }
  return false;
}
