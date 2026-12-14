import 'fake-indexeddb/auto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeCollectionValuation,
  loadCachedPrintingsMapForItems,
  refreshCollectionPricesFromScryfall,
  resolveItemUnitPriceUsd,
} from '../collections/pricingService.js';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  batchUpsertCollectionItems,
  buildCollectionItemFromCompactCard,
  buildCollectionItemFromPrinting,
  clearCloudCollectionsForOwner,
  computeAllOwnedSummary,
  createCollection,
  deleteCollectionPermanently,
  ensureDefaultCollection,
  getCollection,
  getCollectionOracleIdIndex,
  isUntouchedDefaultCollection,
  listCollectionItems,
  listCollections,
  moveOrCopyCollectionItems,
  recalculateCollectionSummary,
  setCollectionItemQuantity,
  softDeleteCollection,
  updateCollectionItem,
  updateCollectionMetadata,
  upsertCollectionItem,
} from '../db/collectionDb.js';
import type { CompactCard } from '../types/card.js';
import { ALL_OWNED_COLLECTION_ID } from '../types/collection.js';
import type { ScryfallPrintingInfo } from '../types/scanner.js';

function makeCompactCard(overrides: Partial<CompactCard> = {}): CompactCard {
  return {
    id: 'card-sol',
    oracleId: 'ora-sol-ring',
    name: 'Sol Ring',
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
    themes: ['artifacts'],
    ...overrides,
  };
}

function makePrinting(overrides: Partial<ScryfallPrintingInfo> = {}): ScryfallPrintingInfo {
  return {
    scryfallId: '11111111-1111-1111-1111-111111111111',
    oracleId: 'ora-rhystic',
    name: 'Rhystic Study',
    setCode: 'wot',
    setName: 'Wilds of Eldraine: Enchanting Tales',
    collectorNumber: '25',
    releasedAt: '2023-09-08',
    borderColor: 'borderless',
    frame: '2015',
    frameEffects: ['showcase'],
    finishes: ['nonfoil', 'foil'],
    treatmentLabels: ['Borderless', 'Showcase'],
    imageNormal: '',
    imageSmall: '',
    commanderLegal: true,
    prices: {
      usd: 42.5,
      usdFoil: 115.0,
      usdEtched: null,
      currency: 'USD',
      source: 'live',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    ...overrides,
  };
}

describe('collectionDb & pricingService', () => {
  let sharedDb: MtgCardDatabase;

  beforeAll(() => {
    sharedDb = new MtgCardDatabase(`mtg-col-shared-${Math.random().toString(36).slice(2)}`);
  });

  beforeEach(async () => {
    await Promise.all([
      sharedDb.collections.clear(),
      sharedDb.collectionItems.clear(),
      sharedDb.collectionChunkState.clear(),
      sharedDb.printingsCache.clear(),
    ]);
  });

  afterAll(async () => {
    sharedDb.close();
    await sharedDb.delete();
  });

  it('creates default collection, manages hybrid printing + Oracle items, and computes All Owned rollup excluding wishlists', async () => {
    const db = sharedDb;

    const main = await ensureDefaultCollection({}, db);
    expect(main.name).toBe('My Collection');
    expect(main.isDefault).toBe(true);
    expect(main.countsAsOwned).toBe(true);
    expect(isUntouchedDefaultCollection(main)).toBe(true);

    const trade = await createCollection({ name: 'Trade Binder', kind: 'trade' }, db);
    expect(trade.countsAsOwned).toBe(true);

    const wish = await createCollection({ name: 'Dream Wishlist', kind: 'wishlist' }, db);
    expect(wish.countsAsOwned).toBe(false);

    // Add printing-specific foil Rhystic Study ($115) and Oracle-level Sol Ring ($1.50) to My Collection
    const rhysticPrinting = makePrinting();
    const solCard = makeCompactCard();

    await upsertCollectionItem(main.id, buildCollectionItemFromPrinting(rhysticPrinting, 'foil', 1), db);
    const res2 = await upsertCollectionItem(
      main.id,
      buildCollectionItemFromCompactCard(solCard, 'nonfoil', 2),
      db,
    );

    expect(res2?.collection.totalCards).toBe(3);
    expect(res2?.collection.uniqueItems).toBe(2);
    expect(res2?.collection.estimatedUsd).toBe(118); // 115 + 2 * 1.5
    expect(isUntouchedDefaultCollection(res2!.collection)).toBe(false);

    // Add 1 nonfoil Rhystic Study ($42.50) to Trade Binder
    await upsertCollectionItem(
      trade.id,
      buildCollectionItemFromPrinting(rhysticPrinting, 'nonfoil', 1),
      db,
    );

    // Add $500 card to Wishlist (must NOT inflate All Owned!)
    await upsertCollectionItem(
      wish.id,
      {
        oracleId: 'ora-cradle',
        name: "Gaea's Cradle",
        priceUsd: 800,
        quantityDelta: 1,
      },
      db,
    );

    const allCollections = await listCollections(db);
    const ownedSummary = computeAllOwnedSummary(allCollections);
    expect(ownedSummary.totalCards).toBe(4);
    expect(ownedSummary.estimatedUsd).toBe(160.5); // 118 + 42.5

    const allOwnedItems = await listCollectionItems(ALL_OWNED_COLLECTION_ID, {}, db);
    expect(allOwnedItems).toHaveLength(3); // excludes wishlist

    // Verify Oracle index for Search Worker
    const oracleIndex = await getCollectionOracleIdIndex({}, db);
    expect(oracleIndex.allOwnedOracleIds.sort()).toEqual(['ora-rhystic', 'ora-sol-ring']);
    expect(oracleIndex.ownedCountsByOracleId['ora-rhystic']).toBe(2);
    expect(oracleIndex.ownedCountsByOracleId['ora-sol-ring']).toBe(2);
    expect(oracleIndex.oracleIdsByCollection[wish.id]).toEqual(['ora-cradle']);
  });

  it('supports finish/printing updates, tombstones, move/copy between collections, and dirty bucket tracking', async () => {
    const db = sharedDb;
    const main = await ensureDefaultCollection({}, db);
    const trade = await createCollection({ name: 'Trades', kind: 'trade' }, db);

    const printing = makePrinting();
    const added = await upsertCollectionItem(
      main.id,
      buildCollectionItemFromPrinting(printing, 'nonfoil', 2),
      db,
    );
    const oldKey = added!.item.itemKey;

    // Switching finish migrates key & tombstones old key
    const afterFinish = await updateCollectionItem(
      main.id,
      oldKey,
      { finish: 'foil', priceUsd: 115 },
      db,
    );
    expect(afterFinish?.totalCards).toBe(2);
    expect(afterFinish?.uniqueItems).toBe(1);
    expect(afterFinish?.estimatedUsd).toBe(230);

    const allWithDeleted = await listCollectionItems(main.id, { includeDeleted: true }, db);
    expect(allWithDeleted.some((i) => i.itemKey === oldKey && Boolean(i.deletedAt))).toBe(true);

    const activeItems = await listCollectionItems(main.id, {}, db);
    expect(activeItems).toHaveLength(1);
    const foilKey = activeItems[0]!.itemKey;

    // Move item to Trade Binder
    const moved = await moveOrCopyCollectionItems(main.id, trade.id, [foilKey], 'move', db);
    expect(moved.movedCount).toBe(1);

    const mainAfterMove = await getCollection(main.id, db);
    const tradeAfterMove = await getCollection(trade.id, db);
    expect(mainAfterMove?.totalCards).toBe(0);
    expect(tradeAfterMove?.totalCards).toBe(2);
    expect(tradeAfterMove?.estimatedUsd).toBe(230);

    // Dirty chunks recorded
    const dirtyChunks = await db.collectionChunkState.where('dirty').equals(1).toArray();
    expect(dirtyChunks.length).toBeGreaterThanOrEqual(2);

    // Soft-delete quantity to 0
    await setCollectionItemQuantity(trade.id, foilKey, 0, db);
    const tradeAfterZero = await getCollection(trade.id, db);
    expect(tradeAfterZero?.totalCards).toBe(0);

    // Metadata update & soft-delete collection
    await updateCollectionMetadata(trade.id, { name: 'Foil Trades', visibility: 'friends' }, db);
    const renamed = await getCollection(trade.id, db);
    expect(renamed?.name).toBe('Foil Trades');
    expect(renamed?.visibility).toBe('friends');

    await softDeleteCollection(trade.id, db);
    const visibleCols = await listCollections(db);
    expect(visibleCols.some((c) => c.id === trade.id)).toBe(false);

    // Additional edge cases: copy mode, key-collision merge, same-key note clear, tombstone revival,
    // permanent delete, listCollections filters, and missing-ID guards
    const binderA = await createCollection({ name: 'Binder A', kind: 'collection' }, db);
    const binderB = await createCollection({ name: 'Binder B', kind: 'trade' }, db);
    const nf = await upsertCollectionItem(
      binderA.id,
      buildCollectionItemFromPrinting(printing, 'nonfoil', 1),
      db,
    );
    const fl = await upsertCollectionItem(
      binderA.id,
      buildCollectionItemFromPrinting(printing, 'foil', 2),
      db,
    );
    // Changing nonfoil -> foil collides with existing foil key and merges quantities (1 + 2 = 3)
    const merged = await updateCollectionItem(binderA.id, nf!.item.itemKey, { finish: 'foil' }, db);
    expect(merged?.totalCards).toBe(3);
    expect(merged?.uniqueItems).toBe(1);

    // Same-key update: set note then clear note with ''
    await updateCollectionItem(binderA.id, fl!.item.itemKey, { note: 'Keep' }, db);
    await updateCollectionItem(binderA.id, fl!.item.itemKey, { note: '' }, db);
    const afterNoteClear = await listCollectionItems(binderA.id, {}, db);
    expect(afterNoteClear[0]?.note).toBeUndefined();

    // Copy mode leaves source untouched; same source/target is a no-op
    const copied = await moveOrCopyCollectionItems(binderA.id, binderB.id, [fl!.item.itemKey], 'copy', db);
    expect(copied.movedCount).toBe(1);
    expect((await getCollection(binderA.id, db))?.totalCards).toBe(3);
    expect((await getCollection(binderB.id, db))?.totalCards).toBe(3);
    expect((await moveOrCopyCollectionItems(binderA.id, binderA.id, [fl!.item.itemKey], 'move', db)).movedCount).toBe(0);

    // Batch upsert: empty inputs, blank oracle skipped, 120-char note cap, tombstone revival
    await setCollectionItemQuantity(binderB.id, fl!.item.itemKey, 0, db);
    await batchUpsertCollectionItems(
      binderB.id,
      [
        { oracleId: '   ', name: 'Blank', quantityDelta: 1 },
        {
          ...buildCollectionItemFromPrinting(printing, 'foil', 2),
          note: 'x'.repeat(160),
        },
      ],
      db,
    );
    const revivedItems = await listCollectionItems(binderB.id, {}, db);
    expect(revivedItems).toHaveLength(1);
    expect(revivedItems[0]!.quantity).toBe(2);
    expect(revivedItems[0]!.note?.length).toBe(120);

    // Permanent delete removes collection, items, and chunk states atomically
    await deleteCollectionPermanently(binderB.id, db);
    expect(await getCollection(binderB.id, db)).toBeUndefined();
    expect(await db.collectionItems.where('collectionId').equals(binderB.id).count()).toBe(0);
    expect(await recalculateCollectionSummary('missing-col', db)).toBeNull();
    expect(await updateCollectionItem('missing-col', 'k', { quantity: 1 }, db)).toBeNull();
    expect(await listCollections(db, { kind: 'trade' })).toEqual([]);
  });

  it('clears only cloud-owned collections on sign-out and refreshes printing prices via Scryfall batch API without dirtying chunks', async () => {
    const db = sharedDb;
    const localCol = await createCollection({ name: 'Guest Binder', ownerUid: null }, db);
    const cloudCol = await createCollection(
      { name: 'Cloud Binder', ownerUid: 'uid-alice', ownerHandle: 'alice' },
      db,
    );

    const scryId = '22222222-2222-2222-2222-222222222222';
    await batchUpsertCollectionItems(
      cloudCol.id,
      [
        {
          oracleId: 'ora-study',
          scryfallId: scryId,
          finish: 'foil',
          quantityDelta: 2,
          name: 'Rhystic Study',
          setCode: 'wot',
          collectorNumber: '25',
          priceUsd: 80,
          priceUpdatedAt: '2025-01-01T00:00:00.000Z',
        },
      ],
      db,
    );

    // Mark synced/clean before price refresh
    await db.collectionChunkState.where('collectionId').equals(cloudCol.id).modify({ dirty: 0 });
    await db.collections.update(cloudCol.id, { syncStatus: 'synced' });

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          object: 'list',
          data: [
            {
              id: scryId,
              oracle_id: 'ora-study',
              name: 'Rhystic Study',
              set: 'wot',
              set_name: 'Enchanting Tales',
              collector_number: '25',
              finishes: ['nonfoil', 'foil'],
              legalities: { commander: 'legal' },
              prices: { usd: '45.00', usd_foil: '125.50', usd_etched: null },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const refreshRes = await refreshCollectionPricesFromScryfall([cloudCol.id], {
      db,
      fetchImpl: mockFetch,
      minIntervalMs: 0,
      nowMs: Date.parse('2026-12-08T12:00:00.000Z'),
    });

    expect(refreshRes.requestedPrintings).toBe(1);
    expect(refreshRes.updatedPrintings).toBe(1);
    expect(refreshRes.updatedItems).toBe(1);

    const refreshedCol = await getCollection(cloudCol.id, db);
    expect(refreshedCol?.estimatedUsd).toBe(251); // 2 * 125.50
    expect(refreshedCol?.syncStatus).toBe('synced'); // NOT marked pending!

    const dirtyAfterRefresh = await db.collectionChunkState
      .where('collectionId')
      .equals(cloudCol.id)
      .filter((c) => c.dirty === 1)
      .toArray();
    expect(dirtyAfterRefresh).toHaveLength(0);

    // Valuation helper works cleanly offline + loadCachedPrintingsMapForItems & pricing edge cases
    const items = await listCollectionItems(cloudCol.id, {}, db);
    const val = computeCollectionValuation(items);
    expect(val.estimatedUsd).toBe(251);
    expect(resolveItemUnitPriceUsd(items[0]!)).toBe(125.5);

    const cachedPrintingsMap = await loadCachedPrintingsMapForItems(items, db);
    expect(cachedPrintingsMap.get(scryId)?.prices.usdFoil).toBe(125.5);
    // Oracle-level foil item does NOT inherit nonfoil catalog price
    expect(
      resolveItemUnitPriceUsd(
        { ...items[0]!, scryfallId: undefined, finish: 'foil', lastPriceUsd: null },
        { 'ora-study': makeCompactCard({ oracleId: 'ora-study', priceUsd: 40 }) },
      ),
    ).toBeNull();

    // Refresh edge cases: empty IDs, no stale items, pre-aborted signal, and HTTP error response
    expect((await refreshCollectionPricesFromScryfall([], { db })).requestedPrintings).toBe(0);
    const noStale = await refreshCollectionPricesFromScryfall([cloudCol.id], {
      db,
      fetchImpl: mockFetch,
      minIntervalMs: 0,
      nowMs: Date.parse('2026-12-08T12:00:00.000Z'),
    });
    expect(noStale.requestedPrintings).toBe(0);

    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const abortedRes = await refreshCollectionPricesFromScryfall([cloudCol.id], {
      db,
      fetchImpl: mockFetch,
      forceAll: true,
      signal: abortCtrl.signal,
      minIntervalMs: 0,
    });
    expect(abortedRes.aborted).toBe(true);

    const errFetch = vi.fn(async () => new Response('Rate limited', { status: 429 })) as unknown as typeof fetch;
    const errRes = await refreshCollectionPricesFromScryfall([cloudCol.id], {
      db,
      fetchImpl: errFetch,
      forceAll: true,
      minIntervalMs: 0,
    });
    expect(errRes.error).toBeTruthy();

    // Clear cloud copies leaves guest collection untouched
    const cleared = await clearCloudCollectionsForOwner('uid-alice', db);
    expect(cleared).toBe(1);
    const remaining = await listCollections(db);
    expect(remaining.map((c) => c.id)).toEqual([localCol.id]);
  });
});
