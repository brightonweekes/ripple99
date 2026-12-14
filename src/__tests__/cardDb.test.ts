import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cardDb,
  clearCardCatalogCache,
  DEFAULT_CARD_DB_NAME,
  MANIFEST_KEY,
  MtgCardDatabase,
  SNAPSHOT_KEY,
  syncCardCatalog,
} from '../db/cardDb.js';
import {
  compactCardForDisk,
  type CompactCard,
  type DataManifest,
} from '../types/card.js';
import type { SyncStatusPayload } from '../types/search.js';

function makeManifest(version: string, cards: CompactCard[]): DataManifest {
  return {
    version,
    generatedAt: '2026-11-14T00:00:00.000Z',
    scryfallUpdatedAt: '2026-11-13T22:00:00.000Z',
    totalCards: cards.length,
    commanderCount: cards.filter((c) => c.isCommanderEligible).length,
    rawSizeBytes: JSON.stringify(cards).length,
    gzipSizeBytes: 100,
    brotliSizeBytes: 80,
    roleCounts: {
      ramp: 1,
      draw: 0,
      removal: 0,
      wipe: 0,
      tutor: 0,
      recursion: 0,
      protection: 0,
    },
    themeCounts: {},
  };
}

function makeSampleCard(id: string, name: string, isCommander = false): CompactCard {
  return {
    id,
    oracleId: `oracle-${id}`,
    name,
    manaCost: '{1}',
    cmc: 1,
    typeLine: isCommander ? 'Legendary Creature — Construct' : 'Artifact',
    oracleText: '{T}: Add {C}{C}.',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 1,
    priceUsd: 1.5,
    imageNormal: 'https://cards.scryfall.io/normal/front/sol.jpg',
    imageSmall: 'https://cards.scryfall.io/small/front/sol.jpg',
    layout: 'normal',
    isCommanderEligible: isCommander,
    roles: ['ramp'],
    themes: [],
  };
}

describe('cardDb IndexedDB Sync Service', () => {
  let sharedDb: MtgCardDatabase;

  beforeAll(() => {
    sharedDb = new MtgCardDatabase(`mtg-test-shared-${Math.random().toString(36).slice(2)}`);
  });

  beforeEach(async () => {
    await Promise.all([sharedDb.catalogSnapshots.clear(), sharedDb.meta.clear()]);
  });

  afterAll(async () => {
    sharedDb.close();
    await sharedDb.delete();
  });

  it('uses ripple99 as the default IndexedDB database name', () => {
    expect(DEFAULT_CARD_DB_NAME).toBe('ripple99');
    expect(cardDb.name).toBe('ripple99');
  });

  it('downloads catalog on cold start and reads from IndexedDB cache in <100ms on repeat visit', async () => {
    const db = sharedDb;
    const sampleCards = [
      makeSampleCard('1', 'Sol Ring'),
      makeSampleCard('2', 'Korvold, Fae-Cursed King', true),
    ];
    const manifest = makeManifest('v1-hash-abc', sampleCards);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (url.includes('/data/cards.min.json')) {
        return new Response(JSON.stringify(sampleCards), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    });

    const stages: SyncStatusPayload['stage'][] = [];
    const cold = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
      onProgress: (s) => stages.push(s.stage),
    });

    expect(cold.fromCache).toBe(false);
    expect(cold.cards).toHaveLength(2);
    expect(cold.manifest.version).toBe('v1-hash-abc');
    expect(stages).toContain('downloading-catalog');
    expect(stages).toContain('saving-cache');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toBe('/data/cards.min.json?v=v1-hash-abc');

    // Repeat visit: should fetch ONLY manifest.json and hit IndexedDB snapshot in <100ms
    fetchMock.mockClear();
    const warmStart = performance.now();
    const warm = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const warmElapsedMs = performance.now() - warmStart;

    expect(warm.fromCache).toBe(true);
    expect(warm.cards).toHaveLength(2);
    expect(warm.cards[1]!.name).toBe('Korvold, Fae-Cursed King');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/data/manifest.json');
    expect(warmElapsedMs).toBeLessThan(process.env.CI ? 250 : 100);
  });

  it('invalidates cache and downloads new catalog when manifest.version changes', async () => {
    const db = sharedDb;
    const cardsV1 = [makeSampleCard('1', 'Sol Ring')];
    const cardsV2 = [makeSampleCard('1', 'Sol Ring'), makeSampleCard('2', 'Arcane Signet')];

    let activeVersion = 'v1';
    let activeCards = cardsV1;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(makeManifest(activeVersion, activeCards)), {
          status: 200,
        });
      }
      return new Response(JSON.stringify(activeCards), { status: 200 });
    });

    const first = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(first.cards).toHaveLength(1);

    // Simulate nightly Scryfall update
    activeVersion = 'v2';
    activeCards = cardsV2;

    const second = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(second.fromCache).toBe(false);
    expect(second.cards).toHaveLength(2);
    expect(second.manifest.version).toBe('v2');

    const stored = await db.catalogSnapshots.get(SNAPSHOT_KEY);
    expect(stored?.version).toBe('v2');
    expect(stored?.cards).toHaveLength(2);
  });

  it('supports forceRefresh and clearCardCatalogCache', async () => {
    const db = sharedDb;
    const cards = [makeSampleCard('1', 'Sol Ring')];
    const manifest = makeManifest('v1', cards);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(JSON.stringify(cards), { status: 200 });
    });

    await syncCardCatalog({ db, fetchImpl: fetchMock as unknown as typeof fetch });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const forced = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
      forceRefresh: true,
    });
    expect(forced.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await clearCardCatalogCache(db);
    expect(await db.catalogSnapshots.get(SNAPSHOT_KEY)).toBeUndefined();
  });

  it('falls back to cached IndexedDB snapshot when offline, and throws if uncached', async () => {
    const db = sharedDb;
    const cards = [makeSampleCard('1', 'Sol Ring')];
    const manifest = makeManifest('v1', cards);

    const onlineFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(JSON.stringify(cards), { status: 200 });
    });

    await syncCardCatalog({ db, fetchImpl: onlineFetch as unknown as typeof fetch });

    const offlineFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch: network offline');
    });

    const offlineResult = await syncCardCatalog({
      db,
      fetchImpl: offlineFetch as unknown as typeof fetch,
    });
    expect(offlineResult.fromCache).toBe(true);
    expect(offlineResult.cards).toHaveLength(1);
    expect(offlineResult.manifest.version).toBe('v1');

    // Offline fallback without db.meta uses buildFallbackManifest cleanly
    await db.meta.clear();
    const noMetaOffline = await syncCardCatalog({
      db,
      fetchImpl: offlineFetch as unknown as typeof fetch,
    });
    expect(noMetaOffline.fromCache).toBe(true);
    expect(noMetaOffline.manifest.version).toBe('v1');
    expect(noMetaOffline.manifest.totalCards).toBe(1);

    // Non-2xx manifest response falls back to cache when present, and throws when uncached
    const http500Fetch = vi.fn(async () => new Response('Server error', { status: 500 }));
    const http500Fallback = await syncCardCatalog({
      db,
      fetchImpl: http500Fetch as unknown as typeof fetch,
    });
    expect(http500Fallback.fromCache).toBe(true);

    await clearCardCatalogCache(db);
    await expect(
      syncCardCatalog({
        db,
        fetchImpl: offlineFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/network offline/i);
    await expect(
      syncCardCatalog({
        db,
        fetchImpl: http500Fetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/500/);
  });

  it('hydrates slimmed disk cards (restoring omitted imageSmall on card and DFC faces)', async () => {
    const db = sharedDb;
    const esika: CompactCard = {
      ...makeSampleCard('esika-1', 'Esika, God of the Tree // The Prismatic Bridge', true),
      imageNormal: 'https://cards.scryfall.io/normal/front/a/b/esika.jpg',
      imageSmall: 'https://cards.scryfall.io/small/front/a/b/esika.jpg',
      artCrop: 'https://cards.scryfall.io/art_crop/front/a/b/esika.jpg',
      layout: 'modal_dfc',
      faces: [
        {
          name: 'Esika, God of the Tree',
          manaCost: '{1}{G}{G}',
          typeLine: 'Legendary Creature — God',
          oracleText: 'Vigilance',
          imageNormal: 'https://cards.scryfall.io/normal/front/a/b/esika.jpg',
          imageSmall: 'https://cards.scryfall.io/small/front/a/b/esika.jpg',
        },
        {
          name: 'The Prismatic Bridge',
          manaCost: '{W}{U}{B}{R}{G}',
          typeLine: 'Legendary Enchantment',
          oracleText: 'At the beginning of your upkeep...',
          imageNormal: 'https://cards.scryfall.io/normal/back/c/d/bridge.jpg',
          imageSmall: 'https://cards.scryfall.io/small/back/c/d/bridge.jpg',
        },
      ],
    };

    const serialized = [compactCardForDisk(esika)];
    expect(serialized[0]).not.toHaveProperty('artCrop');
    expect(serialized[0]).not.toHaveProperty('imageSmall');
    expect(serialized[0]!.faces![0]).not.toHaveProperty('imageSmall');

    const manifest = makeManifest('v-slim-1', [esika]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return new Response(JSON.stringify(serialized), { status: 200 });
    });

    const synced = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(synced.cards).toHaveLength(1);
    expect(synced.cards[0]!.imageSmall).toBe('https://cards.scryfall.io/small/front/a/b/esika.jpg');
    expect(synced.cards[0]!.faces![0]!.imageSmall).toBe(
      'https://cards.scryfall.io/small/front/a/b/esika.jpg',
    );
    expect(synced.cards[0]!.faces![1]!.imageSmall).toBe(
      'https://cards.scryfall.io/small/back/c/d/bridge.jpg',
    );

    const stored = await db.catalogSnapshots.get(SNAPSHOT_KEY);
    expect(stored?.cards[0]?.imageSmall).toBe('https://cards.scryfall.io/small/front/a/b/esika.jpg');
  });

  it('falls back immediately to cached snapshot when manifest check exceeds manifestTimeoutMs', async () => {
    const db = sharedDb;
    const cachedCard: CompactCard = {
      ...makeSampleCard('timeout-1', 'Sol Ring'),
      rEn: 0,
      rPay: 0,
      rFlg: 0,
    };
    const manifest = makeManifest('v-timeout-1', [cachedCard]);

    await db.catalogSnapshots.put({
      id: SNAPSHOT_KEY,
      version: 'v-timeout-1',
      savedAt: '2026-11-14T00:00:00.000Z',
      cards: [cachedCard],
    });
    await db.meta.put({ key: MANIFEST_KEY, value: manifest });

    const hangingFetch = vi.fn(
      () =>
        new Promise<Response>(() => {
          // Intentionally never settles to simulate lie-fi / stalled gateway
        }),
    );

    const t0 = performance.now();
    const res = await syncCardCatalog({
      db,
      fetchImpl: hangingFetch as unknown as typeof fetch,
      manifestTimeoutMs: 5,
    });
    const elapsed = performance.now() - t0;

    expect(res.fromCache).toBe(true);
    expect(res.manifest.version).toBe('v-timeout-1');
    expect(res.cards).toHaveLength(1);
    expect(res.cards[0]!.name).toBe('Sol Ring');
    expect(elapsed).toBeLessThan(500);
  });

  it('skips manifest fetch when navigator.onLine is false and valid cache exists without custom fetchImpl', async () => {
    const db = sharedDb;
    const cachedCard: CompactCard = {
      ...makeSampleCard('offline-1', 'Arcane Signet'),
      rEn: 0,
      rPay: 0,
      rFlg: 0,
    };
    const manifest = makeManifest('v-offline-nav', [cachedCard]);

    await db.catalogSnapshots.put({
      id: SNAPSHOT_KEY,
      version: 'v-offline-nav',
      savedAt: '2026-11-14T00:00:00.000Z',
      cards: [cachedCard],
    });
    await db.meta.put({ key: MANIFEST_KEY, value: manifest });

    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const res = await syncCardCatalog({ db });
      expect(res.fromCache).toBe(true);
      expect(res.cards).toHaveLength(1);
      expect(res.cards[0]!.name).toBe('Arcane Signet');
      expect(globalFetchSpy).not.toHaveBeenCalled();
    } finally {
      globalFetchSpy.mockRestore();
      if (originalDescriptor) {
        Object.defineProperty(globalThis.navigator, 'onLine', originalDescriptor);
      } else {
        delete (globalThis.navigator as unknown as Record<string, unknown>).onLine;
      }
    }
  });

  it('hydrates legacy cached snapshots missing imageSmall or precomputed Ripple masks, recovers empty cache, and streams progress', async () => {
    const db = sharedDb;
    const legacyCard = {
      ...makeSampleCard('legacy-1', 'Command Tower'),
    } as Record<string, unknown>;
    delete legacyCard.imageSmall;

    const manifest = makeManifest('v-legacy-1', [makeSampleCard('legacy-1', 'Command Tower')]);
    await db.catalogSnapshots.put({
      id: SNAPSHOT_KEY,
      version: 'v-legacy-1',
      savedAt: '2026-11-14T00:00:00.000Z',
      cards: [legacyCard as unknown as CompactCard],
    });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify(manifest), { status: 200 }));
    const res = await syncCardCatalog({
      db,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.fromCache).toBe(true);
    expect(res.cards[0]!.imageSmall).toBe('https://cards.scryfall.io/small/front/sol.jpg');
    expect(res.cards[0]!.rEn).toBe(0);
    expect(res.cards[0]!.rPay).toBe(0);
    expect(res.cards[0]!.rFlg).toBe(0);

    // Empty cached snapshot (0 cards) is treated as invalid and re-downloaded; trailing slash on baseUrl normalized
    await db.catalogSnapshots.put({
      id: SNAPSHOT_KEY,
      version: 'v-legacy-1',
      savedAt: '2026-11-14T00:00:00.000Z',
      cards: [],
    });
    const payloadStr = JSON.stringify([makeSampleCard('fresh-1', 'Sol Ring')]);
    const payloadBytes = new TextEncoder().encode(payloadStr);
    const streamFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      // Multi-chunk ReadableStream with Content-Length header
      const half = Math.floor(payloadBytes.length / 2);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payloadBytes.subarray(0, half));
          controller.enqueue(payloadBytes.subarray(half));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Length': String(payloadBytes.length) },
      });
    });
    const progressPercents: number[] = [];
    const recovered = await syncCardCatalog({
      db,
      baseUrl: '/custom-base/',
      fetchImpl: streamFetch as unknown as typeof fetch,
      onProgress: (p) => progressPercents.push(p.progressPercent),
    });
    expect(recovered.fromCache).toBe(false);
    expect(recovered.cards).toHaveLength(1);
    expect(String(streamFetch.mock.calls[0]![0])).toBe('/custom-base/data/manifest.json');
    expect(progressPercents.some((pct) => pct > 0)).toBe(true);

    // Non-2xx cards.min.json response after manifest version bump throws
    const badCardsFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/data/manifest.json')) {
        return new Response(JSON.stringify(makeManifest('v-broken-cards', [makeSampleCard('1', 'X')])), { status: 200 });
      }
      return new Response('Bad Gateway', { status: 502 });
    });
    await expect(
      syncCardCatalog({ db, fetchImpl: badCardsFetch as unknown as typeof fetch }),
    ).rejects.toThrow(/502/);
  });
});
