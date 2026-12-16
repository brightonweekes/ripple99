import type {
  CompactCard,
  ManaProducedSymbol,
  SerializedCompactCard,
} from '../types/card.js';
import type { SearchFilter, SupertypeLayoutFilter } from '../types/search.js';
import { matchesSubtypeToken } from './subtypeAutocomplete.js';

const RE_NUMERIC_STAT = /^-?\d+(?:\.\d+)?$/;
const RE_LEGENDARY_LOWER = /\blegendary\b/;
const RE_SNOW_LOWER = /\bsnow\b/;

export const PRODUCED_MANA_BIT: Readonly<Record<ManaProducedSymbol, number>> = {
  W: 1 << 0,
  U: 1 << 1,
  B: 1 << 2,
  R: 1 << 3,
  G: 1 << 4,
  C: 1 << 5,
};

export const SUPERTYPE_LAYOUT_BIT: Readonly<Record<SupertypeLayoutFilter, number>> = {
  legendary: 1 << 0,
  snow: 1 << 1,
  'double-faced': 1 << 2,
  'split-adventure': 1 << 3,
  saga: 1 << 4,
};

export const SUPERTYPE_ONLY_MASK =
  SUPERTYPE_LAYOUT_BIT.legendary | SUPERTYPE_LAYOUT_BIT.snow;

export const LAYOUT_ONLY_MASK =
  SUPERTYPE_LAYOUT_BIT['double-faced'] |
  SUPERTYPE_LAYOUT_BIT['split-adventure'] |
  SUPERTYPE_LAYOUT_BIT.saga;

/**
 * Parses a fixed numeric Power or Toughness string (including negatives like `"-1"`).
 * Returns `NaN` for missing or variable values (`"*"`, `"1+*"`, `"X"`, `"?"`).
 */
export function parseNumericStat(raw?: string): number {
  if (raw === undefined || raw.length === 0) return Number.NaN;
  if (!RE_NUMERIC_STAT.test(raw)) return Number.NaN;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function encodeProducedManaMask(symbols: readonly ManaProducedSymbol[]): number {
  let mask = 0;
  for (let i = 0; i < symbols.length; i++) {
    mask |= PRODUCED_MANA_BIT[symbols[i]!] ?? 0;
  }
  return mask;
}

export function encodeProducedManaMaskFromCard(
  card: CompactCard & Partial<SerializedCompactCard>,
): number {
  if (card.producedMana && card.producedMana.length > 0) {
    return encodeProducedManaMask(card.producedMana);
  }
  const disk = card.pm;
  if (!disk) return 0;
  let mask = 0;
  for (let i = 0; i < disk.length; i++) {
    switch (disk.charCodeAt(i)) {
      case 87: // 'W'
        mask |= 1 << 0;
        break;
      case 85: // 'U'
        mask |= 1 << 1;
        break;
      case 66: // 'B'
        mask |= 1 << 2;
        break;
      case 82: // 'R'
        mask |= 1 << 3;
        break;
      case 71: // 'G'
        mask |= 1 << 4;
        break;
      case 67: // 'C'
        mask |= 1 << 5;
        break;
    }
  }
  return mask;
}

export function encodeSupertypeLayoutMask(
  filters: readonly SupertypeLayoutFilter[],
): { supertypeMask: number; layoutMask: number } {
  let combined = 0;
  for (let i = 0; i < filters.length; i++) {
    combined |= SUPERTYPE_LAYOUT_BIT[filters[i]!] ?? 0;
  }
  return {
    supertypeMask: combined & SUPERTYPE_ONLY_MASK,
    layoutMask: combined & LAYOUT_ONLY_MASK,
  };
}

export function computeCardSupertypeLayoutMask(
  layout: string,
  typeLineLower: string,
  subtypesLower: string,
): number {
  let mask = 0;
  if (RE_LEGENDARY_LOWER.test(typeLineLower)) {
    mask |= SUPERTYPE_LAYOUT_BIT.legendary;
  }
  if (RE_SNOW_LOWER.test(typeLineLower)) {
    mask |= SUPERTYPE_LAYOUT_BIT.snow;
  }
  if (
    layout === 'modal_dfc' ||
    layout === 'transform' ||
    layout === 'meld' ||
    layout === 'reversible_card'
  ) {
    mask |= SUPERTYPE_LAYOUT_BIT['double-faced'];
  } else if (layout === 'split' || layout === 'adventure') {
    mask |= SUPERTYPE_LAYOUT_BIT['split-adventure'];
  }
  if (layout === 'saga' || matchesSubtypeToken(subtypesLower, 'saga')) {
    mask |= SUPERTYPE_LAYOUT_BIT.saga;
  }
  return mask;
}

export interface PowerToughnessIndex {
  readonly face0Power: Float32Array;
  readonly face0Toughness: Float32Array;
  readonly face1Power: Float32Array;
  readonly face1Toughness: Float32Array;
}

/**
 * Lazily builds compact typed arrays for numeric Power and Toughness across
 * single-faced and double-faced cards (~512 KB total, 0 ms startup cost).
 */
export function buildPowerToughnessIndex(
  cards: readonly (CompactCard & Partial<SerializedCompactCard>)[],
): PowerToughnessIndex {
  const len = cards.length;
  const face0Power = new Float32Array(len);
  const face0Toughness = new Float32Array(len);
  const face1Power = new Float32Array(len);
  const face1Toughness = new Float32Array(len);
  face0Power.fill(Number.NaN);
  face0Toughness.fill(Number.NaN);
  face1Power.fill(Number.NaN);
  face1Toughness.fill(Number.NaN);

  for (let i = 0; i < len; i++) {
    const card = cards[i]!;
    const faces = card.faces;
    if (faces && faces.length > 0) {
      const f0 = faces[0]!;
      face0Power[i] = parseNumericStat(f0.power);
      face0Toughness[i] = parseNumericStat(f0.toughness);
      const f1 = faces[1];
      if (f1) {
        face1Power[i] = parseNumericStat(f1.power);
        face1Toughness[i] = parseNumericStat(f1.toughness);
      }
      // Defensive fallback if top-level P/T exists on a card whose faces omit it
      if (Number.isNaN(face0Power[i]!) && Number.isNaN(face1Power[i]!)) {
        const topP = parseNumericStat(card.power ?? card.p);
        const topT = parseNumericStat(card.toughness ?? card.t);
        if (!Number.isNaN(topP) || !Number.isNaN(topT)) {
          face0Power[i] = topP;
          face0Toughness[i] = topT;
        }
      }
    } else {
      face0Power[i] = parseNumericStat(card.power ?? card.p);
      face0Toughness[i] = parseNumericStat(card.toughness ?? card.t);
    }
  }

  return { face0Power, face0Toughness, face1Power, face1Toughness };
}

export function faceMatchesPowerToughness(
  power: number,
  toughness: number,
  pMin: number | null,
  pMax: number | null,
  tMin: number | null,
  tMax: number | null,
): boolean {
  if (pMin !== null || pMax !== null) {
    if (Number.isNaN(power)) return false;
    if (pMin !== null && power < pMin) return false;
    if (pMax !== null && power > pMax) return false;
  }
  if (tMin !== null || tMax !== null) {
    if (Number.isNaN(toughness)) return false;
    if (tMin !== null && toughness < tMin) return false;
    if (tMax !== null && toughness > tMax) return false;
  }
  return true;
}

/**
 * Resolves the primary numeric Power or Toughness used for sorting:
 * uses front face when numeric, falling back to back face (e.g. transforming lands).
 */
export function resolveSortableStat(
  face0Stat: number,
  face1Stat: number,
): number {
  return !Number.isNaN(face0Stat) ? face0Stat : face1Stat;
}

/**
 * Extracts all unique keywords from the catalog, deduplicated case-insensitively
 * while preserving Scryfall canonical casing, sorted A-to-Z.
 */
export function extractCatalogKeywords(
  cards: readonly Pick<CompactCard, 'keywords'>[],
): string[] {
  const canonicalByLower = new Map<string, string>();
  for (let i = 0; i < cards.length; i++) {
    const keywords = cards[i]!.keywords;
    if (!keywords || keywords.length === 0) continue;
    for (let k = 0; k < keywords.length; k++) {
      const kw = keywords[k]?.trim();
      if (!kw) continue;
      const lower = kw.toLowerCase();
      if (!canonicalByLower.has(lower)) {
        canonicalByLower.set(lower, kw);
      }
    }
  }
  return Array.from(canonicalByLower.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map((entry) => entry[1]);
}

export function formatNumericRangeLabel(
  prefix: string,
  min: number | null | undefined,
  max: number | null | undefined,
): string | null {
  const hasMin = min !== null && min !== undefined && Number.isFinite(min);
  const hasMax = max !== null && max !== undefined && Number.isFinite(max);
  if (hasMin && hasMax) {
    return min === max ? `${prefix} = ${min}` : `${prefix} ${min}–${max}`;
  }
  if (hasMin) return `${prefix} ≥ ${min}`;
  if (hasMax) return `${prefix} ≤ ${max}`;
  return null;
}

export function countActiveAdvancedFilters(filter: SearchFilter): number {
  let count = 0;
  if (
    (filter.powerMin !== null && filter.powerMin !== undefined) ||
    (filter.powerMax !== null && filter.powerMax !== undefined)
  ) {
    count += 1;
  }
  if (
    (filter.toughnessMin !== null && filter.toughnessMin !== undefined) ||
    (filter.toughnessMax !== null && filter.toughnessMax !== undefined)
  ) {
    count += 1;
  }
  count += filter.keywords?.length ?? 0;
  if ((filter.producedMana?.length ?? 0) > 0) {
    count += 1;
  }
  count += filter.supertypeLayouts?.length ?? 0;
  if (filter.commanderOnly) {
    count += 1;
  }
  if (filter.partnerType) {
    count += 1;
  }
  return count;
}

export const CLEAR_ADVANCED_FILTERS_PATCH: Partial<SearchFilter> = {
  powerMin: null,
  powerMax: null,
  toughnessMin: null,
  toughnessMax: null,
  keywords: [],
  keywordMatchMode: 'or',
  producedMana: [],
  supertypeLayouts: [],
  commanderOnly: false,
  partnerType: null,
};
