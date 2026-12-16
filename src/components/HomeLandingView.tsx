import {
  ChevronDown,
  Compass,
  FileUp,
  Plus,
  Shuffle,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { SavedDeckRecord } from '../db/cardDb.js';
import { useFeaturedDecks } from '../hooks/useFeaturedDecks.js';
import type { CompactCard } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';
import type { FeaturedDeckRecord } from '../types/featuredDeck.js';
import { FeaturedDeckCard } from './FeaturedDeckCard.js';
import { FeaturedDeckModal } from './FeaturedDeckModal.js';
import { HomeParallaxBackdrop } from './HomeParallaxBackdrop.js';
import { ResumeDeckCard, selectLastEditedDeck } from './ResumeDeckCard.js';
import { Ripple99Logo } from './Ripple99Logo.js';

export interface HomeLandingViewProps {
  deck: DeckDraft;
  savedDecks: readonly SavedDeckRecord[];
  syncReady: boolean;
  suppressModalEscape?: boolean;
  /** Optional preloaded feed for deterministic tests or SSR. */
  initialFeaturedDecks?: readonly FeaturedDeckRecord[];
  /** Optional pre-resolved commander card lookup for deterministic tests or SSR. */
  initialResolvedCards?: Readonly<Record<string, CompactCard>>;
  resolveCards: (req: {
    ids?: string[];
    names?: string[];
  }) => Promise<{ byId: Record<string, CompactCard>; byName: Record<string, CompactCard> }>;
  onStartNewDeck: () => void;
  onOpenImportModal: () => void;
  onBrowseCatalog: () => void;
  onResumeDeck: (deckId: string) => void;
  onOpenAllDecks: () => void;
  onImportFeaturedDeck: (
    deck: FeaturedDeckRecord,
    commanders: CompactCard[],
    mainboard: Record<string, DeckCardEntry>,
  ) => void;
  onInspectCard: (card: CompactCard) => void;
}

export function HomeLandingView({
  deck,
  savedDecks,
  syncReady,
  suppressModalEscape = false,
  initialFeaturedDecks,
  initialResolvedCards,
  resolveCards,
  onStartNewDeck,
  onOpenImportModal,
  onBrowseCatalog,
  onResumeDeck,
  onOpenAllDecks,
  onImportFeaturedDeck,
  onInspectCard,
}: HomeLandingViewProps) {
  const {
    visibleDecks,
    totalCount,
    hasMore,
    isLoading,
    error,
    showMore,
    shuffle,
  } = useFeaturedDecks({
    syncReady,
    resolveCards,
    initialDecks: initialFeaturedDecks,
  });

  const [selectedDeck, setSelectedDeck] = useState<FeaturedDeckRecord | null>(null);
  const [resolvedCommandersById, setResolvedCommandersById] = useState<
    Record<string, CompactCard>
  >(() => (initialResolvedCards ? { ...initialResolvedCards } : {}));

  const lastEditedDeck = useMemo(
    () => selectLastEditedDeck(savedDecks, deck),
    [deck, savedDecks],
  );

  // Resolve commander cards only for currently visible cards + the single resume card
  const neededCommanderIds = useMemo(() => {
    const ids = new Set<string>();
    if (lastEditedDeck) {
      for (const id of lastEditedDeck.commanderIds) ids.add(id);
    }
    for (const featured of visibleDecks) {
      for (const id of featured.commanderIds) ids.add(id);
    }
    return Array.from(ids);
  }, [lastEditedDeck, visibleDecks]);

  useEffect(() => {
    if (!syncReady || neededCommanderIds.length === 0) return;
    const missingIds = neededCommanderIds.filter((id) => !resolvedCommandersById[id]);
    if (missingIds.length === 0) return;

    let cancelled = false;
    void resolveCards({ ids: missingIds })
      .then(({ byId }) => {
        if (cancelled) return;
        setResolvedCommandersById((prev) => ({ ...prev, ...byId }));
      })
      .catch(() => {
        // Non-fatal: cards still render gracefully with fallback styling
      });

    return () => {
      cancelled = true;
    };
  }, [neededCommanderIds, resolveCards, resolvedCommandersById, syncReady]);

  const resumeCommanders = useMemo(() => {
    if (!lastEditedDeck) return [];
    if (lastEditedDeck.id === deck.id && deck.commanders.length > 0) {
      return deck.commanders;
    }
    return lastEditedDeck.commanderIds
      .map((id) => resolvedCommandersById[id])
      .filter((c): c is CompactCard => Boolean(c));
  }, [deck.commanders, deck.id, lastEditedDeck, resolvedCommandersById]);

  const visibleSavedCount = useMemo(
    () => savedDecks.filter((d) => !d.deletedAt).length,
    [savedDecks],
  );

  const handleImportAndClose = (
    featured: FeaturedDeckRecord,
    commanders: CompactCard[],
    mainboard: Record<string, DeckCardEntry>,
  ) => {
    setSelectedDeck(null);
    onImportFeaturedDeck(featured, commanders, mainboard);
  };

  return (
    <>
      <HomeParallaxBackdrop />
      <main
        aria-label="Ripple99 Home"
        className="relative z-10 mx-auto flex w-full max-w-[1600px] flex-col gap-12 px-4 pb-16 pt-10 sm:gap-16 sm:px-6 sm:pt-16"
      >
        {/* Spacious Hero Brand Slot (Reserved Top & Center for Future Iconic Title & Slogan) */}
        <section
          aria-label="Ripple99"
          data-testid="home-hero-brand-slot"
          className="mx-auto flex w-full max-w-3xl flex-col items-center py-4 text-center sm:py-8"
        >
          <div className="mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-slate-700/80 bg-slate-900 shadow-xl shadow-black/60 sm:h-16 sm:w-16">
            <Ripple99Logo className="h-9 w-9 sm:h-10 sm:w-10" />
          </div>

          <h2 className="text-4xl font-extrabold tracking-tight text-slate-50 drop-shadow-[0_2px_18px_rgba(2,6,23,0.9)] sm:text-6xl">
            Ripple99
          </h2>
          <p className="mt-3 text-base font-medium tracking-wide text-slate-300 drop-shadow-[0_1px_12px_rgba(2,6,23,0.9)] sm:text-xl">
            Build Decks, Not Piles.
          </p>

          {/* Quiet, High-Utility Quick Actions */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={onStartNewDeck}
              className="inline-flex items-center gap-2 rounded-full bg-amber-500 px-5 py-2.5 text-xs font-bold text-slate-950 shadow-lg shadow-black/40 transition hover:bg-amber-400 sm:text-sm"
            >
              <Plus className="h-4 w-4" />
              <span>New Deck</span>
            </button>

            <button
              type="button"
              onClick={onOpenImportModal}
              className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900 px-4 py-2.5 text-xs font-semibold text-slate-200 shadow-lg shadow-black/40 transition hover:border-slate-600 hover:bg-slate-800 hover:text-white sm:text-sm"
            >
              <FileUp className="h-4 w-4 text-slate-400" />
              <span>Import List</span>
            </button>

            <button
              type="button"
              onClick={onBrowseCatalog}
              className="inline-flex items-center gap-2 rounded-full border border-slate-700/90 bg-slate-950 px-4 py-2.5 text-xs font-semibold text-slate-200 shadow-lg shadow-black/40 transition hover:border-slate-600 hover:bg-slate-900 hover:text-white sm:text-sm"
            >
              <Compass className="h-4 w-4 text-slate-400" />
              <span>Browse Catalog</span>
            </button>
          </div>
        </section>

        {/* Returning User Section: Pick Up Where You Left Off */}
        {lastEditedDeck && (
          <ResumeDeckCard
            summary={lastEditedDeck}
            commanders={resumeCommanders}
            totalSavedDecks={visibleSavedCount}
            onResume={onResumeDeck}
            onOpenAllDecks={onOpenAllDecks}
          />
        )}

        {/* Pure Spacious Trending Decks Grid */}
        <section aria-label="Fresh Commander Decks" className="space-y-6">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-xl font-bold tracking-tight text-slate-50 drop-shadow-[0_2px_12px_rgba(2,6,23,0.9)] sm:text-2xl">
                Fresh Commander Decks
              </h3>
              <p className="text-xs text-slate-300 drop-shadow-[0_1px_10px_rgba(2,6,23,0.9)] sm:text-sm">
                Hand-checked 100-card lists updated daily — inspect any deck or import it straight into Studio.
              </p>
            </div>

            {totalCount > 1 && (
              <button
                type="button"
                onClick={shuffle}
                title="Shuffle deck showcase"
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700/90 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-200 shadow-md shadow-black/40 transition hover:border-slate-600 hover:bg-slate-800 hover:text-white"
              >
                <Shuffle className="h-3.5 w-3.5 text-amber-400" />
                <span>Shuffle</span>
              </button>
            )}
          </div>

          {isLoading && visibleDecks.length === 0 ? (
            <div
              aria-label="Loading featured decks"
              className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4"
            >
              {Array.from({ length: 8 }).map((_, idx) => (
                <div
                  key={idx}
                  className="overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 shadow-lg shadow-black/40"
                >
                  <div className="h-40 animate-pulse bg-slate-800/80" />
                  <div className="space-y-3 p-5">
                    <div className="h-4 w-2/3 animate-pulse rounded bg-slate-800" />
                    <div className="h-3 w-1/2 animate-pulse rounded bg-slate-800/70" />
                    <div className="h-3 w-1/3 animate-pulse rounded bg-slate-800/50 pt-3" />
                  </div>
                </div>
              ))}
            </div>
          ) : visibleDecks.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-800 bg-slate-900 px-6 py-16 text-center shadow-lg shadow-black/40">
              <p className="text-sm font-semibold text-slate-200">
                {error
                  ? 'Featured decks are temporarily unavailable offline.'
                  : 'No featured decks available yet.'}
              </p>
              <p className="mt-1.5 max-w-md text-xs text-slate-400">
                You can still build a deck from scratch, import any text list, or explore the full local card catalog offline.
              </p>
            </div>
          ) : (
            <>
              <div
                data-testid="featured-decks-grid"
                className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4"
              >
                {visibleDecks.map((featuredDeck) => {
                  const commanders = featuredDeck.commanderIds
                    .map((id) => resolvedCommandersById[id])
                    .filter((c): c is CompactCard => Boolean(c));
                  return (
                    <FeaturedDeckCard
                      key={featuredDeck.id}
                      deck={featuredDeck}
                      commanders={commanders}
                      onSelect={setSelectedDeck}
                    />
                  );
                })}
              </div>

              {hasMore && (
                <div className="flex justify-center pt-4">
                  <button
                    type="button"
                    onClick={showMore}
                    className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900 px-6 py-2.5 text-xs font-semibold text-slate-200 shadow-lg shadow-black/45 transition hover:border-amber-400/50 hover:bg-slate-800 hover:text-amber-200 sm:text-sm"
                  >
                    <span>Show More Decks</span>
                    <ChevronDown className="h-4 w-4 text-slate-400" />
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        {/* Rich Deck Snapshot & 1-Click Import Modal */}
        <FeaturedDeckModal
          deck={selectedDeck}
          suppressEscapeClose={suppressModalEscape}
          resolveCards={resolveCards}
          onImportDeck={handleImportAndClose}
          onInspectCard={onInspectCard}
          onClose={() => setSelectedDeck(null)}
        />
      </main>
    </>
  );
}
