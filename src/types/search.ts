import type {
  CardRarity,
  CompactCard,
  DataManifest,
  FunctionalRole,
  ManaColor,
  ManaProducedSymbol,
  PartnerCategory,
} from './card.js';

export type ColorMatchMode = 'identity-lock' | 'exact' | 'include' | 'at-most';
export type SubtypeMatchMode = 'or' | 'and';
export type KeywordMatchMode = 'or' | 'and';
export type SupertypeLayoutFilter =
  | 'legendary'
  | 'snow'
  | 'double-faced'
  | 'split-adventure'
  | 'saga';
export type CmcOperator = '=' | '<=' | '>=' | '<' | '>';
export type RippleMode = 'all' | 'enablers' | 'payoffs' | 'hidden-gems';
export type CollectionFilterMode = 'off' | 'in' | 'not-in';
export type CommanderAnalyzerMode = 'owned-commanders' | 'discover-unowned';
export type SortOption =
  | 'edhrec'
  | 'synergy'
  | 'cmc'
  | 'price'
  | 'name'
  | 'power'
  | 'toughness';
export type SortDirection = 'asc' | 'desc';

export function getDefaultSortDirection(sortBy: SortOption): SortDirection {
  switch (sortBy) {
    case 'edhrec':
    case 'synergy':
    case 'power':
    case 'toughness':
      return 'desc';
    case 'cmc':
    case 'price':
    case 'name':
      return 'asc';
  }
}

export function resolveSortDirection(
  sortBy: SortOption,
  sortDirection?: SortDirection,
): SortDirection {
  return sortDirection ?? getDefaultSortDirection(sortBy);
}

export interface SearchFilter {
  query: string;
  colorIdentity: ManaColor[] | null;
  colors: ManaColor[];
  colorlessOnly: boolean;
  colorMatchMode: ColorMatchMode;
  cmcValue: number | null;
  cmcValues: number[];
  cmcOperator: CmcOperator;
  cardTypes: string[];
  subtypes: string[];
  subtypeMatchMode?: SubtypeMatchMode;
  rarities: CardRarity[];
  roles: FunctionalRole[];
  themes: string[];
  themeQuery: string;
  rippleSeedIds: string[];
  rippleMode: RippleMode;
  rippleHookKey: string | null;
  excludeCardIds: string[];
  commanderOnly: boolean;
  partnerType: PartnerCategory | null;
  maxPriceUsd: number | null;
  collectionFilterMode?: CollectionFilterMode;
  collectionIds?: string[];
  powerMin?: number | null;
  powerMax?: number | null;
  toughnessMin?: number | null;
  toughnessMax?: number | null;
  keywords?: string[];
  keywordMatchMode?: KeywordMatchMode;
  producedMana?: ManaProducedSymbol[];
  supertypeLayouts?: SupertypeLayoutFilter[];
  sortBy: SortOption;
  sortDirection?: SortDirection;
  page: number;
  pageSize: number;
}

export const CATALOG_BATCH_SIZE = 96;
export const CATALOG_MAX_CARDS_PER_PAGE = 480;

export const DEFAULT_SEARCH_FILTER: SearchFilter = {
  query: '',
  colorIdentity: null,
  colors: [],
  colorlessOnly: false,
  colorMatchMode: 'include',
  cmcValue: null,
  cmcValues: [],
  cmcOperator: '<=',
  cardTypes: [],
  subtypes: [],
  subtypeMatchMode: 'or',
  rarities: [],
  roles: [],
  themes: [],
  themeQuery: '',
  rippleSeedIds: [],
  rippleMode: 'all',
  rippleHookKey: null,
  excludeCardIds: [],
  commanderOnly: false,
  partnerType: null,
  maxPriceUsd: null,
  collectionFilterMode: 'off',
  collectionIds: [],
  powerMin: null,
  powerMax: null,
  toughnessMin: null,
  toughnessMax: null,
  keywords: [],
  keywordMatchMode: 'or',
  producedMana: [],
  supertypeLayouts: [],
  sortBy: 'edhrec',
  page: 1,
  pageSize: CATALOG_BATCH_SIZE,
};

export interface ScoredCardMatch {
  card: CompactCard;
  synergyScore: number;
  matchedReasons: string[];
}

export type BudgetSwapConfidence = 'direct' | 'similar' | 'loose';

export interface BudgetSwapCandidate {
  card: CompactCard;
  score: number;
  savingsUsd: number;
  confidence: BudgetSwapConfidence;
  reasons: string[];
  fitsCommanderRipple: boolean;
}

export interface BudgetSwapTargetResult {
  targetCard: CompactCard;
  suggestions: BudgetSwapCandidate[];
}

export interface BudgetSwapScanRequest {
  targetCardIds: string[];
  commanderIds: string[];
  excludeCardIds: string[];
  colorIdentity: ManaColor[] | null;
  maxSwapPriceUsd: number;
  perTargetLimit?: number;
}

export interface BudgetSwapScanResponse {
  requestId: number;
  results: BudgetSwapTargetResult[];
  executionTimeMs: number;
}

export interface CommanderBuildCandidate {
  commander: CompactCard;
  isOwnedCommander: boolean;
  readinessScore: number;
  ownedLegalPoolCount: number;
  ownedSynergyCount: number;
  ownedRoleCounts: {
    ramp: number;
    draw: number;
    removal: number;
    wipe: number;
    protection: number;
    lands: number;
  };
  topOwnedSynergyCards: CompactCard[];
  matchedThemes: string[];
}

export interface AnalyzeBuildCommandersRequest {
  collectionIds: string[];
  mode: CommanderAnalyzerMode;
  colorIdentity?: ManaColor[] | null;
  maxCommanderPriceUsd?: number | null;
  limit?: number;
}

export interface AnalyzeBuildCommandersResponse {
  requestId: number;
  candidates: CommanderBuildCandidate[];
  ownedPoolSize: number;
  executionTimeMs: number;
}

export interface SearchResponsePayload {
  requestId: number;
  matches: ScoredCardMatch[];
  totalMatches: number;
  page: number;
  pageSize: number;
  totalPages: number;
  executionTimeMs: number;
  /** 0-based start index of `matches[0]` within the full matched result set (progressive page mode). */
  rangeStart?: number;
  /** Maximum cards allowed on this page before advancing to the next page (e.g. 480). */
  pageCapacity?: number;
  /** Whether additional cards can be appended to the current page before hitting `pageCapacity` or `totalMatches`. */
  hasMoreInPage?: boolean;
}

export interface SearchChunkResponsePayload {
  requestId: number;
  matches: ScoredCardMatch[];
  offset: number;
  totalMatches: number;
  page: number;
  totalPages: number;
  pageCapacity: number;
  hasMoreInPage: boolean;
  executionTimeMs: number;
}

export type SyncStage =
  | 'idle'
  | 'checking-manifest'
  | 'loading-cache'
  | 'downloading-catalog'
  | 'saving-cache'
  | 'indexing'
  | 'ready'
  | 'error';

export interface SyncStatusPayload {
  stage: SyncStage;
  progressPercent: number;
  message: string;
  fromCache?: boolean;
  loadTimeMs?: number;
  manifest?: DataManifest;
  error?: string;
}

export type WorkerRequestMessage =
  | { type: 'INIT'; baseUrl?: string }
  | { type: 'SEARCH'; requestId: number; filter: SearchFilter; pageCapacity?: number }
  | {
      type: 'LOAD_MORE';
      requestId: number;
      filter: SearchFilter;
      offset: number;
      limit: number;
      pageCapacity: number;
    }
  | { type: 'ONEOFF_SEARCH'; requestId: number; filter: SearchFilter }
  | { type: 'FIND_BUDGET_SWAPS'; requestId: number; request: BudgetSwapScanRequest }
  | {
      type: 'SET_COLLECTION_INDEX';
      oracleIdsByCollection: Record<string, string[]>;
      allOwnedOracleIds: string[];
    }
  | {
      type: 'ANALYZE_BUILD_COMMANDERS';
      requestId: number;
      request: AnalyzeBuildCommandersRequest;
    }
  | { type: 'GET_BY_IDS'; requestId: number; ids: string[] }
  | { type: 'RESOLVE_CARDS'; requestId: number; ids?: string[]; names?: string[] }
  | { type: 'FORCE_RESYNC'; baseUrl?: string };

export type WorkerResponseMessage =
  | { type: 'SYNC_STATUS'; payload: SyncStatusPayload }
  | { type: 'CATALOG_SUBTYPES'; subtypes: string[] }
  | { type: 'CATALOG_KEYWORDS'; keywords: string[] }
  | { type: 'SEARCH_RESULT'; payload: SearchResponsePayload }
  | { type: 'SEARCH_CHUNK_RESULT'; payload: SearchChunkResponsePayload }
  | { type: 'ONEOFF_SEARCH_RESULT'; payload: SearchResponsePayload }
  | { type: 'BUDGET_SWAPS_RESULT'; payload: BudgetSwapScanResponse }
  | { type: 'BUILD_COMMANDERS_RESULT'; payload: AnalyzeBuildCommandersResponse }
  | { type: 'CARDS_BY_IDS_RESULT'; requestId: number; cards: CompactCard[] }
  | {
      type: 'RESOLVE_CARDS_RESULT';
      requestId: number;
      byId: Record<string, CompactCard>;
      byName: Record<string, CompactCard>;
    };
