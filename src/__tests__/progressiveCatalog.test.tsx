import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { CardGrid } from '../components/CardGrid.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import type { CompactCard } from '../types/card.js';
import {
  CATALOG_BATCH_SIZE,
  CATALOG_MAX_CARDS_PER_PAGE,
  DEFAULT_SEARCH_FILTER,
  type ScoredCardMatch,
  type SearchResponsePayload,
  type WorkerResponseMessage,
} from '../types/search.js';
import { SearchWorkerController } from '../workers/searchWorker.js';

function makeCard(index: number, overrides: Partial<CompactCard> = {}): CompactCard {
  const padded = String(index).padStart(4, '0');
  return {
    id: `card-${padded}`,
    oracleId: `oracle-${padded}`,
    name: `Test Card ${padded}`,
    manaCost: '{2}',
    cmc: (index % 7) + 1,
    colorIdentity: ['U'],
    colors: ['U'],
    typeLine: 'Creature — Wizard',
    layout: 'normal',
    oracleText: index % 2 === 0 ? 'Draw a card whenever you cast an instant or sorcery.' : 'Flying',
    keywords: [],
    isCommanderEligible: false,
    edhrecRank: index + 1,
    priceUsd: ((index * 37) % 500) / 10,
    rarity: 'rare',
    imageNormal: '',
    imageSmall: '',
    roles: index % 2 === 0 ? ['draw'] : [],
    themes: index % 2 === 0 ? ['spellslinger'] : [],
    ...overrides,
  };
}

describe('Progressive Catalog Loading (96-card auto-load batches, 480-card pages)', () => {
  it('slices 96-card batches identically to a full sort across heap/tail transition, clamps at 480, and advances cleanly to Page 2', () => {
    // 600 cards => Page 1 holds 480 (5 batches of 96), Page 2 holds 120 (96 + 24)
    const cards = Array.from({ length: 600 }, (_, i) => makeCard(i));
    const engine = new CardSearchEngine(cards);

    const priceFilter = {
      ...DEFAULT_SEARCH_FILTER,
      sortBy: 'price' as const,
      sortDirection: 'asc' as const,
      page: 1,
      pageSize: CATALOG_BATCH_SIZE,
    };

    // Ground truth full sort via standard search()
    const fullTruth = engine.search({ ...priceFilter, pageSize: 600 }, 999);
    const fullIds = fullTruth.matches.map((m) => m.card.id);
    expect(fullIds).toHaveLength(600);

    // 1. Page 1 initial batch (96 cards — exercises TOP_K_HEAP_LIMIT=256 fast path)
    const page1Initial = engine.searchCatalogPage(priceFilter, 1, CATALOG_MAX_CARDS_PER_PAGE);
    expect(page1Initial.matches).toHaveLength(96);
    expect(page1Initial.totalMatches).toBe(600);
    expect(page1Initial.totalPages).toBe(2);
    expect(page1Initial.page).toBe(1);
    expect(page1Initial.rangeStart).toBe(0);
    expect(page1Initial.pageCapacity).toBe(480);
    expect(page1Initial.hasMoreInPage).toBe(true);

    // Run an intervening one-off search to verify it does not corrupt the cached catalog slices
    const oneOff = engine.search(
      { ...DEFAULT_SEARCH_FILTER, themeQuery: 'spellslinger', sortBy: 'synergy', pageSize: 16 },
      2,
    );
    expect(oneOff.matches.length).toBeGreaterThan(0);

    // 2. Progressively load the remaining 4 batches on Page 1 (up to 480)
    const page1Accumulated: ScoredCardMatch[] = [...page1Initial.matches];
    let hasMore = Boolean(page1Initial.hasMoreInPage);
    let batchLoads = 0;

    while (hasMore) {
      batchLoads += 1;
      const chunk = engine.searchCatalogSlice(
        priceFilter,
        10 + batchLoads,
        page1Accumulated.length,
        CATALOG_BATCH_SIZE,
        CATALOG_MAX_CARDS_PER_PAGE,
      );
      page1Accumulated.push(...chunk.matches);
      hasMore = chunk.hasMoreInPage;
      expect(batchLoads).toBeLessThanOrEqual(5);
    }

    expect(batchLoads).toBe(4);
    expect(page1Accumulated).toHaveLength(480);
    expect(page1Accumulated.map((m) => m.card.id)).toEqual(fullIds.slice(0, 480));

    // Attempting to slice past 480 while still on Page 1 returns 0 items and hasMoreInPage=false
    const pastCap = engine.searchCatalogSlice(
      priceFilter,
      50,
      480,
      CATALOG_BATCH_SIZE,
      CATALOG_MAX_CARDS_PER_PAGE,
    );
    expect(pastCap.matches).toHaveLength(0);
    expect(pastCap.hasMoreInPage).toBe(false);

    // 3. Advance to Page 2 (offloads Page 1, starts at card 481 with 96 cards)
    const page2Filter = { ...priceFilter, page: 2 };
    const page2Initial = engine.searchCatalogPage(page2Filter, 60, CATALOG_MAX_CARDS_PER_PAGE);
    expect(page2Initial.page).toBe(2);
    expect(page2Initial.totalPages).toBe(2);
    expect(page2Initial.rangeStart).toBe(480);
    expect(page2Initial.matches).toHaveLength(96);
    expect(page2Initial.hasMoreInPage).toBe(true);

    // Progressively load remaining Page 2 cards: +24 (600)
    const page2Batch2 = engine.searchCatalogSlice(
      page2Filter,
      61,
      480 + 96,
      CATALOG_BATCH_SIZE,
      CATALOG_MAX_CARDS_PER_PAGE,
    );
    expect(page2Batch2.matches).toHaveLength(24);
    expect(page2Batch2.hasMoreInPage).toBe(false);

    const page2Ids = [...page2Initial.matches, ...page2Batch2.matches].map((m) => m.card.id);
    expect(page2Ids).toEqual(fullIds.slice(480, 600));
  });

  it('routes SEARCH (pageCapacity) and LOAD_MORE through SearchWorkerController cleanly', async () => {
    const cards = Array.from({ length: 210 }, (_, i) => makeCard(i));
    const posted: WorkerResponseMessage[] = [];

    const controller = new SearchWorkerController((msg) => posted.push(msg), {
      clearCache: async () => {},
      syncCatalog: async () => ({
        cards,
        fromCache: true,
        loadTimeMs: 1,
        manifest: {
          version: 'test-v1',
          generatedAt: '2026-12-15T00:00:00Z',
          scryfallUpdatedAt: '2026-12-15T00:00:00Z',
          totalCards: cards.length,
          commanderCount: 0,
          rawSizeBytes: 1024,
          gzipSizeBytes: 512,
          brotliSizeBytes: 400,
          roleCounts: {
            ramp: 0,
            draw: 0,
            removal: 0,
            wipe: 0,
            tutor: 0,
            recursion: 0,
            protection: 0,
          },
          themeCounts: {},
        },
      }),
    });

    await controller.initializeCatalog();

    // Initial boot search uses progressive 480-card pages with 96-card initial batch
    const initResultMsg = posted.find((m) => m.type === 'SEARCH_RESULT');
    expect(initResultMsg?.type).toBe('SEARCH_RESULT');
    if (initResultMsg?.type === 'SEARCH_RESULT') {
      expect(initResultMsg.payload.matches).toHaveLength(96);
      expect(initResultMsg.payload.totalMatches).toBe(210);
      expect(initResultMsg.payload.totalPages).toBe(1);
      expect(initResultMsg.payload.hasMoreInPage).toBe(true);
    }

    controller.handleMessage({
      type: 'LOAD_MORE',
      requestId: 5,
      filter: DEFAULT_SEARCH_FILTER,
      offset: 96,
      limit: 96,
      pageCapacity: CATALOG_MAX_CARDS_PER_PAGE,
    });

    const chunkMsg = posted.find(
      (m): m is Extract<WorkerResponseMessage, { type: 'SEARCH_CHUNK_RESULT' }> =>
        m.type === 'SEARCH_CHUNK_RESULT',
    );
    expect(chunkMsg).toBeDefined();
    expect(chunkMsg?.payload.matches).toHaveLength(96);
    expect(chunkMsg?.payload.offset).toBe(96);
    expect(chunkMsg?.payload.hasMoreInPage).toBe(true);
  });

  it('renders load-more sentinel with accurate remaining count, omits cap notice at 480, and shows Page 2 range label', () => {
    const sampleMatches: ScoredCardMatch[] = Array.from({ length: 96 }, (_, i) => ({
      card: makeCard(i),
      synergyScore: 0,
      matchedReasons: [],
    }));

    const partialPageResult: SearchResponsePayload = {
      requestId: 1,
      matches: sampleMatches,
      totalMatches: 110,
      page: 1,
      pageSize: 96,
      totalPages: 1,
      executionTimeMs: 2,
      rangeStart: 0,
      pageCapacity: 480,
      hasMoreInPage: true,
    };

    const gridWithMoreHtml = renderToStaticMarkup(
      <CardGrid
        searchResult={partialPageResult}
        viewMode="standard"
        commanders={[]}
        enforceColorIdentity={false}
        getCardQuantity={() => 0}
        isCommander={() => false}
        onPageChange={vi.fn()}
        onLoadMore={vi.fn()}
        onInspectCard={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onSetCommander={vi.fn()}
        onAddPartner={vi.fn()}
      />,
    );
    expect(gridWithMoreHtml).toContain('data-testid="catalog-load-more-sentinel"');
    expect(gridWithMoreHtml).toContain('Load 14 more cards');

    // Page 1 at the 480-card cap with Page 2 available renders PaginationBar directly without cap notice
    const cappedMatches: ScoredCardMatch[] = Array.from({ length: 480 }, (_, i) => ({
      card: makeCard(i),
      synergyScore: 0,
      matchedReasons: [],
    }));
    const cappedPageResult: SearchResponsePayload = {
      requestId: 2,
      matches: cappedMatches,
      totalMatches: 900,
      page: 1,
      pageSize: 96,
      totalPages: 2,
      executionTimeMs: 1,
      rangeStart: 0,
      pageCapacity: 480,
      hasMoreInPage: false,
    };

    const cappedGridHtml = renderToStaticMarkup(
      <CardGrid
        searchResult={cappedPageResult}
        viewMode="standard"
        commanders={[]}
        enforceColorIdentity={false}
        getCardQuantity={() => 0}
        isCommander={() => false}
        onPageChange={vi.fn()}
        onLoadMore={vi.fn()}
        onInspectCard={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onSetCommander={vi.fn()}
        onAddPartner={vi.fn()}
      />,
    );
    expect(cappedGridHtml).not.toContain('data-testid="catalog-load-more-sentinel"');
    expect(cappedGridHtml).not.toContain('Loaded 480 cards');
    expect(cappedGridHtml).toContain('Page 1 / 2');

    // ActiveFilterBar shows 481–576 range on Page 2 (first 96-card batch)
    const page2BarHtml = renderToStaticMarkup(
      <ActiveFilterBar
        filter={{ ...DEFAULT_SEARCH_FILTER, page: 2 }}
        searchResult={{
          ...partialPageResult,
          totalMatches: 900,
          page: 2,
          totalPages: 2,
          rangeStart: 480,
        }}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(page2BarHtml).toContain('481–576');
    expect(page2BarHtml).toContain('900');
  });

  it('keeps the desktop FilterSidebar directly sticky under HeaderBar with its own vertical scroll container', () => {
    const html = renderToStaticMarkup(
      <FilterSidebar
        filter={DEFAULT_SEARCH_FILTER}
        commanders={[]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="catalog-desktop-sidebar"');
    expect(html).toContain('lg:sticky');
    expect(html).toContain('lg:top-[var(--app-header-height,106px)]');
    expect(html).toContain('xl:top-[var(--app-header-height,57px)]');
    expect(html).toContain('overflow-y-auto');
    expect(html).toContain('overscroll-contain');
  });
});
