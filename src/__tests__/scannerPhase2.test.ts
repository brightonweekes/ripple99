import 'fake-indexeddb/auto';
import { createHash } from 'node:crypto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  clearScanHistory,
  listScanHistory,
  recordScannedPrinting,
  summarizeScanHistory,
  updateScanHistoryQuantity,
} from '../db/scannerDb.js';
import {
  buildCachedPrintingInfoFromIndex,
  getDefaultFinishForPrinting,
  ScryfallPrintingsClient,
  selectPriceForFinish,
} from '../scanner/printingsService.js';
import {
  clearScannerAssetCache,
  syncScannerAssets,
} from '../scanner/scannerAssets.js';
import {
  BORDER_CODE,
  encodeArtVectorsBinary,
  encodePrintingsBinary,
  encodeSetSymbolsBinary,
  FRAME_ERA,
  ORACLE_FLAG,
  PRICE_CENTS_UNKNOWN,
  PRINTING_FLAG,
  SCANNER_BINARY_SCHEMA_VERSION,
  usdToPriceCents,
  writeUuidBytes,
  type ScannerArtVectorsIndex,
  type ScannerManifest,
  type ScannerPrintingsIndex,
  type ScannerSetSymbolsIndex,
} from '../scanner/scannerBinaryCodec.js';
import { SCANNER_ASSET_PATHS } from '../scanner/scannerConfig.js';
import type { ScannerAssetProgress } from '../types/scanner.js';

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildSampleShards(priceUsd = 1.25) {
  const scryfallId = 'a1b2c3d4-e5f6-4789-abcd-0123456789ef';
  const oracleId = '11223344-5566-4778-899a-bbccddeeff00';
  const idBytes = new Uint8Array(16);
  writeUuidBytes(scryfallId, idBytes, 0);

  const printingsIndex: ScannerPrintingsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    sets: [{ setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 }],
    oracles: [{ oracleId, name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL }],
    scryfallIdBytes: idBytes,
    oracleIdx: new Uint32Array([0]),
    artIdx: new Uint32Array([0]),
    setIdx: new Uint16Array([0]),
    releaseYear: new Uint16Array([2023]),
    borderCode: new Uint8Array([BORDER_CODE.borderless]),
    frameEra: new Uint8Array([FRAME_ERA['2015']]),
    treatmentFlags: new Uint16Array([
      PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL | PRINTING_FLAG.BORDERLESS,
    ]),
    priceUsdCents: new Uint32Array([usdToPriceCents(priceUsd)]),
    priceFoilCents: new Uint32Array([usdToPriceCents(priceUsd * 2)]),
    priceEtchedCents: new Uint32Array([PRICE_CENTS_UNKNOWN]),
    collectorNumbers: ['690★'],
    artworkCount: 1,
  };

  const artVectorsIndex: ScannerArtVectorsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    vectorDim: 4,
    modelId: 'test-v1',
    oracleIdx: new Uint32Array([0]),
    representativePrintingIdx: new Uint32Array([0]),
    faceIndex: new Uint8Array([0]),
    vectors: new Int8Array([127, 0, 0, 0]),
  };

  const setSymbolsIndex: ScannerSetSymbolsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    descriptorDim: 4,
    setCodes: ['cmm'],
    descriptors: new Int8Array([0, 127, 0, 0]),
  };

  const printingsBytes = encodePrintingsBinary(printingsIndex);
  const artBytes = encodeArtVectorsBinary(artVectorsIndex);
  const symBytes = encodeSetSymbolsBinary(setSymbolsIndex);

  const pSha = sha256(printingsBytes);
  const aSha = sha256(artBytes);
  const sSha = sha256(symBytes);

  const manifest: ScannerManifest = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    version: sha256(new TextEncoder().encode(`${pSha}:${aSha}:${sSha}`)).slice(0, 16),
    generatedAt: '2026-11-29T18:00:00.000Z',
    scryfallUpdatedAt: '2026-11-29T10:00:00.000Z',
    embedderModelId: 'test-v1',
    vectorDim: 4,
    setSymbolDim: 4,
    counts: { oracles: 1, printings: 1, artworks: 1, setSymbols: 1 },
    files: {
      printings: {
        path: SCANNER_ASSET_PATHS.printings,
        sha256: pSha,
        bytes: printingsBytes.byteLength,
      },
      artVectors: {
        path: SCANNER_ASSET_PATHS.artVectors,
        sha256: aSha,
        bytes: artBytes.byteLength,
      },
      setSymbols: {
        path: SCANNER_ASSET_PATHS.setSymbols,
        sha256: sSha,
        bytes: symBytes.byteLength,
      },
    },
  };

  return {
    scryfallId,
    oracleId,
    printingsIndex,
    manifest,
    printingsBytes,
    artBytes,
    symBytes,
  };
}

describe('Phase 2 — Dexie v3 Schema, Lazy Scanner Asset Sync & Live Scryfall Pricing', () => {
  const dbsToClean: MtgCardDatabase[] = [];
  const rawNamesToClean: string[] = [];

  function createTestDb(label: string): MtgCardDatabase {
    const db = new MtgCardDatabase(`r99-p2-${label}-${Math.random().toString(36).slice(2)}`);
    dbsToClean.push(db);
    return db;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (dbsToClean.length > 0) {
      const db = dbsToClean.pop()!;
      db.close();
      await db.delete();
    }
    while (rawNamesToClean.length > 0) {
      const name = rawNamesToClean.pop()!;
      await Dexie.delete(name);
    }
  });

  it('upgrades an existing Dexie v2 database to v3 cleanly while preserving all decks and collection entries', async () => {
    const dbName = `r99-v2-upgrade-${Math.random().toString(36).slice(2)}`;
    rawNamesToClean.push(dbName);

    // Seed a legacy v2 database exactly matching pre-Phase-2 schema
    const legacyDb = new Dexie(dbName);
    legacyDb.version(1).stores({
      catalogSnapshots: 'id',
      meta: 'key',
      decks: 'id, name, updatedAt',
      collection: 'cardId',
    });
    legacyDb.version(2).stores({
      catalogSnapshots: 'id',
      meta: 'key',
      decks: 'id, name, updatedAt, ownerUid, syncStatus, deletedAt',
      collection: 'cardId',
      cardlists: 'id, name, listType, updatedAt, ownerUid, syncStatus, deletedAt',
      syncMeta: 'key',
    });

    await legacyDb.open();
    await legacyDb.table('decks').put({
      id: 'deck-legacy-1',
      name: 'Korvold Treasure',
      commanderIds: ['cmd-1'],
      mainboard: { 'sol-1': 1 },
      sideboard: {},
      visibility: 'private',
      syncStatus: 'local',
      revision: 1,
      ownerUid: null,
      deletedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-02T00:00:00.000Z',
    });
    await legacyDb.table('collection').put({
      cardId: 'sol-1',
      quantity: 3,
      updatedAt: '2026-11-01T00:00:00.000Z',
    });
    legacyDb.close();

    // Reopen with v3 MtgCardDatabase
    const upgraded = new MtgCardDatabase(dbName);
    dbsToClean.push(upgraded);
    await upgraded.open();

    const preservedDeck = await upgraded.decks.get('deck-legacy-1');
    const preservedCol = await upgraded.collection.get('sol-1');
    expect(preservedDeck?.name).toBe('Korvold Treasure');
    expect(preservedCol?.quantity).toBe(3);

    // New v3 tables are ready to read/write
    expect(await upgraded.scannerBlobs.count()).toBe(0);
    expect(await upgraded.printingsCache.count()).toBe(0);
    expect(await upgraded.scanHistory.count()).toBe(0);
  });

  it('syncs scanner shards lazily, uses per-shard SHA-256 diffing, handles offline fallback, and rejects corrupted data', async () => {
    const db = createTestDb('assets');
    let current = buildSampleShards(1.25);
    const requestedUrls: string[] = [];

    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('scanner-manifest.json')) {
        return new Response(JSON.stringify(current.manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('scanner-printings.bin')) {
        return new Response(new Uint8Array(current.printingsBytes), { status: 200 });
      }
      if (url.includes('scanner-art-vectors.bin')) {
        return new Response(new Uint8Array(current.artBytes), { status: 200 });
      }
      if (url.includes('scanner-set-symbols.bin')) {
        return new Response(new Uint8Array(current.symBytes), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const progressEvents: ScannerAssetProgress[] = [];

    // 0. SPA HTML fallback (e.g. Cloudflare Pages before R2 is configured) produces a clean user-facing error
    const htmlFallbackFetch = vi.fn(async () =>
      new Response('<!doctype html><html><body>Ripple99</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
    ) as unknown as typeof fetch;
    await expect(
      syncScannerAssets({
        db: createTestDb('html-fallback'),
        baseUrl: '/scanner-data',
        fetchImpl: htmlFallbackFetch,
      }),
    ).rejects.toThrow(/Card scanner data is not available on this server yet/i);

    // 1. Cold start: downloads manifest + all 3 shards
    const first = await syncScannerAssets({
      db,
      baseUrl: 'https://pub-test.r2.dev',
      fetchImpl: mockFetch,
      onProgress: (p) => progressEvents.push(p),
    });
    expect(first.fromCache).toBe(false);
    expect(first.printingsIndex.collectorNumbers).toEqual(['690★']);
    expect(first.artVectorsIndex.vectorDim).toBe(4);
    expect(first.setSymbolsIndex.setCodes).toEqual(['cmm']);
    expect(requestedUrls).toHaveLength(4);
    expect(progressEvents.some((e) => e.stage === 'ready' && e.progressPercent === 100)).toBe(true);

    // 2. Warm repeat visit: checks manifest ONLY -> 0 shard downloads!
    requestedUrls.length = 0;
    const second = await syncScannerAssets({
      db,
      baseUrl: 'https://pub-test.r2.dev',
      fetchImpl: mockFetch,
    });
    expect(second.fromCache).toBe(true);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('scanner-manifest.json');

    // 3. Partial update: only printings prices changed -> downloads ONLY scanner-printings.bin!
    current = buildSampleShards(2.5);
    requestedUrls.length = 0;
    const third = await syncScannerAssets({
      db,
      baseUrl: 'https://pub-test.r2.dev',
      fetchImpl: mockFetch,
    });
    expect(third.fromCache).toBe(false);
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('scanner-manifest.json');
    expect(requestedUrls[1]).toContain('scanner-printings.bin');
    expect(third.printingsIndex.priceUsdCents[0]).toBe(250);

    // 4. Offline fallback: manifest fetch fails -> returns valid cached shards seamlessly!
    const offlineFetch = vi.fn(async () => {
      throw new Error('Network offline');
    }) as unknown as typeof fetch;
    const offlineRes = await syncScannerAssets({
      db,
      baseUrl: 'https://pub-test.r2.dev',
      fetchImpl: offlineFetch,
    });
    expect(offlineRes.fromCache).toBe(true);
    expect(offlineRes.printingsIndex.priceUsdCents[0]).toBe(250);

    // 5. Integrity check: corrupted shard bytes are rejected cleanly
    await clearScannerAssetCache(db);
    const corruptFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      if (url.includes('scanner-manifest.json')) {
        return new Response(JSON.stringify(current.manifest), { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), { status: 200 });
    }) as unknown as typeof fetch;
    await expect(
      syncScannerAssets({ db, baseUrl: 'https://pub-test.r2.dev', fetchImpl: corruptFetch }),
    ).rejects.toThrow(/Integrity check failed/);
  });

  it('fetches live Scryfall printings/prices with >=100ms polite rate limiting, deduplication, pagination, and 24h caching', async () => {
    const db = createTestDb('pricing');
    const client = new ScryfallPrintingsClient();
    const callTimestamps: number[] = [];
    const callUrls: string[] = [];

    const oracleId = '11223344-5566-4778-899a-bbccddeeff00';
    const scryfallId1 = 'a1b2c3d4-e5f6-4789-abcd-0123456789ef';
    const scryfallId2 = 'b1b2c3d4-e5f6-4789-abcd-0123456789ef';

    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      callTimestamps.push(Date.now());
      callUrls.push(url);

      if (url.includes('/cards/cmm/690')) {
        return new Response(
          JSON.stringify({
            id: scryfallId1,
            oracle_id: oracleId,
            name: 'Sol Ring',
            set: 'cmm',
            set_name: 'Commander Masters',
            collector_number: '690★',
            released_at: '2023-08-04',
            border_color: 'borderless',
            frame: '2015',
            frame_effects: ['showcase'],
            finishes: ['nonfoil', 'foil'],
            legalities: { commander: 'legal' },
            prices: { usd: '18.50', usd_foil: '31.25', usd_etched: null },
            image_uris: {
              normal: 'https://cards.scryfall.io/normal/front/sol-690.jpg',
              small: 'https://cards.scryfall.io/small/front/sol-690.jpg',
            },
          }),
          { status: 200 },
        );
      }

      if (url.includes('cards/search') && !url.includes('page=2')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            has_more: true,
            next_page: 'https://api.scryfall.com/cards/search?page=2',
            data: [
              {
                id: scryfallId1,
                oracle_id: oracleId,
                name: 'Sol Ring',
                set: 'cmm',
                set_name: 'Commander Masters',
                collector_number: '690★',
                finishes: ['nonfoil', 'foil'],
                legalities: { commander: 'legal' },
                prices: { usd: '18.50', usd_foil: '31.25' },
              },
            ],
          }),
          { status: 200 },
        );
      }

      if (url.includes('page=2')) {
        return new Response(
          JSON.stringify({
            object: 'list',
            has_more: false,
            data: [
              {
                id: scryfallId2,
                oracle_id: oracleId,
                name: 'Sol Ring',
                set: 'c21',
                set_name: 'Commander 2021',
                collector_number: '263',
                finishes: ['nonfoil'],
                legalities: { commander: 'legal' },
                prices: { usd: '1.15' },
              },
            ],
          }),
          { status: 200 },
        );
      }

      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    // 1. Concurrent single-printing lookups deduplicate into 1 request & URL-encode `690★`
    const [singleA, singleB] = await Promise.all([
      client.getPrintingDetails(
        { scryfallId: scryfallId1, oracleId, setCode: 'cmm', collectorNumber: '690★' },
        { db, fetchImpl: mockFetch, minIntervalMs: 15 },
      ),
      client.getPrintingDetails(
        { scryfallId: scryfallId1, oracleId, setCode: 'cmm', collectorNumber: '690★' },
        { db, fetchImpl: mockFetch, minIntervalMs: 15 },
      ),
    ]);
    expect(callUrls).toHaveLength(1);
    expect(callUrls[0]).toContain('690%E2%98%85');
    expect(singleA?.prices.usd).toBe(18.5);
    expect(singleA?.prices.usdFoil).toBe(31.25);
    expect(singleB?.scryfallId).toBe(scryfallId1);
    expect(getDefaultFinishForPrinting(singleA!)).toBe('nonfoil');
    expect(selectPriceForFinish(singleA!.prices, 'foil')).toBe(31.25);

    // 2. Full oracle printing list paginates across 2 pages & respects polite rate-limit spacing
    const [allA, allB] = await Promise.all([
      client.getAllPrintingsForOracle(oracleId, { db, fetchImpl: mockFetch, minIntervalMs: 15 }),
      client.getAllPrintingsForOracle(oracleId, { db, fetchImpl: mockFetch, minIntervalMs: 15 }),
    ]);
    expect(allA).toHaveLength(2);
    expect(allB).toHaveLength(2);
    expect(callUrls).toHaveLength(3); // 1 single + 2 paginated search pages

    // Verify polite spacing between every consecutive live Scryfall call
    for (let i = 1; i < callTimestamps.length; i++) {
      expect(callTimestamps[i]! - callTimestamps[i - 1]!).toBeGreaterThanOrEqual(10);
    }

    // Empty oracleId returns [] with 0 calls; empty target returns null
    expect(await client.getAllPrintingsForOracle('', { db, fetchImpl: mockFetch })).toEqual([]);
    expect(await client.getPrintingDetails({}, { db, fetchImpl: mockFetch })).toBeNull();

    // 3. Subsequent calls within 24h hit IndexedDB cache (0 network calls!)
    const cachedAll = await client.getAllPrintingsForOracle(oracleId, {
      db,
      fetchImpl: mockFetch,
    });
    expect(cachedAll).toHaveLength(2);
    expect(callUrls).toHaveLength(3);

    // 4. Instant offline fallback from binary index works with 0 network calls
    const sample = buildSampleShards(14.5);
    const localFallback = buildCachedPrintingInfoFromIndex(
      sample.printingsIndex,
      0,
      '2026-11-29T18:00:00.000Z',
    );
    expect(localFallback.name).toBe('Sol Ring');
    expect(localFallback.setCode).toBe('cmm');
    expect(localFallback.collectorNumber).toBe('690★');
    expect(localFallback.prices.usd).toBe(14.5);
    expect(localFallback.prices.usdFoil).toBe(29);
    expect(localFallback.prices.source).toBe('cached');
    expect(localFallback.treatmentLabels).toEqual(['Borderless']);
  });

  it('persists scanned printings into scanHistory and collection with accurate valuation totals', async () => {
    const db = createTestDb('history');
    const sample = buildSampleShards(10.0);
    const printing = buildCachedPrintingInfoFromIndex(
      sample.printingsIndex,
      0,
      '2026-11-29T18:00:00.000Z',
    );

    // Scan 2 copies of non-foil ($10 each) and 1 copy of foil ($20)
    await recordScannedPrinting(printing, 'nonfoil', {
      db,
      alsoSaveToCollection: true,
      nowIso: '2026-11-29T18:01:00.000Z',
    });
    await recordScannedPrinting(printing, 'nonfoil', {
      db,
      alsoSaveToCollection: true,
      nowIso: '2026-11-29T18:02:00.000Z',
    });
    await recordScannedPrinting(printing, 'foil', {
      db,
      alsoSaveToCollection: true,
      nowIso: '2026-11-29T18:03:00.000Z',
    });

    const history = await listScanHistory(db);
    expect(history).toHaveLength(2);
    expect(history[0]?.finish).toBe('foil'); // most recent first
    expect(history[1]?.quantity).toBe(2);

    const summary = summarizeScanHistory(history);
    expect(summary).toEqual({
      totalCards: 3,
      uniquePrintings: 2,
      totalUsd: 40,
      unpricedCount: 0,
    });

    // Collection entries preserved printing metadata cleanly
    const colRows = await db.collection.toArray();
    expect(colRows).toHaveLength(2);
    const foilCol = colRows.find((c) => c.finish === 'foil');
    expect(foilCol?.setCode).toBe('cmm');
    expect(foilCol?.foilQuantity).toBe(1);

    // Positive quantity update & etched finish + unpriced summary edge cases
    await updateScanHistoryQuantity(history[1]!.id, 5, db);
    const updatedHist = await listScanHistory(db);
    expect(updatedHist.find((h) => h.id === history[1]!.id)?.quantity).toBe(5);
    expect(
      summarizeScanHistory([{ ...history[0]!, priceUsd: null, quantity: 2 }]),
    ).toEqual({ totalCards: 2, uniquePrintings: 1, totalUsd: 0, unpricedCount: 2 });

    // Adjusting quantity to 0 removes the entry
    await updateScanHistoryQuantity(history[0]!.id, 0, db);
    expect(await listScanHistory(db)).toHaveLength(1);

    await clearScanHistory(db);
    expect(await listScanHistory(db)).toHaveLength(0);
  });
});
