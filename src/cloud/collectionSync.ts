import { cardDb, type MtgCardDatabase } from '../db/cardDb.js';
import {
  generateCollectionId,
  isUntouchedDefaultCollection,
  recalculateCollectionSummary,
} from '../db/collectionDb.js';
import { getSyncMeta, setSyncMeta } from '../db/deckDb.js';
import type { CloudProvider, SyncConflict, SyncStatus } from '../types/cloud.js';
import {
  buildCollectionChunkStateId,
  buildCollectionItemRecordId,
  computeCollectionBucket,
  DEFAULT_COLLECTION_BUCKET_COUNT,
  normalizeBucketCount,
  type CloudCollectionChunkRecord,
  type CloudCollectionRecord,
  type CollectionChunkStateRecord,
  type CollectionItemRecord,
  type CollectionRecord,
  type CompactCloudCollectionItem,
} from '../types/collection.js';
import type { ConflictResolution, SyncErrorRecord, SyncRunResult } from './syncEngine.js';
import {
  HANDLE_MAX_LEN,
  MAX_DECK_NAME_LEN,
  MAX_SHARED_WITH_UIDS,
  humanizeCloudError,
  normalizeHandle,
  sanitizeCollectionChunkForCloud,
  sanitizeCollectionHeaderForCloud,
} from './validation.js';

export function getCollectionSyncMetaKey(uid: string): string {
  return `lastCollectionSyncAt:${uid}`;
}

export function getCollectionChunksMetaKey(uid: string, collectionId: string): string {
  return `lastCollectionChunksAt:${uid}:${collectionId}`;
}

function sanitizeOwnerHandle(handle: string, fallbackHandle?: string): string {
  return normalizeHandle(handle || fallbackHandle || '').slice(0, HANDLE_MAX_LEN);
}

function hasUnsyncedStatus(syncStatus: SyncStatus | undefined): boolean {
  const s = syncStatus ?? 'local';
  return s === 'pending' || s === 'local' || s === 'error';
}

function makeLocalCopyName(name: string): string {
  const suffix = ' (Local Copy)';
  const trimmed = name.trim() || 'My Collection';
  const maxBase = MAX_DECK_NAME_LEN - suffix.length;
  return `${trimmed.length > maxBase ? trimmed.slice(0, maxBase).trimEnd() : trimmed}${suffix}`;
}

export function collectionToCloudHeader(
  local: CollectionRecord,
  uid: string,
  handle: string,
): CloudCollectionRecord {
  const now = new Date().toISOString();
  const payload: CloudCollectionRecord = {
    id: local.id,
    ownerUid: uid,
    ownerHandle: sanitizeOwnerHandle(handle, local.ownerHandle),
    name: local.name,
    ...(local.description?.trim() ? { description: local.description.trim() } : {}),
    kind: local.kind,
    countsAsOwned: local.countsAsOwned,
    bucketCount: normalizeBucketCount(local.bucketCount),
    totalCards: local.totalCards,
    uniqueItems: local.uniqueItems,
    estimatedUsd: local.estimatedUsd,
    visibility: local.visibility ?? 'private',
    sharedWithUids: (local.sharedWithUids ?? []).slice(0, MAX_SHARED_WITH_UIDS),
    revision: Math.max(1, local.revision ?? 1),
    createdAt: local.createdAt || local.updatedAt || now,
    updatedAt: local.updatedAt || local.createdAt || now,
    deletedAt: local.deletedAt ?? null,
  };
  return sanitizeCollectionHeaderForCloud(payload);
}

export function cloudHeaderToLocalCollection(
  cloud: CloudCollectionRecord,
  existing?: CollectionRecord,
): CollectionRecord {
  return {
    id: cloud.id,
    name: cloud.name,
    ...(cloud.description !== undefined ? { description: cloud.description } : {}),
    kind: cloud.kind,
    countsAsOwned: cloud.countsAsOwned,
    ...(existing?.isDefault ? { isDefault: true } : {}),
    bucketCount: normalizeBucketCount(cloud.bucketCount),
    totalCards: existing?.totalCards ?? cloud.totalCards,
    uniqueItems: existing?.uniqueItems ?? cloud.uniqueItems,
    estimatedUsd: existing?.estimatedUsd ?? cloud.estimatedUsd,
    unpricedCount: existing?.unpricedCount ?? 0,
    lastPriceUpdatedAt: existing?.lastPriceUpdatedAt ?? null,
    visibility: cloud.visibility ?? 'private',
    sharedWithUids: [...(cloud.sharedWithUids ?? [])],
    ownerUid: cloud.ownerUid,
    ownerHandle: cloud.ownerHandle,
    revision: cloud.revision,
    syncStatus: 'synced',
    cloudUpdatedAt: cloud.updatedAt,
    createdAt: cloud.createdAt,
    updatedAt: cloud.updatedAt,
    deletedAt: cloud.deletedAt ?? null,
  };
}

export function localItemToCompactCloudEntry(item: CollectionItemRecord): CompactCloudCollectionItem {
  const isDeleted = Boolean(item.deletedAt) || item.quantity <= 0;
  return {
    o: item.oracleId,
    ...(item.scryfallId ? { s: item.scryfallId } : {}),
    f: item.finish,
    q: isDeleted ? 0 : Math.floor(item.quantity),
    ...(item.setCode ? { sc: item.setCode } : {}),
    ...(item.setName ? { sn: item.setName } : {}),
    ...(item.collectorNumber ? { cn: item.collectorNumber } : {}),
    ...(item.treatmentLabels && item.treatmentLabels.length > 0
      ? { tl: [...item.treatmentLabels] }
      : {}),
    nm: item.name,
    cl: item.commanderLegal,
    ...(item.lastPriceUsd !== undefined ? { p: item.lastPriceUsd } : {}),
    ...(item.note ? { nt: item.note } : {}),
    ...(item.addedAt ? { a: item.addedAt } : {}),
    u: item.updatedAt,
    ...(isDeleted ? { d: item.deletedAt || item.updatedAt } : {}),
  };
}

export function compactCloudEntryToLocalItem(
  collectionId: string,
  bucket: number,
  itemKey: string,
  entry: CompactCloudCollectionItem,
): CollectionItemRecord {
  const isDeleted = Boolean(entry.d) || entry.q <= 0;
  return {
    id: buildCollectionItemRecordId(collectionId, itemKey),
    collectionId,
    itemKey,
    bucket,
    oracleId: entry.o,
    ...(entry.s ? { scryfallId: entry.s } : {}),
    finish: entry.f,
    quantity: isDeleted ? 0 : Math.max(0, Math.floor(entry.q)),
    ...(entry.sc ? { setCode: entry.sc } : {}),
    ...(entry.sn ? { setName: entry.sn } : {}),
    ...(entry.cn ? { collectorNumber: entry.cn } : {}),
    ...(entry.tl && entry.tl.length > 0 ? { treatmentLabels: [...entry.tl] } : {}),
    name: entry.nm || entry.o,
    commanderLegal: Boolean(entry.cl),
    lastPriceUsd: typeof entry.p === 'number' && Number.isFinite(entry.p) ? entry.p : null,
    priceUpdatedAt: entry.u,
    ...(entry.nt ? { note: entry.nt } : {}),
    addedAt: entry.a || entry.u,
    updatedAt: entry.u,
    deletedAt: isDeleted ? (entry.d || entry.u) : null,
  };
}

/**
 * Unpacks all active items from a fetched shared cloud collection + chunks for read-only display or cloning.
 */
export function unpackSharedCollectionChunks(
  collection: CloudCollectionRecord,
  chunks: readonly CloudCollectionChunkRecord[],
): CollectionItemRecord[] {
  const bucketCount = normalizeBucketCount(collection.bucketCount);
  const items: CollectionItemRecord[] = [];
  for (const chunk of chunks) {
    for (const [itemKey, entry] of Object.entries(chunk.entries ?? {})) {
      const bucket = computeCollectionBucket(itemKey, bucketCount);
      const item = compactCloudEntryToLocalItem(collection.id, bucket, itemKey, entry);
      if (!item.deletedAt && item.quantity > 0) {
        items.push(item);
      }
    }
  }
  return items.sort((a, b) => (b.lastPriceUsd ?? 0) * b.quantity - (a.lastPriceUsd ?? 0) * a.quantity);
}

/**
 * Item-level CRDT LWW merge between local bucket items and cloud chunk entries.
 * Preserves distinct cards added concurrently on different devices without throwing away edits.
 */
export function mergeChunkItemsLWW(
  collectionId: string,
  bucket: number,
  localItems: readonly CollectionItemRecord[],
  cloudEntries: Record<string, CompactCloudCollectionItem>,
): {
  mergedLocalItems: CollectionItemRecord[];
  mergedCloudEntries: Record<string, CompactCloudCollectionItem>;
  localHadNewerChanges: boolean;
} {
  const localByKey = new Map<string, CollectionItemRecord>();
  for (const item of localItems) {
    localByKey.set(item.itemKey, item);
  }

  const allKeys = new Set<string>([...localByKey.keys(), ...Object.keys(cloudEntries)]);
  const mergedLocalItems: CollectionItemRecord[] = [];
  const mergedCloudEntries: Record<string, CompactCloudCollectionItem> = {};
  let localHadNewerChanges = false;

  for (const key of allKeys) {
    const local = localByKey.get(key);
    const cloud = cloudEntries[key];

    if (local && !cloud) {
      mergedLocalItems.push(local);
      mergedCloudEntries[key] = localItemToCompactCloudEntry(local);
      localHadNewerChanges = true;
      continue;
    }

    if (!local && cloud) {
      const hydrated = compactCloudEntryToLocalItem(collectionId, bucket, key, cloud);
      mergedLocalItems.push(hydrated);
      mergedCloudEntries[key] = cloud;
      continue;
    }

    if (local && cloud) {
      const cmp = local.updatedAt.localeCompare(cloud.u);
      if (cmp > 0) {
        mergedLocalItems.push(local);
        mergedCloudEntries[key] = localItemToCompactCloudEntry(local);
        localHadNewerChanges = true;
      } else if (cmp < 0) {
        const hydrated = compactCloudEntryToLocalItem(collectionId, bucket, key, cloud);
        mergedLocalItems.push(hydrated);
        mergedCloudEntries[key] = cloud;
      } else {
        // Exact timestamp tie: prefer active over deleted, or higher quantity
        const cloudDeleted = Boolean(cloud.d) || cloud.q <= 0;
        const localDeleted = Boolean(local.deletedAt) || local.quantity <= 0;
        if (!localDeleted && (cloudDeleted || local.quantity > cloud.q)) {
          mergedLocalItems.push(local);
          mergedCloudEntries[key] = localItemToCompactCloudEntry(local);
          localHadNewerChanges = true;
        } else {
          const hydrated = compactCloudEntryToLocalItem(collectionId, bucket, key, cloud);
          mergedLocalItems.push(hydrated);
          mergedCloudEntries[key] = cloud;
        }
      }
    }
  }

  return { mergedLocalItems, mergedCloudEntries, localHadNewerChanges };
}

function classifySyncError(err: unknown): {
  code: string;
  message: string;
  isOffline: boolean;
  isQuotaOrRateLimit: boolean;
} {
  const humanized = humanizeCloudError(err);
  const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const msgLower = humanized.message.toLowerCase();
  const isOffline =
    humanized.isOffline ||
    browserOffline ||
    msgLower.includes('network') ||
    msgLower.includes('offline') ||
    msgLower.includes('failed to fetch');
  return {
    code: humanized.code,
    message: humanized.message,
    isOffline,
    isQuotaOrRateLimit: humanized.isQuotaOrRateLimit,
  };
}

/**
 * Pulls delta updates for chunked collections & their modified chunks from cloud Firestore.
 */
export async function pullChunkedCollections(
  provider: CloudProvider,
  db: MtgCardDatabase,
  uid: string,
  _handle: string,
): Promise<SyncRunResult> {
  const result: SyncRunResult = { pushedCount: 0, pulledCount: 0, conflicts: [], errors: [] };
  if (!uid || !provider.isConfigured() || !provider.pullCollectionsSince || !provider.pullCollectionChunksSince) {
    return result;
  }

  const metaKey = getCollectionSyncMetaKey(uid);
  const since = await getSyncMeta(metaKey, db);

  let pulledHeaders: CloudCollectionRecord[];
  try {
    pulledHeaders = await provider.pullCollectionsSince(uid, since);
  } catch (err) {
    const classified = classifySyncError(err);
    result.errors.push({
      kind: 'pull-collections',
      code: classified.code,
      message: classified.message,
      isOffline: classified.isOffline,
      isQuotaOrRateLimit: classified.isQuotaOrRateLimit,
    });
    return result;
  }

  if (pulledHeaders.length === 0) {
    return result;
  }

  const sorted = [...pulledHeaders].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  let cleanWatermark = since;
  let encounteredConflict = false;

  for (const cloud of sorted) {
    const local = await db.collections.get(cloud.id);

    // Pull delta chunks first (if not deleted) and merge items LWW so no scanned cards are ever lost!
    if (cloud.deletedAt === null) {
      const chunkMetaKey = getCollectionChunksMetaKey(uid, cloud.id);
      const chunkSince = await getSyncMeta(chunkMetaKey, db);
      try {
        const chunks = await provider.pullCollectionChunksSince(cloud.id, chunkSince);
        let latestChunkAt = chunkSince;

        for (const chunk of chunks) {
          const localBucketItems = await db.collectionItems
            .where('[collectionId+bucket]')
            .equals([cloud.id, chunk.bucket])
            .toArray();

          const { mergedLocalItems, localHadNewerChanges } = mergeChunkItemsLWW(
            cloud.id,
            chunk.bucket,
            localBucketItems,
            chunk.entries,
          );

          await db.transaction('rw', db.collectionItems, db.collectionChunkState, async () => {
            if (mergedLocalItems.length > 0) {
              await db.collectionItems.bulkPut(mergedLocalItems);
            }
            const stateRecord: CollectionChunkStateRecord = {
              id: buildCollectionChunkStateId(cloud.id, chunk.bucket),
              collectionId: cloud.id,
              bucket: chunk.bucket,
              dirty: localHadNewerChanges ? 1 : 0,
              revision: chunk.revision,
              cloudUpdatedAt: chunk.updatedAt,
            };
            await db.collectionChunkState.put(stateRecord);
          });

          if (!latestChunkAt || chunk.updatedAt > latestChunkAt) {
            latestChunkAt = chunk.updatedAt;
          }
        }

        if (latestChunkAt && latestChunkAt !== chunkSince) {
          await setSyncMeta(chunkMetaKey, latestChunkAt, db);
        }
      } catch (err) {
        const classified = classifySyncError(err);
        result.errors.push({
          kind: 'pull-collections',
          id: cloud.id,
          code: classified.code,
          message: classified.message,
          isOffline: classified.isOffline,
          isQuotaOrRateLimit: classified.isQuotaOrRateLimit,
        });
        continue;
      }
    }

    // Check metadata-level conflict (e.g. concurrent delete vs local edit, or conflicting rename)
    const hasMetadataConflict =
      local &&
      hasUnsyncedStatus(local.syncStatus) &&
      (local.revision ?? 0) !== cloud.revision &&
      local.cloudUpdatedAt !== cloud.updatedAt &&
      (local.name !== cloud.name ||
        Boolean(local.deletedAt) !== Boolean(cloud.deletedAt) ||
        local.visibility !== cloud.visibility);

    if (hasMetadataConflict && local) {
      const conflictedLocal: CollectionRecord = { ...local, syncStatus: 'conflict' };
      await db.collections.put(conflictedLocal);
      result.conflicts.push({
        kind: 'collection',
        id: cloud.id,
        localRecord: conflictedLocal,
        cloudRecord: cloud,
        detectedAt: new Date().toISOString(),
      });
      encounteredConflict = true;
      continue;
    }

    // Check if any chunks remain dirty after LWW merge (if so, keep collection pending so next push syncs merged result)
    const remainingDirtyChunks = await db.collectionChunkState
      .where('collectionId')
      .equals(cloud.id)
      .filter((c) => c.dirty === 1)
      .count();

    const upsertedHeader = cloudHeaderToLocalCollection(cloud, local);
    if (remainingDirtyChunks > 0 && !cloud.deletedAt) {
      upsertedHeader.syncStatus = 'pending';
    }
    await db.collections.put(upsertedHeader);

    if (!cloud.deletedAt) {
      await recalculateCollectionSummary(cloud.id, db);
    }

    result.pulledCount += 1;
    if (!encounteredConflict && (!cleanWatermark || cloud.updatedAt > cleanWatermark)) {
      cleanWatermark = cloud.updatedAt;
    }
  }

  if (cleanWatermark && cleanWatermark !== since) {
    await setSyncMeta(metaKey, cleanWatermark, db);
  }

  return result;
}

/**
 * Pushes all pending collections and their dirty chunks (auto-merging chunk conflicts via LWW).
 */
export async function pushChunkedCollections(
  provider: CloudProvider,
  db: MtgCardDatabase,
  uid: string,
  handle: string,
): Promise<SyncRunResult> {
  const result: SyncRunResult = { pushedCount: 0, pulledCount: 0, conflicts: [], errors: [] };
  if (
    !uid ||
    !provider.isConfigured() ||
    !provider.pushCollectionHeader ||
    !provider.pushCollectionChunk
  ) {
    return result;
  }

  const normalizedHandle = sanitizeOwnerHandle(handle);
  const allCollections = await db.collections.toArray();
  const eligible = allCollections.filter((col) => {
    if (col.ownerUid && col.ownerUid !== uid) return false;
    if (!col.ownerUid && isUntouchedDefaultCollection(col)) return false;
    return hasUnsyncedStatus(col.syncStatus);
  });

  for (const col of eligible) {
    try {
      const dirtyStates = !col.deletedAt
        ? await db.collectionChunkState
            .where('collectionId')
            .equals(col.id)
            .filter((s) => s.dirty === 1)
            .toArray()
        : [];

      // 0. For brand-new collections with dirty chunks, create the parent `/collections/{id}`
      // header first so chunk transactions always see an existing, owner-verified parent doc.
      if (!col.deletedAt && (col.revision ?? 0) === 0 && dirtyStates.length > 0) {
        const initialCol = (await db.collections.get(col.id)) ?? col;
        const initialHeader = collectionToCloudHeader(initialCol, uid, normalizedHandle);
        const initialPushRes = await provider.pushCollectionHeader(initialHeader, 0);

        if (initialPushRes.status === 'synced') {
          await db.collections.put({
            ...initialCol,
            ownerUid: uid,
            ownerHandle: normalizedHandle || initialPushRes.record.ownerHandle,
            revision: initialPushRes.record.revision,
            syncStatus: 'pending',
            cloudUpdatedAt: initialPushRes.record.updatedAt,
          });
        } else {
          const serverHeader = initialPushRes.serverRecord;
          const isTrivialHeaderDiff =
            !initialCol.deletedAt &&
            !serverHeader.deletedAt &&
            initialCol.name === serverHeader.name &&
            initialCol.visibility === serverHeader.visibility &&
            initialCol.countsAsOwned === serverHeader.countsAsOwned;

          if (isTrivialHeaderDiff) {
            await db.collections.put({
              ...initialCol,
              ownerUid: uid,
              ownerHandle: normalizedHandle || serverHeader.ownerHandle,
              revision: serverHeader.revision,
              syncStatus: 'pending',
              cloudUpdatedAt: serverHeader.updatedAt,
            });
          } else {
            const conflictedLocal: CollectionRecord = {
              ...initialCol,
              ownerUid: initialCol.ownerUid ?? uid,
              ownerHandle: initialCol.ownerHandle ?? normalizedHandle,
              syncStatus: 'conflict',
            };
            await db.collections.put(conflictedLocal);
            result.conflicts.push({
              kind: 'collection',
              id: initialCol.id,
              localRecord: conflictedLocal,
              cloudRecord: serverHeader,
              detectedAt: new Date().toISOString(),
            });
            continue;
          }
        }
      }

      // 1. Push dirty chunks (skipping chunk writes if collection is tombstoned)
      if (!col.deletedAt) {
        for (const state of dirtyStates) {
          const bucketItems = await db.collectionItems
            .where('[collectionId+bucket]')
            .equals([col.id, state.bucket])
            .toArray();

          const entries: Record<string, CompactCloudCollectionItem> = {};
          for (const item of bucketItems) {
            entries[item.itemKey] = localItemToCompactCloudEntry(item);
          }

          // Skip creating empty brand-new chunk docs in Firestore
          if (Object.keys(entries).length === 0 && state.revision === 0) {
            await db.collectionChunkState.put({ ...state, dirty: 0 });
            continue;
          }

          let chunkPayload = sanitizeCollectionChunkForCloud({
            collectionId: col.id,
            bucket: state.bucket,
            ownerUid: uid,
            entries,
            revision: state.revision + 1,
            updatedAt: new Date().toISOString(),
          });

          let pushChunkRes = await provider.pushCollectionChunk(chunkPayload, state.revision);

          // Automatic CRDT LWW merge + retry on chunk revision conflict!
          if (pushChunkRes.status === 'conflict') {
            const serverChunk = pushChunkRes.serverRecord;
            const { mergedLocalItems, mergedCloudEntries } = mergeChunkItemsLWW(
              col.id,
              state.bucket,
              bucketItems,
              serverChunk.entries,
            );
            if (mergedLocalItems.length > 0) {
              await db.collectionItems.bulkPut(mergedLocalItems);
            }
            chunkPayload = sanitizeCollectionChunkForCloud({
              collectionId: col.id,
              bucket: state.bucket,
              ownerUid: uid,
              entries: mergedCloudEntries,
              revision: serverChunk.revision + 1,
              updatedAt: new Date().toISOString(),
            });
            pushChunkRes = await provider.pushCollectionChunk(chunkPayload, serverChunk.revision);
          }

          if (pushChunkRes.status === 'synced') {
            await db.collectionChunkState.put({
              ...state,
              dirty: 0,
              revision: pushChunkRes.record.revision,
              cloudUpdatedAt: pushChunkRes.record.updatedAt,
            });
          } else {
            throw new Error(`Chunk ${state.bucket} remained conflicted after LWW merge.`);
          }
        }

        // Recalculate summary after any chunk LWW merges before writing header
        await recalculateCollectionSummary(col.id, db);
      }

      // 2. Push collection header
      const freshCol = (await db.collections.get(col.id)) ?? col;
      const cloudHeader = collectionToCloudHeader(freshCol, uid, normalizedHandle);
      const expectedRev = freshCol.revision ?? 0;
      const pushHeaderRes = await provider.pushCollectionHeader(cloudHeader, expectedRev);

      if (pushHeaderRes.status === 'synced') {
        await db.collections.put({
          ...freshCol,
          ownerUid: uid,
          ownerHandle: normalizedHandle || pushHeaderRes.record.ownerHandle,
          revision: pushHeaderRes.record.revision,
          syncStatus: 'synced',
          cloudUpdatedAt: pushHeaderRes.record.updatedAt,
        });
        result.pushedCount += 1;
      } else {
        const serverHeader = pushHeaderRes.serverRecord;
        // If only stats/timestamps diverged (not name/visibility/deleted), auto-reconcile header revision!
        const isTrivialHeaderDiff =
          !freshCol.deletedAt &&
          !serverHeader.deletedAt &&
          freshCol.name === serverHeader.name &&
          freshCol.visibility === serverHeader.visibility &&
          freshCol.countsAsOwned === serverHeader.countsAsOwned;

        if (isTrivialHeaderDiff) {
          const retryRes = await provider.pushCollectionHeader(
            { ...cloudHeader, revision: serverHeader.revision + 1 },
            serverHeader.revision,
          );
          if (retryRes.status === 'synced') {
            await db.collections.put({
              ...freshCol,
              ownerUid: uid,
              ownerHandle: normalizedHandle || retryRes.record.ownerHandle,
              revision: retryRes.record.revision,
              syncStatus: 'synced',
              cloudUpdatedAt: retryRes.record.updatedAt,
            });
            result.pushedCount += 1;
            continue;
          }
        }

        const conflictedLocal: CollectionRecord = {
          ...freshCol,
          ownerUid: freshCol.ownerUid ?? uid,
          ownerHandle: freshCol.ownerHandle ?? normalizedHandle,
          syncStatus: 'conflict',
        };
        await db.collections.put(conflictedLocal);
        result.conflicts.push({
          kind: 'collection',
          id: freshCol.id,
          localRecord: conflictedLocal,
          cloudRecord: serverHeader,
          detectedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      const classified = classifySyncError(err);
      const nextStatus: SyncStatus = classified.isOffline ? 'pending' : 'error';
      const latestCol = (await db.collections.get(col.id)) ?? col;
      await db.collections.put({
        ...latestCol,
        ownerUid: latestCol.ownerUid ?? uid,
        ownerHandle: latestCol.ownerHandle ?? normalizedHandle,
        syncStatus: nextStatus,
      });
      const errRec: SyncErrorRecord = {
        kind: 'collection',
        id: col.id,
        code: classified.code,
        message: classified.message,
        isOffline: classified.isOffline,
        isQuotaOrRateLimit: classified.isQuotaOrRateLimit,
      };
      result.errors.push(errRec);
    }
  }

  return result;
}

/** Resolves a collection-level metadata sync conflict (`keep-cloud`, `keep-local`, or `keep-both`). */
export async function resolveCollectionConflict(
  provider: CloudProvider,
  db: MtgCardDatabase,
  conflict: SyncConflict,
  resolution: ConflictResolution,
  uid: string,
  handle: string,
): Promise<SyncRunResult> {
  const cloud = conflict.cloudRecord as CloudCollectionRecord;
  const local =
    (await db.collections.get(conflict.id)) ?? (conflict.localRecord as CollectionRecord);
  const normalizedHandle = sanitizeOwnerHandle(handle);

  if (resolution === 'keep-cloud') {
    await db.collections.put(cloudHeaderToLocalCollection(cloud, local));
    if (!cloud.deletedAt && provider.pullCollectionChunksSince) {
      const chunks = await provider.pullCollectionChunksSince(cloud.id, null);
      await db.transaction('rw', db.collectionItems, db.collectionChunkState, async () => {
        await db.collectionItems.where('collectionId').equals(cloud.id).delete();
        await db.collectionChunkState.where('collectionId').equals(cloud.id).delete();
        const items: CollectionItemRecord[] = [];
        const states: CollectionChunkStateRecord[] = [];
        for (const chunk of chunks) {
          for (const [key, entry] of Object.entries(chunk.entries)) {
            items.push(compactCloudEntryToLocalItem(cloud.id, chunk.bucket, key, entry));
          }
          states.push({
            id: buildCollectionChunkStateId(cloud.id, chunk.bucket),
            collectionId: cloud.id,
            bucket: chunk.bucket,
            dirty: 0,
            revision: chunk.revision,
            cloudUpdatedAt: chunk.updatedAt,
          });
        }
        if (items.length > 0) await db.collectionItems.bulkPut(items);
        if (states.length > 0) await db.collectionChunkState.bulkPut(states);
      });
      await recalculateCollectionSummary(cloud.id, db);
    }
    return { pushedCount: 0, pulledCount: 1, conflicts: [], errors: [] };
  }

  if (resolution === 'keep-local') {
    await db.collections.put({
      ...local,
      ownerUid: uid,
      ownerHandle: normalizedHandle || local.ownerHandle,
      revision: cloud.revision,
      syncStatus: 'pending',
      cloudUpdatedAt: cloud.updatedAt,
    });
    return pushChunkedCollections(provider, db, uid, handle);
  }

  // 'keep-both': restore cloud to original ID and clone local into a new collection ID
  const now = new Date().toISOString();
  const copyId = generateCollectionId();
  const localItems = await db.collectionItems.where('collectionId').equals(local.id).toArray();
  const bucketCount = normalizeBucketCount(local.bucketCount || DEFAULT_COLLECTION_BUCKET_COUNT);
  const dirtyBuckets = new Set<number>();

  const clonedItems: CollectionItemRecord[] = localItems
    .filter((i) => !i.deletedAt && i.quantity > 0)
    .map((item) => {
      const b = computeCollectionBucket(item.itemKey, bucketCount);
      dirtyBuckets.add(b);
      return {
        ...item,
        id: buildCollectionItemRecordId(copyId, item.itemKey),
        collectionId: copyId,
        bucket: b,
        updatedAt: now,
      };
    });

  const copyCol: CollectionRecord = {
    ...local,
    id: copyId,
    name: makeLocalCopyName(local.name),
    isDefault: false,
    ownerUid: uid,
    ownerHandle: normalizedHandle,
    revision: 0,
    syncStatus: 'pending',
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  delete copyCol.cloudUpdatedAt;

  await db.transaction(
    'rw',
    db.collections,
    db.collectionItems,
    db.collectionChunkState,
    async () => {
      await db.collections.put(cloudHeaderToLocalCollection(cloud, local));
      await db.collections.put(copyCol);
      if (clonedItems.length > 0) {
        await db.collectionItems.bulkPut(clonedItems);
      }
      if (dirtyBuckets.size > 0) {
        await db.collectionChunkState.bulkPut(
          Array.from(dirtyBuckets).map((bucket) => ({
            id: buildCollectionChunkStateId(copyId, bucket),
            collectionId: copyId,
            bucket,
            dirty: 1 as const,
            revision: 0,
          })),
        );
      }
    },
  );

  const pushRes = await pushChunkedCollections(provider, db, uid, handle);
  return {
    pushedCount: pushRes.pushedCount,
    pulledCount: 1,
    conflicts: pushRes.conflicts,
    errors: pushRes.errors,
  };
}
