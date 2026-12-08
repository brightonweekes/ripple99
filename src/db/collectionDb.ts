import { selectPriceForFinish } from '../scanner/printingsService.js';
import type { CompactCard } from '../types/card.js';
import type { DeckVisibility } from '../types/cloud.js';
import {
  ALL_OWNED_COLLECTION_ID,
  BUCKET_RESHARD_THRESHOLD,
  buildCollectionChunkStateId,
  buildCollectionItemKey,
  buildCollectionItemRecordId,
  COLLECTION_KIND_META,
  computeCollectionBucket,
  DEFAULT_COLLECTION_BUCKET_COUNT,
  DEFAULT_COLLECTION_NAME,
  MAX_COLLECTION_BUCKET_COUNT,
  normalizeBucketCount,
  type CollectionChunkStateRecord,
  type CollectionItemRecord,
  type CollectionKind,
  type CollectionRecord,
  type CollectionSummaryStats,
} from '../types/collection.js';
import type { CardFinish, ScryfallPrintingInfo } from '../types/scanner.js';
import { cardDb, type MtgCardDatabase } from './cardDb.js';

export interface CreateCollectionInput {
  id?: string;
  name: string;
  description?: string;
  kind?: CollectionKind;
  countsAsOwned?: boolean;
  isDefault?: boolean;
  visibility?: DeckVisibility;
  sharedWithUids?: string[];
  ownerUid?: string | null;
  ownerHandle?: string;
}

export interface UpdateCollectionMetadataPatch {
  name?: string;
  description?: string;
  kind?: CollectionKind;
  countsAsOwned?: boolean;
  visibility?: DeckVisibility;
  sharedWithUids?: string[];
}

export interface ListCollectionsOptions {
  includeDeleted?: boolean;
  ownedOnly?: boolean;
  kind?: CollectionKind;
  activeUid?: string | null;
}

export interface ListCollectionItemsOptions {
  includeDeleted?: boolean;
  activeUid?: string | null;
}

export interface UpsertCollectionItemInput {
  oracleId: string;
  scryfallId?: string | null;
  finish?: CardFinish;
  /** Increment existing quantity by this delta (default 1 when setQuantity is omitted). */
  quantityDelta?: number;
  /** Explicitly set quantity instead of incrementing (<= 0 soft-deletes). */
  setQuantity?: number;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  treatmentLabels?: string[];
  name: string;
  commanderLegal?: boolean;
  priceUsd?: number | null;
  priceUpdatedAt?: string | null;
  note?: string;
  nowIso?: string;
}

export interface UpdateCollectionItemPatch {
  quantity?: number;
  finish?: CardFinish;
  scryfallId?: string | null;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  treatmentLabels?: string[];
  priceUsd?: number | null;
  priceUpdatedAt?: string | null;
  note?: string;
}

export interface CollectionOracleIdIndex {
  oracleIdsByCollection: Record<string, string[]>;
  allOwnedOracleIds: string[];
  ownedCountsByOracleId: Record<string, number>;
}

const MAX_ITEM_NOTE_LEN = 120;
const MAX_COLLECTION_NAME_LEN = 120;
const MAX_COLLECTION_DESC_LEN = 2000;

export function generateCollectionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `col-${crypto.randomUUID()}`;
  }
  return `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeUsd(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return roundUsd(value);
}

function sanitizeFinish(finish: unknown): CardFinish {
  if (finish === 'foil' || finish === 'etched' || finish === 'nonfoil') return finish;
  return 'nonfoil';
}

function sanitizeNote(note: string | undefined): string | undefined {
  if (typeof note !== 'string') return undefined;
  const trimmed = note.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_ITEM_NOTE_LEN ? trimmed.slice(0, MAX_ITEM_NOTE_LEN) : trimmed;
}

/**
 * Returns true if `record` is an untouched empty default `"My Collection"` draft
 * that should not be uploaded to cloud until the player modifies or adds cards to it.
 */
export function isUntouchedDefaultCollection(record: CollectionRecord): boolean {
  return (
    Boolean(record.isDefault) &&
    !record.deletedAt &&
    record.name === DEFAULT_COLLECTION_NAME &&
    !record.description &&
    record.kind === 'collection' &&
    record.countsAsOwned === true &&
    record.totalCards === 0 &&
    record.uniqueItems === 0 &&
    (record.revision ?? 0) === 0
  );
}

/** Helper to construct a printing-aware `UpsertCollectionItemInput` from a scanned/resolved Scryfall printing. */
export function buildCollectionItemFromPrinting(
  printing: ScryfallPrintingInfo,
  finish: CardFinish,
  quantityDelta = 1,
  note?: string,
): UpsertCollectionItemInput {
  return {
    oracleId: printing.oracleId,
    scryfallId: printing.scryfallId,
    finish,
    quantityDelta: Math.max(1, Math.floor(quantityDelta)),
    setCode: printing.setCode,
    setName: printing.setName,
    collectorNumber: printing.collectorNumber,
    treatmentLabels: [...printing.treatmentLabels],
    name: printing.name,
    commanderLegal: printing.commanderLegal,
    priceUsd: selectPriceForFinish(printing.prices, finish),
    priceUpdatedAt: printing.prices.updatedAt,
    ...(note ? { note } : {}),
  };
}

/** Helper to construct a quick Oracle-level `UpsertCollectionItemInput` from a Catalog `CompactCard`. */
export function buildCollectionItemFromCompactCard(
  card: CompactCard,
  finish: CardFinish = 'nonfoil',
  quantityDelta = 1,
  note?: string,
): UpsertCollectionItemInput {
  return {
    oracleId: card.oracleId,
    finish,
    quantityDelta: Math.max(1, Math.floor(quantityDelta)),
    name: card.name,
    commanderLegal: true,
    priceUsd: finish === 'nonfoil' ? card.priceUsd : null,
    priceUpdatedAt: new Date().toISOString(),
    ...(note ? { note } : {}),
  };
}

function summarizeActiveItems(items: readonly CollectionItemRecord[]): CollectionSummaryStats {
  let totalCards = 0;
  let uniqueItems = 0;
  let totalUsd = 0;
  let unpricedCount = 0;
  let latestPriceAt: string | null = null;

  for (const item of items) {
    if (item.deletedAt || item.quantity <= 0) continue;
    const qty = Math.floor(item.quantity);
    uniqueItems += 1;
    totalCards += qty;
    if (typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)) {
      totalUsd += item.lastPriceUsd * qty;
    } else {
      unpricedCount += qty;
    }
    if (item.priceUpdatedAt && (!latestPriceAt || item.priceUpdatedAt > latestPriceAt)) {
      latestPriceAt = item.priceUpdatedAt;
    }
  }

  return {
    totalCards,
    uniqueItems,
    estimatedUsd: roundUsd(totalUsd),
    unpricedCount,
    lastPriceUpdatedAt: latestPriceAt,
  };
}

/** Aggregates combined owned counts and USD valuation across all owned collections. */
export function computeAllOwnedSummary(
  collections: readonly CollectionRecord[],
): CollectionSummaryStats {
  let totalCards = 0;
  let uniqueItems = 0;
  let estimatedUsd = 0;
  let unpricedCount = 0;
  let latestPriceAt: string | null = null;

  for (const col of collections) {
    if (col.deletedAt || !col.countsAsOwned) continue;
    totalCards += col.totalCards;
    uniqueItems += col.uniqueItems;
    estimatedUsd += col.estimatedUsd;
    unpricedCount += col.unpricedCount;
    if (col.lastPriceUpdatedAt && (!latestPriceAt || col.lastPriceUpdatedAt > latestPriceAt)) {
      latestPriceAt = col.lastPriceUpdatedAt;
    }
  }

  return {
    totalCards,
    uniqueItems,
    estimatedUsd: roundUsd(estimatedUsd),
    unpricedCount,
    lastPriceUpdatedAt: latestPriceAt,
  };
}

function isMtgDatabase(value: unknown): value is MtgCardDatabase {
  return Boolean(value && typeof value === 'object' && 'collections' in value);
}

/** Lists collections visible to the active user (or local guest). */
export async function listCollections(
  db?: MtgCardDatabase,
  options?: ListCollectionsOptions,
): Promise<CollectionRecord[]>;
export async function listCollections(
  options?: ListCollectionsOptions,
): Promise<CollectionRecord[]>;
export async function listCollections(
  dbOrOptions?: MtgCardDatabase | ListCollectionsOptions,
  maybeOptions?: ListCollectionsOptions,
): Promise<CollectionRecord[]> {
  const db = isMtgDatabase(dbOrOptions) ? dbOrOptions : cardDb;
  const options = isMtgDatabase(dbOrOptions) ? maybeOptions : dbOrOptions;
  const includeDeleted = options?.includeDeleted ?? false;
  const ownedOnly = options?.ownedOnly ?? false;
  const kind = options?.kind;
  const hasActiveUidFilter = options?.activeUid !== undefined;
  const activeUid = options?.activeUid ?? null;

  const all = await db.collections.toArray();
  const filtered = all.filter((col) => {
    if (!includeDeleted && col.deletedAt) return false;
    if (ownedOnly && !col.countsAsOwned) return false;
    if (kind && col.kind !== kind) return false;
    if (hasActiveUidFilter && col.ownerUid && col.ownerUid !== activeUid) return false;
    return true;
  });

  return filtered.sort((a, b) => {
    if (Boolean(a.isDefault) !== Boolean(b.isDefault)) {
      return a.isDefault ? -1 : 1;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export async function getCollection(
  id: string,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | undefined> {
  return db.collections.get(id);
}

/** Creates and persists a new local collection. */
export async function createCollection(
  input: CreateCollectionInput,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord> {
  const now = new Date().toISOString();
  const kind: CollectionKind = input.kind ?? 'collection';
  const kindMeta = COLLECTION_KIND_META[kind];
  const cleanName =
    input.name.trim().slice(0, MAX_COLLECTION_NAME_LEN) ||
    (input.isDefault ? DEFAULT_COLLECTION_NAME : kindMeta.label);
  const cleanDesc = input.description?.trim().slice(0, MAX_COLLECTION_DESC_LEN);

  const record: CollectionRecord = {
    id: input.id?.trim() || generateCollectionId(),
    name: cleanName,
    ...(cleanDesc ? { description: cleanDesc } : {}),
    kind,
    countsAsOwned: input.countsAsOwned ?? kindMeta.defaultCountsAsOwned,
    ...(input.isDefault ? { isDefault: true } : {}),
    bucketCount: DEFAULT_COLLECTION_BUCKET_COUNT,
    totalCards: 0,
    uniqueItems: 0,
    estimatedUsd: 0,
    unpricedCount: 0,
    lastPriceUpdatedAt: null,
    visibility: input.visibility ?? 'private',
    ...(input.sharedWithUids ? { sharedWithUids: [...input.sharedWithUids] } : {}),
    ownerUid: input.ownerUid !== undefined ? input.ownerUid : null,
    ...(input.ownerHandle !== undefined ? { ownerHandle: input.ownerHandle } : {}),
    revision: 0,
    syncStatus: input.ownerUid ? 'pending' : 'local',
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };

  await db.collections.put(record);
  return record;
}

/** Ensures the active user/guest has at least one default `"My Collection"` record. */
export async function ensureDefaultCollection(
  options: { ownerUid?: string | null; ownerHandle?: string } = {},
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord> {
  const existing = await listCollections(db, {
    includeDeleted: false,
    activeUid: options.ownerUid ?? null,
  });
  const preferred =
    existing.find((c) => c.isDefault) ??
    existing.find((c) => c.countsAsOwned) ??
    existing[0];
  if (preferred) return preferred;

  return createCollection(
    {
      name: DEFAULT_COLLECTION_NAME,
      kind: 'collection',
      countsAsOwned: true,
      isDefault: true,
      ownerUid: options.ownerUid ?? null,
      ownerHandle: options.ownerHandle,
    },
    db,
  );
}

/** Updates a collection's editable metadata and marks it pending for sync. */
export async function updateCollectionMetadata(
  collectionId: string,
  patch: UpdateCollectionMetadataPatch,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | null> {
  const existing = await db.collections.get(collectionId);
  if (!existing || existing.deletedAt) return null;

  const now = new Date().toISOString();
  const nextKind = patch.kind ?? existing.kind;
  const nextName =
    patch.name !== undefined
      ? patch.name.trim().slice(0, MAX_COLLECTION_NAME_LEN) || existing.name
      : existing.name;
  const nextDesc =
    patch.description !== undefined
      ? patch.description.trim().slice(0, MAX_COLLECTION_DESC_LEN) || undefined
      : existing.description;

  const updated: CollectionRecord = {
    ...existing,
    name: nextName,
    kind: nextKind,
    countsAsOwned: patch.countsAsOwned ?? existing.countsAsOwned,
    visibility: patch.visibility ?? existing.visibility,
    ...(patch.sharedWithUids !== undefined
      ? { sharedWithUids: [...patch.sharedWithUids] }
      : {}),
    updatedAt: now,
    syncStatus: existing.ownerUid || existing.syncStatus === 'synced' ? 'pending' : existing.syncStatus,
  };
  if (nextDesc) {
    updated.description = nextDesc;
  } else {
    delete updated.description;
  }

  await db.collections.put(updated);
  return updated;
}

/** Soft-deletes a collection with a tombstone timestamp and `pending` sync status. */
export async function softDeleteCollection(
  collectionId: string,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | null> {
  const existing = await db.collections.get(collectionId);
  if (!existing) return null;

  const now = new Date().toISOString();
  const tombstoned: CollectionRecord = {
    ...existing,
    deletedAt: now,
    updatedAt: now,
    syncStatus: 'pending',
  };
  await db.collections.put(tombstoned);
  return tombstoned;
}

/** Permanently deletes a collection and all of its local items and chunk states. */
export async function deleteCollectionPermanently(
  collectionId: string,
  db: MtgCardDatabase = cardDb,
): Promise<void> {
  await db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      await db.collectionItems.where('collectionId').equals(collectionId).delete();
      await db.collectionChunkState.where('collectionId').equals(collectionId).delete();
      await db.collections.delete(collectionId);
    },
  );
}

/** Clears all cloud-owned collections (and their items & chunk states) for a signed-out user. */
export async function clearCloudCollectionsForOwner(
  ownerUid: string,
  db: MtgCardDatabase = cardDb,
): Promise<number> {
  if (!ownerUid) return 0;
  return db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      const owned = await db.collections.where('ownerUid').equals(ownerUid).toArray();
      if (owned.length === 0) return 0;
      const ids = owned.map((c) => c.id);
      await db.collectionItems.where('collectionId').anyOf(ids).delete();
      await db.collectionChunkState.where('collectionId').anyOf(ids).delete();
      await db.collections.bulkDelete(ids);
      return ids.length;
    },
  );
}

/** Lists items in a single collection or across all owned collections (`ALL_OWNED_COLLECTION_ID`). */
export async function listCollectionItems(
  collectionId: string,
  options: ListCollectionItemsOptions = {},
  db: MtgCardDatabase = cardDb,
): Promise<CollectionItemRecord[]> {
  const includeDeleted = options.includeDeleted ?? false;

  let rows: CollectionItemRecord[];
  if (collectionId === ALL_OWNED_COLLECTION_ID) {
    const ownedCollections = await listCollections(db, {
      includeDeleted: false,
      ownedOnly: true,
      ...(options.activeUid !== undefined ? { activeUid: options.activeUid } : {}),
    });
    if (ownedCollections.length === 0) return [];
    const ids = ownedCollections.map((c) => c.id);
    rows = await db.collectionItems.where('collectionId').anyOf(ids).toArray();
  } else {
    rows = await db.collectionItems.where('collectionId').equals(collectionId).toArray();
  }

  return rows
    .filter((row) => includeDeleted || (!row.deletedAt && row.quantity > 0))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Marks a bucket dirty inside an active Dexie transaction. */
async function markBucketsDirtyInTx(
  db: MtgCardDatabase,
  collectionId: string,
  buckets: Iterable<number>,
): Promise<void> {
  const uniqueBuckets = Array.from(new Set(buckets));
  if (uniqueBuckets.length === 0) return;

  const ids = uniqueBuckets.map((b) => buildCollectionChunkStateId(collectionId, b));
  const existing = await db.collectionChunkState.bulkGet(ids);
  const nextRows: CollectionChunkStateRecord[] = uniqueBuckets.map((bucket, idx) => {
    const prev = existing[idx];
    return {
      id: ids[idx]!,
      collectionId,
      bucket,
      dirty: 1,
      revision: prev?.revision ?? 0,
      ...(prev?.cloudUpdatedAt ? { cloudUpdatedAt: prev.cloudUpdatedAt } : {}),
    };
  });
  await db.collectionChunkState.bulkPut(nextRows);
}

/**
 * Checks whether any bucket in `collectionId` exceeded `BUCKET_RESHARD_THRESHOLD`
 * and doubles `bucketCount` (`8 -> 16 -> 32`) when needed, marking all affected buckets dirty.
 */
async function maybeReshardCollectionInTx(
  db: MtgCardDatabase,
  collection: CollectionRecord,
  allItems: CollectionItemRecord[],
): Promise<CollectionRecord> {
  const currentBucketCount = normalizeBucketCount(collection.bucketCount);
  if (currentBucketCount >= MAX_COLLECTION_BUCKET_COUNT) {
    return collection;
  }

  const counts = new Uint32Array(currentBucketCount);
  let maxBucketSize = 0;
  for (const item of allItems) {
    const b = item.bucket % currentBucketCount;
    counts[b] = (counts[b] ?? 0) + 1;
    if (counts[b]! > maxBucketSize) {
      maxBucketSize = counts[b]!;
    }
  }

  if (maxBucketSize <= BUCKET_RESHARD_THRESHOLD) {
    return collection;
  }

  const nextBucketCount = currentBucketCount === 8 ? 16 : MAX_COLLECTION_BUCKET_COUNT;
  const rebucketed: CollectionItemRecord[] = allItems.map((item) => ({
    ...item,
    bucket: computeCollectionBucket(item.itemKey, nextBucketCount),
  }));
  await db.collectionItems.bulkPut(rebucketed);

  const allBucketIndices: number[] = [];
  for (let b = 0; b < nextBucketCount; b++) {
    allBucketIndices.push(b);
  }
  await markBucketsDirtyInTx(db, collection.id, allBucketIndices);

  return {
    ...collection,
    bucketCount: nextBucketCount,
  };
}

/**
 * Adds or updates a batch of items inside a collection in a single IndexedDB transaction,
 * updating bucket dirty flags and summary statistics atomically.
 */
export async function batchUpsertCollectionItems(
  collectionId: string,
  inputs: readonly UpsertCollectionItemInput[],
  db: MtgCardDatabase = cardDb,
): Promise<{ collection: CollectionRecord; upsertedItems: CollectionItemRecord[] } | null> {
  if (inputs.length === 0) {
    const col = await db.collections.get(collectionId);
    return col ? { collection: col, upsertedItems: [] } : null;
  }

  return db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      let collection = await db.collections.get(collectionId);
      if (!collection || collection.deletedAt) return null;

      const bucketCount = normalizeBucketCount(collection.bucketCount);
      const dirtyBuckets = new Set<number>();
      const upsertedMap = new Map<string, CollectionItemRecord>();

      // Pre-compute keys & fetch existing items in bulk
      const prepared = inputs
        .map((input) => {
          const oracleId = input.oracleId.trim().toLowerCase();
          if (!oracleId) return null;
          const scryfallId = input.scryfallId?.trim().toLowerCase() || undefined;
          const finish = sanitizeFinish(input.finish);
          const itemKey = buildCollectionItemKey({ oracleId, scryfallId, finish });
          const recordId = buildCollectionItemRecordId(collectionId, itemKey);
          return { input, oracleId, scryfallId, finish, itemKey, recordId };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      if (prepared.length === 0) {
        return { collection, upsertedItems: [] };
      }

      const uniqueIds = Array.from(new Set(prepared.map((p) => p.recordId)));
      const existingRows = await db.collectionItems.bulkGet(uniqueIds);
      const existingById = new Map<string, CollectionItemRecord>();
      for (const row of existingRows) {
        if (row) existingById.set(row.id, row);
      }

      let latestNow = new Date().toISOString();

      for (const p of prepared) {
        const now = p.input.nowIso ?? latestNow;
        if (now > latestNow) latestNow = now;

        const prev = upsertedMap.get(p.recordId) ?? existingById.get(p.recordId);
        const prevActiveQty = prev && !prev.deletedAt ? Math.max(0, prev.quantity) : 0;

        let nextQty: number;
        if (p.input.setQuantity !== undefined) {
          nextQty = Math.max(0, Math.floor(p.input.setQuantity));
        } else {
          const delta = Math.floor(p.input.quantityDelta ?? 1);
          nextQty = Math.max(0, prevActiveQty + delta);
        }

        const bucket = computeCollectionBucket(p.itemKey, bucketCount);
        dirtyBuckets.add(bucket);

        const incomingPrice =
          p.input.priceUsd !== undefined ? sanitizeUsd(p.input.priceUsd) : undefined;
        const resolvedPrice =
          incomingPrice !== undefined ? incomingPrice : (prev?.lastPriceUsd ?? null);
        const resolvedPriceAt =
          p.input.priceUpdatedAt !== undefined
            ? p.input.priceUpdatedAt
            : incomingPrice !== undefined
              ? now
              : (prev?.priceUpdatedAt ?? null);
        const resolvedNote =
          p.input.note !== undefined ? sanitizeNote(p.input.note) : prev?.note;

        const isDeleted = nextQty <= 0;
        const nextItem: CollectionItemRecord = {
          id: p.recordId,
          collectionId,
          itemKey: p.itemKey,
          bucket,
          oracleId: p.oracleId,
          ...(p.scryfallId ? { scryfallId: p.scryfallId } : {}),
          finish: p.finish,
          quantity: nextQty,
          ...(p.input.setCode || prev?.setCode
            ? { setCode: (p.input.setCode ?? prev?.setCode)!.toLowerCase() }
            : {}),
          ...(p.input.setName || prev?.setName ? { setName: p.input.setName ?? prev?.setName } : {}),
          ...(p.input.collectorNumber || prev?.collectorNumber
            ? { collectorNumber: p.input.collectorNumber ?? prev?.collectorNumber }
            : {}),
          ...(p.input.treatmentLabels
            ? { treatmentLabels: [...p.input.treatmentLabels] }
            : prev?.treatmentLabels
              ? { treatmentLabels: [...prev.treatmentLabels] }
              : {}),
          name: p.input.name.trim() || prev?.name || p.oracleId,
          commanderLegal: p.input.commanderLegal ?? prev?.commanderLegal ?? true,
          lastPriceUsd: resolvedPrice,
          priceUpdatedAt: resolvedPriceAt,
          ...(resolvedNote ? { note: resolvedNote } : {}),
          addedAt: prev?.addedAt || now,
          updatedAt: now,
          deletedAt: isDeleted ? now : null,
        };

        upsertedMap.set(p.recordId, nextItem);
      }

      const upsertedItems = Array.from(upsertedMap.values());
      await db.collectionItems.bulkPut(upsertedItems);
      await markBucketsDirtyInTx(db, collectionId, dirtyBuckets);

      const allItems = await db.collectionItems
        .where('collectionId')
        .equals(collectionId)
        .toArray();

      collection = await maybeReshardCollectionInTx(db, collection, allItems);
      const summary = summarizeActiveItems(allItems);

      const updatedCollection: CollectionRecord = {
        ...collection,
        totalCards: summary.totalCards,
        uniqueItems: summary.uniqueItems,
        estimatedUsd: summary.estimatedUsd,
        unpricedCount: summary.unpricedCount,
        lastPriceUpdatedAt: summary.lastPriceUpdatedAt ?? collection.lastPriceUpdatedAt ?? null,
        updatedAt: latestNow,
        syncStatus:
          collection.ownerUid || collection.syncStatus === 'synced'
            ? 'pending'
            : collection.syncStatus,
      };
      await db.collections.put(updatedCollection);

      return { collection: updatedCollection, upsertedItems };
    },
  );
}

/** Adds or increments a single card/printing entry in a collection. */
export async function upsertCollectionItem(
  collectionId: string,
  input: UpsertCollectionItemInput,
  db: MtgCardDatabase = cardDb,
): Promise<{ collection: CollectionRecord; item: CollectionItemRecord } | null> {
  const result = await batchUpsertCollectionItems(collectionId, [input], db);
  if (!result || result.upsertedItems.length === 0) return null;
  return { collection: result.collection, item: result.upsertedItems[0]! };
}

/** Sets exact quantity for an existing item (or tombstones it when `quantity <= 0`). */
export async function setCollectionItemQuantity(
  collectionId: string,
  itemKey: string,
  quantity: number,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | null> {
  return db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      const collection = await db.collections.get(collectionId);
      if (!collection || collection.deletedAt) return null;

      const recordId = buildCollectionItemRecordId(collectionId, itemKey);
      const existing = await db.collectionItems.get(recordId);
      if (!existing) return collection;

      const now = new Date().toISOString();
      const nextQty = Math.max(0, Math.floor(quantity));
      const updatedItem: CollectionItemRecord = {
        ...existing,
        quantity: nextQty,
        updatedAt: now,
        deletedAt: nextQty <= 0 ? now : null,
      };
      await db.collectionItems.put(updatedItem);
      await markBucketsDirtyInTx(db, collectionId, [existing.bucket]);

      const allItems = await db.collectionItems
        .where('collectionId')
        .equals(collectionId)
        .toArray();
      const summary = summarizeActiveItems(allItems);
      const updatedCollection: CollectionRecord = {
        ...collection,
        totalCards: summary.totalCards,
        uniqueItems: summary.uniqueItems,
        estimatedUsd: summary.estimatedUsd,
        unpricedCount: summary.unpricedCount,
        updatedAt: now,
        syncStatus:
          collection.ownerUid || collection.syncStatus === 'synced'
            ? 'pending'
            : collection.syncStatus,
      };
      await db.collections.put(updatedCollection);
      return updatedCollection;
    },
  );
}

/**
 * Updates an item's finish, exact printing, quantity, price, or note.
 * If changing finish or printing changes `itemKey`, tombstones the old key and merges into the new key.
 */
export async function updateCollectionItem(
  collectionId: string,
  itemKey: string,
  patch: UpdateCollectionItemPatch,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | null> {
  return db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      const collection = await db.collections.get(collectionId);
      if (!collection || collection.deletedAt) return null;

      const oldRecordId = buildCollectionItemRecordId(collectionId, itemKey);
      const existing = await db.collectionItems.get(oldRecordId);
      if (!existing || existing.deletedAt) return collection;

      const now = new Date().toISOString();
      const bucketCount = normalizeBucketCount(collection.bucketCount);
      const nextFinish = patch.finish !== undefined ? sanitizeFinish(patch.finish) : existing.finish;
      const nextScryfallId =
        patch.scryfallId !== undefined
          ? patch.scryfallId?.trim().toLowerCase() || undefined
          : existing.scryfallId;
      const nextKey = buildCollectionItemKey({
        oracleId: existing.oracleId,
        scryfallId: nextScryfallId,
        finish: nextFinish,
      });
      const nextQty =
        patch.quantity !== undefined ? Math.max(0, Math.floor(patch.quantity)) : existing.quantity;

      const dirtyBuckets = new Set<number>([existing.bucket]);

      if (nextKey === itemKey) {
        const nextNote = patch.note !== undefined ? sanitizeNote(patch.note) : existing.note;
        const updatedItem: CollectionItemRecord = {
          ...existing,
          quantity: nextQty,
          finish: nextFinish,
          ...(patch.setCode !== undefined ? { setCode: patch.setCode.toLowerCase() } : {}),
          ...(patch.setName !== undefined ? { setName: patch.setName } : {}),
          ...(patch.collectorNumber !== undefined ? { collectorNumber: patch.collectorNumber } : {}),
          ...(patch.treatmentLabels !== undefined
            ? { treatmentLabels: [...patch.treatmentLabels] }
            : {}),
          ...(patch.priceUsd !== undefined ? { lastPriceUsd: sanitizeUsd(patch.priceUsd) } : {}),
          ...(patch.priceUpdatedAt !== undefined ? { priceUpdatedAt: patch.priceUpdatedAt } : {}),
          updatedAt: now,
          deletedAt: nextQty <= 0 ? now : null,
        };
        if (nextNote) {
          updatedItem.note = nextNote;
        } else {
          delete updatedItem.note;
        }
        await db.collectionItems.put(updatedItem);
      } else {
        // Tombstone old key
        await db.collectionItems.put({
          ...existing,
          quantity: 0,
          updatedAt: now,
          deletedAt: now,
        });

        const newRecordId = buildCollectionItemRecordId(collectionId, nextKey);
        const newBucket = computeCollectionBucket(nextKey, bucketCount);
        dirtyBuckets.add(newBucket);

        const targetExisting = await db.collectionItems.get(newRecordId);
        const targetActiveQty =
          targetExisting && !targetExisting.deletedAt ? Math.max(0, targetExisting.quantity) : 0;
        const mergedQty = targetActiveQty + nextQty;
        const nextNote =
          patch.note !== undefined ? sanitizeNote(patch.note) : (existing.note ?? targetExisting?.note);

        const nextItem: CollectionItemRecord = {
          id: newRecordId,
          collectionId,
          itemKey: nextKey,
          bucket: newBucket,
          oracleId: existing.oracleId,
          ...(nextScryfallId ? { scryfallId: nextScryfallId } : {}),
          finish: nextFinish,
          quantity: mergedQty,
          ...(patch.setCode ?? existing.setCode
            ? { setCode: (patch.setCode ?? existing.setCode)!.toLowerCase() }
            : {}),
          ...(patch.setName ?? existing.setName ? { setName: patch.setName ?? existing.setName } : {}),
          ...(patch.collectorNumber ?? existing.collectorNumber
            ? { collectorNumber: patch.collectorNumber ?? existing.collectorNumber }
            : {}),
          ...(patch.treatmentLabels
            ? { treatmentLabels: [...patch.treatmentLabels] }
            : existing.treatmentLabels
              ? { treatmentLabels: [...existing.treatmentLabels] }
              : {}),
          name: existing.name,
          commanderLegal: existing.commanderLegal,
          lastPriceUsd:
            patch.priceUsd !== undefined
              ? sanitizeUsd(patch.priceUsd)
              : (targetExisting?.lastPriceUsd ?? existing.lastPriceUsd),
          priceUpdatedAt:
            patch.priceUpdatedAt !== undefined
              ? patch.priceUpdatedAt
              : (targetExisting?.priceUpdatedAt ?? existing.priceUpdatedAt ?? now),
          ...(nextNote ? { note: nextNote } : {}),
          addedAt: targetExisting?.addedAt || existing.addedAt || now,
          updatedAt: now,
          deletedAt: mergedQty <= 0 ? now : null,
        };
        await db.collectionItems.put(nextItem);
      }

      await markBucketsDirtyInTx(db, collectionId, dirtyBuckets);
      const allItems = await db.collectionItems
        .where('collectionId')
        .equals(collectionId)
        .toArray();
      const summary = summarizeActiveItems(allItems);

      const updatedCollection: CollectionRecord = {
        ...collection,
        totalCards: summary.totalCards,
        uniqueItems: summary.uniqueItems,
        estimatedUsd: summary.estimatedUsd,
        unpricedCount: summary.unpricedCount,
        updatedAt: now,
        syncStatus:
          collection.ownerUid || collection.syncStatus === 'synced'
            ? 'pending'
            : collection.syncStatus,
      };
      await db.collections.put(updatedCollection);
      return updatedCollection;
    },
  );
}

/** Moves or copies one or more items from `sourceCollectionId` to `targetCollectionId`. */
export async function moveOrCopyCollectionItems(
  sourceCollectionId: string,
  targetCollectionId: string,
  itemKeys: readonly string[],
  mode: 'move' | 'copy',
  db: MtgCardDatabase = cardDb,
): Promise<{ movedCount: number }> {
  if (sourceCollectionId === targetCollectionId || itemKeys.length === 0) {
    return { movedCount: 0 };
  }

  const recordIds = itemKeys.map((k) => buildCollectionItemRecordId(sourceCollectionId, k));
  const sourceItems = (await db.collectionItems.bulkGet(recordIds)).filter(
    (item): item is CollectionItemRecord => Boolean(item && !item.deletedAt && item.quantity > 0),
  );
  if (sourceItems.length === 0) {
    return { movedCount: 0 };
  }

  const upsertInputs: UpsertCollectionItemInput[] = sourceItems.map((item) => ({
    oracleId: item.oracleId,
    scryfallId: item.scryfallId,
    finish: item.finish,
    quantityDelta: item.quantity,
    setCode: item.setCode,
    setName: item.setName,
    collectorNumber: item.collectorNumber,
    treatmentLabels: item.treatmentLabels,
    name: item.name,
    commanderLegal: item.commanderLegal,
    priceUsd: item.lastPriceUsd,
    priceUpdatedAt: item.priceUpdatedAt,
    note: item.note,
  }));

  const targetRes = await batchUpsertCollectionItems(targetCollectionId, upsertInputs, db);
  if (!targetRes) {
    return { movedCount: 0 };
  }

  if (mode === 'move') {
    for (const item of sourceItems) {
      await setCollectionItemQuantity(sourceCollectionId, item.itemKey, 0, db);
    }
  }

  return { movedCount: sourceItems.length };
}

/** Recomputes and stores summary statistics for a collection without changing sync dirty state. */
export async function recalculateCollectionSummary(
  collectionId: string,
  db: MtgCardDatabase = cardDb,
): Promise<CollectionRecord | null> {
  return db.transaction('rw', db.collections, db.collectionItems, async () => {
    const collection = await db.collections.get(collectionId);
    if (!collection) return null;
    const allItems = await db.collectionItems
      .where('collectionId')
      .equals(collectionId)
      .toArray();
    const summary = summarizeActiveItems(allItems);
    const updated: CollectionRecord = {
      ...collection,
      totalCards: summary.totalCards,
      uniqueItems: summary.uniqueItems,
      estimatedUsd: summary.estimatedUsd,
      unpricedCount: summary.unpricedCount,
      lastPriceUpdatedAt: summary.lastPriceUpdatedAt ?? collection.lastPriceUpdatedAt ?? null,
    };
    await db.collections.put(updated);
    return updated;
  });
}

/**
 * Builds an Oracle ID membership index across all active collections for the Search Web Worker.
 */
export async function getCollectionOracleIdIndex(
  options: { activeUid?: string | null } = {},
  db: MtgCardDatabase = cardDb,
): Promise<CollectionOracleIdIndex> {
  const collections = await listCollections(db, {
    includeDeleted: false,
    ...(options.activeUid !== undefined ? { activeUid: options.activeUid } : {}),
  });
  if (collections.length === 0) {
    return {
      oracleIdsByCollection: {},
      allOwnedOracleIds: [],
      ownedCountsByOracleId: {},
    };
  }

  const ownedCollectionIds = new Set(
    collections.filter((c) => c.countsAsOwned).map((c) => c.id),
  );
  const collectionIds = collections.map((c) => c.id);
  const items = await db.collectionItems.where('collectionId').anyOf(collectionIds).toArray();

  const setsByCol = new Map<string, Set<string>>();
  for (const id of collectionIds) {
    setsByCol.set(id, new Set<string>());
  }
  const allOwnedSet = new Set<string>();
  const ownedCountsByOracleId: Record<string, number> = {};

  for (const item of items) {
    if (item.deletedAt || item.quantity <= 0) continue;
    const oracleId = item.oracleId;
    if (!oracleId) continue;

    setsByCol.get(item.collectionId)?.add(oracleId);
    if (ownedCollectionIds.has(item.collectionId)) {
      allOwnedSet.add(oracleId);
      ownedCountsByOracleId[oracleId] = (ownedCountsByOracleId[oracleId] ?? 0) + item.quantity;
    }
  }

  const oracleIdsByCollection: Record<string, string[]> = {};
  for (const [colId, set] of setsByCol.entries()) {
    oracleIdsByCollection[colId] = Array.from(set);
  }

  return {
    oracleIdsByCollection,
    allOwnedOracleIds: Array.from(allOwnedSet),
    ownedCountsByOracleId,
  };
}
