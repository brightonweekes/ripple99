import {
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Loader2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { canAddCardToDeck, canPairCommanders } from '../search/commanderRules.js';
import type { CompactCard } from '../types/card.js';
import type { ViewMode } from '../types/deck.js';
import {
  CATALOG_BATCH_SIZE,
  CATALOG_MAX_CARDS_PER_PAGE,
  type ScoredCardMatch,
  type SearchResponsePayload,
} from '../types/search.js';
import { CardTile } from './CardTile.js';

interface CardGridProps {
  searchResult: SearchResponsePayload | null;
  viewMode: ViewMode;
  commanders: readonly CompactCard[];
  enforceColorIdentity: boolean;
  isLoadingMore?: boolean;
  getCardQuantity: (cardId: string) => number;
  isCommander: (cardId: string) => boolean;
  onPageChange: (page: number) => void;
  onLoadMore?: () => void;
  onInspectCard: (match: ScoredCardMatch) => void;
  onAddCard: (card: CompactCard) => void;
  onRemoveOneCard: (cardId: string) => void;
  onSetCommander: (card: CompactCard) => void;
  onAddPartner: (card: CompactCard) => void;
}

function PaginationBar({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}) {
  if (totalPages <= 1) return null;

  return (
    <div className="flex items-center justify-center gap-1.5 text-xs">
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onPageChange(1)}
        aria-label="First page"
        className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-200 transition hover:border-slate-600 disabled:opacity-35"
      >
        <ChevronsLeft className="h-4 w-4" />
      </button>
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onPageChange(page - 1)}
        className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-200 transition hover:border-slate-600 disabled:opacity-35"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
        Prev
      </button>
      <span className="px-3 font-mono text-slate-300">
        Page {page} / {totalPages}
      </span>
      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onPageChange(page + 1)}
        className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-200 transition hover:border-slate-600 disabled:opacity-35"
      >
        Next
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onPageChange(totalPages)}
        aria-label="Last page"
        className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-200 transition hover:border-slate-600 disabled:opacity-35"
      >
        <ChevronsRight className="h-4 w-4" />
      </button>
    </div>
  );
}

export function CardGrid({
  searchResult,
  viewMode,
  commanders,
  enforceColorIdentity,
  isLoadingMore = false,
  getCardQuantity,
  isCommander,
  onPageChange,
  onLoadMore,
  onInspectCard,
  onAddCard,
  onRemoveOneCard,
  onSetCommander,
  onAddPartner,
}: CardGridProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const [showBackToTop, setShowBackToTop] = useState(false);

  const loadedCount = searchResult?.matches.length ?? 0;
  const currentPage = searchResult?.page ?? 1;
  const hasMoreInPage = Boolean(searchResult?.hasMoreInPage && onLoadMore);
  const batchThreshold = searchResult?.pageSize ?? CATALOG_BATCH_SIZE;
  const hasLoadedPastFirstBatch = loadedCount > batchThreshold;
  const prevPageRef = useRef<number>(currentPage);

  // Ensure page transitions always start cleanly at the top before observing the sentinel
  useEffect(() => {
    if (prevPageRef.current !== currentPage) {
      prevPageRef.current = currentPage;
      window.scrollTo?.(0, 0);
    }
  }, [currentPage]);

  // Auto-load the next batch as the user approaches the bottom of the grid.
  // Defer attaching by one animation frame so page switches finish jumping to y=0 first.
  useEffect(() => {
    if (!hasMoreInPage || isLoadingMore || !onLoadMore) return;
    const target = sentinelRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;

    let observer: IntersectionObserver | null = null;
    const frameId = requestAnimationFrame(() => {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            onLoadMore();
          }
        },
        { rootMargin: '450px 0px' },
      );
      observer.observe(target);
    });

    return () => {
      cancelAnimationFrame(frameId);
      observer?.disconnect();
    };
  }, [currentPage, hasMoreInPage, isLoadingMore, loadedCount, onLoadMore]);

  // Show subtle Back-to-top button once scrolled past the first batch of 48 cards
  useEffect(() => {
    if (!hasLoadedPastFirstBatch || typeof window === 'undefined') {
      setShowBackToTop(false);
      return;
    }

    const syncScroll = () => {
      setShowBackToTop(window.scrollY > 360);
    };

    syncScroll();
    window.addEventListener('scroll', syncScroll, { passive: true });
    return () => window.removeEventListener('scroll', syncScroll);
  }, [hasLoadedPastFirstBatch]);

  if (!searchResult) {
    return (
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6 4xl:grid-cols-8">
        {Array.from({ length: 24 }).map((_, i) => (
          <div
            key={i}
            className="aspect-[5/7] animate-pulse rounded-xl border border-slate-800 bg-slate-900/50"
          />
        ))}
      </div>
    );
  }

  if (searchResult.matches.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-12 text-center">
        <p className="text-sm font-medium text-slate-300">
          No Commander-legal cards match the active filters.
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Try unlocking Color Identity or removing one of the filter chips above.
        </p>
      </div>
    );
  }

  const gridClass =
    viewMode === 'detailed'
      ? 'grid grid-cols-1 gap-3 xl:grid-cols-2 4xl:grid-cols-3'
      : viewMode === 'compact'
        ? 'grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-4 xl:grid-cols-6 2xl:grid-cols-8 4xl:grid-cols-12'
        : 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-6 4xl:grid-cols-8';

  const primaryCommander = commanders.length === 1 ? commanders[0] : undefined;
  const pageCapacity = searchResult.pageCapacity ?? CATALOG_MAX_CARDS_PER_PAGE;
  const rangeStart = searchResult.rangeStart ?? (searchResult.page - 1) * pageCapacity;
  const pageEndLimit = Math.min(searchResult.totalMatches, rangeStart + pageCapacity);
  const remainingInPage = Math.max(0, pageEndLimit - (rangeStart + loadedCount));
  const nextBatchSize = Math.min(batchThreshold, Math.max(1, remainingInPage));

  return (
    <div className="space-y-5">
      <div className={gridClass}>
        {searchResult.matches.map((match) => {
          const card = match.card;
          const qty = getCardQuantity(card.id);
          const cmdFlag = isCommander(card.id);
          const addCheck = canAddCardToDeck(card, qty, commanders, enforceColorIdentity);
          const partnerPossible =
            primaryCommander !== undefined && canPairCommanders(primaryCommander, card);

          return (
            <CardTile
              key={card.id}
              match={match}
              viewMode={viewMode}
              quantityInDeck={qty}
              isCommander={cmdFlag}
              canAddAsPartner={partnerPossible}
              canAddMore={addCheck.allowed}
              addBlockedReason={addCheck.reason}
              onInspect={onInspectCard}
              onAddCard={onAddCard}
              onRemoveOneCard={onRemoveOneCard}
              onSetCommander={onSetCommander}
              onAddPartner={onAddPartner}
            />
          );
        })}
      </div>

      {hasMoreInPage && (
        <div
          ref={sentinelRef}
          data-testid="catalog-load-more-sentinel"
          className="flex items-center justify-center py-2"
        >
          {isLoadingMore ? (
            <span className="inline-flex items-center gap-2 text-xs text-slate-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
              Loading more cards...
            </span>
          ) : (
            <button
              type="button"
              onClick={onLoadMore}
              className="rounded-lg border border-slate-800 bg-slate-900/80 px-3 py-1.5 text-xs font-medium text-slate-300 transition hover:border-slate-600 hover:text-slate-100"
            >
              Load {nextBatchSize} more {nextBatchSize === 1 ? 'card' : 'cards'}
            </button>
          )}
        </div>
      )}

      <PaginationBar
        page={searchResult.page}
        totalPages={searchResult.totalPages}
        onPageChange={onPageChange}
      />

      {showBackToTop && (
        <button
          type="button"
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          aria-label="Back to top"
          data-testid="catalog-back-to-top"
          className="fixed bottom-5 right-4 z-30 inline-flex items-center gap-1.5 rounded-full border border-slate-700/80 bg-slate-900/85 px-3 py-2 text-xs font-medium text-slate-200 shadow-lg backdrop-blur transition hover:border-amber-400/60 hover:bg-slate-900 hover:text-amber-200"
        >
          <ArrowUp className="h-3.5 w-3.5 text-amber-400" />
          <span>Top</span>
        </button>
      )}
    </div>
  );
}
