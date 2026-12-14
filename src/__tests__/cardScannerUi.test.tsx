import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  computeViewfinderFitMode,
  getInitialMobileResultSheetMode,
  ScannerMobileCompactResultBar,
  ScannerPermissionCard,
  ScannerResultPanel,
  ScannerSessionTray,
} from '../components/CardScannerModal.js';
import { HeaderBar } from '../components/HeaderBar.js';
import {
  candidateToFallbackPrintingInfo,
  evaluateCommanderDeckCompatibility,
  formatScanHistoryAsCsv,
  formatScanHistoryAsText,
  formatUsdPrice,
  getScannerCoachingState,
  resolveFinishForPrinting,
} from '../hooks/useCardScannerSession.js';
import type { CompactCard } from '../types/card.js';
import type {
  ScanHistoryRecord,
  ScannedPrintingCandidate,
  ScannedPrintingResult,
  ScryfallPrintingInfo,
} from '../types/scanner.js';
import type { SyncStatusPayload } from '../types/search.js';

const READY_SYNC: SyncStatusPayload = {
  stage: 'ready',
  progressPercent: 100,
  message: 'Ready',
};

function makeCompactCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
  return {
    oracleId: `oracle-${overrides.id}`,
    manaCost: '{1}',
    cmc: 1,
    typeLine: 'Artifact',
    oracleText: '{T}: Add {C}{C}.',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 1,
    priceUsd: 1.5,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: ['ramp'],
    themes: [],
    ...overrides,
  };
}

function makeCandidate(
  overrides: Partial<ScannedPrintingCandidate> = {},
): ScannedPrintingCandidate {
  return {
    printingIdx: 0,
    scryfallId: '11111111-2222-3333-4444-555555555555',
    oracleId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    name: 'Sol Ring',
    setCode: 'cmm',
    setName: 'Commander Masters',
    collectorNumber: '703',
    releaseYear: 2023,
    borderColor: 'borderless',
    frameEra: '2015',
    treatmentLabels: ['Borderless'],
    finishes: ['nonfoil', 'foil', 'etched'],
    suggestedFinish: 'nonfoil',
    commanderLegal: true,
    cachedPriceUsd: 4.25,
    cachedPriceFoil: 11.5,
    cachedPriceEtched: 18.75,
    score: 0.985,
    artScore: 0.99,
    setScore: 0.98,
    matchMethod: 'collector-code-ocr',
    ...overrides,
  };
}

function makePrinting(
  overrides: Partial<ScryfallPrintingInfo> = {},
): ScryfallPrintingInfo {
  return {
    scryfallId: '11111111-2222-3333-4444-555555555555',
    oracleId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    name: 'Sol Ring',
    setCode: 'cmm',
    setName: 'Commander Masters',
    collectorNumber: '703',
    releasedAt: '2023-08-04',
    borderColor: 'borderless',
    frame: '2015',
    frameEffects: ['inverted'],
    finishes: ['nonfoil', 'foil', 'etched'],
    treatmentLabels: ['Borderless'],
    imageNormal: 'https://cards.scryfall.io/normal/front/1/1/11111111-2222-3333-4444-555555555555.jpg',
    imageSmall: 'https://cards.scryfall.io/small/front/1/1/11111111-2222-3333-4444-555555555555.jpg',
    commanderLegal: true,
    prices: {
      usd: 4.5,
      usdFoil: 12.0,
      usdEtched: 19.25,
      currency: 'USD',
      source: 'live',
      updatedAt: '2026-11-29T18:00:00.000Z',
    },
    scryfallUri: 'https://scryfall.com/card/cmm/703/sol-ring',
    ...overrides,
  };
}

describe('Phase 5: Card Scanner UI, Lazy Entry Points & Workflow', () => {
  it('keeps CardScannerModal strictly lazy-loaded in App.tsx and exposes Scan button in HeaderBar', () => {
    const appSource = readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    expect(appSource).toContain("lazy(() => import('./components/CardScannerModal.js'))");
    expect(appSource).not.toContain("from './components/CardScannerModal.js'");
    expect(appSource).not.toContain('onnxruntime-web');
    expect(appSource).not.toContain('scannerWorker');

    const headerHtml = renderToStaticMarkup(
      <HeaderBar
        query=""
        onQueryChange={() => {}}
        activeTab="home"
        onTabChange={() => {}}
        commanders={[]}
        totalDeckCards={0}
        syncStatus={READY_SYNC}
        onOpenMobileFilters={() => {}}
        onOpenDeckDrawer={() => {}}
        onOpenDeckManager={() => {}}
        onOpenScanner={() => {}}
        onMatchCommanderSynergy={() => {}}
        onFindPartner={() => {}}
        onClearCommanders={() => {}}
      />,
    );
    expect(headerHtml).toContain('data-testid="header-scan-button"');
    expect(headerHtml).toContain('Scan');
  });

  it('renders clear camera permission states and desktop no-camera photo upload fallback', () => {
    const idleHtml = renderToStaticMarkup(
      <ScannerPermissionCard
        cameraState="idle"
        cameraSupported={true}
        errorMessage={null}
        isWorkerReady={true}
        onEnableCamera={() => {}}
        onTriggerUpload={() => {}}
      />,
    );
    expect(idleHtml).toContain('Enable Camera');
    expect(idleHtml).toContain('100% on your device');
    expect(idleHtml).toContain('Upload Card Photo');

    const deniedHtml = renderToStaticMarkup(
      <ScannerPermissionCard
        cameraState="denied"
        cameraSupported={true}
        errorMessage="Camera permission was denied."
        isWorkerReady={true}
        onEnableCamera={() => {}}
        onTriggerUpload={() => {}}
      />,
    );
    expect(deniedHtml).toContain('Camera Access Blocked');
    expect(deniedHtml).toContain('Try Camera Again');
    expect(deniedHtml).toContain('Upload Card Photo');

    const noCameraHtml = renderToStaticMarkup(
      <ScannerPermissionCard
        cameraState="unavailable"
        cameraSupported={false}
        errorMessage={null}
        isWorkerReady={true}
        onEnableCamera={() => {}}
        onTriggerUpload={() => {}}
      />,
    );
    expect(noCameraHtml).toContain('Upload or Drop a Card Photo');
    expect(noCameraHtml).not.toContain('Enable Camera');
    expect(noCameraHtml).toContain('Upload Card Photo');

    // Requesting camera state & worker-not-ready disables upload cleanly
    const requestingHtml = renderToStaticMarkup(
      <ScannerPermissionCard
        cameraState="requesting"
        cameraSupported={true}
        errorMessage={null}
        isWorkerReady={false}
        onEnableCamera={() => {}}
        onTriggerUpload={() => {}}
      />,
    );
    expect(requestingHtml).toContain('disabled=""');
  });

  it('renders exact printing value, finish toggles, treatment badges, and 1-tap disambiguator', () => {
    const primary = makeCandidate();
    const alt1 = makeCandidate({
      scryfallId: '22222222-2222-3333-4444-555555555555',
      setCode: 'c21',
      setName: 'Commander 2021',
      collectorNumber: '263',
      treatmentLabels: [],
      cachedPriceUsd: 1.4,
      score: 0.91,
    });
    const alt2 = makeCandidate({
      scryfallId: '33333333-2222-3333-4444-555555555555',
      setCode: 'lea',
      setName: 'Limited Edition Alpha',
      collectorNumber: '270',
      treatmentLabels: ['Retro Frame'],
      cachedPriceUsd: 950.0,
      score: 0.89,
    });

    const scanResult: ScannedPrintingResult = {
      primary,
      alternatives: [alt1, alt2],
      confidence: 0.94,
      autoLocked: false,
      needsSetDisambiguation: true,
      framesAgreed: 3,
      latencyMs: 38,
    };

    const printing = makePrinting();
    const solRingCard = makeCompactCard({ id: 'sol-ring', name: 'Sol Ring', roles: ['ramp'] });
    const compatibility = evaluateCommanderDeckCompatibility(
      solRingCard,
      printing,
      [],
      0,
      true,
    );

    const htmlFoil = renderToStaticMarkup(
      <ScannerResultPanel
        result={scanResult}
        selectedPrinting={printing}
        selectedFinish="foil"
        isHydratingLivePrice={false}
        resolvedCard={solRingCard}
        compatibility={compatibility}
        allPrintings={[printing]}
        isLoadingAllPrintings={false}
        allPrintingsError={null}
        showAllPrintings={true}
        activeDeckName="Atraxa Superfriends"
        onSelectFinish={() => {}}
        onSelectCandidate={() => {}}
        onSelectFullPrinting={() => {}}
        onToggleAllPrintings={() => {}}
        onAddToDeck={() => {}}
        onSaveToSessionAndNext={() => {}}
        onInspectCard={() => {}}
        onScanNext={() => {}}
      />,
    );

    expect(htmlFoil).toContain('Sol Ring');
    expect(htmlFoil).toContain('Commander Masters');
    expect(htmlFoil).toContain('(CMM) #703');
    expect(htmlFoil).toContain('Borderless');
    expect(htmlFoil).toContain('$12.00'); // Foil selected price
    expect(htmlFoil).toContain('Live Scryfall');
    expect(htmlFoil).toContain('data-testid="scanner-disambiguator-strip"');
    expect(htmlFoil).toContain('C21');
    expect(htmlFoil).toContain('LEA');
    expect(htmlFoil).toContain('data-testid="scanner-all-printings-list"');
    expect(htmlFoil).toContain('data-testid="scanner-commander-legal-badge"');
    expect(htmlFoil).toContain('Inspect');
  });

  it('flags banned / non-Commander-legal cards and enforces active Commander color identity', () => {
    const blackLotusPrinting = makePrinting({
      scryfallId: '99999999-2222-3333-4444-555555555555',
      name: 'Black Lotus',
      setCode: 'lea',
      setName: 'Limited Edition Alpha',
      collectorNumber: '232',
      finishes: ['nonfoil'],
      commanderLegal: false,
      prices: {
        usd: 18500,
        usdFoil: null,
        usdEtched: null,
        currency: 'USD',
        source: 'live',
        updatedAt: '2026-11-29T18:00:00.000Z',
      },
    });

    const bannedCompat = evaluateCommanderDeckCompatibility(
      null,
      blackLotusPrinting,
      [],
      0,
      true,
    );
    expect(bannedCompat.commanderLegal).toBe(false);
    expect(bannedCompat.canAddToDeck).toBe(false);
    expect(bannedCompat.status).toBe('banned');

    const bannedHtml = renderToStaticMarkup(
      <ScannerResultPanel
        result={{
          primary: makeCandidate({
            scryfallId: blackLotusPrinting.scryfallId,
            name: 'Black Lotus',
            commanderLegal: false,
          }),
          alternatives: [],
          confidence: 0.99,
          autoLocked: true,
          needsSetDisambiguation: false,
          framesAgreed: 3,
          latencyMs: 25,
        }}
        selectedPrinting={blackLotusPrinting}
        selectedFinish="nonfoil"
        isHydratingLivePrice={false}
        resolvedCard={null}
        compatibility={bannedCompat}
        allPrintings={[]}
        isLoadingAllPrintings={false}
        allPrintingsError={null}
        showAllPrintings={false}
        activeDeckName="My EDH Deck"
        onSelectFinish={() => {}}
        onSelectCandidate={() => {}}
        onSelectFullPrinting={() => {}}
        onToggleAllPrintings={() => {}}
        onAddToDeck={() => {}}
        onSaveToSessionAndNext={() => {}}
        onScanNext={() => {}}
      />,
    );
    expect(bannedHtml).toContain('data-testid="scanner-commander-illegal-badge"');
    expect(bannedHtml).toContain('Not Commander Legal');
    expect(bannedHtml).toContain('disabled=""');

    // Off-color identity check (Red card in Mono-Blue commander deck)
    const urza = makeCompactCard({
      id: 'urza',
      name: 'Urza, Lord High Artificer',
      colorIdentity: ['U'],
      isCommanderEligible: true,
    });
    const bolt = makeCompactCard({
      id: 'bolt',
      name: 'Lightning Bolt',
      colorIdentity: ['R'],
    });
    const offColorCompat = evaluateCommanderDeckCompatibility(
      bolt,
      { commanderLegal: true },
      [urza],
      0,
      true,
    );
    expect(offColorCompat.canAddToDeck).toBe(false);
    expect(offColorCompat.status).toBe('off-color');

    // Additional compatibility branches: enforceColorIdentity=false, already-in-deck, not-in-catalog
    expect(evaluateCommanderDeckCompatibility(bolt, { commanderLegal: true }, [urza], 0, false).canAddToDeck).toBe(true);
    expect(evaluateCommanderDeckCompatibility(bolt, { commanderLegal: true }, [], 1, true).status).toBe('already-in-deck');
    expect(evaluateCommanderDeckCompatibility(null, { commanderLegal: true }, [], 0, true).status).toBe('not-in-catalog');

    // Empty result panel renders clean empty state
    const emptyPanelHtml = renderToStaticMarkup(
      <ScannerResultPanel
        result={null}
        selectedPrinting={null}
        selectedFinish="nonfoil"
        isHydratingLivePrice={false}
        resolvedCard={null}
        compatibility={null}
        allPrintings={[]}
        isLoadingAllPrintings={false}
        allPrintingsError={null}
        showAllPrintings={false}
        activeDeckName="My EDH Deck"
        onSelectFinish={() => {}}
        onSelectCandidate={() => {}}
        onSelectFullPrinting={() => {}}
        onToggleAllPrintings={() => {}}
        onAddToDeck={() => {}}
        onSaveToSessionAndNext={() => {}}
        onScanNext={() => {}}
      />,
    );
    expect(emptyPanelHtml).toContain('scanner-empty-result');
  });

  it('renders session tray totals and exports accurate Text & RFC-4180 CSV', () => {
    const records: ScanHistoryRecord[] = [
      {
        id: '1111:foil',
        scryfallId: '11111111-2222-3333-4444-555555555555',
        oracleId: 'ora-1',
        name: "Atraxa, Praetors' Voice",
        setCode: '2xm',
        setName: 'Double Masters',
        collectorNumber: '190',
        finish: 'foil',
        priceUsd: 24.5,
        quantity: 2,
        treatmentLabels: ['Borderless'],
        imageSmall: '',
        commanderLegal: true,
        scannedAt: '2026-11-29T18:10:00.000Z',
      },
      {
        id: '2222:nonfoil',
        scryfallId: '22222222-2222-3333-4444-555555555555',
        oracleId: 'ora-2',
        name: 'Primeval Titan',
        setCode: 'ima',
        setName: 'Iconic Masters',
        collectorNumber: '183',
        finish: 'nonfoil',
        priceUsd: 7.25,
        quantity: 1,
        treatmentLabels: [],
        imageSmall: '',
        commanderLegal: false,
        scannedAt: '2026-11-29T18:09:00.000Z',
      },
    ];

    const trayHtml = renderToStaticMarkup(
      <ScannerSessionTray
        records={records}
        expanded={true}
        copiedFeedback={false}
        isBulkAdding={false}
        onToggleExpanded={() => {}}
        onUpdateQuantity={() => {}}
        onAddAllLegalToDeck={() => {}}
        onCopyText={() => {}}
        onDownloadCsv={() => {}}
        onClearSession={() => {}}
      />,
    );

    expect(trayHtml).toContain('3 cards');
    expect(trayHtml).toContain('$56.25');
    expect(trayHtml).toContain('Add Legal (1)');
    expect(trayHtml).toContain('Banned');

    const textExport = formatScanHistoryAsText(records);
    expect(textExport).toBe(
      "2 Atraxa, Praetors' Voice (2XM) 190 *F*\n1 Primeval Titan (IMA) 183",
    );

    const csvExport = formatScanHistoryAsCsv(records);
    expect(csvExport).toContain('Quantity,Name,Set Code,Set Name,Collector Number,Finish');
    expect(csvExport).toContain('2,"Atraxa, Praetors\' Voice",2XM,Double Masters,190,Foil,24.50,49.00,Borderless,Yes');
    expect(csvExport).toContain('1,Primeval Titan,IMA,Iconic Masters,183,Non-Foil,7.25,7.25,,No');

    // Etched finish tag (*E*), null price CSV empty cells, and empty tray render
    const etchedRec: ScanHistoryRecord = {
      ...records[0]!,
      finish: 'etched',
      priceUsd: null,
      treatmentLabels: ['Etched', 'Showcase'],
    };
    expect(formatScanHistoryAsText([etchedRec])).toContain('*E*');
    expect(formatScanHistoryAsCsv([etchedRec])).toContain('Etched; Showcase');
    const emptyTrayHtml = renderToStaticMarkup(
      <ScannerSessionTray
        records={[]}
        expanded={false}
        copiedFeedback={false}
        isBulkAdding={false}
        onToggleExpanded={() => {}}
        onUpdateQuantity={() => {}}
        onAddAllLegalToDeck={() => {}}
        onCopyText={() => {}}
        onDownloadCsv={() => {}}
        onClearSession={() => {}}
      />,
    );
    expect(emptyTrayHtml).toContain('0 cards');
    expect(emptyTrayHtml).toContain('$0.00');
  });

  it('converts worker candidates to fallback printings, picks valid finishes, and computes coaching hints', () => {
    const fallback = candidateToFallbackPrintingInfo(
      makeCandidate({
        finishes: ['etched'],
        cachedPriceUsd: null,
        cachedPriceFoil: null,
        cachedPriceEtched: 33.4,
      }),
    );
    expect(fallback.prices.source).toBe('cached');
    expect(fallback.imageNormal).toContain('https://cards.scryfall.io/normal/front/');
    expect(resolveFinishForPrinting(fallback, 'nonfoil')).toBe('etched');
    expect(formatUsdPrice(fallback.prices.usdEtched)).toBe('$33.40');
    expect(formatUsdPrice(null)).toBe('—');

    expect(
      getScannerCoachingState({
        isWorkerReady: true,
        cameraState: 'active',
        activeResult: null,
        lastQuality: {
          sharpness: 200,
          glareRatio: 0.35,
          meanLuminance: 130,
          isBlurry: false,
          hasHeavyGlare: true,
          isTooDark: false,
          hint: 'reduce-glare',
        },
        isProcessingStatic: false,
      }).message,
    ).toBe('Tilt slightly to reduce glare');

    // Never leave the camera pill stuck on "Loading offline card index..." after an init error
    expect(
      getScannerCoachingState({
        isWorkerReady: false,
        workerError: 'Card scanner data is not available on this server yet.',
        cameraState: 'active',
        activeResult: null,
        lastQuality: null,
        isProcessingStatic: false,
      }),
    ).toEqual({
      tone: 'rose',
      message: 'Scanner data unavailable — tap Retry',
    });

    // Rapid mode coaching guides user to slide the next card in immediately after auto-save
    expect(
      getScannerCoachingState({
        isWorkerReady: true,
        cameraState: 'active',
        captureMode: 'rapid',
        activeResult: {
          primary: makeCandidate(),
          alternatives: [],
          confidence: 0.99,
          autoLocked: true,
          needsSetDisambiguation: false,
          framesAgreed: 1,
          latencyMs: 32,
        },
        lastQuality: null,
        isProcessingStatic: false,
      }),
    ).toEqual({
      tone: 'emerald',
      message: 'Saved! Slide next card into frame',
    });
  });

  it('selects cover vs contain viewfinder fit mode to prevent vertical card-guide clipping on short/wide screens', () => {
    // 16:9 webcam inside a standard 4:3 or square desktop viewfinder fills edge-to-edge (cover)
    expect(computeViewfinderFitMode(800, 600, 1280, 720)).toBe('cover');
    expect(computeViewfinderFitMode(500, 500, 1280, 720)).toBe('cover');

    // 4:3 webcam inside a matching 4:3 or slightly wider (<= 8% tolerance) container stays full-bleed (cover)
    expect(computeViewfinderFitMode(800, 600, 640, 480)).toBe('cover');
    expect(computeViewfinderFitMode(700, 500, 640, 480)).toBe('cover');

    // 4:3 webcam inside a wide/short laptop container (e.g. 720p laptop or expanded session tray) switches to contain
    expect(computeViewfinderFitMode(700, 400, 640, 480)).toBe('contain');
    expect(computeViewfinderFitMode(900, 350, 1280, 720)).toBe('contain');

    // Portrait mobile phone with portrait rear camera (1080x1920) fills full-bleed (cover)
    expect(computeViewfinderFitMode(390, 620, 1080, 1920)).toBe('cover');
    expect(computeViewfinderFitMode(390, 500, 1080, 1920)).toBe('cover');

    // Narrow tall phone with landscape camera switches to contain so card guide sides are never clipped
    expect(computeViewfinderFitMode(360, 740, 1280, 720)).toBe('contain');

    // Zero / degenerate dimensions safely default to cover
    expect(computeViewfinderFitMode(0, 600, 640, 480)).toBe('cover');
    expect(computeViewfinderFitMode(800, 0, 640, 480)).toBe('cover');
  });

  it('selects mobile result sheet mode by capture mode & camera state and renders compact mobile dock', () => {
    // Rapid live camera keeps viewfinder open with compact dock; auto/single/photo upload expand immediately
    expect(getInitialMobileResultSheetMode('rapid', true)).toBe('compact');
    expect(getInitialMobileResultSheetMode('auto', true)).toBe('expanded');
    expect(getInitialMobileResultSheetMode('single', true)).toBe('expanded');
    expect(getInitialMobileResultSheetMode('rapid', false)).toBe('expanded');

    const printing = makePrinting();
    const scanResult: ScannedPrintingResult = {
      primary: makeCandidate(),
      alternatives: [],
      confidence: 0.96,
      autoLocked: true,
      needsSetDisambiguation: true,
      framesAgreed: 2,
      latencyMs: 28,
    };
    const solRing = makeCompactCard({ id: 'sol-ring', name: 'Sol Ring', roles: ['ramp'] });
    const compat = evaluateCommanderDeckCompatibility(solRing, printing, [], 0, true);

    const compactHtml = renderToStaticMarkup(
      <ScannerMobileCompactResultBar
        result={scanResult}
        selectedPrinting={printing}
        selectedFinish="foil"
        compatibility={compat}
        onExpand={() => {}}
        onAddToDeck={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(compactHtml).toContain('data-testid="scanner-mobile-compact-result"');
    expect(compactHtml).toContain('Sol Ring');
    expect(compactHtml).toContain('CMM #703');
    expect(compactHtml).toContain('$12.00');
    expect(compactHtml).toContain('data-testid="scanner-mobile-confirm-set-chip"');
    expect(compactHtml).toContain('Confirm Set');
    expect(compactHtml).toContain('Deck');
  });
});
