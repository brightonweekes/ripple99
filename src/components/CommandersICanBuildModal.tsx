import { Compass, Crown, Loader2, Play, Sparkles, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { THEME_BY_ID } from '../config/searchConfig.js';
import type { CompactCard } from '../types/card.js';
import { ALL_OWNED_COLLECTION_ID, type CollectionRecord } from '../types/collection.js';
import type {
  AnalyzeBuildCommandersRequest,
  AnalyzeBuildCommandersResponse,
  CommanderAnalyzerMode,
  CommanderBuildCandidate,
} from '../types/search.js';
import { ColorIdentityBadges } from './ManaSymbol.js';

export interface CommandersICanBuildModalProps {
  open: boolean;
  collections: readonly CollectionRecord[];
  initialCollectionId?: string;
  analyzeBuildCommanders: (
    request: AnalyzeBuildCommandersRequest,
  ) => Promise<AnalyzeBuildCommandersResponse>;
  onStartDeckWithCommander: (commander: CompactCard, filterCollectionIds: string[]) => void;
  onInspectCard?: (card: CompactCard) => void;
  onClose: () => void;
}

export function CommandersICanBuildModal({
  open,
  collections,
  initialCollectionId = ALL_OWNED_COLLECTION_ID,
  analyzeBuildCommanders,
  onStartDeckWithCommander,
  onInspectCard,
  onClose,
}: CommandersICanBuildModalProps) {
  const [mode, setMode] = useState<CommanderAnalyzerMode>('owned-commanders');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>(initialCollectionId);
  const [maxPriceUsd, setMaxPriceUsd] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AnalyzeBuildCommandersResponse | null>(null);

  useEffect(() => {
    if (open) {
      setSelectedCollectionId(initialCollectionId);
    }
  }, [initialCollectionId, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void analyzeBuildCommanders({
      collectionIds: [selectedCollectionId],
      mode,
      maxCommanderPriceUsd: mode === 'discover-unowned' ? maxPriceUsd : null,
      limit: 36,
    })
      .then((res) => {
        if (!cancelled) {
          setResult(res);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResult(null);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [analyzeBuildCommanders, maxPriceUsd, mode, open, selectedCollectionId]);

  if (!open) return null;

  const candidates: CommanderBuildCandidate[] = result?.candidates ?? [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Commanders I Can Build"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl"
      >
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-amber-500/40 bg-amber-500/15 text-amber-300">
              <Crown className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-100">Commanders I Can Build</h2>
              <p className="text-[11px] text-slate-400">
                Ranked by owned synergy depth, color-identity pool, and Commander role coverage
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Commanders I Can Build"
            className="rounded-lg border border-slate-700 bg-slate-950 p-1.5 text-slate-400 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode & Collection Controls */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 bg-slate-950/50 px-5 py-3 text-xs">
          <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-950 p-1">
            <button
              type="button"
              onClick={() => setMode('owned-commanders')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                mode === 'owned-commanders'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Crown className="h-3.5 w-3.5" />
              Commanders I Own
            </button>
            <button
              type="button"
              onClick={() => setMode('discover-unowned')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                mode === 'discover-unowned'
                  ? 'bg-violet-500 text-white'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Compass className="h-3.5 w-3.5" />
              Discover New Commanders
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-slate-400">
              <span>From:</span>
              <select
                aria-label="Collection pool for commander analysis"
                value={selectedCollectionId}
                onChange={(e) => setSelectedCollectionId(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-100 outline-none focus:border-amber-400"
              >
                <option value={ALL_OWNED_COLLECTION_ID}>All Owned Collections</option>
                {collections.map((col) => (
                  <option key={col.id} value={col.id}>
                    {col.name} ({col.totalCards})
                  </option>
                ))}
              </select>
            </label>

            {mode === 'discover-unowned' && (
              <select
                aria-label="Max unowned commander price"
                value={maxPriceUsd === null ? '' : String(maxPriceUsd)}
                onChange={(e) => setMaxPriceUsd(e.target.value ? Number(e.target.value) : null)}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-100 outline-none focus:border-violet-400"
              >
                <option value="">Any Commander Price</option>
                <option value="2">Commander ≤ $2</option>
                <option value="5">Commander ≤ $5</option>
                <option value="15">Commander ≤ $15</option>
              </select>
            )}
          </div>
        </div>

        {/* Results */}
        <div className="flex-1 overflow-y-auto p-5">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-2 py-16 text-xs text-slate-400">
              <Loader2 className="h-6 w-6 animate-spin text-amber-400" />
              Analyzing synergies across your collection...
            </div>
          ) : (result?.ownedPoolSize ?? 0) === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center">
              <p className="text-sm font-semibold text-slate-200">No Commander-legal cards found in this collection yet</p>
              <p className="mt-1 text-xs text-slate-400">
                Scan cards, import a CSV/list, or add cards to your collection to see which Commanders you can build today.
              </p>
            </div>
          ) : candidates.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-800 p-10 text-center">
              <p className="text-sm font-semibold text-slate-200">
                {mode === 'owned-commanders'
                  ? 'No owned Commanders found in this collection'
                  : 'No matching Commanders found with your current filter'}
              </p>
              <p className="mt-1 text-xs text-slate-400">
                {mode === 'owned-commanders'
                  ? 'Try switching to "Discover New Commanders" to see Commanders you could pick up to lead the cards you already own!'
                  : 'Add more cards or relax the price filter to see suggestions.'}
              </p>
              {mode === 'owned-commanders' && (
                <button
                  type="button"
                  onClick={() => setMode('discover-unowned')}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-xl bg-violet-500 px-3.5 py-2 text-xs font-semibold text-white hover:bg-violet-400"
                >
                  <Compass className="h-3.5 w-3.5" />
                  Discover New Commanders
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <span>
                  Evaluated against <strong className="text-slate-200">{result?.ownedPoolSize.toLocaleString()}</strong> unique Commander-legal cards in pool
                </span>
                <span className="font-mono">
                  {candidates.length} matches · {result?.executionTimeMs.toFixed(1)} ms
                </span>
              </div>

              {candidates.map((cand) => (
                <div
                  key={cand.commander.id}
                  className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-950/75 p-3.5 transition hover:border-amber-500/40 sm:flex-row sm:items-start"
                >
                  {/* Portrait */}
                  <button
                    type="button"
                    onClick={() => onInspectCard?.(cand.commander)}
                    className="h-24 w-17 shrink-0 overflow-hidden rounded-lg border border-slate-700/80 bg-slate-900"
                  >
                    {cand.commander.imageSmall ? (
                      <img
                        src={cand.commander.imageSmall}
                        alt={cand.commander.name}
                        loading="lazy"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-[10px] text-slate-500">
                        Card
                      </div>
                    )}
                  </button>

                  {/* Details */}
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="truncate text-sm font-bold text-slate-100">
                            {cand.commander.name}
                          </h3>
                          <ColorIdentityBadges colors={cand.commander.colorIdentity} size="xs" />
                          {cand.isOwnedCommander ? (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-300 ring-1 ring-emerald-500/35">
                              Owned
                            </span>
                          ) : (
                            <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200 ring-1 ring-violet-500/35">
                              {cand.commander.priceUsd !== null
                                ? `Pickup ~$${cand.commander.priceUsd.toFixed(2)}`
                                : 'Unowned'}
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-slate-400">{cand.commander.typeLine}</p>
                      </div>

                      <div className="flex items-center gap-2">
                        <div className="text-right">
                          <div className="font-mono text-sm font-bold text-amber-300">
                            {cand.readinessScore}%
                          </div>
                          <div className="text-[10px] text-slate-500">Readiness</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onStartDeckWithCommander(cand.commander, [selectedCollectionId]);
                            onClose();
                          }}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-bold text-slate-950 transition hover:bg-amber-400"
                        >
                          <Play className="h-3.5 w-3.5" />
                          Build Deck
                        </button>
                      </div>
                    </div>

                    {/* Metrics & Roles */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 font-semibold text-violet-200">
                        <Sparkles className="h-3 w-3" />
                        {cand.ownedSynergyCount} Owned Synergies
                      </span>
                      <span className="rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">
                        {cand.ownedLegalPoolCount} Legal Cards Owned
                      </span>
                      <span className="rounded-md border border-slate-800 bg-slate-900/70 px-2 py-0.5 text-slate-400">
                        Ramp {cand.ownedRoleCounts.ramp} · Draw {cand.ownedRoleCounts.draw} · Removal{' '}
                        {cand.ownedRoleCounts.removal} · Lands {cand.ownedRoleCounts.lands}
                      </span>
                    </div>

                    {/* Top Owned Synergy Cards */}
                    {cand.topOwnedSynergyCards.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 text-[10px]">
                        <span className="text-slate-500">Top owned matches:</span>
                        {cand.topOwnedSynergyCards.slice(0, 5).map((card) => (
                          <button
                            key={card.id}
                            type="button"
                            onClick={() => onInspectCard?.(card)}
                            className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-slate-300 hover:border-amber-400/50 hover:text-amber-200"
                          >
                            {card.name}
                          </button>
                        ))}
                        {cand.matchedThemes.slice(0, 2).map((t) => (
                          <span
                            key={t}
                            className="rounded bg-slate-800/80 px-1.5 py-0.5 text-slate-400"
                          >
                            {THEME_BY_ID[t]?.label ?? t}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
