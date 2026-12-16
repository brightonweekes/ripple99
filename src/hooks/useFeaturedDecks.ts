import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isFirebaseConfigured, lazyFirebaseProvider } from '../cloud/lazyFirebaseProvider.js';
import {
  convertCloudDeckToFeaturedDeck,
  mergeFeaturedDeckPools,
  readCachedPublicCloudDecks,
  readCachedStaticFeaturedDecks,
  saveCachedPublicCloudDecks,
  syncStaticFeaturedDecks,
} from '../db/featuredDecksDb.js';
import type { CompactCard } from '../types/card.js';
import type { CloudDeckRecord } from '../types/cloud.js';
import type { FeaturedDeckRecord } from '../types/featuredDeck.js';

export const INITIAL_VISIBLE_FEATURED_DECKS = 24;
export const SHOW_MORE_STEP = 24;

export interface UseFeaturedDecksOptions {
  syncReady: boolean;
  resolveCards: (req: {
    ids?: string[];
    names?: string[];
  }) => Promise<{ byId: Record<string, CompactCard>; byName: Record<string, CompactCard> }>;
  initialDecks?: readonly FeaturedDeckRecord[];
}

export interface UseFeaturedDecksResult {
  decks: FeaturedDeckRecord[];
  visibleDecks: FeaturedDeckRecord[];
  totalCount: number;
  hasMore: boolean;
  isLoading: boolean;
  error: string | null;
  showMore: () => void;
  shuffle: () => void;
}

function collectCloudDeckIds(cloudDecks: readonly CloudDeckRecord[]): string[] {
  const ids = new Set<string>();
  for (const deck of cloudDecks) {
    for (const id of deck.commanderOracleIds ?? []) ids.add(id);
    for (const id of Object.keys(deck.mainboard ?? {})) ids.add(id);
  }
  return Array.from(ids);
}

/**
 * Pure Fisher-Yates shuffle that avoids repeating the exact same first deck when >1 decks exist.
 */
export function shuffleFeaturedDecks(
  decks: readonly FeaturedDeckRecord[],
  randomFn: () => number = Math.random,
): FeaturedDeckRecord[] {
  if (decks.length <= 1) return [...decks];
  const copy = [...decks];
  const firstIdBefore = copy[0]!.id;

  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(randomFn() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }

  if (copy[0]!.id === firstIdBefore && copy.length > 1) {
    const tmp = copy[0]!;
    copy[0] = copy[1]!;
    copy[1] = tmp;
  }

  return copy;
}

// Reset on every fresh page load; preserved across tab switches within the same session.
let sessionShuffledOrder: string[] | null = null;

/**
 * Loads the offline-first nightly featured deck feed from IndexedDB / `/data/featured-decks.json`,
 * shuffles once on page load via `shuffleFeaturedDecks`, lazily merges validated Ripple99 public
 * cloud decks when Firebase is configured, and exposes clean Show More + Shuffle controls.
 */
export function useFeaturedDecks({
  syncReady,
  resolveCards,
  initialDecks,
}: UseFeaturedDecksOptions): UseFeaturedDecksResult {
  const hasInitial = initialDecks !== undefined;
  const [staticDecks, setStaticDecks] = useState<FeaturedDeckRecord[]>(() =>
    initialDecks ? [...initialDecks] : [],
  );
  const [communityDecks, setCommunityDecks] = useState<FeaturedDeckRecord[]>([]);
  const [shuffledOrder, setShuffledOrder] = useState<string[] | null>(() =>
    hasInitial ? null : sessionShuffledOrder,
  );
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_FEATURED_DECKS);
  const [isLoading, setIsLoading] = useState(!hasInitial);
  const [error, setError] = useState<string | null>(null);

  const cloudAttemptedRef = useRef(false);

  // 1. Instant IndexedDB cache paint + background refresh of /data/featured-decks.json
  useEffect(() => {
    if (hasInitial) return;
    let cancelled = false;

    const applyInitialShuffleIfNeeded = (loaded: readonly FeaturedDeckRecord[]) => {
      if (!sessionShuffledOrder && loaded.length > 1) {
        sessionShuffledOrder = shuffleFeaturedDecks(loaded).map((d) => d.id);
        setShuffledOrder(sessionShuffledOrder);
      }
    };

    void (async () => {
      try {
        const cached = await readCachedStaticFeaturedDecks();
        if (!cancelled && cached && cached.decks.length > 0) {
          applyInitialShuffleIfNeeded(cached.decks);
          setStaticDecks(cached.decks);
          setIsLoading(false);
        }

        const synced = await syncStaticFeaturedDecks();
        if (!cancelled) {
          applyInitialShuffleIfNeeded(synced.feed.decks);
          setStaticDecks(synced.feed.decks);
          setError(null);
          setIsLoading(false);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setIsLoading(false);
          setError(
            err instanceof Error
              ? err.message
              : 'Could not load featured decks right now.',
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hasInitial]);

  // 2. Non-blocking background merge of Ripple99 public cloud decks (only when Firebase is configured)
  useEffect(() => {
    if (hasInitial || !syncReady || cloudAttemptedRef.current) return;
    if (!isFirebaseConfigured()) return;
    cloudAttemptedRef.current = true;

    let cancelled = false;

    void (async () => {
      try {
        const cachedCloud = await readCachedPublicCloudDecks();
        let rawCloudDecks: CloudDeckRecord[] | null = null;

        if (cachedCloud && cachedCloud.isFresh) {
          rawCloudDecks = cachedCloud.decks;
        } else {
          const isOffline =
            typeof navigator !== 'undefined' && navigator.onLine === false;
          if (!isOffline && lazyFirebaseProvider.listPublicDecks) {
            try {
              const fetched = await lazyFirebaseProvider.listPublicDecks(15);
              rawCloudDecks = fetched;
              await saveCachedPublicCloudDecks(fetched);
            } catch {
              rawCloudDecks = cachedCloud?.decks ?? null;
            }
          } else {
            rawCloudDecks = cachedCloud?.decks ?? null;
          }
        }

        if (cancelled || !rawCloudDecks || rawCloudDecks.length === 0) return;

        const allIds = collectCloudDeckIds(rawCloudDecks);
        if (allIds.length === 0) return;

        const { byId } = await resolveCards({ ids: allIds });
        if (cancelled) return;

        const validated: FeaturedDeckRecord[] = [];
        for (const cloudDeck of rawCloudDecks) {
          const converted = convertCloudDeckToFeaturedDeck(cloudDeck, byId);
          if (converted) {
            validated.push(converted);
          }
        }

        if (!cancelled && validated.length > 0) {
          setCommunityDecks(validated);
        }
      } catch {
        // Non-fatal: static nightly feed still powers Home seamlessly
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hasInitial, resolveCards, syncReady]);

  const mergedDecks = useMemo(
    () => mergeFeaturedDeckPools(staticDecks, communityDecks),
    [communityDecks, staticDecks],
  );

  const decks = useMemo(() => {
    if (!shuffledOrder) return mergedDecks;
    const byId = new Map(mergedDecks.map((d) => [d.id, d]));
    const ordered: FeaturedDeckRecord[] = [];
    for (const id of shuffledOrder) {
      const item = byId.get(id);
      if (item) {
        ordered.push(item);
        byId.delete(id);
      }
    }
    for (const remaining of byId.values()) {
      ordered.push(remaining);
    }
    return ordered;
  }, [mergedDecks, shuffledOrder]);

  const visibleDecks = useMemo(
    () => decks.slice(0, visibleCount),
    [decks, visibleCount],
  );

  const hasMore = visibleCount < decks.length;

  const showMore = useCallback(() => {
    setVisibleCount((prev) => prev + SHOW_MORE_STEP);
  }, []);

  const shuffle = useCallback(() => {
    const nextOrder = shuffleFeaturedDecks(decks).map((d) => d.id);
    sessionShuffledOrder = nextOrder;
    setShuffledOrder(nextOrder);
    setVisibleCount(INITIAL_VISIBLE_FEATURED_DECKS);
  }, [decks]);

  return {
    decks,
    visibleDecks,
    totalCount: decks.length,
    hasMore,
    isLoading,
    error,
    showMore,
    shuffle,
  };
}
