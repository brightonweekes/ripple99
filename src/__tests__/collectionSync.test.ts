import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { CloudSyncEngine } from '../cloud/syncEngine.js';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  createCollection,
  ensureDefaultCollection,
  getCollection,
  listCollectionItems,
  listCollections,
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
        updatedAt: new Date(Date.now() + 10).toISOString(),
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
        updatedAt: new Date(Date.now() + 10).toISOString(),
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
  const createdDbs: MtgCardDatabase[] = [];

  function createTestDb(suffix: string): MtgCardDatabase {
    const db = new MtgCardDatabase(`mtg-col-sync-${suffix}-${Math.random().toString(36).slice(2)}`);
    createdDbs.push(db);
    return db;
  }

  afterEach(async () => {
    while (createdDbs.length > 0) {
      const db = createdDbs.pop()!;
      db.close();
      await db.delete();
    }
  });

  it('syncs collections across two devices, skips untouched empty default, and auto-merges concurrent offline scans via LWW', async () => {
    const cloud = createInMemoryCloudProvider();
    const phoneDb = createTestDb('phone');
    const laptopDb = createTestDb('laptop');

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
});
