import { cardDb, type MtgCardDatabase } from '../db/cardDb.js';
import {
  DEFAULT_PRINTINGS_CACHE_TTL_MS,
  MIN_SCRYFALL_REQUEST_INTERVAL_MS,
  normalizeScryfallApiPrinting,
  selectPriceForFinish,
} from '../scanner/printingsService.js';
import type { CompactCard } from '../types/card.js';
import type { CollectionItemRecord, CollectionSummaryStats } from '../types/collection.js';
import type { PrintingsCacheRecord, ScryfallPrintingInfo } from '../types/scanner.js';

export const SCRYFALL_COLLECTION_BATCH_SIZE = 75;
export const DEFAULT_PRICE_STALE_MS = DEFAULT_PRINTINGS_CACHE_TTL_MS;

export interface ResolvedCollectionValuation extends CollectionSummaryStats {
  stalePrintingCount: number;
}

export interface RefreshCollectionPricesOptions {
  db?: MtgCardDatabase;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  forceAll?: boolean;
  staleMs?: number;
  minIntervalMs?: number;
  nowMs?: number;
  onProgress?: (progress: { completed: number; total: number; updatedItems: number }) => void;
}

export interface RefreshCollectionPricesResult {
  requestedPrintings: number;
  updatedPrintings: number;
  updatedItems: number;
  aborted: boolean;
  error?: string;
}

interface ScryfallCollectionApiResponse {
  object?: string;
  data?: Array<Parameters<typeof normalizeScryfallApiPrinting>[0]>;
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function isPriceStale(priceUpdatedAt: string | null | undefined, nowMs: number, staleMs: number): boolean {
  if (!priceUpdatedAt) return true;
  const parsed = Date.parse(priceUpdatedAt);
  if (!Number.isFinite(parsed)) return true;
  return nowMs - parsed >= staleMs;
}

/**
 * Resolves the best available offline-first USD unit price for a collection item:
 * 1. Printing-specific (`scryfallId`): `printingsCache` exact printing+finish -> `item.lastPriceUsd` -> catalog Oracle `priceUsd` (nonfoil only)
 * 2. Oracle-level: nightly catalog `priceUsd` -> `item.lastPriceUsd`
 */
export function resolveItemUnitPriceUsd(
  item: Pick<CollectionItemRecord, 'oracleId' | 'scryfallId' | 'finish' | 'lastPriceUsd'>,
  catalogByOracleId?: ReadonlyMap<string, CompactCard> | Record<string, CompactCard>,
  printingsByScryfallId?: ReadonlyMap<string, ScryfallPrintingInfo>,
): number | null {
  const catalogCard = catalogByOracleId
    ? catalogByOracleId instanceof Map
      ? catalogByOracleId.get(item.oracleId)
      : (catalogByOracleId as Record<string, CompactCard>)[item.oracleId]
    : undefined;

  if (item.scryfallId) {
    const cachedPrinting = printingsByScryfallId?.get(item.scryfallId.toLowerCase());
    if (cachedPrinting) {
      const liveOrCached = selectPriceForFinish(cachedPrinting.prices, item.finish);
      if (liveOrCached !== null) return roundUsd(liveOrCached);
    }
    if (typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)) {
      return roundUsd(item.lastPriceUsd);
    }
    if (item.finish === 'nonfoil' && catalogCard && typeof catalogCard.priceUsd === 'number') {
      return roundUsd(catalogCard.priceUsd);
    }
    return null;
  }

  if (item.finish === 'nonfoil' && catalogCard && typeof catalogCard.priceUsd === 'number') {
    return roundUsd(catalogCard.priceUsd);
  }
  if (typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)) {
    return roundUsd(item.lastPriceUsd);
  }
  return null;
}

/** Computes aggregate USD valuation, unpriced counts, and stale printing count across items. */
export function computeCollectionValuation(
  items: readonly CollectionItemRecord[],
  catalogByOracleId?: ReadonlyMap<string, CompactCard> | Record<string, CompactCard>,
  printingsByScryfallId?: ReadonlyMap<string, ScryfallPrintingInfo>,
  nowMs = Date.now(),
  staleMs = DEFAULT_PRICE_STALE_MS,
): ResolvedCollectionValuation {
  let totalCards = 0;
  let uniqueItems = 0;
  let totalUsd = 0;
  let unpricedCount = 0;
  let stalePrintingCount = 0;
  let latestPriceAt: string | null = null;
  const staleScryfallIds = new Set<string>();

  for (const item of items) {
    if (item.deletedAt || item.quantity <= 0) continue;
    const qty = Math.floor(item.quantity);
    uniqueItems += 1;
    totalCards += qty;

    const unitUsd = resolveItemUnitPriceUsd(item, catalogByOracleId, printingsByScryfallId);
    if (unitUsd !== null) {
      totalUsd += unitUsd * qty;
    } else {
      unpricedCount += qty;
    }

    if (item.scryfallId && isPriceStale(item.priceUpdatedAt, nowMs, staleMs)) {
      staleScryfallIds.add(item.scryfallId.toLowerCase());
    }

    if (item.priceUpdatedAt && (!latestPriceAt || item.priceUpdatedAt > latestPriceAt)) {
      latestPriceAt = item.priceUpdatedAt;
    }
  }

  stalePrintingCount = staleScryfallIds.size;

  return {
    totalCards,
    uniqueItems,
    estimatedUsd: roundUsd(totalUsd),
    unpricedCount,
    stalePrintingCount,
    lastPriceUpdatedAt: latestPriceAt,
  };
}

/** Loads cached printings from `printingsCache` indexed by `scryfallId` for fast local lookup. */
export async function loadCachedPrintingsMapForItems(
  items: readonly CollectionItemRecord[],
  db: MtgCardDatabase = cardDb,
): Promise<Map<string, ScryfallPrintingInfo>> {
  const oracleIds = Array.from(
    new Set(items.filter((i) => !i.deletedAt && i.scryfallId).map((i) => i.oracleId)),
  );
  const map = new Map<string, ScryfallPrintingInfo>();
  if (oracleIds.length === 0) return map;

  const records = await db.printingsCache.bulkGet(oracleIds);
  for (const rec of records) {
    if (!rec) continue;
    for (const p of rec.printings) {
      map.set(p.scryfallId.toLowerCase(), p);
    }
  }
  return map;
}

async function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Refreshes live printing+finish USD prices for printing-specific items in one or more collections
 * via Scryfall's free `POST /cards/collection` endpoint (75 IDs/request, polite 100ms delay).
 * Updates local `printingsCache`, `collectionItems.lastPriceUsd`, and collection summary totals
 * WITHOUT marking cloud chunks dirty (avoiding unnecessary Firestore writes).
 */
export async function refreshCollectionPricesFromScryfall(
  collectionIds: readonly string[],
  options: RefreshCollectionPricesOptions = {},
): Promise<RefreshCollectionPricesResult> {
  const db = options.db ?? cardDb;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const nowMs = options.nowMs ?? Date.now();
  const staleMs = options.staleMs ?? DEFAULT_PRICE_STALE_MS;
  const minIntervalMs = options.minIntervalMs ?? MIN_SCRYFALL_REQUEST_INTERVAL_MS;
  const forceAll = options.forceAll ?? false;

  if (collectionIds.length === 0) {
    return { requestedPrintings: 0, updatedPrintings: 0, updatedItems: 0, aborted: false };
  }

  const allItems = await db.collectionItems
    .where('collectionId')
    .anyOf([...collectionIds])
    .toArray();

  const targetScryfallIds = new Set<string>();
  for (const item of allItems) {
    if (item.deletedAt || item.quantity <= 0 || !item.scryfallId) continue;
    if (forceAll || isPriceStale(item.priceUpdatedAt, nowMs, staleMs)) {
      targetScryfallIds.add(item.scryfallId.toLowerCase());
    }
  }

  const idsList = Array.from(targetScryfallIds);
  if (idsList.length === 0) {
    return { requestedPrintings: 0, updatedPrintings: 0, updatedItems: 0, aborted: false };
  }

  const refreshedPrintings = new Map<string, ScryfallPrintingInfo>();
  const nowIso = new Date(nowMs).toISOString();
  let completed = 0;

  try {
    for (let i = 0; i < idsList.length; i += SCRYFALL_COLLECTION_BATCH_SIZE) {
      if (options.signal?.aborted) {
        return {
          requestedPrintings: idsList.length,
          updatedPrintings: refreshedPrintings.size,
          updatedItems: 0,
          aborted: true,
        };
      }

      if (i > 0) {
        await sleepMs(minIntervalMs, options.signal);
      }

      const batch = idsList.slice(i, i + SCRYFALL_COLLECTION_BATCH_SIZE);
      const response = await fetchImpl('https://api.scryfall.com/cards/collection', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          identifiers: batch.map((id) => ({ id })),
        }),
        signal: options.signal,
      });

      if (!response.ok) {
        throw new Error(`Scryfall price refresh failed (${response.status} ${response.statusText})`);
      }

      const payload = (await response.json()) as ScryfallCollectionApiResponse;
      for (const raw of payload.data ?? []) {
        const normalized = normalizeScryfallApiPrinting(raw, nowIso);
        if (normalized) {
          refreshedPrintings.set(normalized.scryfallId.toLowerCase(), normalized);
        }
      }

      completed += batch.length;
      options.onProgress?.({
        completed,
        total: idsList.length,
        updatedItems: refreshedPrintings.size,
      });
    }
  } catch (err) {
    if (options.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
      return {
        requestedPrintings: idsList.length,
        updatedPrintings: refreshedPrintings.size,
        updatedItems: 0,
        aborted: true,
      };
    }
    return {
      requestedPrintings: idsList.length,
      updatedPrintings: refreshedPrintings.size,
      updatedItems: 0,
      aborted: false,
      error: err instanceof Error ? err.message : 'Unable to refresh prices from Scryfall.',
    };
  }

  if (refreshedPrintings.size === 0) {
    return {
      requestedPrintings: idsList.length,
      updatedPrintings: 0,
      updatedItems: 0,
      aborted: false,
    };
  }

  // Persist refreshed printings into `printingsCache` & update item prices + collection totals locally
  let updatedItemCount = 0;
  await db.transaction('rw', db.printingsCache, db.collectionItems, db.collections, async () => {
    // 1. Upsert into `printingsCache` grouped by oracleId
    const byOracle = new Map<string, ScryfallPrintingInfo[]>();
    for (const p of refreshedPrintings.values()) {
      const list = byOracle.get(p.oracleId) ?? [];
      list.push(p);
      byOracle.set(p.oracleId, list);
    }

    const oracleIds = Array.from(byOracle.keys());
    const existingCache = await db.printingsCache.bulkGet(oracleIds);
    const cachePuts: PrintingsCacheRecord[] = [];
    for (let i = 0; i < oracleIds.length; i++) {
      const oracleId = oracleIds[i]!;
      const incoming = byOracle.get(oracleId)!;
      const existing = existingCache[i];
      const mergedMap = new Map<string, ScryfallPrintingInfo>();
      for (const prev of existing?.printings ?? []) {
        mergedMap.set(prev.scryfallId.toLowerCase(), prev);
      }
      for (const next of incoming) {
        mergedMap.set(next.scryfallId.toLowerCase(), next);
      }
      cachePuts.push({
        oracleId,
        fetchedAt: nowIso,
        isComplete: existing?.isComplete ?? false,
        printings: Array.from(mergedMap.values()),
      });
    }
    if (cachePuts.length > 0) {
      await db.printingsCache.bulkPut(cachePuts);
    }

    // 2. Update local item `lastPriceUsd` & `priceUpdatedAt` (does NOT dirty cloud sync chunks)
    const itemPuts: CollectionItemRecord[] = [];
    const touchedCollections = new Set<string>();
    for (const item of allItems) {
      if (item.deletedAt || item.quantity <= 0 || !item.scryfallId) continue;
      const refreshed = refreshedPrintings.get(item.scryfallId.toLowerCase());
      if (!refreshed) continue;
      const nextPrice = selectPriceForFinish(refreshed.prices, item.finish);
      itemPuts.push({
        ...item,
        lastPriceUsd: nextPrice,
        priceUpdatedAt: nowIso,
      });
      touchedCollections.add(item.collectionId);
    }

    if (itemPuts.length > 0) {
      await db.collectionItems.bulkPut(itemPuts);
      updatedItemCount = itemPuts.length;
    }

    // 3. Recompute summary totals for touched collections
    for (const colId of touchedCollections) {
      const col = await db.collections.get(colId);
      if (!col) continue;
      const colItems = await db.collectionItems.where('collectionId').equals(colId).toArray();
      let totalCards = 0;
      let uniqueItems = 0;
      let totalUsd = 0;
      let unpricedCount = 0;
      for (const row of colItems) {
        if (row.deletedAt || row.quantity <= 0) continue;
        uniqueItems += 1;
        totalCards += row.quantity;
        if (typeof row.lastPriceUsd === 'number' && Number.isFinite(row.lastPriceUsd)) {
          totalUsd += row.lastPriceUsd * row.quantity;
        } else {
          unpricedCount += row.quantity;
        }
      }
      await db.collections.put({
        ...col,
        totalCards,
        uniqueItems,
        estimatedUsd: roundUsd(totalUsd),
        unpricedCount,
        lastPriceUpdatedAt: nowIso,
      });
    }
  });

  return {
    requestedPrintings: idsList.length,
    updatedPrintings: refreshedPrintings.size,
    updatedItems: updatedItemCount,
    aborted: false,
  };
}
