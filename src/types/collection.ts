import type { DeckVisibility, SyncStatus } from './cloud.js';
import type { CardFinish } from './scanner.js';

export type CollectionKind = 'collection' | 'trade' | 'wishlist' | 'custom';

export const VALID_COLLECTION_KINDS: readonly CollectionKind[] = [
  'collection',
  'trade',
  'wishlist',
  'custom',
] as const;

export const ALL_OWNED_COLLECTION_ID = '__all_owned__';
export const DEFAULT_COLLECTION_NAME = 'My Collection';
export const DEFAULT_COLLECTION_BUCKET_COUNT = 8;
export const MAX_COLLECTION_BUCKET_COUNT = 32;
export const BUCKET_RESHARD_THRESHOLD = 1500;
export const MAX_COLLECTION_CHUNK_ENTRIES = 2000;

export const COLLECTION_KIND_META: Readonly<
  Record<
    CollectionKind,
    { label: string; shortLabel: string; defaultCountsAsOwned: boolean; description: string }
  >
> = {
  collection: {
    label: 'Collection',
    shortLabel: 'Owned',
    defaultCountsAsOwned: true,
    description: 'Owned cards that count toward your overall collection & value.',
  },
  trade: {
    label: 'Trade Binder',
    shortLabel: 'Trade',
    defaultCountsAsOwned: true,
    description: 'Owned cards available for trading with friends.',
  },
  wishlist: {
    label: 'Wishlist',
    shortLabel: 'Wishlist',
    defaultCountsAsOwned: false,
    description: 'Cards you want to acquire (excluded from owned totals by default).',
  },
  custom: {
    label: 'Custom Binder',
    shortLabel: 'Binder',
    defaultCountsAsOwned: true,
    description: 'Custom folder, cube, staples box, or project binder.',
  },
};

/**
 * Deterministic 32-bit FNV-1a hash (cross-runtime Web-standard).
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic item key within a collection:
 * - Printing-specific: `p:<scryfallId>:<finish>`
 * - Oracle-level: `o:<oracleId>:<finish>`
 */
export function buildCollectionItemKey(opts: {
  oracleId: string;
  scryfallId?: string | null;
  finish?: CardFinish;
}): string {
  const finish: CardFinish = opts.finish ?? 'nonfoil';
  const scryfallId = opts.scryfallId?.trim().toLowerCase();
  if (scryfallId) {
    return `p:${scryfallId}:${finish}`;
  }
  const oracleId = opts.oracleId.trim().toLowerCase();
  return `o:${oracleId}:${finish}`;
}

export function buildCollectionItemRecordId(collectionId: string, itemKey: string): string {
  return `${collectionId}::${itemKey}`;
}

export function buildCollectionChunkStateId(collectionId: string, bucket: number): string {
  return `${collectionId}:${bucket}`;
}

export function normalizeBucketCount(bucketCount: number | undefined): number {
  if (!bucketCount || !Number.isFinite(bucketCount) || bucketCount <= DEFAULT_COLLECTION_BUCKET_COUNT) {
    return DEFAULT_COLLECTION_BUCKET_COUNT;
  }
  if (bucketCount <= 16) return 16;
  return MAX_COLLECTION_BUCKET_COUNT;
}

export function computeCollectionBucket(itemKey: string, bucketCount = DEFAULT_COLLECTION_BUCKET_COUNT): number {
  const normalized = normalizeBucketCount(bucketCount);
  return fnv1a32(itemKey) % normalized;
}

/** Local IndexedDB record for a collection's metadata, summary stats, and sync state. */
export interface CollectionRecord {
  id: string;
  name: string;
  description?: string;
  kind: CollectionKind;
  countsAsOwned: boolean;
  isDefault?: boolean;
  bucketCount: number;
  totalCards: number;
  uniqueItems: number;
  estimatedUsd: number;
  unpricedCount: number;
  lastPriceUpdatedAt?: string | null;
  visibility: DeckVisibility;
  sharedWithUids?: string[];
  ownerUid?: string | null;
  ownerHandle?: string;
  revision: number;
  syncStatus: SyncStatus;
  cloudUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

/** Local IndexedDB record for a single card/printing entry inside a collection. */
export interface CollectionItemRecord {
  /** Composite PK: `${collectionId}::${itemKey}` */
  id: string;
  collectionId: string;
  itemKey: string;
  bucket: number;
  oracleId: string;
  /** Present when exact printing was scanned, chosen, or imported via CSV. */
  scryfallId?: string;
  finish: CardFinish;
  quantity: number;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  treatmentLabels?: string[];
  /** Snapshot display name so banned / non-Commander scanned cards still render cleanly offline. */
  name: string;
  commanderLegal: boolean;
  lastPriceUsd: number | null;
  priceUpdatedAt?: string | null;
  note?: string;
  addedAt: string;
  updatedAt: string;
  /** Non-null marks a tombstone for multi-device chunk sync deletion. */
  deletedAt?: string | null;
}

/** Tracks per-bucket local dirty state and synced revision for chunked cloud sync. */
export interface CollectionChunkStateRecord {
  /** Composite PK: `${collectionId}:${bucket}` */
  id: string;
  collectionId: string;
  bucket: number;
  dirty: 0 | 1;
  revision: number;
  cloudUpdatedAt?: string;
}

/** Compact wire format for an item stored inside a Firestore chunk document. */
export interface CompactCloudCollectionItem {
  /** oracleId */
  o: string;
  /** scryfallId (omitted for Oracle-level entries) */
  s?: string;
  /** finish */
  f: CardFinish;
  /** quantity */
  q: number;
  /** setCode */
  sc?: string;
  /** setName */
  sn?: string;
  /** collectorNumber */
  cn?: string;
  /** treatmentLabels */
  tl?: string[];
  /** card name snapshot */
  nm: string;
  /** commanderLegal */
  cl: boolean;
  /** lastPriceUsd */
  p?: number | null;
  /** note */
  nt?: string;
  /** addedAt ISO */
  a?: string;
  /** updatedAt ISO (used for item-level LWW merge across devices) */
  u: string;
  /** deletedAt ISO tombstone */
  d?: string | null;
}

/** Canonical Firestore header document at `/collections/{collectionId}`. */
export interface CloudCollectionRecord {
  id: string;
  ownerUid: string;
  ownerHandle: string;
  name: string;
  description?: string;
  kind: CollectionKind;
  countsAsOwned: boolean;
  bucketCount: number;
  totalCards: number;
  uniqueItems: number;
  estimatedUsd: number;
  visibility: DeckVisibility;
  sharedWithUids: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

/** Canonical Firestore chunk document at `/collections/{collectionId}/chunks/{bucket}`. */
export interface CloudCollectionChunkRecord {
  collectionId: string;
  bucket: number;
  ownerUid: string;
  entries: Record<string, CompactCloudCollectionItem>;
  revision: number;
  updatedAt: string;
}

/** Lightweight summary of a friend's shared collection stored in `/friendCatalogs/{ownerUid}`. */
export interface FriendCollectionSummary {
  id: string;
  ownerUid: string;
  ownerHandle: string;
  name: string;
  description?: string;
  kind: CollectionKind;
  totalCards: number;
  uniqueItems: number;
  estimatedUsd: number;
  visibility: DeckVisibility;
  updatedAt: string;
}

/** Aggregate valuation & counts summary for a single collection or "All Owned". */
export interface CollectionSummaryStats {
  totalCards: number;
  uniqueItems: number;
  estimatedUsd: number;
  unpricedCount: number;
  lastPriceUpdatedAt: string | null;
}
