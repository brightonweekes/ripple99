import {
  CARD_TYPE_OPTIONS,
  ROLE_BY_ID,
  THEME_BY_ID,
  THEME_METADATA,
  THEME_SYNONYMS,
} from '../config/searchConfig.js';
import {
  CARD_RARITIES,
  FUNCTIONAL_ROLES,
  type CardRarity,
  type CompactCard,
  type FunctionalRole,
  type ManaColor,
  type SerializedCompactCard,
} from '../types/card.js';
import {
  resolveSortDirection,
  type AnalyzeBuildCommandersRequest,
  type AnalyzeBuildCommandersResponse,
  type BudgetSwapScanRequest,
  type BudgetSwapScanResponse,
  type ScoredCardMatch,
  type SearchChunkResponsePayload,
  type SearchFilter,
  type SearchResponsePayload,
  type SortDirection,
} from '../types/search.js';
import { ALL_OWNED_COLLECTION_ID } from '../types/collection.js';
import {
  buildPowerToughnessIndex,
  computeCardSupertypeLayoutMask,
  encodeProducedManaMask,
  encodeProducedManaMaskFromCard,
  encodeSupertypeLayoutMask,
  extractCatalogKeywords,
  faceMatchesPowerToughness,
  resolveSortableStat,
  type PowerToughnessIndex,
} from './advancedFilters.js';
import {
  buildBudgetSwapIndex,
  findBudgetSwapsForTargets,
  type BudgetSwapIndex,
} from './budgetSwapEngine.js';
import { analyzeBuildableCommanders } from './commanderBuilderAnalyzer.js';
import { CMC_SIX_PLUS_VALUE } from './cmcFilter.js';
import {
  buildMergedRippleProfile,
  buildRippleIndex,
  prepareRippleMatcher,
  resolveRippleSearchContext,
  scoreRippleCard,
  scoreRippleCardScore,
  type RippleIndex,
  type RippleMatcher,
  type RippleSearchContext,
} from './rippleEngine.js';
import { extractCatalogSubtypes, matchesSubtypeToken } from './subtypeAutocomplete.js';

const ROLE_BIT: Record<FunctionalRole, number> = Object.fromEntries(
  FUNCTIONAL_ROLES.map((role, index) => [role, 1 << index]),
) as Record<FunctionalRole, number>;

const RARITY_BIT: Record<CardRarity, number> = Object.fromEntries(
  CARD_RARITIES.map((rarity, index) => [rarity, 1 << index]),
) as Record<CardRarity, number>;

const CARD_TYPE_BIT: Record<string, number> = Object.fromEntries(
  CARD_TYPE_OPTIONS.map((typeName, index) => [typeName.toLowerCase(), 1 << index]),
);

interface TypeWordEntry {
  lower: string;
  firstChar: number;
  bit: number;
}

const MAX_TYPE_WORD_LEN = CARD_TYPE_OPTIONS.reduce(
  (max, typeName) => Math.max(max, typeName.length),
  0,
);
const TYPE_WORD_BUCKETS: TypeWordEntry[][] = Array.from(
  { length: MAX_TYPE_WORD_LEN + 1 },
  () => [],
);
for (let i = 0; i < CARD_TYPE_OPTIONS.length; i++) {
  const lower = CARD_TYPE_OPTIONS[i]!.toLowerCase();
  TYPE_WORD_BUCKETS[lower.length]!.push({
    lower,
    firstChar: lower.charCodeAt(0),
    bit: 1 << i,
  });
}

// Pack all known theme IDs into two 30-bit integers (supports up to 60 themes with zero Set allocations)
const THEME_INDEX_MAP = new Map<string, number>(
  THEME_METADATA.map((theme, index) => [theme.id, index]),
);
const ALL_KNOWN_THEME_IDS = new Set(THEME_METADATA.map((t) => t.id));

export function colorArrayToMask(colors: readonly ManaColor[]): number {
  const len = colors.length;
  if (len === 0) return 0;
  let mask = 0;
  for (let i = 0; i < len; i++) {
    switch (colors[i]) {
      case 'W':
        mask |= 1 << 0;
        break;
      case 'U':
        mask |= 1 << 1;
        break;
      case 'B':
        mask |= 1 << 2;
        break;
      case 'R':
        mask |= 1 << 3;
        break;
      case 'G':
        mask |= 1 << 4;
        break;
    }
  }
  return mask;
}

function encodeRolesMask(roles: readonly FunctionalRole[]): number {
  const len = roles.length;
  if (len === 0) return 0;
  let mask = 0;
  for (let i = 0; i < len; i++) {
    mask |= ROLE_BIT[roles[i]!] ?? 0;
  }
  return mask;
}

function encodeRaritiesMask(rarities: readonly CardRarity[]): number {
  const len = rarities.length;
  if (len === 0) return 0;
  let mask = 0;
  for (let i = 0; i < len; i++) {
    mask |= RARITY_BIT[rarities[i]!] ?? 0;
  }
  return mask;
}

interface EncodedThemes {
  lo: number;
  hi: number;
  extra: string[] | null;
}

const THEME_SCRATCH: EncodedThemes = { lo: 0, hi: 0, extra: null };

function encodeThemesInto(themes: readonly string[], out: EncodedThemes): void {
  let lo = 0;
  let hi = 0;
  let extra: string[] | null = null;

  for (let i = 0; i < themes.length; i++) {
    const theme = themes[i]!;
    const idx = THEME_INDEX_MAP.get(theme);
    if (idx === undefined) {
      if (!extra) extra = [];
      extra.push(theme);
    } else if (idx < 30) {
      lo |= 1 << idx;
    } else if (idx < 60) {
      hi |= 1 << (idx - 30);
    } else {
      if (!extra) extra = [];
      extra.push(theme);
    }
  }

  out.lo = lo;
  out.hi = hi;
  out.extra = extra;
}

function encodeThemesMask(themes: readonly string[]): EncodedThemes {
  const out: EncodedThemes = { lo: 0, hi: 0, extra: null };
  if (themes.length > 0) {
    encodeThemesInto(themes, out);
  }
  return out;
}

interface ThemeTermCheck {
  loMask: number;
  hiMask: number;
  extraId: string | null;
  reason: string;
  weight: number;
}

interface RoleTermCheck {
  mask: number;
  reason: string;
}

interface FallbackTermCheck {
  term: string;
  reason: string;
}

interface TokenGroupCheck {
  loMask: number;
  hiMask: number;
  extraIds: string[] | null;
  roleMask: number;
  fallbackTerm?: string;
}

interface PreparedThemeMatcher {
  active: boolean;
  anyThemeLo: number;
  anyThemeHi: number;
  hasAnyExtra: boolean;
  anyRoleMask: number;
  hasFallback: boolean;
  themeChecks: ThemeTermCheck[];
  roleChecks: RoleTermCheck[];
  fallbackChecks: FallbackTermCheck[];
  groupChecks: TokenGroupCheck[];
}

function buildThemeChecks(
  themes: readonly string[],
  reasonPrefix: string,
  weight: number,
): ThemeTermCheck[] {
  return themes.map((id) => {
    const idx = THEME_INDEX_MAP.get(id);
    return {
      loMask: idx !== undefined && idx < 30 ? 1 << idx : 0,
      hiMask: idx !== undefined && idx >= 30 && idx < 60 ? 1 << (idx - 30) : 0,
      extraId: idx === undefined || idx >= 60 ? id : null,
      reason: `${reasonPrefix}: ${THEME_BY_ID[id]?.label ?? id}`,
      weight,
    };
  });
}

function prepareThemeMatcher(intent: ParsedThemeIntent | null): PreparedThemeMatcher | null {
  if (!intent || !intent.active) return null;

  const primaryEnc = encodeThemesMask(intent.primaryThemes);
  const secondaryEnc = encodeThemesMask(intent.secondaryThemes);
  const themeChecks = [
    ...buildThemeChecks(intent.primaryThemes, 'Theme', 30),
    ...buildThemeChecks(intent.secondaryThemes, 'Ripple', 20),
  ];
  const roleChecks: RoleTermCheck[] = intent.targetRoles.map((r) => ({
    mask: ROLE_BIT[r] ?? 0,
    reason: `Role: ${ROLE_BY_ID[r]?.label ?? r}`,
  }));
  const fallbackChecks: FallbackTermCheck[] = intent.fallbackTerms.map((term) => ({
    term,
    reason: `Text: "${term}"`,
  }));
  const groupChecks: TokenGroupCheck[] =
    intent.tokenGroups.length > 1
      ? intent.tokenGroups.map((g) => {
          const enc = encodeThemesMask(g.themes);
          return {
            loMask: enc.lo,
            hiMask: enc.hi,
            extraIds: enc.extra,
            roleMask: encodeRolesMask(g.roles),
            fallbackTerm: g.fallbackTerm,
          };
        })
      : [];

  return {
    active: true,
    anyThemeLo: primaryEnc.lo | secondaryEnc.lo,
    anyThemeHi: primaryEnc.hi | secondaryEnc.hi,
    hasAnyExtra: primaryEnc.extra !== null || secondaryEnc.extra !== null,
    anyRoleMask: encodeRolesMask(intent.targetRoles),
    hasFallback: fallbackChecks.length > 0,
    themeChecks,
    roleChecks,
    fallbackChecks,
    groupChecks,
  };
}

function matchesThemeCheck(
  themeMaskLo: number,
  themeMaskHi: number,
  extraThemes: string[] | null,
  check: ThemeTermCheck,
): boolean {
  if (check.loMask !== 0 && (themeMaskLo & check.loMask) !== 0) return true;
  if (check.hiMask !== 0 && (themeMaskHi & check.hiMask) !== 0) return true;
  return (
    check.extraId !== null &&
    extraThemes !== null &&
    extraThemes.includes(check.extraId)
  );
}

function addTypeWordsToMask(typeLineLower: string, startPos: number, endPos: number): number {
  let typeMask = 0;
  let i = startPos;
  while (i < endPos) {
    while (i < endPos && typeLineLower.charCodeAt(i) <= 32) i++;
    if (i >= endPos) break;
    let end = i + 1;
    while (end < endPos && typeLineLower.charCodeAt(end) > 32) end++;
    const wordLen = end - i;
    if (wordLen <= MAX_TYPE_WORD_LEN) {
      const bucket = TYPE_WORD_BUCKETS[wordLen]!;
      if (bucket.length > 0) {
        const firstChar = typeLineLower.charCodeAt(i);
        for (let b = 0; b < bucket.length; b++) {
          const entry = bucket[b]!;
          if (entry.firstChar === firstChar && typeLineLower.startsWith(entry.lower, i)) {
            typeMask |= entry.bit;
            break;
          }
        }
      }
    }
    i = end + 1;
  }
  return typeMask;
}

function trimSlice(str: string, start: number, end: number): string {
  while (start < end && str.charCodeAt(start) <= 32) start++;
  while (end > start && str.charCodeAt(end - 1) <= 32) end--;
  if (start >= end) return '';
  const slice = str.slice(start, end);
  return str.charCodeAt(start) > 127 || str.charCodeAt(end - 1) > 127
    ? slice.trim()
    : slice;
}

interface ParsedTypeLine {
  typeLineLower: string;
  typeMask: number;
  subtypesLower: string;
}

// MTG's ~32.6k cards share ~4.1k distinct type lines; memoizing avoids redundant lowercasing and parsing.
const MAX_TYPE_LINE_CACHE_SIZE = 8192;
const TYPE_LINE_CACHE = new Map<string, ParsedTypeLine>();

function parseTypeLine(typeLine: string): ParsedTypeLine {
  const cached = TYPE_LINE_CACHE.get(typeLine);
  if (cached !== undefined) return cached;

  const typeLineLower = typeLine.toLowerCase();
  const tLen = typeLineLower.length;
  let typeMask = 0;
  let subtypesLower = '';
  let faceStart = 0;
  let nextSplit = typeLineLower.indexOf(' // ');

  while (true) {
    const faceEnd = nextSplit < 0 ? tLen : nextSplit;
    const dashIdx = typeLineLower.indexOf('—', faceStart);
    if (dashIdx < 0 || dashIdx >= faceEnd) {
      typeMask |= addTypeWordsToMask(typeLineLower, faceStart, faceEnd);
    } else {
      typeMask |= addTypeWordsToMask(typeLineLower, faceStart, dashIdx);
      const sub = trimSlice(typeLineLower, dashIdx + 1, faceEnd);
      if (sub) subtypesLower = subtypesLower ? `${subtypesLower} ${sub}` : sub;
    }
    if (nextSplit < 0) break;
    faceStart = nextSplit + 4;
    nextSplit = typeLineLower.indexOf(' // ', faceStart);
  }

  const parsed: ParsedTypeLine = { typeLineLower, typeMask, subtypesLower };
  if (TYPE_LINE_CACHE.size >= MAX_TYPE_LINE_CACHE_SIZE) {
    TYPE_LINE_CACHE.clear();
  }
  TYPE_LINE_CACHE.set(typeLine, parsed);
  return parsed;
}

export function parseSearchQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && trimmed[i] === ' ') i++;
    if (i >= trimmed.length) break;

    if (trimmed[i] === '"') {
      const endQuote = trimmed.indexOf('"', i + 1);
      if (endQuote > i + 1) {
        const phrase = trimmed.slice(i + 1, endQuote).trim();
        if (phrase) tokens.push(phrase);
        i = endQuote + 1;
        continue;
      }
    }

    let end = i;
    while (end < trimmed.length && trimmed[end] !== ' ') end++;
    const word = trimmed.slice(i, end).replace(/^"+|"+$/g, '');
    if (word) tokens.push(word);
    i = end;
  }

  return tokens;
}

export interface ParsedThemeIntent {
  active: boolean;
  primaryThemes: string[];
  secondaryThemes: string[];
  targetRoles: FunctionalRole[];
  fallbackTerms: string[];
  tokenGroups: Array<{
    themes: string[];
    roles: FunctionalRole[];
    fallbackTerm?: string;
  }>;
}

export function parseThemeIntent(
  themeQuery: string,
  selectedThemes: readonly string[],
): ParsedThemeIntent {
  const primarySet = new Set<string>(selectedThemes);
  const secondarySet = new Set<string>();
  const roleSet = new Set<FunctionalRole>();
  const fallbackSet = new Set<string>();
  const tokenGroups: ParsedThemeIntent['tokenGroups'] = [];

  for (const theme of selectedThemes) {
    tokenGroups.push({ themes: [theme], roles: [] });
  }

  const normalizedQuery = themeQuery
    .toLowerCase()
    .replace(/\+1\/\+1/g, ' counters ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim();

  if (normalizedQuery) {
    const rawWords = normalizedQuery.split(/\s+/);
    for (const word of rawWords) {
      if (!word || word.length < 2) continue;

      const synonym = THEME_SYNONYMS[word];
      if (synonym) {
        for (const t of synonym.primaryThemes) primarySet.add(t);
        for (const t of synonym.secondaryThemes ?? []) secondarySet.add(t);
        for (const r of synonym.roles ?? []) roleSet.add(r);

        const groupThemes = [
          ...synonym.primaryThemes,
          ...(synonym.secondaryThemes ?? []),
        ];
        const groupRoles = synonym.roles ?? [];
        if (groupThemes.length > 0 || groupRoles.length > 0) {
          tokenGroups.push({ themes: groupThemes, roles: groupRoles });
        }
        continue;
      }

      if (ALL_KNOWN_THEME_IDS.has(word)) {
        primarySet.add(word);
        tokenGroups.push({ themes: [word], roles: [] });
        continue;
      }

      if (word === 'and' || word === 'or' || word === 'with' || word === 'the' || word === 'for') {
        continue;
      }

      fallbackSet.add(word);
      tokenGroups.push({ themes: [], roles: [], fallbackTerm: word });
    }
  }

  for (const p of primarySet) {
    secondarySet.delete(p);
  }

  const active =
    primarySet.size > 0 ||
    secondarySet.size > 0 ||
    roleSet.size > 0 ||
    fallbackSet.size > 0;

  return {
    active,
    primaryThemes: Array.from(primarySet),
    secondaryThemes: Array.from(secondarySet),
    targetRoles: Array.from(roleSet),
    fallbackTerms: Array.from(fallbackSet),
    tokenGroups,
  };
}

function compareEdhrec(a: CompactCard, b: CompactCard, mostPopularFirst = true): number {
  if (a.edhrecRank !== null && b.edhrecRank !== null) {
    if (a.edhrecRank !== b.edhrecRank) {
      return mostPopularFirst ? a.edhrecRank - b.edhrecRank : b.edhrecRank - a.edhrecRank;
    }
  } else if (a.edhrecRank !== null) {
    return -1;
  } else if (b.edhrecRank !== null) {
    return 1;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function compareNullablePrice(pa: number | null, pb: number | null, desc: boolean): number {
  if (pa !== null && pb !== null) {
    return desc ? pb - pa : pa - pb;
  }
  if (pa !== null) return -1;
  if (pb !== null) return 1;
  return 0;
}

function compareNullableStat(sa: number, sb: number, desc: boolean): number {
  const aValid = !Number.isNaN(sa);
  const bValid = !Number.isNaN(sb);
  if (aValid && bValid) {
    return desc ? sb - sa : sa - sb;
  }
  if (aValid) return -1;
  if (bValid) return 1;
  return 0;
}

function compareCardIndices(
  idxA: number,
  idxB: number,
  cards: readonly CompactCard[],
  cardScores: Float64Array,
  hasThemeScores: boolean,
  sortBy: SearchFilter['sortBy'],
  sortDirection: SortDirection,
  ptIndex: PowerToughnessIndex | null,
): number {
  const cardA = cards[idxA]!;
  const cardB = cards[idxB]!;
  const desc = sortDirection === 'desc';
  let cmp = 0;

  switch (sortBy) {
    case 'synergy':
      if (hasThemeScores) {
        const scoreDiff = desc
          ? cardScores[idxB]! - cardScores[idxA]!
          : cardScores[idxA]! - cardScores[idxB]!;
        if (scoreDiff !== 0) return scoreDiff;
      }
      cmp = compareEdhrec(cardA, cardB, desc);
      break;
    case 'cmc':
      if (cardA.cmc !== cardB.cmc) {
        return desc ? cardB.cmc - cardA.cmc : cardA.cmc - cardB.cmc;
      }
      cmp = compareEdhrec(cardA, cardB);
      break;
    case 'price':
      cmp = compareNullablePrice(cardA.priceUsd, cardB.priceUsd, desc) || compareEdhrec(cardA, cardB);
      break;
    case 'power': {
      const pa = ptIndex
        ? resolveSortableStat(ptIndex.face0Power[idxA]!, ptIndex.face1Power[idxA]!)
        : Number.NaN;
      const pb = ptIndex
        ? resolveSortableStat(ptIndex.face0Power[idxB]!, ptIndex.face1Power[idxB]!)
        : Number.NaN;
      cmp = compareNullableStat(pa, pb, desc) || compareEdhrec(cardA, cardB);
      break;
    }
    case 'toughness': {
      const ta = ptIndex
        ? resolveSortableStat(ptIndex.face0Toughness[idxA]!, ptIndex.face1Toughness[idxA]!)
        : Number.NaN;
      const tb = ptIndex
        ? resolveSortableStat(ptIndex.face0Toughness[idxB]!, ptIndex.face1Toughness[idxB]!)
        : Number.NaN;
      cmp = compareNullableStat(ta, tb, desc) || compareEdhrec(cardA, cardB);
      break;
    }
    case 'name':
      cmp = cardA.name < cardB.name ? -1 : cardA.name > cardB.name ? 1 : 0;
      if (desc) cmp = -cmp;
      break;
    case 'edhrec':
    default:
      cmp = compareEdhrec(cardA, cardB, desc);
      break;
  }

  return cmp !== 0 ? cmp : idxA - idxB;
}

const TOP_K_HEAP_LIMIT = 256;

function siftDownMaxHeap(
  heap: Int32Array,
  startIdx: number,
  heapSize: number,
  cmp: (idxA: number, idxB: number) => number,
): void {
  let root = startIdx;
  const rootVal = heap[root]!;
  while (true) {
    const left = (root << 1) + 1;
    if (left >= heapSize) break;
    const right = left + 1;
    let worstChild = left;
    if (right < heapSize && cmp(heap[right]!, heap[left]!) > 0) {
      worstChild = right;
    }
    if (cmp(heap[worstChild]!, rootVal) <= 0) break;
    heap[root] = heap[worstChild]!;
    root = worstChild;
  }
  heap[root] = rootVal;
}

/**
 * Selects and sorts the top `limit` matching card indices in-place inside `matchIndices`
 * via a bounded max-heap so small page requests avoid an O(N log N) full-catalog sort.
 */
function selectTopCardIndicesInPlace(
  matchIndices: Int32Array,
  matchCount: number,
  limit: number,
  cmp: (idxA: number, idxB: number) => number,
): void {
  for (let i = (limit >> 1) - 1; i >= 0; i--) {
    siftDownMaxHeap(matchIndices, i, limit, cmp);
  }
  for (let i = limit; i < matchCount; i++) {
    const candidate = matchIndices[i]!;
    if (cmp(candidate, matchIndices[0]!) < 0) {
      const evicted = matchIndices[0]!;
      matchIndices[0] = candidate;
      matchIndices[i] = evicted;
      siftDownMaxHeap(matchIndices, 0, limit, cmp);
    }
  }
  matchIndices.subarray(0, limit).sort(cmp);
}

interface CachedCatalogSearch {
  filterKey: string;
  indices: Int32Array;
  scoresByCardIndex: Float64Array | null;
  sortedPrefix: number;
  hasSynergyScores: boolean;
  effectiveSortBy: SearchFilter['sortBy'];
  effectiveSortDirection: SortDirection;
  themeMatcher: PreparedThemeMatcher | null;
  rippleMatcher: RippleMatcher | null;
  rippleIdx: RippleIndex | null;
  defaultRoleReasons: string[];
}

function buildFilterCacheKey(filter: SearchFilter): string {
  return JSON.stringify({
    query: filter.query,
    colorIdentity: filter.colorIdentity,
    colors: filter.colors,
    colorlessOnly: filter.colorlessOnly,
    colorMatchMode: filter.colorMatchMode,
    cmcValue: filter.cmcValue,
    cmcValues: filter.cmcValues,
    cmcOperator: filter.cmcOperator,
    cardTypes: filter.cardTypes,
    subtypes: filter.subtypes,
    subtypeMatchMode: filter.subtypeMatchMode ?? 'or',
    rarities: filter.rarities,
    roles: filter.roles,
    themes: filter.themes,
    themeQuery: filter.themeQuery,
    rippleSeedIds: filter.rippleSeedIds,
    rippleMode: filter.rippleMode,
    rippleHookKey: filter.rippleHookKey,
    excludeCardIds: filter.excludeCardIds,
    commanderOnly: filter.commanderOnly,
    partnerType: filter.partnerType,
    maxPriceUsd: filter.maxPriceUsd,
    collectionFilterMode: filter.collectionFilterMode ?? 'off',
    collectionIds: filter.collectionIds ?? [],
    powerMin: filter.powerMin ?? null,
    powerMax: filter.powerMax ?? null,
    toughnessMin: filter.toughnessMin ?? null,
    toughnessMax: filter.toughnessMax ?? null,
    keywords: filter.keywords ?? [],
    keywordMatchMode: filter.keywordMatchMode ?? 'or',
    producedMana: filter.producedMana ?? [],
    supertypeLayouts: filter.supertypeLayouts ?? [],
    sortBy: filter.sortBy,
    sortDirection: resolveSortDirection(filter.sortBy, filter.sortDirection),
  });
}

/**
 * High-speed in-memory search, filter, and Method A synergy scoring engine.
 */
export class CardSearchEngine {
  private readonly cards: readonly CompactCard[];
  private readonly colorMasks: Uint8Array;
  private readonly ciMasks: Uint8Array;
  private readonly typeMasks: Uint32Array;
  private readonly roleMasks: Uint32Array;
  private readonly themeMaskLos: Int32Array;
  private readonly themeMaskHis: Int32Array;
  private readonly extraThemesByIndex: Map<number, string[]> | null;
  private readonly nameLowers: string[];
  private readonly typeLineLowers: string[];
  private readonly subtypesLowers: string[];
  private readonly oracleLowers: string[];
  private readonly cardById: Map<string, CompactCard>;
  private readonly isPreSortedByEdhrec: boolean;
  private readonly matchIndices: Int32Array;
  private readonly cardScores: Float64Array;
  private cardByOracleId: Map<string, CompactCard> | null = null;
  private cardByName: Map<string, CompactCard> | null = null;
  private frontFaceByName: Map<string, CompactCard> | null = null;
  private rippleIndex: RippleIndex | null = null;
  private rarityMasks: Uint8Array | null = null;
  private ptIndex: PowerToughnessIndex | null = null;
  private producedManaMasks: Uint8Array | null = null;
  private supertypeLayoutMasks: Uint8Array | null = null;
  private keywordsLowerByIndex: (readonly string[] | null)[] | null = null;
  private budgetSwapIndex: BudgetSwapIndex | null = null;
  private cardIdxById: Map<string, number> | null = null;
  private cardIdxByOracleId: Map<string, number> | null = null;
  private singleNameLookups = 0;
  private collectionMasks = new Map<string, Uint8Array>();
  private allOwnedMask: Uint8Array | null = null;
  private catalogCache: CachedCatalogSearch | null = null;
  private activeCollectionScratch: Uint8Array | null = null;
  private availableSubtypes: readonly string[] | null = null;
  private availableKeywords: readonly string[] | null = null;

  constructor(cards: readonly CompactCard[]) {
    const len = cards.length;
    const indexedCards = cards.slice();
    const colorMasks = new Uint8Array(len);
    const ciMasks = new Uint8Array(len);
    const typeMasks = new Uint32Array(len);
    const roleMasks = new Uint32Array(len);
    const themeMaskLos = new Int32Array(len);
    const themeMaskHis = new Int32Array(len);
    const nameLowers = new Array<string>(len);
    const typeLineLowers = new Array<string>(len);
    const subtypesLowers = new Array<string>(len);
    const oracleLowers = new Array<string>(len);
    let extraThemesByIndex: Map<number, string[]> | null = null;
    const cardById = new Map<string, CompactCard>();
    let preSorted = true;
    let prevRank: number | null = null;
    let prevName = '';

    for (let i = 0; i < len; i++) {
      const card = indexedCards[i]!;
      const name = card.name;

      // Equivalent to compareEdhrec(cards[i - 1], card) > 0 without re-reading cards[i - 1]
      if (preSorted) {
        const rank = card.edhrecRank;
        if (i > 0) {
          if (rank !== null) {
            if (prevRank === null || prevRank > rank || (prevRank === rank && prevName > name)) {
              preSorted = false;
            }
          } else if (prevRank === null && prevName > name) {
            preSorted = false;
          }
        }
        prevRank = rank;
        prevName = name;
      }

      const parsedType = parseTypeLine(card.typeLine);
      typeMasks[i] = parsedType.typeMask;
      typeLineLowers[i] = parsedType.typeLineLower;
      subtypesLowers[i] = parsedType.subtypesLower;

      const colors = card.colors;
      if (colors.length > 0) {
        colorMasks[i] = colorArrayToMask(colors);
      }

      const colorIdentity = card.colorIdentity;
      if (colorIdentity.length > 0) {
        ciMasks[i] = colorArrayToMask(colorIdentity);
      }

      const roles = card.roles;
      if (roles.length > 0) {
        roleMasks[i] = encodeRolesMask(roles);
      }

      const themes = card.themes;
      if (themes.length > 0) {
        encodeThemesInto(themes, THEME_SCRATCH);
        themeMaskLos[i] = THEME_SCRATCH.lo;
        themeMaskHis[i] = THEME_SCRATCH.hi;
        if (THEME_SCRATCH.extra !== null) {
          if (!extraThemesByIndex) extraThemesByIndex = new Map<number, string[]>();
          extraThemesByIndex.set(i, THEME_SCRATCH.extra);
          THEME_SCRATCH.extra = null;
        }
      }

      nameLowers[i] = name.toLowerCase();
      const oracleText = card.oracleText;
      oracleLowers[i] = oracleText.length === 0 ? '' : oracleText.toLowerCase();

      cardById.set(card.id, card);
    }

    this.cards = indexedCards;
    this.colorMasks = colorMasks;
    this.ciMasks = ciMasks;
    this.typeMasks = typeMasks;
    this.roleMasks = roleMasks;
    this.themeMaskLos = themeMaskLos;
    this.themeMaskHis = themeMaskHis;
    this.extraThemesByIndex = extraThemesByIndex;
    this.nameLowers = nameLowers;
    this.typeLineLowers = typeLineLowers;
    this.subtypesLowers = subtypesLowers;
    this.oracleLowers = oracleLowers;
    this.cardById = cardById;
    this.isPreSortedByEdhrec = preSorted;
    this.matchIndices = new Int32Array(len);
    this.cardScores = new Float64Array(len);
  }

  private ensureOracleIdIndex(): Map<string, CompactCard> {
    if (this.cardByOracleId) return this.cardByOracleId;
    const byOracleId = new Map<string, CompactCard>();

    for (let i = 0; i < this.cards.length; i++) {
      const card = this.cards[i]!;
      if (card.oracleId && !byOracleId.has(card.oracleId)) {
        byOracleId.set(card.oracleId, card);
      }
    }

    this.cardByOracleId = byOracleId;
    return byOracleId;
  }

  private ensureNameIndex(): void {
    if (this.cardByName && this.frontFaceByName) return;
    const byName = new Map<string, CompactCard>();
    const frontByName = new Map<string, CompactCard>();

    for (let i = 0; i < this.cards.length; i++) {
      const card = this.cards[i]!;
      const nameLower = this.nameLowers[i]!;
      if (!byName.has(nameLower)) {
        byName.set(nameLower, card);
      }
      const splitIdx = nameLower.indexOf(' // ');
      if (splitIdx > 0) {
        const frontLower = nameLower.slice(0, splitIdx).trim();
        if (frontLower && !frontByName.has(frontLower)) {
          frontByName.set(frontLower, card);
        }
      }
    }

    this.cardByName = byName;
    this.frontFaceByName = frontByName;
  }

  get totalCount(): number {
    return this.cards.length;
  }

  /**
   * Lazily extracts and caches all unique subtypes across the loaded catalog (A-to-Z).
   * Computed on demand so initial CardSearchEngine construction pays 0 ms overhead.
   */
  getAvailableSubtypes(): readonly string[] {
    if (this.availableSubtypes === null) {
      this.availableSubtypes = extractCatalogSubtypes(this.cards);
    }
    return this.availableSubtypes;
  }

  /**
   * Lazily extracts and caches all unique keywords across the loaded catalog (A-to-Z).
   * Computed on demand so initial CardSearchEngine construction pays 0 ms overhead.
   */
  getAvailableKeywords(): readonly string[] {
    if (this.availableKeywords === null) {
      this.availableKeywords = extractCatalogKeywords(this.cards);
    }
    return this.availableKeywords;
  }

  private ensurePowerToughnessIndex(): PowerToughnessIndex {
    if (!this.ptIndex) {
      this.ptIndex = buildPowerToughnessIndex(
        this.cards as readonly (CompactCard & Partial<SerializedCompactCard>)[],
      );
    }
    return this.ptIndex;
  }

  private ensureProducedManaMasks(): Uint8Array {
    if (this.producedManaMasks) return this.producedManaMasks;
    const cards = this.cards as readonly (CompactCard & Partial<SerializedCompactCard>)[];
    const len = cards.length;
    const masks = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      masks[i] = encodeProducedManaMaskFromCard(cards[i]!);
    }
    this.producedManaMasks = masks;
    return masks;
  }

  private ensureSupertypeLayoutMasks(): Uint8Array {
    if (this.supertypeLayoutMasks) return this.supertypeLayoutMasks;
    const cards = this.cards;
    const typeLineLowers = this.typeLineLowers;
    const subtypesLowers = this.subtypesLowers;
    const len = cards.length;
    const masks = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      masks[i] = computeCardSupertypeLayoutMask(
        cards[i]!.layout,
        typeLineLowers[i]!,
        subtypesLowers[i]!,
      );
    }
    this.supertypeLayoutMasks = masks;
    return masks;
  }

  private ensureKeywordsLowerIndex(): (readonly string[] | null)[] {
    if (this.keywordsLowerByIndex) return this.keywordsLowerByIndex;
    const cards = this.cards;
    const len = cards.length;
    const index = new Array<readonly string[] | null>(len);
    for (let i = 0; i < len; i++) {
      const kws = cards[i]!.keywords;
      if (!kws || kws.length === 0) {
        index[i] = null;
      } else {
        const lowered = new Array<string>(kws.length);
        for (let k = 0; k < kws.length; k++) {
          lowered[k] = kws[k]!.toLowerCase();
        }
        index[i] = lowered;
      }
    }
    this.keywordsLowerByIndex = index;
    return index;
  }

  /**
   * Lazily builds 4-bit rarity masks (~32 KB) on first rarity-filtered search so initial
   * catalog indexing pays 0 ms overhead while rarity queries execute in O(1) per card.
   */
  private ensureRarityMasks(): Uint8Array {
    if (this.rarityMasks) return this.rarityMasks;
    const cards = this.cards;
    const len = cards.length;
    const masks = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const card = cards[i]!;
      const rarityRaw = card.rarity ?? (card as SerializedCompactCard).r;
      if (rarityRaw !== undefined) {
        switch (rarityRaw.charCodeAt(0)) {
          case 99: // 'c' / 'common'
            masks[i] = 1;
            break;
          case 117: // 'u' / 'uncommon'
            masks[i] = 2;
            break;
          case 114: // 'r' / 'rare'
            masks[i] = 4;
            break;
          case 109: // 'm' / 'mythic'
            masks[i] = 8;
            break;
        }
      }
    }
    this.rarityMasks = masks;
    return masks;
  }

  /**
   * Lazily builds directional Ripple Chain bitmasks (~260 KB) reusing pre-lowered engine arrays.
   * Keeps CardSearchEngine construction <35ms while making Ripple searches execute in <15ms.
   */
  ensureRippleIndex(): RippleIndex {
    if (this.rippleIndex) return this.rippleIndex;
    this.rippleIndex = buildRippleIndex(
      this.cards,
      this.typeLineLowers,
      this.oracleLowers,
      this.subtypesLowers,
    );
    return this.rippleIndex;
  }

  private ensureBudgetSwapMaps(): {
    swapIndex: BudgetSwapIndex;
    idToIndex: Map<string, number>;
    oracleToIndex: Map<string, number>;
  } {
    const rIdx = this.ensureRippleIndex();
    if (!this.budgetSwapIndex) {
      this.budgetSwapIndex = buildBudgetSwapIndex(this.cards, rIdx, {
        ciMasks: this.ciMasks,
        themeMaskLos: this.themeMaskLos,
        themeMaskHis: this.themeMaskHis,
        extraThemesByIndex: this.extraThemesByIndex,
      });
    }
    if (!this.cardIdxById || !this.cardIdxByOracleId) {
      const idMap = new Map<string, number>();
      const oMap = new Map<string, number>();
      for (let i = 0; i < this.cards.length; i++) {
        const c = this.cards[i]!;
        idMap.set(c.id, i);
        if (c.oracleId && !oMap.has(c.oracleId)) oMap.set(c.oracleId, i);
      }
      this.cardIdxById = idMap;
      this.cardIdxByOracleId = oMap;
    }
    return {
      swapIndex: this.budgetSwapIndex,
      idToIndex: this.cardIdxById,
      oracleToIndex: this.cardIdxByOracleId,
    };
  }

  /**
   * Finds cheaper same-job card substitutions across the full catalog using cached
   * functional & Ripple bitmasks cleanly without altering active catalog filters.
   */
  /**
   * Pre-compiles O(1) `Uint8Array` membership masks for each collection and `"All Owned"`
   * so searching with collection filters adds <0.3ms overhead across 32,000+ cards.
   */
  setCollectionIndex(
    oracleIdsByCollection: Record<string, string[]>,
    allOwnedOracleIds: readonly string[],
  ): void {
    const { oracleToIndex } = this.ensureBudgetSwapMaps();
    const len = this.cards.length;

    const nextMasks = new Map<string, Uint8Array>();
    for (const [colId, oracleIds] of Object.entries(oracleIdsByCollection)) {
      const mask = new Uint8Array(len);
      for (let k = 0; k < oracleIds.length; k++) {
        const idx = oracleToIndex.get(oracleIds[k]!);
        if (idx !== undefined) mask[idx] = 1;
      }
      nextMasks.set(colId, mask);
    }

    const ownedMask = new Uint8Array(len);
    for (let k = 0; k < allOwnedOracleIds.length; k++) {
      const idx = oracleToIndex.get(allOwnedOracleIds[k]!);
      if (idx !== undefined) ownedMask[idx] = 1;
    }

    this.collectionMasks = nextMasks;
    this.allOwnedMask = ownedMask;
    this.catalogCache = null;
  }

  private resolveCombinedCollectionMask(collectionIds: readonly string[]): Uint8Array | null {
    if (collectionIds.length === 0) return null;
    if (collectionIds.length === 1) {
      const single = collectionIds[0]!;
      if (single === ALL_OWNED_COLLECTION_ID) {
        return this.allOwnedMask ?? new Uint8Array(this.cards.length);
      }
      return this.collectionMasks.get(single) ?? new Uint8Array(this.cards.length);
    }

    const len = this.cards.length;
    if (!this.activeCollectionScratch || this.activeCollectionScratch.length !== len) {
      this.activeCollectionScratch = new Uint8Array(len);
    }
    const scratch = this.activeCollectionScratch;
    scratch.fill(0);

    for (let c = 0; c < collectionIds.length; c++) {
      const id = collectionIds[c]!;
      const mask = id === ALL_OWNED_COLLECTION_ID ? this.allOwnedMask : this.collectionMasks.get(id);
      if (!mask) continue;
      for (let i = 0; i < len; i++) {
        if (mask[i] === 1) scratch[i] = 1;
      }
    }
    return scratch;
  }

  /**
   * Ranks eligible Commanders by how strongly they match cards in the selected collection(s).
   */
  analyzeBuildCommanders(
    request: AnalyzeBuildCommandersRequest,
    requestId = 0,
  ): AnalyzeBuildCommandersResponse {
    const start = performance.now();
    const rIdx = this.ensureRippleIndex();
    const ids =
      request.collectionIds.length > 0 ? request.collectionIds : [ALL_OWNED_COLLECTION_ID];
    const ownedMask = this.resolveCombinedCollectionMask(ids) ?? new Uint8Array(this.cards.length);
    const allowedCiMask =
      request.colorIdentity !== undefined && request.colorIdentity !== null
        ? colorArrayToMask(request.colorIdentity)
        : null;

    const { candidates, ownedPoolSize } = analyzeBuildableCommanders(
      {
        cards: this.cards,
        ciMasks: this.ciMasks,
        roleMasks: this.roleMasks,
        themeMaskLos: this.themeMaskLos,
        themeMaskHis: this.themeMaskHis,
        typeLineLowers: this.typeLineLowers,
        subtypesLowers: this.subtypesLowers,
        rippleIndex: rIdx,
      },
      ownedMask,
      request,
      allowedCiMask,
    );

    const executionTimeMs = Math.round((performance.now() - start) * 100) / 100;
    return {
      requestId,
      candidates,
      ownedPoolSize,
      executionTimeMs,
    };
  }

  findBudgetSwaps(request: BudgetSwapScanRequest, requestId = 0): BudgetSwapScanResponse {
    const start = performance.now();
    const rIdx = this.ensureRippleIndex();
    const { swapIndex, idToIndex, oracleToIndex } = this.ensureBudgetSwapMaps();
    const results = findBudgetSwapsForTargets(
      this.cards,
      request,
      rIdx,
      swapIndex,
      this.typeLineLowers,
      idToIndex,
      oracleToIndex,
    );
    const executionTimeMs = Math.round((performance.now() - start) * 100) / 100;
    return {
      requestId,
      results,
      executionTimeMs,
    };
  }

  private resolveCardByIdOrOracleId(id: string): CompactCard | undefined {
    return this.cardById.get(id) ?? this.ensureOracleIdIndex().get(id);
  }

  getCardsByIds(ids: readonly string[]): CompactCard[] {
    const out: CompactCard[] = [];
    for (const id of ids) {
      const card = this.resolveCardByIdOrOracleId(id);
      if (card) out.push(card);
    }
    return out;
  }

  getCardsByIdMap(ids: readonly string[]): Record<string, CompactCard> {
    const out: Record<string, CompactCard> = {};
    for (const id of ids) {
      const card = this.resolveCardByIdOrOracleId(id);
      if (card) out[id] = card;
    }
    return out;
  }

  getOracleIdMap(ids: readonly string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const id of ids) {
      const card = this.resolveCardByIdOrOracleId(id);
      if (card?.oracleId) {
        out[id] = card.oracleId;
      }
    }
    return out;
  }

  private findCardByNormalizedName(normalized: string): CompactCard | undefined {
    const splitIdx = normalized.indexOf(' // ');
    const frontOnly = splitIdx > 0 ? normalized.slice(0, splitIdx).trim() : '';

    let frontMatch: CompactCard | undefined;
    let frontOnlyExactMatch: CompactCard | undefined;
    let frontOnlyDfcMatch: CompactCard | undefined;

    const nameLowers = this.nameLowers;
    const cards = this.cards;
    for (let i = 0; i < nameLowers.length; i++) {
      const nameLower = nameLowers[i]!;
      if (nameLower === normalized) {
        return cards[i];
      }
      if (!frontMatch && nameLower.startsWith(normalized)) {
        const idx = nameLower.indexOf(' // ');
        if (idx >= normalized.length && nameLower.slice(0, idx).trim() === normalized) {
          frontMatch = cards[i];
        }
      }
      if (frontOnly) {
        if (!frontOnlyExactMatch && nameLower === frontOnly) {
          frontOnlyExactMatch = cards[i];
        } else if (!frontOnlyDfcMatch && nameLower.startsWith(frontOnly)) {
          const idx = nameLower.indexOf(' // ');
          if (idx >= frontOnly.length && nameLower.slice(0, idx).trim() === frontOnly) {
            frontOnlyDfcMatch = cards[i];
          }
        }
      }
    }

    return frontMatch ?? frontOnlyExactMatch ?? frontOnlyDfcMatch;
  }

  getCardByName(name: string): CompactCard | undefined {
    const normalized = name.trim().toLowerCase();
    if (!normalized) return undefined;
    if (this.cardByName === null) {
      if (this.singleNameLookups < 8) {
        this.singleNameLookups++;
        return this.findCardByNormalizedName(normalized);
      }
      this.ensureNameIndex();
    }
    const exact = this.cardByName!.get(normalized);
    if (exact) return exact;
    const front = this.frontFaceByName!.get(normalized);
    if (front) return front;
    const splitIdx = normalized.indexOf(' // ');
    if (splitIdx > 0) {
      const frontOnly = normalized.slice(0, splitIdx).trim();
      return this.cardByName!.get(frontOnly) ?? this.frontFaceByName!.get(frontOnly);
    }
    return undefined;
  }

  getCardsByNames(names: readonly string[]): Record<string, CompactCard> {
    if (names.length > 4) {
      this.ensureNameIndex();
    }
    const out: Record<string, CompactCard> = {};
    for (const rawName of names) {
      const normalized = rawName.trim().toLowerCase();
      if (!normalized || out[normalized]) continue;
      const found = this.getCardByName(normalized);
      if (found) out[normalized] = found;
    }
    return out;
  }

  private buildMatchedReasonsForCard(
    cardIdx: number,
    themeMatcher: PreparedThemeMatcher,
    defaultRoleReasons: string[],
  ): string[] {
    const themeMaskLo = this.themeMaskLos[cardIdx]!;
    const themeMaskHi = this.themeMaskHis[cardIdx]!;
    const cardExtraThemes =
      this.extraThemesByIndex !== null ? (this.extraThemesByIndex.get(cardIdx) ?? null) : null;
    const roleMask = this.roleMasks[cardIdx]!;
    const typeLineLower = this.typeLineLowers[cardIdx]!;
    const oracleLower = this.oracleLowers[cardIdx]!;
    const nameLower = this.nameLowers[cardIdx]!;
    let reasons: string[] | null = null;

    for (let t = 0; t < themeMatcher.themeChecks.length; t++) {
      const check = themeMatcher.themeChecks[t]!;
      if (matchesThemeCheck(themeMaskLo, themeMaskHi, cardExtraThemes, check)) {
        if (!reasons) reasons = [];
        reasons.push(check.reason);
      }
    }
    for (let r = 0; r < themeMatcher.roleChecks.length; r++) {
      const check = themeMatcher.roleChecks[r]!;
      if ((roleMask & check.mask) !== 0) {
        if (!reasons) reasons = [];
        reasons.push(check.reason);
      }
    }
    for (let f = 0; f < themeMatcher.fallbackChecks.length; f++) {
      const check = themeMatcher.fallbackChecks[f]!;
      if (
        typeLineLower.includes(check.term) ||
        oracleLower.includes(check.term) ||
        nameLower.includes(check.term)
      ) {
        if (!reasons) reasons = [];
        reasons.push(check.reason);
      }
    }

    return reasons ?? defaultRoleReasons;
  }

  private ensureCatalogCache(filter: SearchFilter): CachedCatalogSearch {
    const filterKey = buildFilterCacheKey(filter);
    if (this.catalogCache && this.catalogCache.filterKey === filterKey) {
      return this.catalogCache;
    }

    const computed = this.computeFilteredMatches(filter);
    const totalMatches = computed.totalMatches;
    const indices = this.matchIndices.slice(0, totalMatches);
    const scoresByCardIndex = computed.hasSynergyScores
      ? new Float64Array(this.cardScores)
      : null;
    const alreadySorted =
      totalMatches === 0 ||
      (this.isPreSortedByEdhrec &&
        filter.sortBy === 'edhrec' &&
        !computed.useSynergySort &&
        computed.effectiveSortDirection === 'desc');

    const cache: CachedCatalogSearch = {
      filterKey,
      indices,
      scoresByCardIndex,
      sortedPrefix: alreadySorted ? totalMatches : 0,
      hasSynergyScores: computed.hasSynergyScores,
      effectiveSortBy: computed.effectiveSortBy,
      effectiveSortDirection: computed.effectiveSortDirection,
      themeMatcher: computed.themeMatcher,
      rippleMatcher: computed.rippleMatcher,
      rippleIdx: computed.rippleIdx,
      defaultRoleReasons: computed.defaultRoleReasons,
    };
    this.catalogCache = cache;
    return cache;
  }

  private ensureCacheSortedThrough(cache: CachedCatalogSearch, endIdx: number): void {
    const totalMatches = cache.indices.length;
    if (totalMatches === 0 || endIdx <= cache.sortedPrefix) return;

    const scores = cache.scoresByCardIndex ?? this.cardScores;
    const ptIndex =
      cache.effectiveSortBy === 'power' || cache.effectiveSortBy === 'toughness'
        ? this.ensurePowerToughnessIndex()
        : null;
    const cmp = (idxA: number, idxB: number): number =>
      compareCardIndices(
        idxA,
        idxB,
        this.cards,
        scores,
        cache.hasSynergyScores,
        cache.effectiveSortBy,
        cache.effectiveSortDirection,
        ptIndex,
      );

    if (cache.sortedPrefix === 0 && endIdx <= TOP_K_HEAP_LIMIT && totalMatches > endIdx * 4) {
      selectTopCardIndicesInPlace(cache.indices, totalMatches, endIdx, cmp);
      cache.sortedPrefix = endIdx;
    } else {
      cache.indices.subarray(cache.sortedPrefix).sort(cmp);
      cache.sortedPrefix = totalMatches;
    }
  }

  private buildScoredMatchesFromIndices(
    indices: Int32Array,
    startIdx: number,
    endIdx: number,
    scoresByCardIndex: Float64Array | null,
    hasSynergyScores: boolean,
    themeMatcher: PreparedThemeMatcher | null,
    rippleMatcher: RippleMatcher | null,
    rippleIdx: RippleIndex | null,
    defaultRoleReasons: string[],
  ): ScoredCardMatch[] {
    const cards = this.cards;
    const typeLineLowers = this.typeLineLowers;
    const count = Math.max(0, endIdx - startIdx);
    const pagedMatches = new Array<ScoredCardMatch>(count);

    for (let p = startIdx; p < endIdx; p++) {
      const cardIdx = indices[p]!;
      const card = cards[cardIdx]!;
      const rippleReasons =
        rippleMatcher !== null && rippleIdx !== null
          ? scoreRippleCard(cardIdx, card, typeLineLowers[cardIdx]!, rippleIdx, rippleMatcher, true).reasons
          : null;
      const themeReasons =
        themeMatcher !== null
          ? this.buildMatchedReasonsForCard(cardIdx, themeMatcher, defaultRoleReasons)
          : defaultRoleReasons;
      const matchedReasons =
        rippleReasons && rippleReasons.length > 0
          ? themeMatcher !== null
            ? Array.from(new Set([...rippleReasons, ...themeReasons]))
            : rippleReasons
          : themeReasons;

      pagedMatches[p - startIdx] = {
        card,
        synergyScore: hasSynergyScores && scoresByCardIndex ? scoresByCardIndex[cardIdx]! : 0,
        matchedReasons: [...matchedReasons],
      };
    }

    return pagedMatches;
  }

  /**
   * Executes a progressive catalog page query: each page spans up to `pageCapacity` cards
   * (e.g. 480) loaded initially in a single `filter.pageSize` (48) batch and cached so
   * subsequent scroll slices & page transitions are O(1) index slices.
   */
  searchCatalogPage(
    filter: SearchFilter,
    requestId = 0,
    pageCapacity = 480,
  ): SearchResponsePayload {
    const start = performance.now();
    const cache = this.ensureCatalogCache(filter);
    const totalMatches = cache.indices.length;
    const batchSize = Math.max(1, filter.pageSize);
    const safeCapacity = Math.max(batchSize, pageCapacity);
    const totalPages = Math.max(1, Math.ceil(totalMatches / safeCapacity));
    const safePage = Math.min(Math.max(1, filter.page), totalPages);
    const pageStartIdx = (safePage - 1) * safeCapacity;
    const pageEndLimit = Math.min(totalMatches, pageStartIdx + safeCapacity);
    const endIdx = Math.min(pageEndLimit, pageStartIdx + batchSize);

    this.ensureCacheSortedThrough(cache, endIdx);

    const matches = this.buildScoredMatchesFromIndices(
      cache.indices,
      pageStartIdx,
      endIdx,
      cache.scoresByCardIndex,
      cache.hasSynergyScores,
      cache.themeMatcher,
      cache.rippleMatcher,
      cache.rippleIdx,
      cache.defaultRoleReasons,
    );

    const executionTimeMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      requestId,
      matches,
      totalMatches,
      page: safePage,
      pageSize: batchSize,
      totalPages,
      executionTimeMs,
      rangeStart: pageStartIdx,
      pageCapacity: safeCapacity,
      hasMoreInPage: endIdx < pageEndLimit,
    };
  }

  /**
   * Slices the next batch of matches from the cached catalog query for infinite scroll
   * within the current page (strictly clamped to `pageCapacity`).
   */
  searchCatalogSlice(
    filter: SearchFilter,
    requestId: number,
    offset: number,
    limit: number,
    pageCapacity = 480,
  ): SearchChunkResponsePayload {
    const start = performance.now();
    const cache = this.ensureCatalogCache(filter);
    const totalMatches = cache.indices.length;
    const batchSize = Math.max(1, filter.pageSize);
    const safeCapacity = Math.max(batchSize, pageCapacity);
    const totalPages = Math.max(1, Math.ceil(totalMatches / safeCapacity));
    const safePage = Math.min(Math.max(1, filter.page), totalPages);
    const pageStartIdx = (safePage - 1) * safeCapacity;
    const pageEndLimit = Math.min(totalMatches, pageStartIdx + safeCapacity);
    const clampedStart = Math.min(pageEndLimit, Math.max(pageStartIdx, offset));
    const clampedEnd = Math.min(pageEndLimit, clampedStart + Math.max(1, limit));

    this.ensureCacheSortedThrough(cache, clampedEnd);

    const matches = this.buildScoredMatchesFromIndices(
      cache.indices,
      clampedStart,
      clampedEnd,
      cache.scoresByCardIndex,
      cache.hasSynergyScores,
      cache.themeMatcher,
      cache.rippleMatcher,
      cache.rippleIdx,
      cache.defaultRoleReasons,
    );

    const executionTimeMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      requestId,
      matches,
      offset: clampedStart,
      totalMatches,
      page: safePage,
      totalPages,
      pageCapacity: safeCapacity,
      hasMoreInPage: clampedEnd < pageEndLimit,
      executionTimeMs,
    };
  }

  private computeFilteredMatches(filter: SearchFilter): {
    totalMatches: number;
    hasSynergyScores: boolean;
    useSynergySort: boolean;
    effectiveSortBy: SearchFilter['sortBy'];
    effectiveSortDirection: SortDirection;
    themeMatcher: PreparedThemeMatcher | null;
    rippleMatcher: RippleMatcher | null;
    rippleIdx: RippleIndex | null;
    defaultRoleReasons: string[];
  } {

    const hasCiLock = filter.colorIdentity !== null;
    const allowedCiMask = hasCiLock ? colorArrayToMask(filter.colorIdentity!) : 0;

    const hasColorFilter = !filter.colorlessOnly && filter.colors.length > 0;
    const targetColorMask = hasColorFilter ? colorArrayToMask(filter.colors) : 0;

    let wantedTypeMask = 0;
    for (const typeName of filter.cardTypes) {
      wantedTypeMask |= CARD_TYPE_BIT[typeName.toLowerCase()] ?? 0;
    }

    const wantedRoleMask =
      filter.roles.length > 0 ? encodeRolesMask(filter.roles) : 0;

    const wantedRarityMask =
      filter.rarities && filter.rarities.length > 0
        ? encodeRaritiesMask(filter.rarities)
        : 0;

    const wantedSubtypes =
      filter.subtypes.length > 0
        ? filter.subtypes.map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [];
    const matchAllSubtypes = (filter.subtypeMatchMode ?? 'or') === 'and';

    const pMin =
      filter.powerMin !== null && filter.powerMin !== undefined && Number.isFinite(filter.powerMin)
        ? filter.powerMin
        : null;
    const pMax =
      filter.powerMax !== null && filter.powerMax !== undefined && Number.isFinite(filter.powerMax)
        ? filter.powerMax
        : null;
    const tMin =
      filter.toughnessMin !== null &&
      filter.toughnessMin !== undefined &&
      Number.isFinite(filter.toughnessMin)
        ? filter.toughnessMin
        : null;
    const tMax =
      filter.toughnessMax !== null &&
      filter.toughnessMax !== undefined &&
      Number.isFinite(filter.toughnessMax)
        ? filter.toughnessMax
        : null;
    const hasPtFilter = pMin !== null || pMax !== null || tMin !== null || tMax !== null;

    const wantedProducedManaMask =
      filter.producedMana && filter.producedMana.length > 0
        ? encodeProducedManaMask(filter.producedMana)
        : 0;

    const { supertypeMask: wantedSupertypeMask, layoutMask: wantedLayoutMask } =
      filter.supertypeLayouts && filter.supertypeLayouts.length > 0
        ? encodeSupertypeLayoutMask(filter.supertypeLayouts)
        : { supertypeMask: 0, layoutMask: 0 };
    const hasSupertypeLayoutFilter = wantedSupertypeMask !== 0 || wantedLayoutMask !== 0;

    const wantedKeywords =
      filter.keywords && filter.keywords.length > 0
        ? filter.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean)
        : [];
    const matchAllKeywords = (filter.keywordMatchMode ?? 'or') === 'and';

    const queryTokens = filter.query ? parseSearchQuery(filter.query) : [];
    const hasThemeQuery = filter.themeQuery.trim().length > 0;
    const hasSelectedThemes = filter.themes.length > 0;
    const themeIntent =
      hasThemeQuery || hasSelectedThemes
        ? parseThemeIntent(filter.themeQuery, filter.themes)
        : null;
    const themeMatcher = prepareThemeMatcher(themeIntent);

    let rippleIdx: RippleIndex | null = null;
    let rippleMatcher: RippleMatcher | null = null;
    let rippleCtx: RippleSearchContext | null = null;
    const rippleSeedIds = filter.rippleSeedIds ?? [];
    const seedCards = rippleSeedIds.length > 0 ? this.getCardsByIds(rippleSeedIds) : [];
    const rippleProfile = buildMergedRippleProfile(
      seedCards,
      filter.themes,
      filter.themeQuery,
    );
    if (rippleProfile !== null) {
      rippleIdx = this.ensureRippleIndex();
      rippleMatcher = prepareRippleMatcher(
        rippleProfile,
        filter.rippleMode ?? 'all',
        filter.rippleHookKey ?? null,
        filter.maxPriceUsd,
      );
      rippleCtx = resolveRippleSearchContext(rippleIdx, rippleMatcher);
    }

    const rippleMode = filter.rippleMode ?? 'all';
    const allowThemeOnlyFallback =
      seedCards.length === 0 && rippleMode === 'all' && !filter.rippleHookKey;

    const excludeSet =
      filter.excludeCardIds && filter.excludeCardIds.length > 0
        ? new Set(filter.excludeCardIds)
        : null;

    const defaultRoleReasons =
      filter.roles.length > 0
        ? filter.roles.map((r) => `Role: ${ROLE_BY_ID[r]?.label ?? r}`)
        : [];
    const useSynergySort =
      filter.sortBy === 'synergy' ||
      ((hasThemeQuery || hasSelectedThemes || rippleMatcher !== null) && filter.sortBy === 'edhrec');

    const matchIndices = this.matchIndices;
    const cardScores = this.cardScores;
    let matchCount = 0;
    const cards = this.cards;
    const colorMasks = this.colorMasks;
    const ciMasks = this.ciMasks;
    const rarityMasks = wantedRarityMask !== 0 ? this.ensureRarityMasks() : null;
    const ptIndex = hasPtFilter ? this.ensurePowerToughnessIndex() : null;
    const producedManaMasks =
      wantedProducedManaMask !== 0 ? this.ensureProducedManaMasks() : null;
    const supertypeLayoutMasks = hasSupertypeLayoutFilter
      ? this.ensureSupertypeLayoutMasks()
      : null;
    const keywordsLowerByIndex =
      wantedKeywords.length > 0 ? this.ensureKeywordsLowerIndex() : null;
    const typeMasks = this.typeMasks;
    const roleMasks = this.roleMasks;
    const themeMaskLos = this.themeMaskLos;
    const themeMaskHis = this.themeMaskHis;
    const extraThemesByIndex = this.extraThemesByIndex;
    const nameLowers = this.nameLowers;
    const typeLineLowers = this.typeLineLowers;
    const subtypesLowers = this.subtypesLowers;
    const oracleLowers = this.oracleLowers;

    const colMode = filter.collectionFilterMode ?? 'off';
    const colIds = filter.collectionIds ?? [];
    const activeColMask =
      colMode !== 'off' && colIds.length > 0 ? this.resolveCombinedCollectionMask(colIds) : null;
    const colFilterExclude = colMode === 'not-in';

    const equalCmcValues = filter.cmcOperator === '=' ? (filter.cmcValues ?? []) : [];
    const hasMultiCmc = equalCmcValues.length > 0;
    let cmcMultiMask = 0;
    let cmcMultiIncludeSixPlus = false;
    let cmcMultiExtraSet: Set<number> | null = null;
    if (hasMultiCmc) {
      for (const v of equalCmcValues) {
        if (v >= 0 && v < CMC_SIX_PLUS_VALUE && Number.isInteger(v)) {
          cmcMultiMask |= 1 << v;
        } else if (v === CMC_SIX_PLUS_VALUE) {
          cmcMultiIncludeSixPlus = true;
        } else {
          if (cmcMultiExtraSet === null) cmcMultiExtraSet = new Set<number>();
          cmcMultiExtraSet.add(v);
        }
      }
    }

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i]!;

      // 1. Fast boolean & bitwise filters
      if (activeColMask !== null) {
        const isIn = activeColMask[i] === 1;
        if (colFilterExclude ? isIn : !isIn) continue;
      }
      if (excludeSet !== null && excludeSet.has(card.id)) continue;
      if (filter.commanderOnly && !card.isCommanderEligible) continue;
      if (filter.partnerType !== null && card.partnerType !== filter.partnerType) continue;

      const ciMask = ciMasks[i]!;
      if (hasCiLock && (ciMask & ~allowedCiMask) !== 0) continue;

      const colorMask = colorMasks[i]!;
      if (filter.colorlessOnly) {
        if (colorMask !== 0) continue;
      } else if (hasColorFilter) {
        switch (filter.colorMatchMode) {
          case 'exact':
            if (colorMask !== targetColorMask) continue;
            break;
          case 'at-most':
            if ((colorMask & ~targetColorMask) !== 0) continue;
            break;
          case 'identity-lock':
            if ((ciMask & ~targetColorMask) !== 0) continue;
            break;
          case 'include':
          default:
            if ((colorMask & targetColorMask) !== targetColorMask) continue;
            break;
        }
      }

      if (hasMultiCmc) {
        const cmc = card.cmc;
        const matchesSixPlus = cmcMultiIncludeSixPlus && cmc >= CMC_SIX_PLUS_VALUE;
        const matchesBucket =
          cmc >= 0 &&
          cmc < CMC_SIX_PLUS_VALUE &&
          (cmc | 0) === cmc &&
          (cmcMultiMask & (1 << cmc)) !== 0;
        const matchesExtra = cmcMultiExtraSet !== null && cmcMultiExtraSet.has(cmc);
        if (!matchesSixPlus && !matchesBucket && !matchesExtra) continue;
      } else if (filter.cmcValue !== null) {
        const cmc = card.cmc;
        const target = filter.cmcValue;
        let cmcPass = true;
        switch (filter.cmcOperator) {
          case '=':
            cmcPass = cmc === target;
            break;
          case '<=':
            cmcPass = cmc <= target;
            break;
          case '>=':
            cmcPass = cmc >= target;
            break;
          case '<':
            cmcPass = cmc < target;
            break;
          case '>':
            cmcPass = cmc > target;
            break;
        }
        if (!cmcPass) continue;
      }

      if (filter.maxPriceUsd !== null) {
        if (card.priceUsd === null || card.priceUsd > filter.maxPriceUsd) continue;
      }

      if (wantedTypeMask !== 0 && (typeMasks[i]! & wantedTypeMask) === 0) continue;
      if (rarityMasks !== null && (rarityMasks[i]! & wantedRarityMask) === 0) continue;
      if (
        producedManaMasks !== null &&
        (producedManaMasks[i]! & wantedProducedManaMask) !== wantedProducedManaMask
      ) {
        continue;
      }
      if (supertypeLayoutMasks !== null) {
        const slMask = supertypeLayoutMasks[i]!;
        if (wantedSupertypeMask !== 0 && (slMask & wantedSupertypeMask) !== wantedSupertypeMask) {
          continue;
        }
        if (wantedLayoutMask !== 0 && (slMask & wantedLayoutMask) === 0) {
          continue;
        }
      }
      if (ptIndex !== null) {
        const f0Match = faceMatchesPowerToughness(
          ptIndex.face0Power[i]!,
          ptIndex.face0Toughness[i]!,
          pMin,
          pMax,
          tMin,
          tMax,
        );
        if (!f0Match) {
          const f1Match = faceMatchesPowerToughness(
            ptIndex.face1Power[i]!,
            ptIndex.face1Toughness[i]!,
            pMin,
            pMax,
            tMin,
            tMax,
          );
          if (!f1Match) continue;
        }
      }

      // 2. Role filter (AND semantics via bitmasks)
      const roleMask = roleMasks[i]!;
      if (wantedRoleMask !== 0 && (roleMask & wantedRoleMask) !== wantedRoleMask) {
        continue;
      }

      const themeMaskLo = themeMaskLos[i]!;
      const themeMaskHi = themeMaskHis[i]!;
      const cardExtraThemes = extraThemesByIndex !== null ? (extraThemesByIndex.get(i) ?? null) : null;

      // 3. Subtype filter (OR or AND semantics across selected subtypes, whole-token boundaries)
      if (wantedSubtypes.length > 0) {
        const subtypesLower = subtypesLowers[i]!;
        if (matchAllSubtypes) {
          let allSubtypesMatch = true;
          for (let s = 0; s < wantedSubtypes.length; s++) {
            if (!matchesSubtypeToken(subtypesLower, wantedSubtypes[s]!)) {
              allSubtypesMatch = false;
              break;
            }
          }
          if (!allSubtypesMatch) continue;
        } else {
          let anySubtypeMatch = false;
          for (let s = 0; s < wantedSubtypes.length; s++) {
            if (matchesSubtypeToken(subtypesLower, wantedSubtypes[s]!)) {
              anySubtypeMatch = true;
              break;
            }
          }
          if (!anySubtypeMatch) continue;
        }
      }

      // 3b. Keyword filter (OR default or AND semantics across selected keywords)
      if (keywordsLowerByIndex !== null) {
        const cardKeywords = keywordsLowerByIndex[i];
        if (!cardKeywords) continue;
        if (matchAllKeywords) {
          let allKeywordsMatch = true;
          for (let k = 0; k < wantedKeywords.length; k++) {
            if (!cardKeywords.includes(wantedKeywords[k]!)) {
              allKeywordsMatch = false;
              break;
            }
          }
          if (!allKeywordsMatch) continue;
        } else {
          let anyKeywordMatch = false;
          for (let k = 0; k < wantedKeywords.length; k++) {
            if (cardKeywords.includes(wantedKeywords[k]!)) {
              anyKeywordMatch = true;
              break;
            }
          }
          if (!anyKeywordMatch) continue;
        }
      }

      // 4. Text query tokens (AND across tokens, OR across name/type/oracle)
      if (queryTokens.length > 0) {
        const nameLower = nameLowers[i]!;
        const typeLineLower = typeLineLowers[i]!;
        const oracleLower = oracleLowers[i]!;
        let allTokensMatch = true;
        for (const tok of queryTokens) {
          if (
            !nameLower.includes(tok) &&
            !typeLineLower.includes(tok) &&
            !oracleLower.includes(tok)
          ) {
            allTokensMatch = false;
            break;
          }
        }
        if (!allTokensMatch) continue;
      }

      // 5. Unified Ripple Chain + Theme Scoring (reasons deferred to visible page)
      let synergyScore = 0;
      let rippleScore = 0;

      if (rippleMatcher !== null && rippleIdx !== null && rippleCtx !== null) {
        rippleScore = scoreRippleCardScore(
          i,
          card,
          typeLineLowers[i]!,
          rippleIdx,
          rippleMatcher,
          rippleCtx,
        );
        if (rippleScore <= 0 && !allowThemeOnlyFallback) continue;
        synergyScore += rippleScore;
      }

      if (themeMatcher !== null) {
        const fastBitHit =
          (themeMaskLo & themeMatcher.anyThemeLo) !== 0 ||
          (themeMaskHi & themeMatcher.anyThemeHi) !== 0 ||
          (roleMask & themeMatcher.anyRoleMask) !== 0;

        let themeScore = 0;
        if (fastBitHit || (themeMatcher.hasAnyExtra && extraThemesByIndex !== null) || themeMatcher.hasFallback) {
          for (let t = 0; t < themeMatcher.themeChecks.length; t++) {
            const check = themeMatcher.themeChecks[t]!;
            if (matchesThemeCheck(themeMaskLo, themeMaskHi, cardExtraThemes, check)) {
              themeScore += check.weight;
            }
          }
          for (let r = 0; r < themeMatcher.roleChecks.length; r++) {
            const check = themeMatcher.roleChecks[r]!;
            if ((roleMask & check.mask) !== 0) {
              themeScore += 15;
            }
          }
          for (let f = 0; f < themeMatcher.fallbackChecks.length; f++) {
            const check = themeMatcher.fallbackChecks[f]!;
            if (
              typeLineLowers[i]!.includes(check.term) ||
              oracleLowers[i]!.includes(check.term) ||
              nameLowers[i]!.includes(check.term)
            ) {
              themeScore += 18;
            }
          }

          if (themeScore > 0) {
            if (themeMatcher.groupChecks.length > 1) {
              let groupsMatched = 0;
              for (let g = 0; g < themeMatcher.groupChecks.length; g++) {
                const group = themeMatcher.groupChecks[g]!;
                let hit =
                  (themeMaskLo & group.loMask) !== 0 ||
                  (themeMaskHi & group.hiMask) !== 0 ||
                  (roleMask & group.roleMask) !== 0;

                if (!hit && group.extraIds !== null && cardExtraThemes !== null) {
                  for (let e = 0; e < group.extraIds.length; e++) {
                    if (cardExtraThemes.includes(group.extraIds[e]!)) {
                      hit = true;
                      break;
                    }
                  }
                }
                if (!hit && group.fallbackTerm) {
                  hit =
                    typeLineLowers[i]!.includes(group.fallbackTerm) ||
                    oracleLowers[i]!.includes(group.fallbackTerm) ||
                    nameLowers[i]!.includes(group.fallbackTerm);
                }
                if (hit) groupsMatched++;
              }
              if (groupsMatched > 1) {
                themeScore += (groupsMatched - 1) * 15;
              }
            }

            if (card.edhrecRank !== null && rippleMatcher === null) {
              const rankBonus = Math.max(0, 5 - Math.log10(card.edhrecRank + 1));
              themeScore = Math.round((themeScore + rankBonus) * 10) / 10;
            }
            synergyScore += themeScore;
          }
        }
      }

      if ((hasThemeQuery || hasSelectedThemes) && synergyScore <= 0) continue;

      const hasSynergyScoring = themeMatcher !== null || rippleMatcher !== null;
      matchIndices[matchCount] = i;
      if (hasSynergyScoring) {
        cardScores[i] = synergyScore;
      }
      matchCount++;
    }

    const hasSynergyScores = themeMatcher !== null || rippleMatcher !== null;
    const effectiveSortBy: SearchFilter['sortBy'] = useSynergySort ? 'synergy' : filter.sortBy;
    const effectiveSortDirection = resolveSortDirection(effectiveSortBy, filter.sortDirection);

    return {
      totalMatches: matchCount,
      hasSynergyScores,
      useSynergySort,
      effectiveSortBy,
      effectiveSortDirection,
      themeMatcher,
      rippleMatcher,
      rippleIdx,
      defaultRoleReasons,
    };
  }

  search(filter: SearchFilter, requestId = 0): SearchResponsePayload {
    const start = performance.now();
    const {
      totalMatches,
      hasSynergyScores,
      useSynergySort,
      effectiveSortBy,
      effectiveSortDirection,
      themeMatcher,
      rippleMatcher,
      rippleIdx,
      defaultRoleReasons,
    } = this.computeFilteredMatches(filter);

    const pageSize = Math.max(1, filter.pageSize);
    const totalPages = Math.max(1, Math.ceil(totalMatches / pageSize));
    const safePage = Math.min(Math.max(1, filter.page), totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const endIdx = Math.min(totalMatches, startIdx + pageSize);

    // 6. Select / Sort matching indices (skip sorting when already pre-sorted by EDHREC rank)
    if (
      totalMatches > 0 &&
      (!this.isPreSortedByEdhrec ||
        filter.sortBy !== 'edhrec' ||
        useSynergySort ||
        effectiveSortDirection !== 'desc')
    ) {
      const sortPtIndex =
        effectiveSortBy === 'power' || effectiveSortBy === 'toughness'
          ? this.ensurePowerToughnessIndex()
          : null;
      const cmp = (idxA: number, idxB: number): number =>
        compareCardIndices(
          idxA,
          idxB,
          this.cards,
          this.cardScores,
          hasSynergyScores,
          effectiveSortBy,
          effectiveSortDirection,
          sortPtIndex,
        );

      if (endIdx <= TOP_K_HEAP_LIMIT && totalMatches > endIdx * 4) {
        selectTopCardIndicesInPlace(this.matchIndices, totalMatches, endIdx, cmp);
      } else {
        this.matchIndices.subarray(0, totalMatches).sort(cmp);
      }
    }

    const pagedMatches = this.buildScoredMatchesFromIndices(
      this.matchIndices,
      startIdx,
      endIdx,
      hasSynergyScores ? this.cardScores : null,
      hasSynergyScores,
      themeMatcher,
      rippleMatcher,
      rippleIdx,
      defaultRoleReasons,
    );

    const executionTimeMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      requestId,
      matches: pagedMatches,
      totalMatches,
      page: safePage,
      pageSize,
      totalPages,
      executionTimeMs,
    };
  }
}
