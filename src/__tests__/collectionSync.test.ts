import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  mergeChunkItemsLWW,
  resolveCollectionConflict,
  unpackSharedCollectionChunks,
} from '../cloud/collectionSync.js';
import { CloudSyncEngine } from '../cloud/syncEngine.js';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  createCollection,
  ensureDefaultCollection,
  getCollection,
  listCollectionItems,
  listCollections,
  updateCollectionMetadata,
  upsertCollectionItem,
} from '../db/collectionDb.js';
import type { CloudProvider, PushResult } from '../types/cloud.js';
import type {
  CloudCollectionChunkRecord,
  CloudCollectionRecord,
  FriendCollectionSummary,
} from '../types/collection.js';

function createInMemoryCloudProvider(): CloudProvider & {
  collections: Map<string, CloudCollectionRecord>;
  chunks: Map<string, CloudCollectionChunkRecord>;
  friendCollections: Map<string, FriendCollectionSummary[]>;
} {
  const collections = new Map<string, CloudCollectionRecord>();
  const chunks = new Map<string, CloudCollectionChunkRecord>();
  const friendCollections = new Map<string, FriendCollectionSummary[]>();
  let clockTick = 0;
  const nextIso = () => new Date(Date.parse('2026-12-10T12:00:00.000Z') + ++clockTick * 1000).toISOString();

  return {
    collections,
    chunks,
    friendCollections,
    isConfigured: () => true,
    onAuthStateChanged: () => () => {},
    signUpWithEmail: async () => {
      throw new Error('not used');
    },
    signInWithEmail: async () => {
      throw new Error('not used');
    },
    signInWithGoogle: async () => {
      throw new Error('not used');
    },
    resendVerificationEmail: async () => {},
    reloadUser: async () => null,
    sendPasswordReset: async () => {},
    signOut: async () => {},
    getMyProfile: async () => null,
    claimHandle: async () => {
      throw new Error('not used');
    },
    pullDecksSince: async () => [],
    pushDeck: async (d) => ({ status: 'synced', record: { ...d, revision: d.revision + 1 } }),
    pullCardListsSince: async () => [],
    pushCardList: async (l) => ({ status: 'synced', record: { ...l, revision: l.revision + 1 } }),
    getSharedDeckById: async () => null,
    listFriendships: async () => [],
    sendFriendRequestByHandle: async () => {
      throw new Error('not used');
    },
    acceptFriendRequest: async () => {},
    removeFriendship: async () => {},
    getFriendDecks: async () => [],
    getFriendCollections: async (uid) => friendCollections.get(uid) ?? [],
    deleteAccountAndData: async () => {},

    pullCollectionsSince: async (uid, sinceIso) => {
      return Array.from(collections.values()).filter(
        (c) => c.ownerUid === uid && (!sinceIso || c.updatedAt > sinceIso),
      );
    },
    pushCollectionHeader: async (
      col,
      expectedRev,
    ): Promise<PushResult<CloudCollectionRecord>> => {
      const existing = collections.get(col.id);
      if (existing && (expectedRev === 0 || existing.revision !== expectedRev)) {
        return { status: 'conflict', serverRecord: existing };
      }
      const next: CloudCollectionRecord = {
        ...col,
        revision: expectedRev + 1,
        updatedAt: nextIso(),
      };
      collections.set(col.id, next);
      return { status: 'synced', record: next };
    },
    pullCollectionChunksSince: async (collectionId, sinceIso) => {
      return Array.from(chunks.values()).filter(
        (ch) => ch.collectionId === collectionId && (!sinceIso || ch.updatedAt > sinceIso),
      );
    },
    pushCollectionChunk: async (
      chunk,
      expectedRev,
    ): Promise<PushResult<CloudCollectionChunkRecord>> => {
      const key = `${chunk.collectionId}:${chunk.bucket}`;
      const existing = chunks.get(key);
      if (existing && (expectedRev === 0 || existing.revision !== expectedRev)) {
        return { status: 'conflict', serverRecord: existing };
      }
      const next: CloudCollectionChunkRecord = {
        ...chunk,
        revision: expectedRev + 1,
        updatedAt: nextIso(),
      };
      chunks.set(key, next);
      return { status: 'synced', record: next };
    },
    getSharedCollectionById: async (collectionId) => {
      const col = collections.get(collectionId);
      if (!col || col.deletedAt) return null;
      const colChunks = Array.from(chunks.values()).filter((c) => c.collectionId === collectionId);
      return { collection: col, chunks: colChunks };
    },
  };
}

describe('Chunked Collection Cloud Sync (CRDT LWW multi-device merge)', () => {
  let phoneDb: MtgCardDatabase;
  let laptopDb: MtgCardDatabase;

  beforeAll(() => {
    const suffix = Math.random().toString(36).slice(2);
    phoneDb = new MtgCardDatabase(`mtg-col-sync-phone-${suffix}`);
    laptopDb = new MtgCardDatabase(`mtg-col-sync-laptop-${suffix}`);
  });

  beforeEach(async () => {
    await Promise.all([
      phoneDb.collections.clear(),
      phoneDb.collectionItems.clear(),
      phoneDb.collectionChunkState.clear(),
      phoneDb.syncMeta.clear(),
      laptopDb.collections.clear(),
      laptopDb.collectionItems.clear(),
      laptopDb.collectionChunkState.clear(),
      laptopDb.syncMeta.clear(),
    ]);
  });

  afterAll(async () => {
    phoneDb.close();
    laptopDb.close();
    await Promise.all([phoneDb.delete(), laptopDb.delete()]);
  });

  it('syncs collections across two devices, skips untouched empty default, and auto-merges concurrent offline scans via LWW', async () => {
    const cloud = createInMemoryCloudProvider();

    const phoneEngine = new CloudSyncEngine({
      provider: cloud,
      db: phoneDb,
      resolveCardsByIds: async () => ({}),
    });
    const laptopEngine = new CloudSyncEngine({
      provider: cloud,
      db: laptopDb,
      resolveCardsByIds: async () => ({}),
    });

    // Empty untouched default collection should NOT be uploaded on sync
    const emptyDefault = await ensureDefaultCollection({}, phoneDb);
    await phoneEngine.syncAll('uid-alice', 'alice');
    expect(cloud.collections.has(emptyDefault.id)).toBe(false);

    // Phone scans a card into My Collection and syncs
    await upsertCollectionItem(
      emptyDefault.id,
      {
        oracleId: 'ora-sol',
        scryfallId: '11111111-1111-1111-1111-111111111111',
        finish: 'foil',
        quantityDelta: 1,
        setCode: 'cmm',
        collectorNumber: '410',
        name: 'Sol Ring',
        priceUsd: 8.5,
      },
      phoneDb,
    );

    const push1 = await phoneEngine.syncAll('uid-alice', 'alice');
    expect(push1.errors).toEqual([]);
    expect(push1.pushedCount).toBe(1);
    expect(cloud.collections.get(emptyDefault.id)?.totalCards).toBe(1);
    expect(cloud.chunks.size).toBe(1); // Only 1 dirty bucket written!

    // Laptop signs in and pulls My Collection
    const pull1 = await laptopEngine.syncAll('uid-alice', 'alice');
    expect(pull1.errors).toEqual([]);
    expect(pull1.pulledCount).toBe(1);

    const laptopItems1 = await listCollectionItems(emptyDefault.id, {}, laptopDb);
    expect(laptopItems1).toHaveLength(1);
    expect(laptopItems1[0]?.name).toBe('Sol Ring');

    // Now BOTH devices go offline and scan different cards into the SAME collection!
    await upsertCollectionItem(
      emptyDefault.id,
      {
        oracleId: 'ora-rhystic',
        scryfallId: '22222222-2222-2222-2222-222222222222',
        finish: 'nonfoil',
        quantityDelta: 1,
        setCode: 'wot',
        collectorNumber: '25',
        name: 'Rhystic Study',
        priceUsd: 45,
      },
      phoneDb,
    );

    await upsertCollectionItem(
      emptyDefault.id,
      {
        oracleId: 'ora-dockside',
        scryfallId: '33333333-3333-3333-3333-333333333333',
        finish: 'nonfoil',
        quantityDelta: 2,
        setCode: '2x2',
        collectorNumber: '107',
        name: 'Dockside Extortionist',
        commanderLegal: false,
        priceUsd: 25,
      },
      laptopDb,
    );

    // Phone syncs first, then Laptop syncs (auto-merging chunks without losing either card!)
    const phoneSync2 = await phoneEngine.syncAll('uid-alice', 'alice');
    expect(phoneSync2.conflicts).toEqual([]);

    const laptopSync2 = await laptopEngine.syncAll('uid-alice', 'alice');
    expect(laptopSync2.errors).toEqual([]);
    expect(laptopSync2.conflicts).toEqual([]);

    // Phone pulls again to get Laptop's card
    await phoneEngine.syncAll('uid-alice', 'alice');

    const finalPhoneItems = await listCollectionItems(emptyDefault.id, {}, phoneDb);
    const finalLaptopItems = await listCollectionItems(emptyDefault.id, {}, laptopDb);

    expect(finalPhoneItems.map((i) => i.name).sort()).toEqual([
      'Dockside Extortionist',
      'Rhystic Study',
      'Sol Ring',
    ]);
    expect(finalLaptopItems.map((i) => i.name).sort()).toEqual([
      'Dockside Extortionist',
      'Rhystic Study',
      'Sol Ring',
    ]);

    const finalCol = await getCollection(emptyDefault.id, laptopDb);
    expect(finalCol?.totalCards).toBe(4);
    expect(finalCol?.estimatedUsd).toBe(103.5); // 8.5 + 45 + 2*25

    // Verify AccountExportBundle includes collections & collectionItems
    const extraWish = await createCollection({ name: 'Wishlist', kind: 'wishlist' }, laptopDb);
    expect((await listCollections(laptopDb)).length).toBe(2);
    const bundle = await laptopEngine.buildAccountExportBundle({
      uid: 'uid-alice',
      handle: 'alice',
      handleLower: 'alice',
      displayName: 'Alice',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.collections?.some((c) => c.id === emptyDefault.id)).toBe(true);
    expect(bundle.collections?.some((c) => c.id === extraWish.id)).toBe(true);
    expect(bundle.collectionItems?.length).toBe(3);
  });

  it('resolves same-bucket LWW timestamp ties, metadata conflicts (keep-cloud/keep-local/keep-both), and unpacks shared chunks', async () => {
    // 1. Direct LWW merge: newer timestamp wins; on exact tie, active beats deleted & higher qty beats lower qty
    const sameTs = '2026-12-10T12:00:00.000Z';
    const merged = mergeChunkItemsLWW(
      'col-lww',
      0,
      [
        {
          id: 'col-lww::k-tie-qty',
          collectionId: 'col-lww',
          itemKey: 'k-tie-qty',
          bucket: 0,
          oracleId: 'ora-1',
          finish: 'nonfoil',
          quantity: 1,
          name: 'Sol Ring',
          commanderLegal: true,
          lastPriceUsd: 1,
          addedAt: sameTs,
          updatedAt: sameTs,
          deletedAt: null,
        },
        {
          id: 'col-lww::k-tie-del',
          collectionId: 'col-lww',
          itemKey: 'k-tie-del',
          bucket: 0,
          oracleId: 'ora-2',
          finish: 'nonfoil',
          quantity: 0,
          name: 'Arcane Signet',
          commanderLegal: true,
          lastPriceUsd: 1,
          addedAt: sameTs,
          updatedAt: sameTs,
          deletedAt: sameTs,
        },
      ],
      {
        'k-tie-qty': { o: 'ora-1', f: 'nonfoil', q: 4, nm: 'Sol Ring', cl: true, u: sameTs },
        'k-tie-del': { o: 'ora-2', f: 'nonfoil', q: 1, nm: 'Arcane Signet', cl: true, u: sameTs },
      },
    );
    expect(merged.mergedLocalItems.find((i) => i.itemKey === 'k-tie-qty')?.quantity).toBe(4);
    expect(merged.mergedLocalItems.find((i) => i.itemKey === 'k-tie-del')?.deletedAt).toBeNull();
    expect(merged.mergedLocalItems.find((i) => i.itemKey === 'k-tie-del')?.quantity).toBe(1);

    // 2. unpackSharedCollectionChunks filters tombstones/qty<=0 and sorts by total value desc
    const sharedHeader: CloudCollectionRecord = {
      id: 'col-share',
      ownerUid: 'uid-alice',
      ownerHandle: 'alice',
      name: 'Shared Binder',
      kind: 'collection',
      countsAsOwned: true,
      bucketCount: 8,
      totalCards: 3,
      uniqueItems: 2,
      estimatedUsd: 101,
      visibility: 'public',
      sharedWithUids: [],
      revision: 1,
      createdAt: sameTs,
      updatedAt: sameTs,
      deletedAt: null,
    };
    const unpacked = unpackSharedCollectionChunks(sharedHeader, [
      {
        collectionId: 'col-share',
        ownerUid: 'uid-alice',
        bucket: 0,
        revision: 1,
        updatedAt: sameTs,
        entries: {
          cheap: { o: 'o1', f: 'nonfoil', q: 1, nm: 'Cheap', cl: true, p: 1, u: sameTs },
          pricey: { o: 'o2', f: 'foil', q: 2, nm: 'Pricey', cl: true, p: 50, u: sameTs },
          gone: { o: 'o3', f: 'nonfoil', q: 0, nm: 'Gone', cl: true, p: 99, u: sameTs, d: sameTs },
        },
      },
    ]);
    expect(unpacked.map((i) => i.name)).toEqual(['Pricey', 'Cheap']);

    // 3. Metadata conflict detection + resolveCollectionConflict across keep-cloud, keep-local, keep-both
    const cloud = createInMemoryCloudProvider();
    const phoneEngine = new CloudSyncEngine({ provider: cloud, db: phoneDb, resolveCardsByIds: async () => ({}) });
    const laptopEngine = new CloudSyncEngine({ provider: cloud, db: laptopDb, resolveCardsByIds: async () => ({}) });

    const col = await createCollection({ name: 'Original Binder', kind: 'collection' }, phoneDb);
    await upsertCollectionItem(col.id, { oracleId: 'ora-1', name: 'Sol Ring', quantityDelta: 1, priceUsd: 2 }, phoneDb);
    await phoneEngine.syncAll('uid-alice', 'alice');
    await laptopEngine.syncAll('uid-alice', 'alice');

    // Concurrent metadata rename on both devices
    await updateCollectionMetadata(col.id, { name: 'Phone Name' }, phoneDb);
    await updateCollectionMetadata(col.id, { name: 'Laptop Name' }, laptopDb);
    await phoneEngine.syncAll('uid-alice', 'alice');
    const conflictRes = await laptopEngine.syncAll('uid-alice', 'alice');
    const colConflict = conflictRes.conflicts.find((c) => c.kind === 'collection' && c.id === col.id);
    expect(colConflict).toBeDefined();

    // keep-cloud adopts cloud name
    await resolveCollectionConflict(cloud, laptopDb, colConflict!, 'keep-cloud', 'uid-alice', 'alice');
    expect((await getCollection(col.id, laptopDb))?.name).toBe('Phone Name');

    // keep-local pushes local name over cloud
    await updateCollectionMetadata(col.id, { name: 'Laptop Override' }, laptopDb);
    const localAfter = (await getCollection(col.id, laptopDb))!;
    await resolveCollectionConflict(
      cloud,
      laptopDb,
      {
        ...colConflict!,
        localRecord: localAfter,
        cloudRecord: cloud.collections.get(col.id)!,
      },
      'keep-local',
      'uid-alice',
      'alice',
    );
    expect(cloud.collections.get(col.id)?.name).toBe('Laptop Override');

    // keep-both preserves local copy under a new ID alongside cloud collection
    await updateCollectionMetadata(col.id, { name: 'Local Diverged' }, laptopDb);
    const diverged = (await getCollection(col.id, laptopDb))!;
    await resolveCollectionConflict(
      cloud,
      laptopDb,
      {
        ...colConflict!,
        localRecord: diverged,
        cloudRecord: cloud.collections.get(col.id)!,
      },
      'keep-both',
      'uid-alice',
      'alice',
    );
    const allLaptopCols = await listCollections(laptopDb);
    expect(allLaptopCols.some((c) => c.name.includes('(Local Copy)'))).toBe(true);
  });

  it('creates parent collection header before pushing chunks (avoiding Firestore parent-missing permission-denied) and preserves revision on mid-sync chunk failure', async () => {
    const cloud = createInMemoryCloudProvider();
    const callOrder: string[] = [];
    let failNextChunk = false;

    const origPushHeader = cloud.pushCollectionHeader!;
    const origPushChunk = cloud.pushCollectionChunk!;

    cloud.pushCollectionHeader = async (col, expectedRev) => {
      callOrder.push(`header:${expectedRev}`);
      return origPushHeader(col, expectedRev);
    };
    cloud.pushCollectionChunk = async (chunk, expectedRev) => {
      callOrder.push(`chunk:${chunk.bucket}:${expectedRev}`);
      // Enforce real Firestore security constraint: parent header must already exist
      if (!cloud.collections.has(chunk.collectionId)) {
        const err = new Error('Missing or insufficient permissions.') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      }
      if (failNextChunk) {
        failNextChunk = false;
        const err = new Error('Transient chunk write error.') as Error & { code: string };
        err.code = 'permission-denied';
        throw err;
      }
      return origPushChunk(chunk, expectedRev);
    };

    const engine = new CloudSyncEngine({
      provider: cloud,
      db: phoneDb,
      resolveCardsByIds: async () => ({}),
    });

    // 1. Brand-new collection with cards: header (rev 0->1) -> chunk -> final header (rev 1->2)
    const binder = await createCollection({ name: 'Trade Binder', kind: 'trade' }, phoneDb);
    await upsertCollectionItem(
      binder.id,
      { oracleId: 'ora-sol', name: 'Sol Ring', quantityDelta: 2, priceUsd: 1.5 },
      phoneDb,
    );

    const firstSync = await engine.syncAll('uid-alice', 'alice');
    expect(firstSync.errors).toEqual([]);
    expect(firstSync.pushedCount).toBe(1);
    expect(callOrder[0]).toBe('header:0');
    expect(callOrder[1]).toMatch(/^chunk:\d+:0$/);
    expect(callOrder[2]).toBe('header:1');

    const cloudHeader = cloud.collections.get(binder.id)!;
    const cloudChunk = Array.from(cloud.chunks.values())[0]!;
    expect(cloudHeader.revision).toBe(2);
    expect(cloudHeader.updatedAt >= cloudChunk.updatedAt).toBe(true);
    expect((await getCollection(binder.id, phoneDb))?.syncStatus).toBe('synced');

    // 2. Mid-sync chunk error on a second new collection preserves created header revision (1)
    // and reports kind: 'collection', then succeeds cleanly on retry without re-creating rev 0.
    const secondBinder = await createCollection({ name: 'Foil Binder', kind: 'collection' }, phoneDb);
    await upsertCollectionItem(
      secondBinder.id,
      { oracleId: 'ora-ring', name: 'The One Ring', quantityDelta: 1, priceUsd: 60 },
      phoneDb,
    );

    failNextChunk = true;
    const failedPush = await engine.pushPending('uid-alice', 'alice');
    expect(failedPush.errors).toHaveLength(1);
    expect(failedPush.errors[0]?.kind).toBe('collection');
    expect(failedPush.errors[0]?.code).toBe('permission-denied');

    const afterFail = await getCollection(secondBinder.id, phoneDb);
    expect(afterFail?.syncStatus).toBe('error');
    expect(afterFail?.revision).toBe(1);

    const retryPush = await engine.pushPending('uid-alice', 'alice');
    expect(retryPush.errors).toEqual([]);
    expect(retryPush.pushedCount).toBe(1);
    expect((await getCollection(secondBinder.id, phoneDb))?.syncStatus).toBe('synced');
    expect((await getCollection(secondBinder.id, phoneDb))?.revision).toBe(2);
  });

  it('guards missing collection parent and allows owner chunk get in firestore.rules', () => {
    const rules = readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).toMatch(/function canReadCollectionParent\(collectionId\)\s*\{\s*return exists\(collectionParentPath\(collectionId\)\)/);
    expect(rules).toMatch(/match \/chunks\/\{bucketId\}\s*\{[\s\S]*allow get:\s*if\s*\(\s*isVerified\(\)\s*&&\s*\(resource == null \|\| resource\.data\.ownerUid == request\.auth\.uid\)\s*\)\s*\|\|\s*canReadCollectionParent\(collectionId\);/);
    expect(rules).toMatch(/match \/chunks\/\{bucketId\}\s*\{[\s\S]*allow list:\s*if\s*canReadCollectionParent\(collectionId\);/);
  });
});
