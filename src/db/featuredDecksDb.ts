import type { CompactCard } from '../types/card.js';
import type { CloudDeckRecord } from '../types/cloud.js';
import type { DeckCardEntry } from '../types/deck.js';
import {
  evaluateFeaturedDeckCandidate,
  type FeaturedDeckRecord,
  type FeaturedDecksFeed,
} from '../types/featuredDeck.js';
import { cardDb, type MtgCardDatabase } from './cardDb.js';

export const STATIC_FEATURED_DECKS_CACHE_KEY = 'static-featured-decks';
export const PUBLIC_CLOUD_DECKS_CACHE_KEY = 'public-cloud-decks';
export const PUBLIC_CLOUD_DECKS_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_FEATURED_FETCH_TIMEOUT_MS = 3500;

export interface SyncFeaturedDecksOptions {
  db?: MtgCardDatabase;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface SyncFeaturedDecksResult {
  feed: FeaturedDecksFeed;
  fromCache: boolean;
}

export interface CachedPublicCloudDecks {
  decks: CloudDeckRecord[];
  savedAtMs: number;
  isFresh: boolean;
}

function isValidFeaturedDecksFeed(value: unknown): value is FeaturedDecksFeed {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FeaturedDecksFeed>;
  return (
    typeof candidate.version === 'string' &&
    typeof candidate.generatedAt === 'string' &&
    Array.isArray(candidate.decks)
  );
}

/**
 * Reads the cached static featured-decks feed from IndexedDB for instant offline-first painting.
 */
export async function readCachedStaticFeaturedDecks(
  db: MtgCardDatabase = cardDb,
): Promise<FeaturedDecksFeed | null> {
  try {
    const rec = await db.featuredDecksCache.get(STATIC_FEATURED_DECKS_CACHE_KEY);
    if (rec && isValidFeaturedDecksFeed(rec.payload)) {
      return rec.payload;
    }
  } catch {
    // Non-fatal in restricted storage environments
  }
  return null;
}

/**
 * Fetches `/data/featured-decks.json` with a short timeout and falls back cleanly to IndexedDB
 * when offline or unreachable.
 */
export async function syncStaticFeaturedDecks(
  options: SyncFeaturedDecksOptions = {},
): Promise<SyncFeaturedDecksResult> {
  const db = options.db ?? cardDb;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_FEATURED_FETCH_TIMEOUT_MS);

  const cached = await readCachedStaticFeaturedDecks(db);

  const isExplicitOffline =
    options.fetchImpl === undefined &&
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.onLine === false;

  if (isExplicitOffline && cached) {
    return { feed: cached, fromCache: true };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const fetchPromise = fetchImpl(`${baseUrl}/data/featured-decks.json`, {
      cache: 'no-cache',
      ...(controller ? { signal: controller.signal } : {}),
    });

    const resp =
      timeoutMs > 0
        ? await Promise.race([
            fetchPromise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller?.abort();
                reject(new Error(`Featured decks fetch timed out after ${timeoutMs}ms`));
              }, timeoutMs);
            }),
          ])
        : await fetchPromise;

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }

    const parsed = (await resp.json()) as unknown;
    if (!isValidFeaturedDecksFeed(parsed)) {
      throw new Error('Malformed featured-decks.json payload');
    }

    try {
      await db.featuredDecksCache.put({
        id: STATIC_FEATURED_DECKS_CACHE_KEY,
        version: parsed.version,
        savedAt: new Date().toISOString(),
        payload: parsed,
      });
    } catch {
      // Non-fatal: still return freshly fetched feed even if storage quota is full
    }

    return { feed: parsed, fromCache: false };
  } catch (err: unknown) {
    if (cached) {
      return { feed: cached, fromCache: true };
    }
    throw err instanceof Error
      ? err
      : new Error('Unable to load featured decks and no offline cache exists.');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Reads cached Ripple99 public cloud decks along with freshness status (30-min TTL).
 */
export async function readCachedPublicCloudDecks(
  db: MtgCardDatabase = cardDb,
  nowMs = Date.now(),
  ttlMs = PUBLIC_CLOUD_DECKS_TTL_MS,
): Promise<CachedPublicCloudDecks | null> {
  try {
    const rec = await db.featuredDecksCache.get(PUBLIC_CLOUD_DECKS_CACHE_KEY);
    if (!rec || !Array.isArray(rec.payload)) return null;
    const savedAtMs = Date.parse(rec.savedAt);
    const validSavedMs = Number.isFinite(savedAtMs) ? savedAtMs : 0;
    return {
      decks: rec.payload as CloudDeckRecord[],
      savedAtMs: validSavedMs,
      isFresh: validSavedMs > 0 && nowMs - validSavedMs < ttlMs,
    };
  } catch {
    return null;
  }
}

/**
 * Persists fetched Ripple99 public cloud decks into IndexedDB with a timestamp for TTL checks.
 */
export async function saveCachedPublicCloudDecks(
  decks: readonly CloudDeckRecord[],
  db: MtgCardDatabase = cardDb,
): Promise<void> {
  try {
    await db.featuredDecksCache.put({
      id: PUBLIC_CLOUD_DECKS_CACHE_KEY,
      version: String(decks.length),
      savedAt: new Date().toISOString(),
      payload: [...decks],
    });
  } catch {
    // Non-fatal storage error
  }
}

/**
 * Converts a Ripple99 public `CloudDeckRecord` into a validated `FeaturedDeckRecord`
 * using the exact same 100-card Commander legality and deck-health gate as the nightly pipeline.
 * Returns `null` if incomplete (<100 cards), illegal, or missing unresolved cards.
 */
export function convertCloudDeckToFeaturedDeck(
  cloudDeck: CloudDeckRecord,
  resolvedCardsById: Readonly<Record<string, CompactCard>>,
): FeaturedDeckRecord | null {
  if (cloudDeck.deletedAt || cloudDeck.visibility !== 'public') return null;
  if (!cloudDeck.commanderOracleIds || cloudDeck.commanderOracleIds.length === 0) return null;

  const commanders: CompactCard[] = [];
  const commanderIds = new Set<string>();

  for (const oracleOrCardId of cloudDeck.commanderOracleIds) {
    const card = resolvedCardsById[oracleOrCardId];
    if (!card || !card.isCommanderEligible) return null;
    if (commanderIds.has(card.id)) continue;
    commanderIds.add(card.id);
    commanders.push(card);
  }

  if (commanders.length < 1 || commanders.length > 2) return null;

  const mainboardEntries: DeckCardEntry[] = [];
  const mainboardCounts: Record<string, number> = {};

  for (const [oracleOrCardId, qty] of Object.entries(cloudDeck.mainboard ?? {})) {
    if (!Number.isFinite(qty) || qty <= 0) continue;
    const card = resolvedCardsById[oracleOrCardId];
    if (!card) return null;
    if (commanderIds.has(card.id)) continue;
    const prevQty = mainboardCounts[card.id] ?? 0;
    mainboardCounts[card.id] = prevQty + qty;
  }

  for (const [cardId, quantity] of Object.entries(mainboardCounts)) {
    const card = resolvedCardsById[cardId] ?? Object.values(resolvedCardsById).find((c) => c.id === cardId);
    if (!card) return null;
    mainboardEntries.push({ card, quantity });
  }

  const evaluation = evaluateFeaturedDeckCandidate({
    name: cloudDeck.name,
    author: cloudDeck.ownerHandle || 'Ripple99 Builder',
    source: 'ripple99',
    commanders,
    mainboardEntries,
    rawDescription: cloudDeck.description,
    popularityHint: 11,
    updatedAt: cloudDeck.updatedAt,
  });

  if (!evaluation.valid) return null;

  return {
    id: `ripple99-${cloudDeck.id}`,
    name: cloudDeck.name.trim(),
    author: cloudDeck.ownerHandle ? `@${cloudDeck.ownerHandle.replace(/^@/, '')}` : 'Ripple99 Builder',
    source: 'ripple99',
    publishedAt: cloudDeck.createdAt || cloudDeck.updatedAt,
    updatedAt: cloudDeck.updatedAt,
    commanderIds: commanders.map((c) => c.id),
    mainboard: mainboardCounts,
    colorIdentity: evaluation.colorIdentity,
    badges: evaluation.badges,
    themes: evaluation.themes,
    summary: evaluation.summary,
    estimatedPriceUsd: evaluation.estimatedPriceUsd,
    avgCmc: evaluation.analytics.averageCmc,
    roleSummary: evaluation.roleSummary,
    qualityScore: evaluation.qualityScore,
  };
}

/**
 * Blends validated Ripple99 public community decks naturally into the curated static feed
 * without crowding out external variety (inserting community decks evenly among the top slots).
 */
export function mergeFeaturedDeckPools(
  staticDecks: readonly FeaturedDeckRecord[],
  communityDecks: readonly FeaturedDeckRecord[],
): FeaturedDeckRecord[] {
  if (communityDecks.length === 0) return [...staticDecks];
  if (staticDecks.length === 0) return [...communityDecks];

  const sortedCommunity = [...communityDecks].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.qualityScore - a.qualityScore,
  );
  const seenIds = new Set<string>();
  const merged: FeaturedDeckRecord[] = [];
  let commIdx = 0;

  for (let i = 0; i < staticDecks.length; i++) {
    // Sprinkle one fresh Ripple99 community deck every 3 external decks (slots 2, 6, 10, ...)
    if (commIdx < sortedCommunity.length && (i === 1 || (i > 1 && (i - 1) % 3 === 0))) {
      const comm = sortedCommunity[commIdx++]!;
      if (!seenIds.has(comm.id)) {
        seenIds.add(comm.id);
        merged.push(comm);
      }
    }

    const ext = staticDecks[i]!;
    if (!seenIds.has(ext.id)) {
      seenIds.add(ext.id);
      merged.push(ext);
    }
  }

  while (commIdx < sortedCommunity.length) {
    const comm = sortedCommunity[commIdx++]!;
    if (!seenIds.has(comm.id)) {
      seenIds.add(comm.id);
      merged.push(comm);
    }
  }

  return merged;
}
