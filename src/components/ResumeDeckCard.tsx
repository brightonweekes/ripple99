import { ArrowRight, Clock, FolderOpen, Layers } from 'lucide-react';
import { isUntouchedStarterDeck } from '../cloud/syncEngine.js';
import type { SavedDeckRecord } from '../db/cardDb.js';
import { getCombinedColorIdentity } from '../search/commanderRules.js';
import { deriveArtCropImageUrl, type CompactCard } from '../types/card.js';
import type { DeckDraft } from '../types/deck.js';
import { ColorIdentityBadges } from './ManaSymbol.js';

export interface ResumeDeckSummary {
  id: string;
  name: string;
  commanderIds: string[];
  totalCards: number;
  updatedAt: string;
}

function countSavedRecordCards(record: SavedDeckRecord): number {
  let total = record.commanderIds.length;
  for (const qty of Object.values(record.mainboard)) {
    if (qty > 0) total += qty;
  }
  return total;
}

function isDraftEdited(deck: DeckDraft): boolean {
  if (deck.commanders.length > 0) return true;
  if (Object.values(deck.mainboard).some((e) => e.quantity > 0)) return true;
  if (Object.values(deck.sideboard).some((e) => e.quantity > 0)) return true;
  const trimmed = deck.name.trim();
  return Boolean(trimmed && trimmed !== 'Untitled Commander Deck');
}

/**
 * Selects the user's most recently edited real deck for "Pick up where you left off".
 * Returns `null` for brand-new visitors who only have an untouched empty starter deck.
 */
export function selectLastEditedDeck(
  savedDecks: readonly SavedDeckRecord[],
  activeDeck: DeckDraft,
): ResumeDeckSummary | null {
  const candidates: ResumeDeckSummary[] = [];

  for (const record of savedDecks) {
    if (record.deletedAt) continue;
    if (isUntouchedStarterDeck(record)) continue;
    candidates.push({
      id: record.id,
      name: record.name.trim() || 'Untitled Commander Deck',
      commanderIds: record.commanderIds,
      totalCards: countSavedRecordCards(record),
      updatedAt: record.updatedAt || record.createdAt,
    });
  }

  if (isDraftEdited(activeDeck)) {
    let activeTotal = activeDeck.commanders.length;
    for (const entry of Object.values(activeDeck.mainboard)) {
      if (entry.quantity > 0) activeTotal += entry.quantity;
    }
    const activeSummary: ResumeDeckSummary = {
      id: activeDeck.id,
      name: activeDeck.name.trim() || 'Untitled Commander Deck',
      commanderIds: activeDeck.commanders.map((c) => c.id),
      totalCards: activeTotal,
      updatedAt: activeDeck.updatedAt || activeDeck.createdAt,
    };
    const existingIdx = candidates.findIndex((c) => c.id === activeDeck.id);
    if (existingIdx >= 0) {
      candidates[existingIdx] = activeSummary;
    } else {
      candidates.push(activeSummary);
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return candidates[0] ?? null;
}

/**
 * Formats an ISO timestamp into a concise human-friendly relative label.
 */
export function formatRelativeUpdatedAt(isoString: string, nowMs = Date.now()): string {
  const parsed = Date.parse(isoString);
  if (!Number.isFinite(parsed)) return 'Recently edited';

  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return 'Edited just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Edited ${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `Edited ${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `Edited ${diffDays}d ago`;

  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
    }).format(new Date(parsed));
    return `Edited ${formatted}`;
  } catch {
    return 'Recently edited';
  }
}

export interface ResumeDeckCardProps {
  summary: ResumeDeckSummary;
  commanders: readonly CompactCard[];
  totalSavedDecks: number;
  onResume: (deckId: string) => void;
  onOpenAllDecks: () => void;
}

export function ResumeDeckCard({
  summary,
  commanders,
  totalSavedDecks,
  onResume,
  onOpenAllDecks,
}: ResumeDeckCardProps) {
  const leadCommander = commanders[0];
  const artCropUrl = leadCommander
    ? leadCommander.artCrop || deriveArtCropImageUrl(leadCommander.imageNormal)
    : '';
  const colorIdentity = getCombinedColorIdentity(commanders);
  const commanderLine =
    commanders.length > 0
      ? commanders.map((c) => c.name).join(' & ')
      : 'No commander assigned yet';

  return (
    <section
      aria-label="Pick up where you left off"
      data-testid="resume-deck-section"
      className="mx-auto w-full max-w-4xl"
    >
      <div className="relative overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-900/85 shadow-xl shadow-slate-950/50 transition hover:border-amber-500/40">
        {/* Subtle commander art backdrop */}
        {artCropUrl && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 left-0 w-full sm:w-2/3"
          >
            <img
              src={artCropUrl}
              alt=""
              loading="lazy"
              className="h-full w-full object-cover object-center opacity-22"
            />
            <div className="absolute inset-0 bg-gradient-to-r from-slate-950/65 via-slate-900/90 to-slate-900" />
          </div>
        )}

        <div className="relative flex flex-col gap-4 p-5 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-5">
          <div className="flex min-w-0 items-center gap-4">
            {leadCommander && (leadCommander.imageSmall || leadCommander.imageNormal) ? (
              <div className="mtg-card-corners hidden h-16 w-12 shrink-0 overflow-hidden border border-amber-400/40 bg-slate-950 shadow-md sm:block">
                <img
                  src={leadCommander.imageSmall || leadCommander.imageNormal}
                  alt={leadCommander.name}
                  className="h-full w-full scale-[1.015] object-cover object-top"
                />
              </div>
            ) : (
              <div className="hidden h-14 w-11 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-950/80 text-amber-400 sm:flex">
                <Layers className="h-5 w-5" />
              </div>
            )}

            <div className="min-w-0 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-300/90">
                Pick up where you left off
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-base font-bold text-slate-100 sm:text-lg">
                  {summary.name}
                </h2>
                {colorIdentity.length > 0 && (
                  <ColorIdentityBadges colors={colorIdentity} size="xs" />
                )}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-400">
                <span className="truncate max-w-[260px] sm:max-w-[340px]">{commanderLine}</span>
                <span className="text-slate-700">·</span>
                <span
                  className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none ${
                    summary.totalCards === 100
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : summary.totalCards > 100
                        ? 'bg-rose-500/15 text-rose-300'
                        : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {summary.totalCards}/100
                </span>
                <span className="inline-flex items-center gap-1 text-[11px] text-slate-400">
                  <Clock className="h-3 w-3 text-slate-500" />
                  {formatRelativeUpdatedAt(summary.updatedAt)}
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 sm:flex-nowrap">
            {totalSavedDecks > 1 && (
              <button
                type="button"
                onClick={onOpenAllDecks}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700/90 bg-slate-950/70 px-3.5 py-2 text-xs font-semibold text-slate-300 transition hover:border-slate-600 hover:text-white"
              >
                <FolderOpen className="h-3.5 w-3.5 text-slate-400" />
                <span>All Decks ({totalSavedDecks})</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onResume(summary.id)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 shadow-sm transition hover:bg-amber-400"
            >
              <span>Open in Studio</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
