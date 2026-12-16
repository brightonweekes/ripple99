import {
  Check,
  Copy,
  Crown,
  Download,
  ExternalLink,
  Loader2,
  X,
} from 'lucide-react';
import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react';
import { computeDeckAnalytics } from '../deck/deckAnalytics.js';
import { exportDeckToText } from '../deck/deckSerializer.js';
import { formatRippleThemeLabel } from '../search/rippleEngine.js';
import { deriveArtCropImageUrl, type CompactCard } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';
import {
  formatFeaturedDeckSource,
  type FeaturedDeckRecord,
} from '../types/featuredDeck.js';
import { FeaturedDeckBadgePill } from './FeaturedDeckCard.js';
import { ColorIdentityBadges, ManaCostDisplay } from './ManaSymbol.js';

export type SnapshotGroupMode = 'role' | 'type';

interface CardGroupSection {
  key: string;
  label: string;
  entries: DeckCardEntry[];
  totalCount: number;
}

function getPrimaryTypeBucket(card: CompactCard): string {
  const t = card.typeLine.toLowerCase();
  if (t.includes('land')) return 'Lands';
  if (t.includes('creature')) return 'Creatures';
  if (t.includes('instant') || t.includes('sorcery')) return 'Instants & Sorceries';
  if (t.includes('artifact')) return 'Artifacts';
  if (t.includes('enchantment')) return 'Enchantments';
  if (t.includes('planeswalker')) return 'Planeswalkers';
  return 'Other';
}

function getPrimaryRoleBucket(card: CompactCard): string {
  const t = card.typeLine.toLowerCase();
  if (t.includes('land')) return 'Lands';
  if (card.roles.includes('ramp')) return 'Ramp';
  if (card.roles.includes('draw')) return 'Card Draw';
  if (card.roles.includes('wipe')) return 'Board Wipes';
  if (card.roles.includes('removal')) return 'Targeted Removal';
  if (card.roles.includes('tutor')) return 'Tutors';
  if (card.roles.includes('protection')) return 'Protection';
  if (card.roles.includes('recursion')) return 'Recursion';
  return 'Synergy & Core';
}

const ROLE_ORDER = [
  'Ramp',
  'Card Draw',
  'Targeted Removal',
  'Board Wipes',
  'Tutors',
  'Recursion',
  'Protection',
  'Synergy & Core',
  'Lands',
];

const TYPE_ORDER = [
  'Creatures',
  'Instants & Sorceries',
  'Artifacts',
  'Enchantments',
  'Planeswalkers',
  'Other',
  'Lands',
];

export function groupSnapshotEntries(
  entries: readonly DeckCardEntry[],
  mode: SnapshotGroupMode,
): CardGroupSection[] {
  const buckets = new Map<string, DeckCardEntry[]>();
  for (const entry of entries) {
    if (entry.quantity <= 0) continue;
    const key =
      mode === 'role' ? getPrimaryRoleBucket(entry.card) : getPrimaryTypeBucket(entry.card);
    const list = buckets.get(key) ?? [];
    list.push(entry);
    buckets.set(key, list);
  }

  const order = mode === 'role' ? ROLE_ORDER : TYPE_ORDER;
  const sections: CardGroupSection[] = [];

  for (const label of order) {
    const list = buckets.get(label);
    if (!list || list.length === 0) continue;
    list.sort((a, b) => a.card.cmc - b.card.cmc || a.card.name.localeCompare(b.card.name));
    sections.push({
      key: label.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      label,
      entries: list,
      totalCount: list.reduce((sum, e) => sum + e.quantity, 0),
    });
  }

  return sections;
}

function formatUsd(priceUsd: number | null): string {
  if (typeof priceUsd !== 'number' || !Number.isFinite(priceUsd)) return '—';
  return `$${priceUsd.toFixed(2)}`;
}

const MODAL_ART_MASK_STYLE: CSSProperties = {
  maskImage: 'linear-gradient(to right, transparent 0%, black 28%)',
  WebkitMaskImage: 'linear-gradient(to right, transparent 0%, black 28%)',
};

export interface FeaturedDeckModalProps {
  deck: FeaturedDeckRecord | null;
  initialCommanders?: readonly CompactCard[];
  initialMainboard?: Readonly<Record<string, DeckCardEntry>>;
  suppressEscapeClose?: boolean;
  resolveCards: (req: {
    ids?: string[];
    names?: string[];
  }) => Promise<{ byId: Record<string, CompactCard>; byName: Record<string, CompactCard> }>;
  onImportDeck: (
    deck: FeaturedDeckRecord,
    commanders: CompactCard[],
    mainboard: Record<string, DeckCardEntry>,
  ) => void;
  onInspectCard: (card: CompactCard) => void;
  onClose: () => void;
}

export function FeaturedDeckModal({
  deck,
  initialCommanders,
  initialMainboard,
  suppressEscapeClose = false,
  resolveCards,
  onImportDeck,
  onInspectCard,
  onClose,
}: FeaturedDeckModalProps) {
  const titleId = useId();
  const [groupMode, setGroupMode] = useState<SnapshotGroupMode>('role');
  const [hydratedCommanders, setHydratedCommanders] = useState<CompactCard[]>(() =>
    initialCommanders ? [...initialCommanders] : [],
  );
  const [hydratedMainboard, setHydratedMainboard] = useState<Record<string, DeckCardEntry>>(
    () => (initialMainboard ? { ...initialMainboard } : {}),
  );
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Close on Escape (unless CardDetailModal is open on top)
  useEffect(() => {
    if (!deck || suppressEscapeClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [deck, onClose, suppressEscapeClose]);

  // Hydrate full 100-card list lazily when modal opens
  useEffect(() => {
    if (!deck) return;
    setCopied(false);

    if (initialCommanders !== undefined && initialMainboard !== undefined) {
      setHydratedCommanders([...initialCommanders]);
      setHydratedMainboard({ ...initialMainboard });
      setLoading(false);
      setLoadError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    const ids = Array.from(
      new Set([...deck.commanderIds, ...Object.keys(deck.mainboard)]),
    );

    void resolveCards({ ids })
      .then(({ byId }) => {
        if (cancelled) return;
        const cmds: CompactCard[] = [];
        for (const id of deck.commanderIds) {
          const card = byId[id];
          if (card && !cmds.some((c) => c.id === card.id)) {
            cmds.push(card);
          }
        }

        const main: Record<string, DeckCardEntry> = {};
        for (const [id, qty] of Object.entries(deck.mainboard)) {
          const card = byId[id];
          if (card && qty > 0) {
            const prev = main[card.id];
            main[card.id] = { card, quantity: (prev?.quantity ?? 0) + qty };
          }
        }

        setHydratedCommanders(cmds);
        setHydratedMainboard(main);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError('Could not load the full card list right now.');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [deck, initialCommanders, initialMainboard, resolveCards]);

  const previewDraft = useMemo<DeckDraft | null>(() => {
    if (!deck) return null;
    return {
      id: deck.id,
      name: deck.name,
      commanders: hydratedCommanders,
      mainboard: hydratedMainboard,
      sideboard: {},
      lockSearchToCommanderIdentity: true,
      createdAt: deck.publishedAt,
      updatedAt: deck.updatedAt,
    };
  }, [deck, hydratedCommanders, hydratedMainboard]);

  const analytics = useMemo(
    () => (previewDraft ? computeDeckAnalytics(previewDraft) : null),
    [previewDraft],
  );

  const groupedSections = useMemo(
    () => groupSnapshotEntries(Object.values(hydratedMainboard), groupMode),
    [groupMode, hydratedMainboard],
  );

  if (!deck) return null;

  const leadCommander = hydratedCommanders[0];
  const artCropUrl = leadCommander
    ? leadCommander.artCrop || deriveArtCropImageUrl(leadCommander.imageNormal)
    : '';
  const sourceLabel = formatFeaturedDeckSource(deck);

  const landsStat = analytics && analytics.totalCount > 0 ? analytics.landCount : deck.roleSummary.lands;
  const rampStat = analytics && analytics.totalCount > 0 ? analytics.roleCounts.ramp : deck.roleSummary.ramp;
  const drawStat = analytics && analytics.totalCount > 0 ? analytics.roleCounts.draw : deck.roleSummary.draw;
  const removalStat =
    analytics && analytics.totalCount > 0 ? analytics.roleCounts.removal : deck.roleSummary.removal;
  const wipeStat = analytics && analytics.totalCount > 0 ? analytics.roleCounts.wipe : deck.roleSummary.wipe;
  const avgCmcStat =
    analytics && analytics.totalCount > 0 ? analytics.averageCmc : deck.avgCmc;

  const canImport = !loading && hydratedCommanders.length > 0 && Object.keys(hydratedMainboard).length > 0;

  const handleCopyDecklist = async () => {
    if (!previewDraft) return;
    const text = exportDeckToText(previewDraft, false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Non-fatal clipboard denial
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      data-testid="featured-deck-modal"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm sm:p-5"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl"
      >
        {/* Hero Commander Art Banner (matches FeaturedDeckCard h-40 + ~400px framing) */}
        <div className="relative flex min-h-40 shrink-0 items-center overflow-hidden border-b border-slate-800 bg-slate-950">
          {artCropUrl && (
            <div
              aria-hidden="true"
              style={MODAL_ART_MASK_STYLE}
              className="pointer-events-none absolute inset-y-0 right-0 w-full sm:w-[400px]"
            >
              <img
                src={artCropUrl}
                alt=""
                className="h-full w-full object-cover object-top opacity-40"
              />
            </div>
          )}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-t from-slate-900/95 via-slate-900/65 to-slate-950/50"
          />

          <div className="relative flex w-full items-start justify-between gap-4 p-5 sm:p-6">
            <div className="min-w-0 space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                {deck.badges.slice(0, 2).map((badge) => (
                  <FeaturedDeckBadgePill key={badge} badge={badge} />
                ))}
                <ColorIdentityBadges colors={deck.colorIdentity} size="xs" />
              </div>

              <h2
                id={titleId}
                className="text-xl font-bold tracking-tight text-slate-100 sm:text-2xl"
              >
                {deck.name}
              </h2>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300">
                <span>{sourceLabel}</span>
                {deck.sourceUrl && (
                  <>
                    <span className="text-slate-600">·</span>
                    <a
                      href={deck.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-medium text-amber-300 transition hover:text-amber-200"
                    >
                      <span>Original source</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close deck snapshot"
              className="shrink-0 rounded-xl border border-slate-700/80 bg-slate-950/80 p-2 text-slate-300 transition hover:border-slate-600 hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Snapshot Content */}
        <div className="flex-1 space-y-6 overflow-y-auto p-5 sm:p-6">
          {/* Plain-English Gameplan & Themes */}
          <div className="space-y-3">
            <p className="text-sm leading-relaxed text-slate-200">{deck.summary}</p>
            {deck.themes.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {deck.themes.map((themeId) => (
                  <span
                    key={themeId}
                    className="rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-0.5 text-xs font-medium text-violet-200"
                  >
                    {formatRippleThemeLabel(themeId)}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Compact Deck Health Snapshot */}
          <div
            aria-label="Deck health snapshot"
            className="grid grid-cols-3 gap-2.5 rounded-2xl border border-slate-800/90 bg-slate-950/65 p-3.5 sm:grid-cols-7"
          >
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-amber-300">
                {deck.estimatedPriceUsd ? `~$${deck.estimatedPriceUsd.toLocaleString()}` : '—'}
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Est. Price
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">
                {avgCmcStat.toFixed(2)}
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Avg MV
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">{landsStat}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Lands
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">{rampStat}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Ramp
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">{drawStat}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Draw
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">{removalStat}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Removal
              </div>
            </div>
            <div className="text-center">
              <div className="font-mono text-sm font-bold text-slate-100">{wipeStat}</div>
              <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                Wipes
              </div>
            </div>
          </div>

          {/* Commanders Strip */}
          {hydratedCommanders.length > 0 && (
            <div className="space-y-2">
              <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-amber-300">
                <Crown className="h-3.5 w-3.5" />
                <span>Commander{hydratedCommanders.length > 1 ? 's' : ''}</span>
              </h3>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {hydratedCommanders.map((cmd) => (
                  <button
                    key={cmd.id}
                    type="button"
                    onClick={() => onInspectCard(cmd)}
                    className="flex items-center gap-3 rounded-xl border border-amber-500/25 bg-amber-500/8 p-2.5 text-left transition hover:border-amber-400/50 hover:bg-amber-500/15"
                  >
                    {cmd.imageSmall || cmd.imageNormal ? (
                      <span className="mtg-card-corners h-14 w-10 shrink-0 overflow-hidden bg-slate-950 ring-1 ring-amber-400/35">
                        <img
                          src={cmd.imageSmall || cmd.imageNormal}
                          alt={cmd.name}
                          className="h-full w-full scale-[1.015] object-cover object-top"
                        />
                      </span>
                    ) : null}
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-bold text-amber-100">{cmd.name}</div>
                      <div className="truncate text-[11px] text-slate-400">{cmd.typeLine}</div>
                    </div>
                    <ManaCostDisplay manaCost={cmd.manaCost} size="xs" />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Full 100-Card List */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                Full Decklist ({analytics?.totalCount ?? 100} cards)
              </h3>

              <div
                role="group"
                aria-label="Group decklist by"
                className="inline-flex rounded-xl border border-slate-800 bg-slate-950 p-0.5 text-xs"
              >
                <button
                  type="button"
                  onClick={() => setGroupMode('role')}
                  aria-pressed={groupMode === 'role'}
                  className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                    groupMode === 'role'
                      ? 'bg-slate-800 text-amber-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  By Role
                </button>
                <button
                  type="button"
                  onClick={() => setGroupMode('type')}
                  aria-pressed={groupMode === 'type'}
                  className={`rounded-lg px-2.5 py-1 font-semibold transition ${
                    groupMode === 'type'
                      ? 'bg-slate-800 text-amber-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  By Type
                </button>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center justify-center gap-2.5 rounded-2xl border border-slate-800 bg-slate-950/60 py-12 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                <span>Loading 100-card list from local catalog...</span>
              </div>
            ) : loadError ? (
              <div className="rounded-2xl border border-rose-500/30 bg-rose-500/10 p-4 text-xs text-rose-200">
                {loadError}
              </div>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2">
                {groupedSections.map((section) => (
                  <div
                    key={section.key}
                    className="rounded-xl border border-slate-800/80 bg-slate-950/55 p-3.5"
                  >
                    <div className="mb-2 flex items-center justify-between border-b border-slate-800/80 pb-1.5 text-xs font-semibold text-slate-200">
                      <span>{section.label}</span>
                      <span className="font-mono text-[11px] text-slate-400">
                        {section.totalCount}
                      </span>
                    </div>
                    <ul className="space-y-1">
                      {section.entries.map(({ card, quantity }) => (
                        <li key={card.id}>
                          <button
                            type="button"
                            onClick={() => onInspectCard(card)}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-xs transition hover:bg-slate-800/70"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="w-4 shrink-0 font-mono text-[11px] text-slate-500">
                                {quantity}
                              </span>
                              <span className="truncate font-medium text-slate-200">
                                {card.name}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-2">
                              <ManaCostDisplay manaCost={card.manaCost} size="xs" />
                              <span className="hidden w-12 text-right font-mono text-[10px] text-slate-500 sm:inline">
                                {formatUsd(card.priceUsd)}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Sticky Modal Footer */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-800 bg-slate-950/90 px-5 py-3.5 sm:px-6">
          <button
            type="button"
            disabled={!canImport}
            onClick={() => void handleCopyDecklist()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-slate-600 hover:text-white disabled:opacity-50"
          >
            {copied ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-400" />
                <span>Copied Decklist</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-slate-400" />
                <span>Copy Decklist</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={!canImport}
            onClick={() => onImportDeck(deck, hydratedCommanders, hydratedMainboard)}
            className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-2.5 text-xs font-bold text-slate-950 shadow-sm transition hover:bg-amber-400 disabled:opacity-50 sm:flex-initial"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Import &amp; Edit in Studio</span>
          </button>
        </div>
      </div>
    </div>
  );
}
