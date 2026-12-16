import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowUpRight,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Coins,
  Crown,
  FileText,
  Lock,
  Minus,
  Plus,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Trash2,
  Unlock,
  Upload,
  Users,
  Waves,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MAX_DECK_DESC_LEN } from '../cloud/validation.js';
import { ROLE_BY_ID } from '../config/searchConfig.js';
import {
  BASIC_LAND_COLORS,
  BASIC_LAND_NAMES,
  clampBasicLandCount,
  computeBasicLandRecommendation,
  computeDefaultBasicLandTarget,
  computeProjectedSourceCounts,
  createEmptyBasicLandCounts,
  getCurrentBasicLandCounts,
  getLegalBasicColors,
  MAX_BASIC_LAND_COUNT,
  MIN_BASIC_LAND_COUNT,
  sumBasicLandCounts,
  type BasicLandCardMap,
  type BasicLandCounts,
} from '../deck/basicLandPlanner.js';
import {
  isPrimaryLandCard,
  MAX_ROLE_TARGET,
  MIN_ROLE_TARGET,
  resolveDeckRoleTargets,
  type DeckAnalyticsReport,
  type ManaPoolColor,
} from '../deck/deckAnalytics.js';
import { canAddCardToDeck, canHaveSecondCommander } from '../search/commanderRules.js';
import { isBasicLandCard } from '../search/budgetSwapEngine.js';
import {
  deriveArtCropImageUrl,
  type CompactCard,
  type FunctionalRole,
  type ManaColor,
} from '../types/card.js';
import type { DeckVisibility } from '../types/cloud.js';
import type {
  DeckCardEntry,
  DeckDraft,
  DeckGroupMode,
  RoleTargetKey,
} from '../types/deck.js';
import { useCardHoverPreview } from '../hooks/useCardHoverPreview.js';
import { CardHoverPreview } from './CardHoverPreview.js';
import { ColorIdentityBadges, ManaCostDisplay, ManaSymbolBadge } from './ManaSymbol.js';

const VISIBILITY_OPTIONS: ReadonlyArray<{
  value: DeckVisibility;
  label: string;
  hint: string;
}> = [
  { value: 'private', label: 'Private', hint: 'Only visible in your own account' },
  { value: 'friends', label: 'Friends', hint: 'Visible to accepted friends' },
  { value: 'link', label: 'Unlisted Link', hint: 'Anyone with the ?deck= link can view & clone' },
  { value: 'public', label: 'Public', hint: 'Publicly viewable via share link' },
];

const VISIBILITY_HINT_BY_VALUE: Readonly<Record<DeckVisibility, string>> = {
  private: 'Private — only visible in your own account',
  friends: 'Friends — visible to accepted friends',
  link: 'Unlisted Link — anyone with the ?deck= link can view & clone',
  public: 'Public — publicly viewable via share link',
};

interface DeckWorkspaceProps {
  deck: DeckDraft;
  analytics: DeckAnalyticsReport;
  totalDeckPriceUsd: number;
  combinedColorIdentity: ManaColor[];
  basicLandCards?: BasicLandCardMap;
  onApplyBasicLands?: (counts: Partial<Record<ManaColor, number>>) => void;
  onRenameDeck: (name: string) => void;
  onChangeVisibility?: (visibility: DeckVisibility) => void;
  onChangeDescription?: (description: string) => void;
  onRemoveCommander: (cardId: string) => void;
  onToggleIdentityLock: (locked: boolean) => void;
  onMatchSynergy: () => void;
  onFindPartner: () => void;
  onAddCard: (card: CompactCard) => void;
  onRemoveOneCard: (cardId: string) => void;
  onDeleteCard: (cardId: string) => void;
  onMoveToSideboard: (cardId: string) => void;
  onMoveToMainboard: (cardId: string) => void;
  onAddToSideboard: (card: CompactCard) => void;
  onRemoveOneSideboard: (cardId: string) => void;
  onDeleteSideboard: (cardId: string) => void;
  onMoveIllegalToSideboard: () => void;
  onQuickFilterRole: (role: FunctionalRole | 'lands') => void;
  onSetRoleTarget?: (role: RoleTargetKey, value: number) => void;
  onResetRoleTargets?: () => void;
  onOpenDeckManager: (tab: 'decks' | 'import-export' | 'share') => void;
  onOpenBudgetSwaps?: (targetCardId?: string | null) => void;
  onChooseCommander: () => void;
  onInspectCard: (card: CompactCard) => void;
}

const COLOR_BAR_META: Readonly<
  Record<ManaPoolColor, { label: string; pipBar: string; sourceBar: string }>
> = {
  W: {
    label: 'White',
    pipBar: 'bg-amber-200',
    sourceBar: 'bg-amber-400/75',
  },
  U: {
    label: 'Blue',
    pipBar: 'bg-sky-400',
    sourceBar: 'bg-sky-500/75',
  },
  B: {
    label: 'Black',
    pipBar: 'bg-purple-500',
    sourceBar: 'bg-purple-400/75',
  },
  R: {
    label: 'Red',
    pipBar: 'bg-rose-500',
    sourceBar: 'bg-rose-400/75',
  },
  G: {
    label: 'Green',
    pipBar: 'bg-emerald-500',
    sourceBar: 'bg-emerald-400/75',
  },
  C: {
    label: 'Colorless',
    pipBar: 'bg-slate-400',
    sourceBar: 'bg-slate-500/75',
  },
};

const PRIMARY_TYPES = [
  'Creature',
  'Artifact',
  'Enchantment',
  'Instant',
  'Sorcery',
  'Planeswalker',
  'Land',
  'Battle',
] as const;

const COLOR_NAMES: Readonly<Record<ManaColor, string>> = {
  W: 'White',
  U: 'Blue',
  B: 'Black',
  R: 'Red',
  G: 'Green',
};

function getPrimaryTypeLabel(card: CompactCard): string {
  const lower = card.typeLine.toLowerCase();
  for (const t of PRIMARY_TYPES) {
    if (lower.includes(t.toLowerCase())) {
      return t === 'Sorcery' ? 'Sorceries' : `${t}s`;
    }
  }
  return 'Other';
}

function getGroupKey(card: CompactCard, mode: DeckGroupMode): string {
  if (mode === 'type') {
    return getPrimaryTypeLabel(card);
  }
  if (mode === 'cmc') {
    if (isPrimaryLandCard(card)) return 'Lands';
    const val = Math.max(0, Math.floor(card.cmc));
    return val >= 7 ? 'MV 7+' : `MV ${val}`;
  }
  if (mode === 'color') {
    if (isPrimaryLandCard(card)) return 'Lands';
    if (card.colors.length === 0) return 'Colorless';
    if (card.colors.length > 1) return 'Multicolor';
    return COLOR_NAMES[card.colors[0]!] ?? 'Other';
  }
  // mode === 'role'
  if (isPrimaryLandCard(card)) return 'Lands';
  const primaryRole = card.roles[0];
  if (primaryRole) return ROLE_BY_ID[primaryRole].label;
  return getPrimaryTypeLabel(card);
}

export function DeckWorkspace({
  deck,
  analytics,
  totalDeckPriceUsd,
  combinedColorIdentity,
  basicLandCards,
  onApplyBasicLands,
  onRenameDeck,
  onChangeVisibility,
  onChangeDescription,
  onRemoveCommander,
  onToggleIdentityLock,
  onMatchSynergy,
  onFindPartner,
  onAddCard,
  onRemoveOneCard,
  onDeleteCard,
  onMoveToSideboard,
  onMoveToMainboard,
  onAddToSideboard,
  onRemoveOneSideboard,
  onDeleteSideboard,
  onMoveIllegalToSideboard,
  onQuickFilterRole,
  onSetRoleTarget,
  onResetRoleTargets,
  onOpenDeckManager,
  onOpenBudgetSwaps,
  onChooseCommander,
  onInspectCard,
}: DeckWorkspaceProps) {
  const [groupMode, setGroupMode] = useState<DeckGroupMode>('role');
  const [showConsidering, setShowConsidering] = useState(true);
  const [showPrimerNotes, setShowPrimerNotes] = useState(() =>
    Boolean(deck.description && deck.description.trim().length > 0),
  );
  const [visibilityMenuOpen, setVisibilityMenuOpen] = useState(false);
  const visibilityMenuRef = useRef<HTMLDivElement | null>(null);
  const [editingRoleTargets, setEditingRoleTargets] = useState(false);
  const [roleTargetInputDrafts, setRoleTargetInputDrafts] = useState<
    Partial<Record<RoleTargetKey, string>>
  >({});
  const [editingBasics, setEditingBasics] = useState(false);
  const [basicDraftCounts, setBasicDraftCounts] = useState<BasicLandCounts>(() =>
    createEmptyBasicLandCounts(),
  );
  const [basicInputDrafts, setBasicInputDrafts] = useState<
    Partial<Record<ManaColor, string>>
  >({});
  const { preview: cardHoverPreview, getHoverProps: getCardHoverProps } = useCardHoverPreview({
    resetKey: `${deck.id}:${groupMode}:${showConsidering}`,
  });

  useEffect(() => {
    setEditingRoleTargets(false);
    setRoleTargetInputDrafts({});
    setEditingBasics(false);
    setBasicInputDrafts({});
  }, [deck.id]);

  const resolvedRoleTargets = useMemo(
    () => resolveDeckRoleTargets(deck.roleTargets),
    [deck.roleTargets],
  );
  const hasCustomTargets = useMemo(
    () => resolvedRoleTargets.some((t) => t.isCustom),
    [resolvedRoleTargets],
  );
  const canEditRoleTargets = Boolean(onSetRoleTarget);

  useEffect(() => {
    if (!visibilityMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        visibilityMenuRef.current &&
        !visibilityMenuRef.current.contains(e.target as Node)
      ) {
        setVisibilityMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setVisibilityMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [visibilityMenuOpen]);

  const illegalSet = useMemo(
    () => new Set(analytics.illegalColorCardIds),
    [analytics.illegalColorCardIds],
  );
  const overLimitSet = useMemo(
    () => new Set(analytics.overCopyLimitCardIds),
    [analytics.overCopyLimitCardIds],
  );

  const groupedMainboard = useMemo(() => {
    const groups = new Map<string, { totalQty: number; entries: DeckCardEntry[] }>();
    for (const entry of Object.values(deck.mainboard)) {
      if (entry.quantity <= 0) continue;
      const key = getGroupKey(entry.card, groupMode);
      const bucket = groups.get(key);
      if (bucket) {
        bucket.totalQty += entry.quantity;
        bucket.entries.push(entry);
      } else {
        groups.set(key, { totalQty: entry.quantity, entries: [entry] });
      }
    }

    return Array.from(groups.entries())
      .map(([label, val]) => ({
        label,
        totalQty: val.totalQty,
        entries: [...val.entries].sort(
          (a, b) => a.card.cmc - b.card.cmc || a.card.name.localeCompare(b.card.name),
        ),
      }))
      .sort((a, b) => {
        if (groupMode === 'cmc') {
          if (a.label === 'Lands') return 1;
          if (b.label === 'Lands') return -1;
          return a.label.localeCompare(b.label, undefined, { numeric: true });
        }
        return b.totalQty - a.totalQty || a.label.localeCompare(b.label);
      });
  }, [deck.mainboard, groupMode]);

  const sideboardEntries = useMemo(
    () =>
      Object.values(deck.sideboard)
        .filter((e) => e.quantity > 0)
        .sort((a, b) => a.card.name.localeCompare(b.card.name)),
    [deck.sideboard],
  );

  const maxCurveBucket = Math.max(1, ...analytics.cmcBuckets.map((b) => b.total));

  const currentBasicCounts = useMemo(() => getCurrentBasicLandCounts(deck), [deck]);
  const currentBasicTotal = useMemo(
    () => sumBasicLandCounts(currentBasicCounts),
    [currentBasicCounts],
  );
  const legalBasicColors = useMemo(() => getLegalBasicColors(deck), [deck]);
  const legalBasicColorSet = useMemo(() => new Set<ManaColor>(legalBasicColors), [legalBasicColors]);
  const basicTargetSummary = useMemo(
    () => computeDefaultBasicLandTarget(deck, analytics),
    [deck, analytics],
  );
  const canEditBasics =
    Boolean(onApplyBasicLands) && (legalBasicColors.length > 0 || currentBasicTotal > 0);

  useEffect(() => {
    if (editingBasics && !canEditBasics) {
      setEditingBasics(false);
      setBasicInputDrafts({});
    }
  }, [canEditBasics, editingBasics]);

  const projectedSourceCounts = useMemo(
    () =>
      editingBasics
        ? computeProjectedSourceCounts(currentBasicCounts, analytics, basicDraftCounts)
        : analytics.sourceCounts,
    [analytics, basicDraftCounts, currentBasicCounts, editingBasics],
  );

  const displayedTotalSources = useMemo(() => {
    if (!editingBasics) return analytics.totalSources;
    return (['W', 'U', 'B', 'R', 'G', 'C'] as ManaPoolColor[]).reduce(
      (sum, c) => sum + projectedSourceCounts[c],
      0,
    );
  }, [analytics.totalSources, editingBasics, projectedSourceCounts]);

  const maxPipOrSource = Math.max(
    1,
    ...(['W', 'U', 'B', 'R', 'G', 'C'] as ManaPoolColor[]).map((c) =>
      Math.max(analytics.pipCounts[c], projectedSourceCounts[c]),
    ),
  );

  const activePoolColors = useMemo(() => {
    const base = (['W', 'U', 'B', 'R', 'G', 'C'] as ManaPoolColor[]).filter(
      (c) =>
        c === 'C' ||
        combinedColorIdentity.includes(c as ManaColor) ||
        analytics.pipCounts[c] > 0 ||
        analytics.sourceCounts[c] > 0 ||
        (editingBasics && basicDraftCounts[c as ManaColor] > 0),
    );
    // When editing basics on a deck with no commander and no colored cards yet,
    // show all 5 colored basics so the user can still add lands immediately.
    if (editingBasics && deck.commanders.length === 0 && base.every((c) => c === 'C')) {
      return ['W', 'U', 'B', 'R', 'G', 'C'] as ManaPoolColor[];
    }
    return base;
  }, [
    analytics.pipCounts,
    analytics.sourceCounts,
    basicDraftCounts,
    combinedColorIdentity,
    deck.commanders.length,
    editingBasics,
  ]);

  const draftBasicTotal = useMemo(
    () => sumBasicLandCounts(basicDraftCounts),
    [basicDraftCounts],
  );
  const basicDeltaTotal = draftBasicTotal - currentBasicTotal;
  const projectedTotalCards = analytics.totalCount + basicDeltaTotal;
  const projectedLandCount = analytics.landCount + basicDeltaTotal;
  const hasBasicChanges = useMemo(
    () => BASIC_LAND_COLORS.some((c) => basicDraftCounts[c] !== currentBasicCounts[c]),
    [basicDraftCounts, currentBasicCounts],
  );
  const isWaitingForBasicCatalog = useMemo(() => {
    if (!basicLandCards) return false;
    return BASIC_LAND_COLORS.some(
      (c) =>
        basicDraftCounts[c] > currentBasicCounts[c] &&
        currentBasicCounts[c] === 0 &&
        !basicLandCards[c],
    );
  }, [basicDraftCounts, basicLandCards, currentBasicCounts]);

  const candidateBasicColors = useMemo(
    () => (deck.commanders.length > 0 ? combinedColorIdentity : BASIC_LAND_COLORS),
    [combinedColorIdentity, deck.commanders.length],
  );
  const draftCandidateBasicTotal = useMemo(
    () => candidateBasicColors.reduce((sum, c) => sum + basicDraftCounts[c], 0),
    [basicDraftCounts, candidateBasicColors],
  );

  const rebalancedDraftCounts = useMemo(() => {
    if (!editingBasics || basicTargetSummary.slotsTo100 > 0 || draftCandidateBasicTotal <= 0) {
      return null;
    }
    return computeBasicLandRecommendation(deck, analytics, {
      targetTotalBasics: draftCandidateBasicTotal,
      mode: 'rebalance',
    }).counts;
  }, [
    analytics,
    basicTargetSummary.slotsTo100,
    deck,
    draftCandidateBasicTotal,
    editingBasics,
  ]);

  const canRebalanceExistingBasics = useMemo(() => {
    if (!rebalancedDraftCounts) return false;
    return BASIC_LAND_COLORS.some((c) => rebalancedDraftCounts[c] !== basicDraftCounts[c]);
  }, [basicDraftCounts, rebalancedDraftCounts]);

  const openBasicsPlanner = () => {
    const rec = computeBasicLandRecommendation(deck, analytics, { mode: 'fill' });
    setBasicDraftCounts(rec.counts);
    setBasicInputDrafts({});
    setEditingBasics(true);
  };

  const applyBasicPreset = (addCount: number, mode: 'fill' | 'rebalance' = 'fill') => {
    const rec = computeBasicLandRecommendation(deck, analytics, {
      addCount,
      mode,
    });
    setBasicDraftCounts(rec.counts);
    setBasicInputDrafts({});
  };

  const rebalanceBasics = () => {
    if (!rebalancedDraftCounts || !canRebalanceExistingBasics) return;
    setBasicDraftCounts(rebalancedDraftCounts);
    setBasicInputDrafts({});
  };

  const setDraftBasicColor = (color: ManaColor, nextVal: number) => {
    const clamped = clampBasicLandCount(nextVal);
    const maxForColor = legalBasicColorSet.has(color)
      ? MAX_BASIC_LAND_COUNT
      : currentBasicCounts[color];
    const bounded = Math.min(maxForColor, clamped);
    setBasicDraftCounts((prev) => ({ ...prev, [color]: bounded }));
    setBasicInputDrafts((prev) => {
      if (!(color in prev)) return prev;
      const next = { ...prev };
      delete next[color];
      return next;
    });
  };

  const commitBasicLands = () => {
    if (!onApplyBasicLands || !hasBasicChanges || isWaitingForBasicCatalog) return;
    onApplyBasicLands(basicDraftCounts);
    setEditingBasics(false);
    setBasicInputDrafts({});
  };

  const canPair = deck.commanders.length === 1 && canHaveSecondCommander(deck.commanders[0]!);
  const currentVisibility: DeckVisibility = deck.visibility ?? 'private';
  const currentVisibilityLabel =
    VISIBILITY_OPTIONS.find((opt) => opt.value === currentVisibility)?.label ?? 'Private';
  const visibilityHint = VISIBILITY_HINT_BY_VALUE[currentVisibility];
  const currentDescription = deck.description ?? '';

  return (
    <div className="mx-auto max-w-[2400px] space-y-4 px-4 py-4 2xl:px-6">
      {/* Top Deck Toolbar */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
        <div className="flex min-w-[260px] flex-1 flex-wrap items-center gap-3">
          <input
            type="text"
            value={deck.name}
            onChange={(e) => onRenameDeck(e.target.value)}
            aria-label="Deck name"
            className="min-w-[220px] max-w-sm flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-base font-bold text-slate-100 outline-none focus:border-amber-400"
          />

          <span
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 font-mono text-xs font-bold ${
              analytics.isCommanderLegal100
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                : analytics.totalCount > 100 || analytics.illegalColorCardIds.length > 0
                  ? 'border-rose-500/40 bg-rose-500/15 text-rose-200'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-200'
            }`}
          >
            {analytics.isCommanderLegal100 && <CheckCircle2 className="h-3.5 w-3.5" />}
            {analytics.totalCount} / 100 Cards
          </span>

          <span className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-300">
            Est. ${totalDeckPriceUsd.toFixed(2)}
          </span>

          <span className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-300">
            Avg MV <strong className="font-mono text-slate-100">{analytics.averageCmc.toFixed(2)}</strong>
          </span>

          {onChangeVisibility && (
            <div ref={visibilityMenuRef} className="relative inline-block">
              <button
                type="button"
                aria-label="Deck visibility"
                aria-haspopup="listbox"
                aria-expanded={visibilityMenuOpen}
                title={visibilityHint}
                onClick={() => setVisibilityMenuOpen((open) => !open)}
                className="inline-flex min-w-[178px] cursor-pointer items-center justify-between gap-2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-slate-300 transition hover:border-slate-500"
              >
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="text-[11px] font-semibold text-slate-400">Visibility:</span>
                  <span className="font-semibold text-slate-100">{currentVisibilityLabel}</span>
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${
                    visibilityMenuOpen ? 'rotate-180 text-slate-200' : ''
                  }`}
                />
              </button>

              {visibilityMenuOpen && (
                <div
                  role="listbox"
                  aria-label="Deck visibility options"
                  className="absolute left-0 right-0 top-full z-30 mt-1 w-full overflow-hidden rounded-xl border border-slate-700 bg-slate-900 py-1 shadow-xl"
                >
                  {VISIBILITY_OPTIONS.map((opt) => {
                    const selected = opt.value === currentVisibility;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        title={opt.hint}
                        onClick={() => {
                          onChangeVisibility(opt.value);
                          setVisibilityMenuOpen(false);
                        }}
                        className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-xs transition ${
                          selected
                            ? 'bg-amber-500/15 font-semibold text-amber-200'
                            : 'text-slate-200 hover:bg-slate-800 hover:text-white'
                        }`}
                      >
                        <span>{opt.label}</span>
                        {selected && <Check className="h-3.5 w-3.5 shrink-0 text-amber-300" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {onOpenBudgetSwaps && (
            <button
              type="button"
              disabled={analytics.mainboardCount === 0}
              onClick={() => onOpenBudgetSwaps(null)}
              title="Find cheaper same-job alternatives for expensive cards in your 99"
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-40"
            >
              <Coins className="h-3.5 w-3.5 text-emerald-300" />
              Budget Swaps
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenDeckManager('import-export')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-sky-400/50 hover:text-sky-200"
          >
            <Upload className="h-3.5 w-3.5 text-sky-400" />
            Import / Export
          </button>

          <button
            type="button"
            onClick={() => onOpenDeckManager('share')}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-violet-400/50 hover:text-violet-200"
          >
            <Share2 className="h-3.5 w-3.5 text-violet-400" />
            Share
          </button>
        </div>
      </section>

      {/* Collapsible Deck Primer & Notes */}
      {onChangeDescription && (
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60">
          <button
            type="button"
            onClick={() => setShowPrimerNotes((prev) => !prev)}
            className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-xs transition hover:bg-slate-900/80"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <FileText className="h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span className="font-semibold text-slate-200">
                Deck Primer &amp; Notes
              </span>
              {!showPrimerNotes && currentDescription.trim() && (
                <span className="truncate text-slate-400">
                  — {currentDescription.trim().slice(0, 90)}
                  {currentDescription.trim().length > 90 ? '…' : ''}
                </span>
              )}
              {deck.synergyThemes && deck.synergyThemes.length > 0 && (
                <span className="hidden flex-wrap items-center gap-1 md:inline-flex">
                  {deck.synergyThemes.slice(0, 4).map((theme) => (
                    <span
                      key={theme}
                      className="rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-amber-200/90"
                    >
                      {theme}
                    </span>
                  ))}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2 text-slate-400">
              <span className="font-mono text-[11px]">
                {currentDescription.length}/{MAX_DECK_DESC_LEN}
              </span>
              {showPrimerNotes ? (
                <ChevronUp className="h-4 w-4" />
              ) : (
                <ChevronDown className="h-4 w-4" />
              )}
            </div>
          </button>

          {showPrimerNotes && (
            <div className="border-t border-slate-800/80 px-4 py-3">
              <textarea
                aria-label="Deck Primer & Notes"
                rows={3}
                maxLength={MAX_DECK_DESC_LEN}
                value={currentDescription}
                onChange={(e) => onChangeDescription(e.target.value)}
                placeholder="Write your deck gameplan, key combos, mulligan priorities, or upgrade targets (synced across devices)..."
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
              />
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                <span>
                  Synced visibility: <strong className="text-slate-200">{visibilityHint}</strong>
                </span>
                <span className="font-mono">
                  {currentDescription.length} / {MAX_DECK_DESC_LEN} characters
                </span>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Legality Issues Banner */}
      {analytics.issues.length > 0 && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-950/20 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
            <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-amber-100">
              {analytics.issues.map((issue) => (
                <li
                  key={issue.type}
                  className={issue.severity === 'error' ? 'font-semibold text-rose-200' : ''}
                >
                  • {issue.message}
                </li>
              ))}
            </ul>
          </div>

          {analytics.illegalColorCardIds.length > 0 && (
            <button
              type="button"
              onClick={onMoveIllegalToSideboard}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500/20 px-2.5 py-1 font-semibold text-rose-100 ring-1 ring-rose-400/40 hover:bg-rose-500/30"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
              Move Off-Color Cards to Maybeboard
            </button>
          )}
        </section>
      )}

      {/* Dashboard Strip: Command Zone, Mana Curve, Pips vs Sources, Role Targets */}
      <div className="grid gap-4 lg:grid-cols-2 3xl:grid-cols-4">
        {/* Command Zone Panel */}
        <section
          data-testid="studio-command-zone"
          className="flex flex-col rounded-2xl border border-amber-500/30 bg-slate-900/60 p-4"
        >
          <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Crown className="h-4 w-4 text-amber-400" />
              <h2 className="text-xs font-bold uppercase tracking-wider text-amber-200">
                Command Zone ({deck.commanders.length})
              </h2>
              {deck.commanders.length > 0 && (
                <ColorIdentityBadges colors={combinedColorIdentity} size="xs" />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {deck.commanders.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={onMatchSynergy}
                    className="inline-flex items-center gap-1 rounded-lg bg-violet-500/20 px-2.5 py-1 text-xs font-semibold text-violet-200 ring-1 ring-violet-400/40 hover:bg-violet-500/30"
                  >
                    <Waves className="h-3.5 w-3.5" />
                    Match Ripple
                  </button>

                  {canPair && (
                    <button
                      type="button"
                      onClick={onFindPartner}
                      className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-500/30"
                    >
                      <Users className="h-3.5 w-3.5" />
                      Find Partner
                    </button>
                  )}

                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-300">
                    {deck.lockSearchToCommanderIdentity ? (
                      <Lock className="h-3 w-3 text-amber-300" />
                    ) : (
                      <Unlock className="h-3 w-3 text-slate-500" />
                    )}
                    <span>Identity Lock</span>
                    <input
                      type="checkbox"
                      checked={deck.lockSearchToCommanderIdentity}
                      onChange={(e) => onToggleIdentityLock(e.target.checked)}
                      className="h-3.5 w-3.5 accent-amber-400"
                    />
                  </label>
                </>
              )}
            </div>
          </div>

          {deck.commanders.length === 0 ? (
            <div className="flex flex-1 flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-slate-700 bg-slate-950/50 p-4 text-xs text-slate-400">
              <span>
                Select a Legendary Commander in Catalog Search (or paste a list with Import) to lock
                your color identity.
              </span>
              <button
                type="button"
                onClick={onChooseCommander}
                className="rounded-lg bg-amber-500/20 px-3 py-1.5 font-semibold text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-500/30"
              >
                Choose Commander
              </button>
            </div>
          ) : (
            <div
              className={`grid flex-1 auto-rows-fr gap-3 ${
                deck.commanders.length > 1 ? 'sm:grid-cols-2 3xl:grid-cols-1' : 'grid-cols-1'
              }`}
            >
              {deck.commanders.map((cmd) => {
                const isSingleCommander = deck.commanders.length === 1;
                const cardImage = cmd.imageNormal || cmd.imageSmall;
                const artCropUrl = cmd.artCrop || deriveArtCropImageUrl(cmd.imageNormal);
                return (
                  <div
                    key={cmd.id}
                    onClick={() => onInspectCard(cmd)}
                    className="group relative flex h-full min-h-[5.5rem] cursor-pointer items-center gap-3.5 overflow-hidden rounded-xl border border-amber-500/25 bg-slate-950/80 p-3 transition hover:border-amber-400/60"
                  >
                    {artCropUrl && (
                      <div aria-hidden="true" className="pointer-events-none absolute inset-0">
                        <img
                          src={artCropUrl}
                          alt=""
                          loading="lazy"
                          className="h-full w-full object-cover object-center opacity-20 transition duration-300 group-hover:opacity-28"
                        />
                        <div className="absolute inset-0 bg-gradient-to-r from-slate-950/90 via-slate-950/75 to-slate-950/55" />
                      </div>
                    )}

                    {cardImage && (
                      <span
                        className={`mtg-card-corners relative aspect-[5/7] shrink-0 overflow-hidden bg-slate-950 shadow-md ring-1 ring-amber-400/25 ${
                          isSingleCommander
                            ? 'h-20 sm:h-24 lg:h-28 3xl:h-44 4xl:h-52'
                            : 'h-16 sm:h-20 3xl:h-24'
                        }`}
                      >
                        <img
                          src={cardImage}
                          alt={cmd.name}
                          className="absolute inset-0 h-full w-full scale-[1.015] object-cover"
                        />
                      </span>
                    )}

                    <div className="relative flex min-w-0 flex-1 flex-col justify-center">
                      <div
                        className={`truncate font-bold text-amber-100 ${
                          isSingleCommander ? 'text-sm sm:text-base' : 'text-sm'
                        }`}
                      >
                        {cmd.name}
                      </div>
                      <div className="truncate text-[11px] text-slate-300/80 sm:text-xs">
                        {cmd.typeLine}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                        <ManaCostDisplay manaCost={cmd.manaCost} size="xs" />
                        {cmd.power !== undefined && cmd.toughness !== undefined && (
                          <span className="rounded bg-slate-900/90 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-200 ring-1 ring-slate-700/80">
                            {cmd.power}/{cmd.toughness}
                          </span>
                        )}
                        {cmd.priceUsd !== null && (
                          <span className="font-mono text-[11px] text-slate-300/90">
                            ${cmd.priceUsd.toFixed(2)}
                          </span>
                        )}
                      </div>
                      {isSingleCommander && cmd.oracleText && (
                        <p className="mt-2 hidden whitespace-pre-line text-xs leading-relaxed text-slate-300/85 lg:line-clamp-2 3xl:line-clamp-5">
                          {cmd.oracleText}
                        </p>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRemoveCommander(cmd.id);
                      }}
                      aria-label={`Remove ${cmd.name} from Command Zone`}
                      className="relative self-start rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Mana Curve */}
        <section
          data-testid="studio-mana-curve"
          className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 p-4"
        >
          <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
            <h2 className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-slate-200">
              <BarChart3 className="h-3.5 w-3.5 text-amber-400" />
              Mana Curve ({analytics.nonLandCount} Spells)
            </h2>
            <div className="flex items-center gap-2 text-[10px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-amber-400" />
                Creatures
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-sky-400" />
                Non-Creatures
              </span>
            </div>
          </div>

          <div className="flex min-h-28 flex-1 items-stretch justify-between gap-2 pt-2">
            {analytics.cmcBuckets.map((bucket) => {
              const totalPct = Math.round((bucket.total / maxCurveBucket) * 100);
              const creaturePct =
                bucket.total > 0 ? Math.round((bucket.creatures / bucket.total) * 100) : 0;
              return (
                <div
                  key={bucket.label}
                  className="flex min-w-0 flex-1 flex-col items-center gap-1"
                  title={`MV ${bucket.label}: ${bucket.total} cards (${bucket.creatures} creatures, ${bucket.nonCreatures} non-creatures)`}
                >
                  <span className="flex h-3.5 shrink-0 items-center font-mono text-[10px] leading-none text-slate-300">
                    {bucket.total > 0 ? bucket.total : ''}
                  </span>
                  <div className="relative min-h-20 w-full flex-1 overflow-hidden rounded-t-md bg-slate-950/80">
                    {bucket.total > 0 && (
                      <div
                        className="absolute inset-x-0 bottom-0 flex flex-col justify-end overflow-hidden rounded-t-md bg-sky-400 transition-all duration-200"
                        style={{ height: `${Math.max(8, totalPct)}%` }}
                      >
                        {bucket.creatures > 0 && (
                          <div
                            className="w-full shrink-0 bg-amber-400"
                            style={{ height: `${creaturePct}%` }}
                          />
                        )}
                      </div>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-semibold leading-none text-slate-400">
                    {bucket.label}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {/* 1. Color Pip Demand vs Mana Production Sources (+ inline Basic Land Planner) */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Pips vs. Mana Sources
            </h2>

            {editingBasics ? (
              <button
                type="button"
                onClick={() => {
                  setEditingBasics(false);
                  setBasicInputDrafts({});
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
              >
                Cancel
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-400">
                  {analytics.totalPips} pips · {displayedTotalSources} src
                </span>
                {canEditBasics && (
                  <button
                    type="button"
                    onClick={openBasicsPlanner}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/80 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-amber-400/50 hover:text-amber-200"
                    aria-label="Edit basic lands"
                    title="Fill and fine-tune basic lands"
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                    Edit
                  </button>
                )}
              </div>
            )}
          </div>

          {editingBasics && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/75 px-2.5 py-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-1.5">
                {basicTargetSummary.slotsTo100 > 0 ? (
                  <>
                    <button
                      type="button"
                      onClick={() => applyBasicPreset(basicTargetSummary.slotsTo100, 'fill')}
                      title={`Add ${basicTargetSummary.slotsTo100} basic land${basicTargetSummary.slotsTo100 === 1 ? '' : 's'} to reach 100 cards`}
                      className={`rounded-md px-2 py-0.5 font-medium transition ${
                        projectedTotalCards === 100
                          ? 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/40'
                          : 'border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-slate-100'
                      }`}
                    >
                      Fill Deck
                    </button>
                    {basicTargetSummary.slotsToLandTarget > 0 &&
                      basicTargetSummary.slotsToLandTarget !== basicTargetSummary.slotsTo100 && (
                        <button
                          type="button"
                          onClick={() =>
                            applyBasicPreset(basicTargetSummary.slotsToLandTarget, 'fill')
                          }
                          title={`Add ${basicTargetSummary.slotsToLandTarget} basic land${basicTargetSummary.slotsToLandTarget === 1 ? '' : 's'} to reach your ${basicTargetSummary.landTarget}-land target`}
                          className={`rounded-md px-2 py-0.5 font-medium transition ${
                            projectedLandCount === basicTargetSummary.landTarget &&
                            projectedTotalCards !== 100
                              ? 'bg-amber-500/25 text-amber-200 ring-1 ring-amber-400/40'
                              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-slate-100'
                          }`}
                        >
                          Fill to Land Target ({basicTargetSummary.landTarget})
                        </button>
                      )}
                  </>
                ) : draftCandidateBasicTotal > 0 ? (
                  <button
                    type="button"
                    onClick={rebalanceBasics}
                    disabled={!canRebalanceExistingBasics}
                    title={
                      canRebalanceExistingBasics
                        ? 'Redistribute your existing basic lands to match pip demand without changing deck size'
                        : 'Basic lands already match your recommended pip ratio'
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-900 px-2 py-0.5 font-medium text-slate-200 transition hover:border-amber-400/50 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Rebalance Basics
                  </button>
                ) : (
                  <span className="text-slate-400">Adjust basic land counts below</span>
                )}
              </div>

              <span
                className={`font-mono text-[11px] font-bold ${
                  projectedTotalCards === 100
                    ? 'text-emerald-300'
                    : projectedTotalCards > 100
                      ? 'text-rose-300'
                      : 'text-amber-300'
                }`}
              >
                {projectedTotalCards}/100
              </span>
            </div>
          )}

          <div className="space-y-2">
            {activePoolColors.map((col) => {
              const meta = COLOR_BAR_META[col];
              const pips = analytics.pipCounts[col];
              const currentSources = analytics.sourceCounts[col];
              const projectedSources = projectedSourceCounts[col];
              const pipWidth = Math.round((pips / maxPipOrSource) * 100);
              const sourceWidth = Math.round((projectedSources / maxPipOrSource) * 100);
              const pipShare =
                analytics.totalPips > 0 ? Math.round((pips / analytics.totalPips) * 100) : 0;

              const isEditableBasicColor =
                editingBasics &&
                col !== 'C' &&
                (legalBasicColorSet.has(col) ||
                  currentBasicCounts[col] > 0 ||
                  basicDraftCounts[col] > 0);

              if (isEditableBasicColor) {
                const basicName = BASIC_LAND_NAMES[col];
                const draftCount = basicDraftCounts[col];
                const currentCount = currentBasicCounts[col];
                const delta = draftCount - currentCount;
                const canIncrement =
                  legalBasicColorSet.has(col) && draftCount < MAX_BASIC_LAND_COUNT;
                const draftText = basicInputDrafts[col];
                const inputValue = draftText !== undefined ? draftText : String(draftCount);

                return (
                  <div key={col} className="space-y-1 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-slate-200">
                        <ManaSymbolBadge symbol={col} size="xs" />
                        <span className="truncate">{basicName}</span>
                        {delta !== 0 && (
                          <span
                            className={`font-mono text-[10px] font-semibold ${
                              delta > 0 ? 'text-emerald-300' : 'text-rose-300'
                            }`}
                          >
                            {delta > 0 ? `+${delta}` : delta}
                          </span>
                        )}
                      </span>

                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setDraftBasicColor(col, draftCount - 1)}
                          disabled={draftCount <= MIN_BASIC_LAND_COUNT}
                          aria-label={`Decrease ${basicName}`}
                          className="flex h-6 w-6 items-center justify-center rounded-md border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <Minus className="h-3 w-3" />
                        </button>

                        <input
                          type="number"
                          inputMode="numeric"
                          min={MIN_BASIC_LAND_COUNT}
                          max={
                            legalBasicColorSet.has(col) ? MAX_BASIC_LAND_COUNT : currentCount
                          }
                          value={inputValue}
                          aria-label={`${basicName} count`}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setBasicInputDrafts((prev) => ({ ...prev, [col]: raw }));
                            if (raw.trim() === '') return;
                            const parsed = Number.parseInt(raw, 10);
                            if (!Number.isNaN(parsed)) {
                              const maxForColor = legalBasicColorSet.has(col)
                                ? MAX_BASIC_LAND_COUNT
                                : currentCount;
                              const bounded = Math.min(
                                maxForColor,
                                clampBasicLandCount(parsed),
                              );
                              setBasicDraftCounts((prev) => ({ ...prev, [col]: bounded }));
                            }
                          }}
                          onBlur={() => {
                            const raw = basicInputDrafts[col];
                            if (raw !== undefined) {
                              const parsed = Number.parseInt(raw, 10);
                              if (!Number.isNaN(parsed)) {
                                setDraftBasicColor(col, parsed);
                              } else {
                                setBasicInputDrafts((prev) => {
                                  const next = { ...prev };
                                  delete next[col];
                                  return next;
                                });
                              }
                            }
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              (e.currentTarget as HTMLInputElement).blur();
                            }
                          }}
                          className="h-6 w-11 rounded-md border border-slate-700 bg-slate-950 px-1 text-center font-mono text-xs font-bold text-slate-100 outline-none focus:border-amber-400"
                        />

                        <button
                          type="button"
                          onClick={() => setDraftBasicColor(col, draftCount + 1)}
                          disabled={!canIncrement}
                          aria-label={`Increase ${basicName}`}
                          title={
                            legalBasicColorSet.has(col)
                              ? `Add ${basicName}`
                              : 'Outside Commander color identity'
                          }
                          className="flex h-6 w-6 items-center justify-center rounded-md border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    <div className="flex items-center justify-between font-mono text-[10px] text-slate-400">
                      <span>
                        {pips} pips ({pipShare}%)
                      </span>
                      <span>
                        {projectedSources !== currentSources ? (
                          <>
                            {currentSources} →{' '}
                            <span className="font-semibold text-amber-200">
                              {projectedSources} src
                            </span>
                          </>
                        ) : (
                          `${currentSources} src`
                        )}
                      </span>
                    </div>

                    <div className="space-y-0.5">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-950">
                        <div
                          className={`h-full rounded-full transition-all duration-150 ${meta.pipBar}`}
                          style={{ width: `${pipWidth}%` }}
                        />
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-950">
                        <div
                          className={`h-full rounded-full transition-all duration-150 ${meta.sourceBar}`}
                          style={{ width: `${sourceWidth}%` }}
                        />
                      </div>
                    </div>
                  </div>
                );
              }

              return (
                <div key={col} className="space-y-1 text-[11px]">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                      <ManaSymbolBadge symbol={col} size="xs" />
                      {meta.label}
                    </span>
                    <span className="font-mono text-slate-400">
                      {pips} pips ({pipShare}%) · {projectedSources} src
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-950">
                      <div
                        className={`h-full rounded-full ${meta.pipBar}`}
                        style={{ width: `${pipWidth}%` }}
                      />
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-950">
                      <div
                        className={`h-full rounded-full ${meta.sourceBar}`}
                        style={{ width: `${sourceWidth}%` }}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {editingBasics && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5 text-[11px]">
              <span className="font-mono text-slate-300">
                {projectedLandCount} lands
                {basicDeltaTotal !== 0 && (
                  <span className="ml-1.5 text-slate-400">
                    ({basicDeltaTotal > 0 ? `+${basicDeltaTotal}` : basicDeltaTotal} basics)
                  </span>
                )}
              </span>

              <button
                type="button"
                onClick={commitBasicLands}
                disabled={!hasBasicChanges || isWaitingForBasicCatalog}
                className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-3 py-1 font-semibold text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500/30 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Check className="h-3.5 w-3.5" />
                {isWaitingForBasicCatalog
                  ? 'Loading...'
                  : basicDeltaTotal > 0
                    ? `Apply (+${basicDeltaTotal})`
                    : basicDeltaTotal < 0
                      ? `Apply (${basicDeltaTotal})`
                      : 'Apply'}
              </button>
            </div>
          )}
        </section>

        {/* 2. Role Benchmarks (click to search catalog for missing roles, or edit per-deck targets) */}
        <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Commander Role Targets
            </h2>

            {editingRoleTargets ? (
              <div className="flex items-center gap-1.5">
                {onResetRoleTargets && hasCustomTargets && (
                  <button
                    type="button"
                    onClick={() => {
                      onResetRoleTargets();
                      setRoleTargetInputDrafts({});
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-slate-100"
                    title="Reset all role targets to Commander defaults"
                  >
                    <RotateCcw className="h-3 w-3" />
                    Reset
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setEditingRoleTargets(false);
                    setRoleTargetInputDrafts({});
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500/30"
                >
                  <Check className="h-3 w-3" />
                  Done
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <span className="hidden text-[11px] text-slate-400 sm:inline">
                  Click any role to find cards
                </span>
                {canEditRoleTargets && (
                  <button
                    type="button"
                    onClick={() => {
                      setRoleTargetInputDrafts({});
                      setEditingRoleTargets(true);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700/80 bg-slate-950/80 px-2 py-1 text-[11px] font-medium text-slate-300 transition hover:border-amber-400/50 hover:text-amber-200"
                    aria-label="Edit Commander Role Targets"
                    title="Customize role targets for this deck"
                  >
                    <SlidersHorizontal className="h-3 w-3" />
                    Edit
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            {resolvedRoleTargets.map((target) => {
              const count = analytics.roleCounts[target.role];

              if (editingRoleTargets && onSetRoleTarget) {
                const draftText = roleTargetInputDrafts[target.role];
                const inputValue = draftText !== undefined ? draftText : String(target.recommended);

                const commitRoleValue = (nextVal: number) => {
                  onSetRoleTarget(target.role, nextVal);
                  setRoleTargetInputDrafts((prev) => {
                    if (!(target.role in prev)) return prev;
                    const next = { ...prev };
                    delete next[target.role];
                    return next;
                  });
                };

                return (
                  <div
                    key={target.role}
                    className="rounded-xl border border-slate-800 bg-slate-950/75 p-2"
                  >
                    <div className="flex items-center justify-between gap-1 text-[11px]">
                      <span className="truncate font-medium text-slate-200">{target.label}</span>
                      {target.isCustom ? (
                        <button
                          type="button"
                          onClick={() => commitRoleValue(target.defaultRecommended)}
                          className="shrink-0 font-mono text-[10px] text-amber-300/80 underline decoration-dotted hover:text-amber-200"
                          title={`Reset ${target.label} target to default (${target.defaultRecommended})`}
                        >
                          Default {target.defaultRecommended}
                        </button>
                      ) : (
                        <span className="shrink-0 font-mono text-[10px] text-slate-500">
                          {count} now
                        </span>
                      )}
                    </div>

                    <div className="mt-1.5 flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => commitRoleValue(target.recommended - 1)}
                        disabled={target.recommended <= MIN_ROLE_TARGET}
                        aria-label={`Decrease ${target.label} target`}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        <Minus className="h-3 w-3" />
                      </button>

                      <input
                        type="number"
                        inputMode="numeric"
                        min={MIN_ROLE_TARGET}
                        max={MAX_ROLE_TARGET}
                        value={inputValue}
                        aria-label={`${target.label} target`}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setRoleTargetInputDrafts((prev) => ({ ...prev, [target.role]: raw }));
                          if (raw.trim() === '') return;
                          const parsed = Number.parseInt(raw, 10);
                          if (!Number.isNaN(parsed)) {
                            onSetRoleTarget(target.role, parsed);
                          }
                        }}
                        onBlur={() => {
                          const raw = roleTargetInputDrafts[target.role];
                          if (raw !== undefined) {
                            const parsed = Number.parseInt(raw, 10);
                            if (!Number.isNaN(parsed)) {
                              onSetRoleTarget(target.role, parsed);
                            }
                            setRoleTargetInputDrafts((prev) => {
                              const next = { ...prev };
                              delete next[target.role];
                              return next;
                            });
                          }
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            (e.currentTarget as HTMLInputElement).blur();
                          }
                        }}
                        className="h-6 min-w-0 flex-1 rounded-md border border-slate-700 bg-slate-950 px-1.5 text-center font-mono text-xs font-bold text-slate-100 outline-none focus:border-amber-400"
                      />

                      <button
                        type="button"
                        onClick={() => commitRoleValue(target.recommended + 1)}
                        disabled={target.recommended >= MAX_ROLE_TARGET}
                        aria-label={`Increase ${target.label} target`}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-slate-700 bg-slate-900 text-slate-200 transition hover:border-slate-500 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                );
              }

              const isDisabledTarget = target.recommended === 0;
              const pct = isDisabledTarget
                ? count > 0
                  ? 100
                  : 0
                : Math.min(100, Math.round((count / target.recommended) * 100));
              const healthy = isDisabledTarget || count >= target.targetMin;
              const countLabel =
                isDisabledTarget && count === 0 ? 'Off' : `${count}/${target.recommended}`;

              return (
                <button
                  key={target.role}
                  type="button"
                  onClick={() => onQuickFilterRole(target.role)}
                  className="group rounded-xl border border-slate-800 bg-slate-950/75 p-2 text-left transition hover:border-amber-400/50"
                  title={`Click to search Catalog for ${target.label}${
                    target.isCustom ? ` (custom target: ${target.recommended})` : ''
                  }`}
                >
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-slate-200 group-hover:text-amber-200">
                      {target.label}
                    </span>
                    <span
                      className={`font-mono font-bold ${
                        isDisabledTarget && count === 0
                          ? 'text-slate-400'
                          : healthy
                            ? 'text-emerald-300'
                            : 'text-amber-300'
                      }`}
                    >
                      {countLabel}
                    </span>
                  </div>
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                    <div
                      className={`h-full transition-all duration-200 ${
                        healthy ? 'bg-emerald-500' : 'bg-amber-400'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      </div>

      {/* Mainboard Deck List */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/50 p-4">
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-100">
              Mainboard ({analytics.mainboardCount} / {deck.commanders.length > 0 ? 100 - deck.commanders.length : 99})
            </h2>
            <p className="text-xs text-slate-400">
              Click a card to inspect full rules text &amp; Ripple tags, or stash cuts in Maybeboard.
            </p>
          </div>

          <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-950 p-1 text-xs">
            <span className="px-2 text-slate-400">Group:</span>
            {(
              [
                { id: 'role', label: 'Role' },
                { id: 'type', label: 'Type' },
                { id: 'cmc', label: 'MV' },
                { id: 'color', label: 'Color' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setGroupMode(opt.id)}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  groupMode === opt.id
                    ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {groupedMainboard.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center text-xs text-slate-400">
            Your mainboard is empty. Browse the catalog or import a decklist to start building!
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3 3xl:grid-cols-4 4xl:grid-cols-5">
            {groupedMainboard.map((group) => (
              <div
                key={group.label}
                className="flex flex-col overflow-hidden rounded-xl border border-slate-800 bg-slate-950/70"
              >
                <header className="flex items-center justify-between border-b border-slate-800 bg-slate-900/80 px-3 py-2 text-xs font-semibold text-slate-200">
                  <span>{group.label}</span>
                  <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                    {group.totalQty}
                  </span>
                </header>

                <ul className="divide-y divide-slate-800/60">
                  {group.entries.map((entry) => {
                    const isIllegal = illegalSet.has(entry.card.id);
                    const isOverLimit = overLimitSet.has(entry.card.id);
                    const canInc = canAddCardToDeck(
                      entry.card,
                      entry.quantity,
                      deck.commanders,
                      deck.lockSearchToCommanderIdentity,
                    ).allowed;

                    return (
                      <li
                        key={entry.card.id}
                        {...getCardHoverProps(entry.card)}
                        className={`flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-slate-900/70 ${
                          isIllegal || isOverLimit ? 'bg-rose-950/20' : ''
                        }`}
                      >
                        <span className="w-6 shrink-0 font-mono font-bold text-amber-200">
                          {entry.quantity}x
                        </span>

                        <button
                          type="button"
                          onClick={() => onInspectCard(entry.card)}
                          className={`min-w-0 flex-1 truncate text-left font-medium hover:text-amber-200 ${
                            isIllegal || isOverLimit ? 'text-rose-200' : 'text-slate-200'
                          }`}
                          title={
                            isIllegal
                              ? `${entry.card.name} — Outside Commander color identity`
                              : isOverLimit
                                ? `${entry.card.name} — Exceeds copy limit`
                                : undefined
                          }
                        >
                          {entry.card.name}
                        </button>

                        {(isIllegal || isOverLimit) && (
                          <span
                            title={isIllegal ? 'Off-color card' : 'Copy limit exceeded'}
                            className="shrink-0 rounded bg-rose-500/20 px-1 py-0.5 text-[9px] font-bold text-rose-200 ring-1 ring-rose-400/40"
                          >
                            {isIllegal ? 'CI' : 'MAX'}
                          </span>
                        )}

                        <span className="hidden shrink-0 sm:inline-flex">
                          <ManaCostDisplay manaCost={entry.card.manaCost} size="xs" />
                        </span>

                        {onOpenBudgetSwaps &&
                        entry.card.priceUsd !== null &&
                        entry.card.priceUsd >= 2 &&
                        !isBasicLandCard(entry.card) ? (
                          <button
                            type="button"
                            onClick={() => onOpenBudgetSwaps(entry.card.id)}
                            title={`Find budget swaps for ${entry.card.name}`}
                            className="w-12 shrink-0 text-right font-mono text-[11px] font-semibold text-slate-300 underline decoration-emerald-400/50 decoration-dotted underline-offset-2 hover:text-emerald-300"
                          >
                            ${(entry.card.priceUsd * entry.quantity).toFixed(2)}
                          </button>
                        ) : (
                          <span className="w-12 shrink-0 text-right font-mono text-[11px] text-slate-400">
                            {entry.card.priceUsd !== null
                              ? `$${(entry.card.priceUsd * entry.quantity).toFixed(2)}`
                              : '—'}
                          </span>
                        )}

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => onRemoveOneCard(entry.card.id)}
                            aria-label={`Decrease quantity of ${entry.card.name}`}
                            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onAddCard(entry.card)}
                            disabled={!canInc}
                            aria-label={`Increase quantity of ${entry.card.name}`}
                            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-30"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onMoveToSideboard(entry.card.id)}
                            title="Move to Maybeboard"
                            aria-label={`Move ${entry.card.name} to Maybeboard`}
                            className="rounded p-1 text-slate-400 hover:bg-violet-500/15 hover:text-violet-300"
                          >
                            <ArrowLeftRight className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onDeleteCard(entry.card.id)}
                            aria-label={`Remove ${entry.card.name}`}
                            className="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Maybeboard Tray */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/50">
        <button
          type="button"
          onClick={() => setShowConsidering((s) => !s)}
          className="flex w-full items-center justify-between px-4 py-3 text-left"
        >
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-slate-100">
              Maybeboard ({analytics.sideboardCount})
            </span>
            <span className="text-xs text-slate-400">
              Excluded from 100-card count & mana curve
            </span>
          </div>
          {showConsidering ? (
            <ChevronUp className="h-4 w-4 text-slate-400" />
          ) : (
            <ChevronDown className="h-4 w-4 text-slate-400" />
          )}
        </button>

        {showConsidering && (
          <div className="border-t border-slate-800 p-4">
            {sideboardEntries.length === 0 ? (
              <p className="text-xs text-slate-500">
                No cards in Maybeboard yet. Use the swap button (⇄) on any card to bench it
                while trimming your deck down to 100.
              </p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3 3xl:grid-cols-4 4xl:grid-cols-5">
                {sideboardEntries.map((entry) => (
                  <div
                    key={entry.card.id}
                    {...getCardHoverProps(entry.card)}
                    className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/80 px-3 py-2 text-xs transition hover:border-slate-700 hover:bg-slate-900/90"
                  >
                    <span className="w-6 shrink-0 font-mono font-bold text-violet-300">
                      {entry.quantity}x
                    </span>
                    <button
                      type="button"
                      onClick={() => onInspectCard(entry.card)}
                      className="min-w-0 flex-1 truncate text-left font-medium text-slate-200 hover:text-amber-200"
                    >
                      {entry.card.name}
                    </button>
                    <ManaCostDisplay manaCost={entry.card.manaCost} size="xs" />
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => onMoveToMainboard(entry.card.id)}
                        title="Move 1 copy into Mainboard"
                        aria-label={`Move ${entry.card.name} to Mainboard`}
                        className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200 ring-1 ring-emerald-500/30 hover:bg-emerald-500/25"
                      >
                        <ArrowUpRight className="h-3 w-3" />
                        Main
                      </button>
                      <button
                        type="button"
                        onClick={() => onRemoveOneSideboard(entry.card.id)}
                        aria-label={`Decrease Maybeboard ${entry.card.name}`}
                        className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onAddToSideboard(entry.card)}
                        aria-label={`Increase Maybeboard ${entry.card.name}`}
                        className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onDeleteSideboard(entry.card.id)}
                        aria-label={`Delete ${entry.card.name} from Maybeboard`}
                        className="rounded p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      <CardHoverPreview preview={cardHoverPreview} />
    </div>
  );
}
