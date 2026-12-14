import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { ScannerResultPanel } from '../components/CardScannerModal.js';
import { CollectionImportExportModal } from '../components/CollectionImportExportModal.js';
import { CollectionsWorkspace } from '../components/CollectionsWorkspace.js';
import { CommandersICanBuildModal } from '../components/CommandersICanBuildModal.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import { HeaderBar } from '../components/HeaderBar.js';
import {
  ALL_OWNED_COLLECTION_ID,
  type CollectionItemRecord,
  type CollectionRecord,
} from '../types/collection.js';
import type { ScannedPrintingResult, ScryfallPrintingInfo } from '../types/scanner.js';
import { DEFAULT_SEARCH_FILTER } from '../types/search.js';

const SAMPLE_COLLECTION: CollectionRecord = {
  id: 'col-main',
  name: 'My Collection',
  kind: 'collection',
  countsAsOwned: true,
  isDefault: true,
  bucketCount: 8,
  totalCards: 3,
  uniqueItems: 2,
  estimatedUsd: 118.5,
  unpricedCount: 0,
  lastPriceUpdatedAt: '2026-12-08T00:00:00.000Z',
  visibility: 'private',
  ownerUid: null,
  revision: 0,
  syncStatus: 'local',
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  deletedAt: null,
};

const SAMPLE_WISHLIST: CollectionRecord = {
  ...SAMPLE_COLLECTION,
  id: 'col-wish',
  name: 'Wishlist',
  kind: 'wishlist',
  countsAsOwned: false,
  isDefault: false,
  totalCards: 1,
  uniqueItems: 1,
  estimatedUsd: 500,
};

const SAMPLE_ITEMS: CollectionItemRecord[] = [
  {
    id: 'col-main::p:11111111-1111-1111-1111-111111111111:foil',
    collectionId: 'col-main',
    itemKey: 'p:11111111-1111-1111-1111-111111111111:foil',
    bucket: 0,
    oracleId: 'ora-rhystic',
    scryfallId: '11111111-1111-1111-1111-111111111111',
    finish: 'foil',
    quantity: 1,
    setCode: 'wot',
    setName: 'Enchanting Tales',
    collectorNumber: '25',
    treatmentLabels: ['Borderless'],
    name: 'Rhystic Study',
    commanderLegal: true,
    lastPriceUsd: 115,
    addedAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    deletedAt: null,
  },
  {
    id: 'col-main::o:ora-sol:nonfoil',
    collectionId: 'col-main',
    itemKey: 'o:ora-sol:nonfoil',
    bucket: 1,
    oracleId: 'ora-sol',
    finish: 'nonfoil',
    quantity: 2,
    name: 'Sol Ring',
    commanderLegal: true,
    lastPriceUsd: 1.75,
    addedAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    deletedAt: null,
  },
];

describe('Collections UI SSR & Integration Rendering', () => {
  it('renders Collections tab in HeaderBar and CollectionsWorkspace with USD value, items, and controls', () => {
    const headerHtml = renderToStaticMarkup(
      <HeaderBar
        query=""
        onQueryChange={vi.fn()}
        activeTab="collections"
        onTabChange={vi.fn()}
        commanders={[]}
        totalDeckCards={0}
        syncStatus={{ stage: 'ready', progressPercent: 100, message: 'Ready' }}
        onOpenMobileFilters={vi.fn()}
        onOpenDeckDrawer={vi.fn()}
        onOpenDeckManager={vi.fn()}
        onMatchCommanderSynergy={vi.fn()}
        onFindPartner={vi.fn()}
        onClearCommanders={vi.fn()}
      />,
    );
    expect(headerHtml).toContain('nav-collections-tab');
    expect(headerHtml).toContain('Collections');

    const workspaceHtml = renderToStaticMarkup(
      <CollectionsWorkspace
        collections={[SAMPLE_COLLECTION, SAMPLE_WISHLIST]}
        activeCollectionId={ALL_OWNED_COLLECTION_ID}
        activeCollection={null}
        activeItems={SAMPLE_ITEMS}
        allOwnedSummary={{
          totalCards: 3,
          uniqueItems: 2,
          estimatedUsd: 118.5,
          unpricedCount: 0,
          lastPriceUpdatedAt: '2026-12-08T00:00:00.000Z',
        }}
        isLoading={false}
        isRefreshingPrices={false}
        priceRefreshProgress={null}
        priceRefreshError={null}
        onSelectCollection={vi.fn()}
        onCreateCollection={vi.fn(async () => SAMPLE_COLLECTION)}
        onUpdateCollection={vi.fn(async () => SAMPLE_COLLECTION)}
        onDeleteCollection={vi.fn(async () => {})}
        onAddCompactCard={vi.fn(async () => {})}
        onBatchImportItems={vi.fn(async () => 0)}
        onSetItemQuantity={vi.fn(async () => {})}
        onEditItem={vi.fn(async () => {})}
        onMoveOrCopyItem={vi.fn(async () => 0)}
        onRefreshPrices={vi.fn(async () => {})}
        onOpenScannerForCollection={vi.fn()}
        onOpenCommandersAnalyzer={vi.fn()}
        onFilterCatalogByCollection={vi.fn()}
        runOneOffSearch={vi.fn(async () => ({
          requestId: 1,
          matches: [],
          totalMatches: 0,
          page: 1,
          pageSize: 8,
          totalPages: 1,
          executionTimeMs: 1,
        }))}
        resolveCardsByNames={vi.fn(async () => ({}))}
        resolveCardsByIds={vi.fn(async () => ({}))}
      />,
    );

    expect(workspaceHtml).toContain('$118.50');
    expect(workspaceHtml).toContain('All Owned Collections');
    expect(workspaceHtml).toContain('Rhystic Study');
    expect(workspaceHtml).toContain('WOT #25');
    expect(workspaceHtml).toContain('Sol Ring');
    expect(workspaceHtml).toContain('Any Printing');
    expect(workspaceHtml).toContain('Commanders I Can Build');
    expect(workspaceHtml).toContain('Scan Cards');
    expect(workspaceHtml).toContain('Browse in Catalog');
  });

  it('renders Collection Filter in FilterSidebar and active chip in ActiveFilterBar', () => {
    const activeFilter = {
      ...DEFAULT_SEARCH_FILTER,
      collectionFilterMode: 'in' as const,
      collectionIds: ['col-main'],
    };

    const sidebarHtml = renderToStaticMarkup(
      <FilterSidebar
        filter={activeFilter}
        commanders={[]}
        collections={[SAMPLE_COLLECTION, SAMPLE_WISHLIST]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );
    expect(sidebarHtml).toContain('Collections');
    expect(sidebarHtml).toContain('In Binder');
    expect(sidebarHtml).toContain('Missing');
    expect(sidebarHtml).toContain('My Collection');
    expect(sidebarHtml).toContain('Wishlist');

    const barHtml = renderToStaticMarkup(
      <ActiveFilterBar
        filter={activeFilter}
        collections={[SAMPLE_COLLECTION, SAMPLE_WISHLIST]}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(barHtml).toContain('In: My Collection');
  });

  it('renders ScannerResultPanel with target collection label and CommandersICanBuildModal controls', () => {
    const printing: ScryfallPrintingInfo = {
      scryfallId: '11111111-1111-1111-1111-111111111111',
      oracleId: 'ora-rhystic',
      name: 'Rhystic Study',
      setCode: 'wot',
      setName: 'Enchanting Tales',
      collectorNumber: '25',
      releasedAt: '2023-09-08',
      borderColor: 'borderless',
      frame: '2015',
      frameEffects: ['showcase'],
      finishes: ['nonfoil', 'foil'],
      treatmentLabels: ['Borderless'],
      imageNormal: '',
      imageSmall: '',
      commanderLegal: true,
      prices: {
        usd: 42.5,
        usdFoil: 115,
        usdEtched: null,
        currency: 'USD',
        source: 'live',
        updatedAt: '2026-12-08T00:00:00.000Z',
      },
    };
    const scanRes: ScannedPrintingResult = {
      primary: {
        printingIdx: 0,
        scryfallId: printing.scryfallId,
        oracleId: printing.oracleId,
        name: printing.name,
        setCode: printing.setCode,
        setName: printing.setName,
        collectorNumber: printing.collectorNumber,
        releaseYear: 2023,
        borderColor: 'borderless',
        frameEra: '2015',
        treatmentLabels: ['Borderless'],
        finishes: ['nonfoil', 'foil'],
        suggestedFinish: 'foil',
        commanderLegal: true,
        cachedPriceUsd: 42.5,
        cachedPriceFoil: 115,
        cachedPriceEtched: null,
        score: 0.99,
        artScore: 0.99,
        setScore: 0.99,
        matchMethod: 'unique-printing',
      },
      alternatives: [],
      confidence: 0.99,
      autoLocked: true,
      needsSetDisambiguation: false,
      framesAgreed: 3,
      latencyMs: 22,
    };

    const scannerHtml = renderToStaticMarkup(
      <ScannerResultPanel
        result={scanRes}
        selectedPrinting={printing}
        selectedFinish="foil"
        isHydratingLivePrice={false}
        resolvedCard={null}
        compatibility={null}
        allPrintings={[]}
        isLoadingAllPrintings={false}
        allPrintingsError={null}
        showAllPrintings={false}
        activeDeckName="My Deck"
        targetCollectionName="Trade Binder"
        onSelectFinish={vi.fn()}
        onSelectCandidate={vi.fn()}
        onSelectFullPrinting={vi.fn()}
        onToggleAllPrintings={vi.fn()}
        onAddToDeck={vi.fn()}
        onSaveToSessionAndNext={vi.fn()}
        onScanNext={vi.fn()}
      />,
    );
    expect(scannerHtml).toContain('Add to Trade Binder &amp; Next');

    const analyzerHtml = renderToStaticMarkup(
      <CommandersICanBuildModal
        open={true}
        collections={[SAMPLE_COLLECTION]}
        analyzeBuildCommanders={vi.fn(async () => ({
          requestId: 1,
          candidates: [],
          ownedPoolSize: 0,
          executionTimeMs: 0,
        }))}
        onStartDeckWithCommander={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(analyzerHtml).toContain('Commanders I Can Build');
    expect(analyzerHtml).toContain('Commanders I Own');
    expect(analyzerHtml).toContain('Discover New Commanders');

    // CollectionImportExportModal states: closed, import, export, and share (unconfigured & verified public)
    expect(
      renderToStaticMarkup(
        <CollectionImportExportModal
          open={false}
          initialTab="import"
          collection={SAMPLE_COLLECTION}
          items={SAMPLE_ITEMS}
          resolveCardsByNames={vi.fn(async () => ({}))}
          onImportItems={vi.fn(async () => 0)}
          onClose={vi.fn()}
        />,
      ),
    ).toBe('');

    const exportModalHtml = renderToStaticMarkup(
      <CollectionImportExportModal
        open={true}
        initialTab="export"
        collection={SAMPLE_COLLECTION}
        items={SAMPLE_ITEMS}
        resolveCardsByNames={vi.fn(async () => ({}))}
        onImportItems={vi.fn(async () => 0)}
        onClose={vi.fn()}
      />,
    );
    expect(exportModalHtml).toContain('Rhystic Study');
    expect(exportModalHtml).toContain('Sol Ring');

    const shareUnconfigHtml = renderToStaticMarkup(
      <CollectionImportExportModal
        open={true}
        initialTab="share"
        collection={SAMPLE_COLLECTION}
        items={SAMPLE_ITEMS}
        isCloudConfigured={false}
        resolveCardsByNames={vi.fn(async () => ({}))}
        onImportItems={vi.fn(async () => 0)}
        onClose={vi.fn()}
      />,
    );
    expect(shareUnconfigHtml).toContain('Share');

    const wishlistHtml = renderToStaticMarkup(
      <CollectionsWorkspace
        collections={[SAMPLE_COLLECTION, SAMPLE_WISHLIST]}
        activeCollectionId={SAMPLE_WISHLIST.id}
        activeCollection={SAMPLE_WISHLIST}
        activeItems={[]}
        allOwnedSummary={{
          totalCards: 3,
          uniqueItems: 2,
          estimatedUsd: 118.5,
          unpricedCount: 0,
          lastPriceUpdatedAt: null,
        }}
        isLoading={false}
        isRefreshingPrices={false}
        priceRefreshProgress={null}
        priceRefreshError="Scryfall rate limited"
        onSelectCollection={vi.fn()}
        onCreateCollection={vi.fn(async () => SAMPLE_COLLECTION)}
        onUpdateCollection={vi.fn(async () => SAMPLE_COLLECTION)}
        onDeleteCollection={vi.fn(async () => {})}
        onAddCompactCard={vi.fn(async () => {})}
        onBatchImportItems={vi.fn(async () => 0)}
        onSetItemQuantity={vi.fn(async () => {})}
        onEditItem={vi.fn(async () => {})}
        onMoveOrCopyItem={vi.fn(async () => 0)}
        onRefreshPrices={vi.fn(async () => {})}
        onOpenScannerForCollection={vi.fn()}
        onOpenCommandersAnalyzer={vi.fn()}
        onFilterCatalogByCollection={vi.fn()}
        runOneOffSearch={vi.fn(async () => ({
          requestId: 1,
          matches: [],
          totalMatches: 0,
          page: 1,
          pageSize: 8,
          totalPages: 1,
          executionTimeMs: 1,
        }))}
        resolveCardsByNames={vi.fn(async () => ({}))}
        resolveCardsByIds={vi.fn(async () => ({}))}
      />,
    );
    expect(wishlistHtml).toContain('Excluded from Owned');
    expect(wishlistHtml).toContain('Scryfall rate limited');
  });
});
