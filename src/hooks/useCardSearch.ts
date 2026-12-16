import { useCallback, useEffect, useRef, useState } from 'react';
import type { CompactCard } from '../types/card.js';
import {
  CATALOG_MAX_CARDS_PER_PAGE,
  DEFAULT_SEARCH_FILTER,
  getDefaultSortDirection,
  type AnalyzeBuildCommandersRequest,
  type AnalyzeBuildCommandersResponse,
  type BudgetSwapScanRequest,
  type BudgetSwapScanResponse,
  type SearchFilter,
  type SearchResponsePayload,
  type SyncStatusPayload,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from '../types/search.js';

export interface ResolvedCardsMap {
  byId: Record<string, CompactCard>;
  byName: Record<string, CompactCard>;
}

export interface UseCardSearchReturn {
  syncStatus: SyncStatusPayload;
  availableSubtypes: readonly string[];
  availableKeywords: readonly string[];
  filter: SearchFilter;
  searchResult: SearchResponsePayload | null;
  isSearching: boolean;
  isLoadingMore: boolean;
  updateFilter: (patch: Partial<SearchFilter>, options?: { immediate?: boolean }) => void;
  loadMore: () => void;
  resetFilters: () => void;
  forceResync: () => void;
  resolveCards: (req: { ids?: string[]; names?: string[] }) => Promise<ResolvedCardsMap>;
  runOneOffSearch: (filter: SearchFilter) => Promise<SearchResponsePayload>;
  findBudgetSwaps: (request: BudgetSwapScanRequest) => Promise<BudgetSwapScanResponse>;
  setCollectionIndex: (
    oracleIdsByCollection: Record<string, string[]>,
    allOwnedOracleIds: string[],
  ) => void;
  analyzeBuildCommanders: (
    request: AnalyzeBuildCommandersRequest,
  ) => Promise<AnalyzeBuildCommandersResponse>;
}

/**
 * Builds an empty SearchResponsePayload fallback when the search worker errors or unmounts.
 */
export function buildEmptySearchResponse(
  requestId: number,
  filter: SearchFilter,
): SearchResponsePayload {
  return {
    requestId,
    matches: [],
    totalMatches: 0,
    page: Math.max(1, filter.page),
    pageSize: Math.max(1, filter.pageSize),
    totalPages: 1,
    executionTimeMs: 0,
  };
}

export function buildEmptyBudgetSwapResponse(requestId: number): BudgetSwapScanResponse {
  return {
    requestId,
    results: [],
    executionTimeMs: 0,
  };
}

export function buildEmptyBuildCommandersResponse(
  requestId: number,
): AnalyzeBuildCommandersResponse {
  return {
    requestId,
    candidates: [],
    ownedPoolSize: 0,
    executionTimeMs: 0,
  };
}

const INITIAL_SYNC_STATUS: SyncStatusPayload = {
  stage: 'idle',
  progressPercent: 0,
  message: 'Initializing card engine...',
};

export function useCardSearch(): UseCardSearchReturn {
  const [syncStatus, setSyncStatus] = useState<SyncStatusPayload>(INITIAL_SYNC_STATUS);
  const [availableSubtypes, setAvailableSubtypes] = useState<readonly string[]>([]);
  const [availableKeywords, setAvailableKeywords] = useState<readonly string[]>([]);
  const [filter, setFilter] = useState<SearchFilter>(DEFAULT_SEARCH_FILTER);
  const [searchResult, setSearchResult] = useState<SearchResponsePayload | null>(null);
  const [isSearching, setIsSearching] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);

  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef<number>(0);
  const latestAppliedIdRef = useRef<number>(-1);
  const searchEpochRef = useRef<number>(0);
  const pendingLoadMoreEpochRef = useRef<number>(-1);
  const isLoadingMoreRef = useRef<boolean>(false);
  const searchResultRef = useRef<SearchResponsePayload | null>(null);
  searchResultRef.current = searchResult;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingResolvesRef = useRef<Map<number, (res: ResolvedCardsMap) => void>>(new Map());
  const pendingOneOffResolvesRef = useRef<
    Map<number, { filter: SearchFilter; resolve: (res: SearchResponsePayload) => void }>
  >(new Map());
  const pendingBudgetSwapResolvesRef = useRef<
    Map<number, (res: BudgetSwapScanResponse) => void>
  >(new Map());
  const pendingBuildCommandersResolvesRef = useRef<
    Map<number, (res: AnalyzeBuildCommandersResponse) => void>
  >(new Map());
  const filterRef = useRef<SearchFilter>(DEFAULT_SEARCH_FILTER);
  filterRef.current = filter;

  const dispatchSearch = useCallback((nextFilter: SearchFilter) => {
    const worker = workerRef.current;
    if (!worker) return;

    searchEpochRef.current += 1;
    isLoadingMoreRef.current = false;
    setIsLoadingMore(false);

    const reqId = ++requestIdRef.current;
    setIsSearching(true);
    const message: WorkerRequestMessage = {
      type: 'SEARCH',
      requestId: reqId,
      filter: nextFilter,
      pageCapacity: CATALOG_MAX_CARDS_PER_PAGE,
    };
    worker.postMessage(message);
  }, []);

  useEffect(() => {
    const worker = new Worker(new URL('../workers/searchWorker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    const flushPendingWithEmpty = () => {
      for (const resolver of pendingResolvesRef.current.values()) {
        resolver({ byId: {}, byName: {} });
      }
      pendingResolvesRef.current.clear();

      for (const [reqId, pending] of pendingOneOffResolvesRef.current.entries()) {
        pending.resolve(buildEmptySearchResponse(reqId, pending.filter));
      }
      pendingOneOffResolvesRef.current.clear();

      for (const [reqId, resolver] of pendingBudgetSwapResolvesRef.current.entries()) {
        resolver(buildEmptyBudgetSwapResponse(reqId));
      }
      pendingBudgetSwapResolvesRef.current.clear();

      for (const [reqId, resolver] of pendingBuildCommandersResolvesRef.current.entries()) {
        resolver(buildEmptyBuildCommandersResponse(reqId));
      }
      pendingBuildCommandersResolvesRef.current.clear();
    };

    worker.onmessage = (event: MessageEvent<WorkerResponseMessage>) => {
      const msg = event.data;
      if (msg.type === 'SYNC_STATUS') {
        setSyncStatus(msg.payload);
      } else if (msg.type === 'CATALOG_SUBTYPES') {
        setAvailableSubtypes(msg.subtypes);
      } else if (msg.type === 'CATALOG_KEYWORDS') {
        setAvailableKeywords(msg.keywords);
      } else if (msg.type === 'SEARCH_RESULT') {
        if (msg.payload.requestId >= latestAppliedIdRef.current) {
          latestAppliedIdRef.current = msg.payload.requestId;
          searchResultRef.current = msg.payload;
          setSearchResult(msg.payload);
          setIsSearching(false);
          isLoadingMoreRef.current = false;
          setIsLoadingMore(false);
        }
      } else if (msg.type === 'SEARCH_CHUNK_RESULT') {
        const chunk = msg.payload;
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);
        if (
          pendingLoadMoreEpochRef.current === searchEpochRef.current &&
          chunk.requestId >= latestAppliedIdRef.current
        ) {
          latestAppliedIdRef.current = chunk.requestId;
          setSearchResult((prev) => {
            if (!prev) return prev;
            const prevStart = prev.rangeStart ?? 0;
            const expectedOffset = prevStart + prev.matches.length;
            if (prev.page !== chunk.page || expectedOffset !== chunk.offset) {
              return prev;
            }
            const nextResult: SearchResponsePayload = {
              ...prev,
              requestId: chunk.requestId,
              matches:
                chunk.matches.length > 0
                  ? [...prev.matches, ...chunk.matches]
                  : prev.matches,
              totalMatches: chunk.totalMatches,
              totalPages: chunk.totalPages,
              pageCapacity: chunk.pageCapacity,
              hasMoreInPage: chunk.hasMoreInPage,
              executionTimeMs: chunk.executionTimeMs,
            };
            searchResultRef.current = nextResult;
            return nextResult;
          });
        }
      } else if (msg.type === 'ONEOFF_SEARCH_RESULT') {
        const pending = pendingOneOffResolvesRef.current.get(msg.payload.requestId);
        if (pending) {
          pendingOneOffResolvesRef.current.delete(msg.payload.requestId);
          pending.resolve(msg.payload);
        }
      } else if (msg.type === 'BUDGET_SWAPS_RESULT') {
        const resolver = pendingBudgetSwapResolvesRef.current.get(msg.payload.requestId);
        if (resolver) {
          pendingBudgetSwapResolvesRef.current.delete(msg.payload.requestId);
          resolver(msg.payload);
        }
      } else if (msg.type === 'BUILD_COMMANDERS_RESULT') {
        const resolver = pendingBuildCommandersResolvesRef.current.get(msg.payload.requestId);
        if (resolver) {
          pendingBuildCommandersResolvesRef.current.delete(msg.payload.requestId);
          resolver(msg.payload);
        }
      } else if (msg.type === 'RESOLVE_CARDS_RESULT') {
        const resolver = pendingResolvesRef.current.get(msg.requestId);
        if (resolver) {
          pendingResolvesRef.current.delete(msg.requestId);
          resolver({ byId: msg.byId, byName: msg.byName });
        }
      }
    };

    worker.onerror = (err) => {
      setSyncStatus({
        stage: 'error',
        progressPercent: 0,
        message: err.message || 'Search worker crashed unexpectedly.',
        error: err.message,
      });
      setIsSearching(false);
      isLoadingMoreRef.current = false;
      setIsLoadingMore(false);
      flushPendingWithEmpty();
    };

    const initMsg: WorkerRequestMessage = { type: 'INIT' };
    worker.postMessage(initMsg);

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      flushPendingWithEmpty();
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  const updateFilter = useCallback(
    (patch: Partial<SearchFilter>, options?: { immediate?: boolean }) => {
      setFilter((prev) => {
        const nextSortBy = patch.sortBy ?? prev.sortBy;
        const nextSortDirection =
          patch.sortDirection !== undefined
            ? patch.sortDirection
            : patch.sortBy !== undefined && patch.sortBy !== prev.sortBy
              ? getDefaultSortDirection(patch.sortBy)
              : prev.sortDirection;
        const next: SearchFilter = {
          ...prev,
          ...patch,
          sortBy: nextSortBy,
          ...(nextSortDirection !== undefined ? { sortDirection: nextSortDirection } : {}),
          page: patch.page !== undefined ? patch.page : 1,
        };

        if (debounceTimerRef.current) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }

        // Invalidate any in-flight LOAD_MORE from the previous query immediately
        searchEpochRef.current += 1;
        isLoadingMoreRef.current = false;
        setIsLoadingMore(false);

        const isTextEdit =
          !options?.immediate &&
          (patch.query !== undefined ||
            patch.themeQuery !== undefined ||
            patch.maxPriceUsd !== undefined ||
            patch.powerMin !== undefined ||
            patch.powerMax !== undefined ||
            patch.toughnessMin !== undefined ||
            patch.toughnessMax !== undefined);

        if (isTextEdit) {
          debounceTimerRef.current = setTimeout(() => {
            dispatchSearch(next);
          }, 45);
        } else {
          dispatchSearch(next);
        }

        return next;
      });
    },
    [dispatchSearch],
  );

  const loadMore = useCallback(() => {
    const worker = workerRef.current;
    const current = searchResultRef.current;
    if (!worker || !current || !current.hasMoreInPage || isLoadingMoreRef.current) {
      return;
    }

    const pageCapacity = current.pageCapacity ?? CATALOG_MAX_CARDS_PER_PAGE;
    const rangeStart = current.rangeStart ?? (current.page - 1) * pageCapacity;
    const nextOffset = rangeStart + current.matches.length;
    const pageEndLimit = Math.min(current.totalMatches, rangeStart + pageCapacity);
    const remaining = pageEndLimit - nextOffset;
    if (remaining <= 0) return;

    const batchLimit = Math.min(Math.max(1, filterRef.current.pageSize), remaining);
    const reqId = ++requestIdRef.current;
    isLoadingMoreRef.current = true;
    pendingLoadMoreEpochRef.current = searchEpochRef.current;
    setIsLoadingMore(true);

    worker.postMessage({
      type: 'LOAD_MORE',
      requestId: reqId,
      filter: filterRef.current,
      offset: nextOffset,
      limit: batchLimit,
      pageCapacity,
    } satisfies WorkerRequestMessage);
  }, []);

  const resetFilters = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setFilter(DEFAULT_SEARCH_FILTER);
    dispatchSearch(DEFAULT_SEARCH_FILTER);
  }, [dispatchSearch]);

  const forceResync = useCallback(() => {
    const worker = workerRef.current;
    if (!worker) return;
    setSyncStatus({
      stage: 'checking-manifest',
      progressPercent: 5,
      message: 'Clearing IndexedDB cache & re-downloading catalog...',
    });
    worker.postMessage({ type: 'FORCE_RESYNC' } satisfies WorkerRequestMessage);
  }, []);

  const resolveCards = useCallback(
    (req: { ids?: string[]; names?: string[] }): Promise<ResolvedCardsMap> => {
      const worker = workerRef.current;
      if (!worker) {
        return Promise.resolve({ byId: {}, byName: {} });
      }
      const reqId = ++requestIdRef.current;
      return new Promise<ResolvedCardsMap>((resolve) => {
        pendingResolvesRef.current.set(reqId, resolve);
        worker.postMessage({
          type: 'RESOLVE_CARDS',
          requestId: reqId,
          ids: req.ids,
          names: req.names,
        } satisfies WorkerRequestMessage);
      });
    },
    [],
  );

  const runOneOffSearch = useCallback(
    (oneOffFilter: SearchFilter): Promise<SearchResponsePayload> => {
      const worker = workerRef.current;
      const reqId = ++requestIdRef.current;
      if (!worker) {
        return Promise.resolve(buildEmptySearchResponse(reqId, oneOffFilter));
      }
      return new Promise<SearchResponsePayload>((resolve) => {
        pendingOneOffResolvesRef.current.set(reqId, {
          filter: oneOffFilter,
          resolve,
        });
        worker.postMessage({
          type: 'ONEOFF_SEARCH',
          requestId: reqId,
          filter: oneOffFilter,
        } satisfies WorkerRequestMessage);
      });
    },
    [],
  );

  const findBudgetSwaps = useCallback(
    (swapRequest: BudgetSwapScanRequest): Promise<BudgetSwapScanResponse> => {
      const worker = workerRef.current;
      const reqId = ++requestIdRef.current;
      if (!worker || swapRequest.targetCardIds.length === 0) {
        return Promise.resolve(buildEmptyBudgetSwapResponse(reqId));
      }
      return new Promise<BudgetSwapScanResponse>((resolve) => {
        pendingBudgetSwapResolvesRef.current.set(reqId, resolve);
        worker.postMessage({
          type: 'FIND_BUDGET_SWAPS',
          requestId: reqId,
          request: swapRequest,
        } satisfies WorkerRequestMessage);
      });
    },
    [],
  );

  const setCollectionIndex = useCallback(
    (oracleIdsByCollection: Record<string, string[]>, allOwnedOracleIds: string[]) => {
      const worker = workerRef.current;
      if (!worker) return;
      worker.postMessage({
        type: 'SET_COLLECTION_INDEX',
        oracleIdsByCollection,
        allOwnedOracleIds,
      } satisfies WorkerRequestMessage);
      // If a collection filter is currently active, refresh search results immediately
      if ((filterRef.current.collectionFilterMode ?? 'off') !== 'off') {
        dispatchSearch(filterRef.current);
      }
    },
    [dispatchSearch],
  );

  const analyzeBuildCommanders = useCallback(
    (request: AnalyzeBuildCommandersRequest): Promise<AnalyzeBuildCommandersResponse> => {
      const worker = workerRef.current;
      const reqId = ++requestIdRef.current;
      if (!worker) {
        return Promise.resolve(buildEmptyBuildCommandersResponse(reqId));
      }
      return new Promise<AnalyzeBuildCommandersResponse>((resolve) => {
        pendingBuildCommandersResolvesRef.current.set(reqId, resolve);
        worker.postMessage({
          type: 'ANALYZE_BUILD_COMMANDERS',
          requestId: reqId,
          request,
        } satisfies WorkerRequestMessage);
      });
    },
    [],
  );

  return {
    syncStatus,
    availableSubtypes,
    availableKeywords,
    filter,
    searchResult,
    isSearching,
    isLoadingMore,
    updateFilter,
    loadMore,
    resetFilters,
    forceResync,
    resolveCards,
    runOneOffSearch,
    findBudgetSwaps,
    setCollectionIndex,
    analyzeBuildCommanders,
  };
}
