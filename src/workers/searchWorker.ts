import { clearCardCatalogCache, syncCardCatalog } from '../db/cardDb.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import {
  CATALOG_MAX_CARDS_PER_PAGE,
  DEFAULT_SEARCH_FILTER,
  type AnalyzeBuildCommandersRequest,
  type AnalyzeBuildCommandersResponse,
  type BudgetSwapScanRequest,
  type BudgetSwapScanResponse,
  type SearchChunkResponsePayload,
  type SearchFilter,
  type SearchResponsePayload,
  type WorkerRequestMessage,
  type WorkerResponseMessage,
} from '../types/search.js';

export interface WorkerCatalogOps {
  clearCache: () => Promise<void>;
  syncCatalog: typeof syncCardCatalog;
}

const DEFAULT_CATALOG_OPS: WorkerCatalogOps = {
  clearCache: clearCardCatalogCache,
  syncCatalog: syncCardCatalog,
};

function createEmptySearchResult(requestId: number, filter: SearchFilter): SearchResponsePayload {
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

function createEmptySearchChunkResult(
  requestId: number,
  filter: SearchFilter,
  offset: number,
  pageCapacity: number,
): SearchChunkResponsePayload {
  return {
    requestId,
    matches: [],
    offset,
    totalMatches: 0,
    page: Math.max(1, filter.page),
    totalPages: 1,
    pageCapacity,
    hasMoreInPage: false,
    executionTimeMs: 0,
  };
}

function createEmptyBudgetSwapsResult(requestId: number): BudgetSwapScanResponse {
  return {
    requestId,
    results: [],
    executionTimeMs: 0,
  };
}

function createEmptyBuildCommandersResult(requestId: number): AnalyzeBuildCommandersResponse {
  return {
    requestId,
    candidates: [],
    ownedPoolSize: 0,
    executionTimeMs: 0,
  };
}

/**
 * Stateful request router for the catalog Web Worker.
 * Queues searches and one-off synergy queries independently until indexing completes.
 */
export class SearchWorkerController {
  private engine: CardSearchEngine | null = null;
  private isInitializing = false;
  private hasInitError = false;
  private pendingSearch: {
    requestId: number;
    filter: SearchFilter;
    pageCapacity?: number;
  } | null = null;
  private pendingOneOffSearches: Array<{ requestId: number; filter: SearchFilter }> = [];
  private pendingBudgetSwaps: Array<{ requestId: number; request: BudgetSwapScanRequest }> = [];
  private pendingBuildCommanders: Array<{
    requestId: number;
    request: AnalyzeBuildCommandersRequest;
  }> = [];
  private pendingCollectionIndex: {
    oracleIdsByCollection: Record<string, string[]>;
    allOwnedOracleIds: string[];
  } | null = null;
  private pendingResolves: Array<{ requestId: number; ids?: string[]; names?: string[] }> = [];

  constructor(
    private readonly post: (message: WorkerResponseMessage) => void,
    private readonly catalogOps: WorkerCatalogOps = DEFAULT_CATALOG_OPS,
    private readonly onReadyWarmup?: (engine: CardSearchEngine) => void,
  ) {}

  private respondToResolve(
    activeEngine: CardSearchEngine,
    requestId: number,
    ids?: string[],
    names?: string[],
  ): void {
    this.post({
      type: 'RESOLVE_CARDS_RESULT',
      requestId,
      byId: ids && ids.length > 0 ? activeEngine.getCardsByIdMap(ids) : {},
      byName: names && names.length > 0 ? activeEngine.getCardsByNames(names) : {},
    });
  }

  async initializeCatalog(baseUrl?: string, forceRefresh = false): Promise<void> {
    if (this.isInitializing) return;
    this.isInitializing = true;
    this.hasInitError = false;
    const initStart = performance.now();

    try {
      if (forceRefresh) {
        await this.catalogOps.clearCache();
      }

      const syncResult = await this.catalogOps.syncCatalog({
        baseUrl,
        forceRefresh,
        onProgress: (status) => {
          this.post({ type: 'SYNC_STATUS', payload: status });
        },
      });

      this.post({
        type: 'SYNC_STATUS',
        payload: {
          stage: 'indexing',
          progressPercent: 94,
          message: 'Building bitmask search index...',
          fromCache: syncResult.fromCache,
          manifest: syncResult.manifest,
        },
      });

      const nextEngine = new CardSearchEngine(syncResult.cards);
      if (this.pendingCollectionIndex) {
        nextEngine.setCollectionIndex(
          this.pendingCollectionIndex.oracleIdsByCollection,
          this.pendingCollectionIndex.allOwnedOracleIds,
        );
      }
      this.engine = nextEngine;
      this.hasInitError = false;
      this.isInitializing = false;
      const totalLoadMs = Math.max(1, Math.round(performance.now() - initStart));

      this.post({
        type: 'SYNC_STATUS',
        payload: {
          stage: 'ready',
          progressPercent: 100,
          message: syncResult.fromCache
            ? `Loaded ${nextEngine.totalCount.toLocaleString()} cards from IndexedDB in ${totalLoadMs} ms`
            : `Downloaded & indexed ${nextEngine.totalCount.toLocaleString()} cards in ${totalLoadMs} ms`,
          fromCache: syncResult.fromCache,
          loadTimeMs: totalLoadMs,
          manifest: syncResult.manifest,
        },
      });

      // Flush any queued RESOLVE_CARDS requests sent before catalog finished loading
      const resolvesToRun = this.pendingResolves;
      this.pendingResolves = [];
      for (const req of resolvesToRun) {
        this.respondToResolve(nextEngine, req.requestId, req.ids, req.names);
      }

      const initialSearch = this.pendingSearch ?? {
        requestId: 0,
        filter: DEFAULT_SEARCH_FILTER,
        pageCapacity: CATALOG_MAX_CARDS_PER_PAGE,
      };
      this.pendingSearch = null;
      this.post({
        type: 'SEARCH_RESULT',
        payload:
          initialSearch.pageCapacity !== undefined
            ? nextEngine.searchCatalogPage(
                initialSearch.filter,
                initialSearch.requestId,
                initialSearch.pageCapacity,
              )
            : nextEngine.search(initialSearch.filter, initialSearch.requestId),
      });

      this.post({
        type: 'CATALOG_SUBTYPES',
        subtypes: [...nextEngine.getAvailableSubtypes()],
      });

      this.post({
        type: 'CATALOG_KEYWORDS',
        keywords: [...nextEngine.getAvailableKeywords()],
      });

      const oneOffsToRun = this.pendingOneOffSearches;
      this.pendingOneOffSearches = [];
      for (const req of oneOffsToRun) {
        this.post({
          type: 'ONEOFF_SEARCH_RESULT',
          payload: nextEngine.search(req.filter, req.requestId),
        });
      }

      const budgetSwapsToRun = this.pendingBudgetSwaps;
      this.pendingBudgetSwaps = [];
      for (const req of budgetSwapsToRun) {
        this.post({
          type: 'BUDGET_SWAPS_RESULT',
          payload: nextEngine.findBudgetSwaps(req.request, req.requestId),
        });
      }

      const buildCommandersToRun = this.pendingBuildCommanders;
      this.pendingBuildCommanders = [];
      for (const req of buildCommandersToRun) {
        this.post({
          type: 'BUILD_COMMANDERS_RESULT',
          payload: nextEngine.analyzeBuildCommanders(req.request, req.requestId),
        });
      }

      if (this.onReadyWarmup) {
        this.onReadyWarmup(nextEngine);
      }
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.isInitializing = false;
      this.hasInitError = true;
      this.pendingSearch = null;
      this.pendingResolves = [];
      const failedOneOffs = this.pendingOneOffSearches;
      this.pendingOneOffSearches = [];
      for (const req of failedOneOffs) {
        this.post({
          type: 'ONEOFF_SEARCH_RESULT',
          payload: createEmptySearchResult(req.requestId, req.filter),
        });
      }
      const failedBudgetSwaps = this.pendingBudgetSwaps;
      this.pendingBudgetSwaps = [];
      for (const req of failedBudgetSwaps) {
        this.post({
          type: 'BUDGET_SWAPS_RESULT',
          payload: createEmptyBudgetSwapsResult(req.requestId),
        });
      }
      const failedBuildCommanders = this.pendingBuildCommanders;
      this.pendingBuildCommanders = [];
      for (const req of failedBuildCommanders) {
        this.post({
          type: 'BUILD_COMMANDERS_RESULT',
          payload: createEmptyBuildCommandersResult(req.requestId),
        });
      }
      this.post({
        type: 'SYNC_STATUS',
        payload: {
          stage: 'error',
          progressPercent: 0,
          message: errorMsg,
          error: errorMsg,
        },
      });
    } finally {
      this.isInitializing = false;
    }
  }

  handleMessage(msg: WorkerRequestMessage): void {
    switch (msg.type) {
      case 'INIT':
        this.hasInitError = false;
        void this.initializeCatalog(msg.baseUrl, false);
        break;
      case 'FORCE_RESYNC':
        this.engine = null;
        this.hasInitError = false;
        void this.initializeCatalog(msg.baseUrl, true);
        break;
      case 'SEARCH':
        if (!this.engine) {
          if (!this.isInitializing && this.hasInitError) {
            this.post({
              type: 'SEARCH_RESULT',
              payload: createEmptySearchResult(msg.requestId, msg.filter),
            });
            return;
          }
          this.pendingSearch = {
            requestId: msg.requestId,
            filter: msg.filter,
            pageCapacity: msg.pageCapacity,
          };
          return;
        }
        this.post({
          type: 'SEARCH_RESULT',
          payload:
            msg.pageCapacity !== undefined
              ? this.engine.searchCatalogPage(msg.filter, msg.requestId, msg.pageCapacity)
              : this.engine.search(msg.filter, msg.requestId),
        });
        break;
      case 'LOAD_MORE':
        if (!this.engine) {
          this.post({
            type: 'SEARCH_CHUNK_RESULT',
            payload: createEmptySearchChunkResult(
              msg.requestId,
              msg.filter,
              msg.offset,
              msg.pageCapacity,
            ),
          });
          return;
        }
        this.post({
          type: 'SEARCH_CHUNK_RESULT',
          payload: this.engine.searchCatalogSlice(
            msg.filter,
            msg.requestId,
            msg.offset,
            msg.limit,
            msg.pageCapacity,
          ),
        });
        break;
      case 'ONEOFF_SEARCH':
        if (!this.engine) {
          if (!this.isInitializing && this.hasInitError) {
            this.post({
              type: 'ONEOFF_SEARCH_RESULT',
              payload: createEmptySearchResult(msg.requestId, msg.filter),
            });
            return;
          }
          this.pendingOneOffSearches.push({ requestId: msg.requestId, filter: msg.filter });
          return;
        }
        this.post({
          type: 'ONEOFF_SEARCH_RESULT',
          payload: this.engine.search(msg.filter, msg.requestId),
        });
        break;
      case 'FIND_BUDGET_SWAPS':
        if (!this.engine) {
          if (!this.isInitializing && this.hasInitError) {
            this.post({
              type: 'BUDGET_SWAPS_RESULT',
              payload: createEmptyBudgetSwapsResult(msg.requestId),
            });
            return;
          }
          this.pendingBudgetSwaps.push({ requestId: msg.requestId, request: msg.request });
          return;
        }
        this.post({
          type: 'BUDGET_SWAPS_RESULT',
          payload: this.engine.findBudgetSwaps(msg.request, msg.requestId),
        });
        break;
      case 'SET_COLLECTION_INDEX':
        this.pendingCollectionIndex = {
          oracleIdsByCollection: msg.oracleIdsByCollection,
          allOwnedOracleIds: msg.allOwnedOracleIds,
        };
        if (this.engine) {
          this.engine.setCollectionIndex(msg.oracleIdsByCollection, msg.allOwnedOracleIds);
        }
        break;
      case 'ANALYZE_BUILD_COMMANDERS':
        if (!this.engine) {
          if (!this.isInitializing && this.hasInitError) {
            this.post({
              type: 'BUILD_COMMANDERS_RESULT',
              payload: createEmptyBuildCommandersResult(msg.requestId),
            });
            return;
          }
          this.pendingBuildCommanders.push({ requestId: msg.requestId, request: msg.request });
          return;
        }
        this.post({
          type: 'BUILD_COMMANDERS_RESULT',
          payload: this.engine.analyzeBuildCommanders(msg.request, msg.requestId),
        });
        break;
      case 'GET_BY_IDS':
        this.post({
          type: 'CARDS_BY_IDS_RESULT',
          requestId: msg.requestId,
          cards: this.engine ? this.engine.getCardsByIds(msg.ids) : [],
        });
        break;
      case 'RESOLVE_CARDS':
        if (!this.engine) {
          this.pendingResolves.push({
            requestId: msg.requestId,
            ids: msg.ids,
            names: msg.names,
          });
          return;
        }
        this.respondToResolve(this.engine, msg.requestId, msg.ids, msg.names);
        break;
    }
  }
}

const workerScope = (
  typeof self !== 'undefined' ? self : undefined
) as unknown as DedicatedWorkerGlobalScope | undefined;

if (workerScope && typeof workerScope.postMessage === 'function') {
  const controller = new SearchWorkerController(
    (message) => {
      workerScope.postMessage(message);
    },
    DEFAULT_CATALOG_OPS,
    (readyEngine) => {
      setTimeout(() => {
        readyEngine.ensureRippleIndex();
      }, 50);
    },
  );
  workerScope.onmessage = (event: MessageEvent<WorkerRequestMessage>) => {
    controller.handleMessage(event.data);
  };
}
