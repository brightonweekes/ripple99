import {
  ArrowRightLeft,
  Check,
  Coins,
  Crown,
  ExternalLink,
  FlipHorizontal2,
  Minus,
  Plus,
  Users,
  Waves,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  PARTNER_TYPE_LABELS,
  ROLE_BY_ID,
  THEME_BY_ID,
} from '../config/searchConfig.js';
import { isBasicLandCard } from '../search/budgetSwapEngine.js';
import {
  canAddCardToDeck,
  canPairCommanders,
  getCombinedColorIdentity,
} from '../search/commanderRules.js';
import { getSynergyReasonBadgeClass } from '../search/rippleEngine.js';
import {
  formatCardPowerToughness,
  type CompactCard,
  type FunctionalRole,
} from '../types/card.js';
import type {
  BudgetSwapCandidate,
  BudgetSwapScanRequest,
  BudgetSwapScanResponse,
  ScoredCardMatch,
} from '../types/search.js';
import {
  ColorIdentityBadges,
  ManaCostDisplay,
  OracleTextDisplay,
} from './ManaSymbol.js';
import { SubmenuDialog } from './SubmenuDialog.js';

interface CardDetailModalProps {
  match: ScoredCardMatch | null;
  commanders: readonly CompactCard[];
  enforceColorIdentity: boolean;
  quantityInDeck: number;
  isCommander: boolean;
  excludeCardIds?: readonly string[];
  findBudgetSwaps?: (req: BudgetSwapScanRequest) => Promise<BudgetSwapScanResponse>;
  onSwapInDeck?: (outCardId: string, inCard: CompactCard) => boolean;
  onInspectCard?: (card: CompactCard) => void;
  onClose: () => void;
  onAddCard: (card: CompactCard) => void;
  onRemoveOneCard: (cardId: string) => void;
  onSetCommander: (card: CompactCard) => void;
  onAddPartner: (card: CompactCard) => void;
  onFilterByRole: (role: FunctionalRole) => void;
  onFilterByTheme: (themeId: string) => void;
  onFindSimilar: (card: CompactCard) => void;
}

export function CardDetailModal({
  match,
  commanders,
  enforceColorIdentity,
  quantityInDeck,
  isCommander,
  excludeCardIds,
  findBudgetSwaps,
  onSwapInDeck,
  onInspectCard,
  onClose,
  onAddCard,
  onRemoveOneCard,
  onSetCommander,
  onAddPartner,
  onFilterByRole,
  onFilterByTheme,
  onFindSimilar,
}: CardDetailModalProps) {
  const [flipped, setFlipped] = useState(false);
  const [showBudgetSwaps, setShowBudgetSwaps] = useState(false);
  const [swapCapUsd, setSwapCapUsd] = useState<number>(2);
  const [swapCandidates, setSwapCandidates] = useState<BudgetSwapCandidate[] | null>(null);
  const [isLoadingSwaps, setIsLoadingSwaps] = useState(false);
  const [swapNotice, setSwapNotice] = useState<string | null>(null);
  const swapSeqRef = useRef(0);

  const cardId = match?.card.id;
  const cardPrice = match?.card.priceUsd ?? null;

  useEffect(() => {
    setFlipped(false);
    setShowBudgetSwaps(false);
    setSwapCandidates(null);
    setIsLoadingSwaps(false);
    setSwapNotice(null);
    setSwapCapUsd(cardPrice !== null && cardPrice <= 2.5 ? 1 : 2);
  }, [cardId, cardPrice]);

  const effectiveIdentity = useMemo(() => {
    if (!enforceColorIdentity || commanders.length === 0) return null;
    return getCombinedColorIdentity(commanders);
  }, [commanders, enforceColorIdentity]);

  useEffect(() => {
    if (!match || !showBudgetSwaps || !findBudgetSwaps) return;
    const reqId = ++swapSeqRef.current;
    let cancelled = false;
    setIsLoadingSwaps(true);

    void findBudgetSwaps({
      targetCardIds: [match.card.id],
      commanderIds: commanders.map((c) => c.id),
      excludeCardIds: excludeCardIds ? [...excludeCardIds] : [],
      colorIdentity: effectiveIdentity,
      maxSwapPriceUsd: swapCapUsd,
      perTargetLimit: 5,
    })
      .then((res) => {
        if (cancelled || reqId !== swapSeqRef.current) return;
        setSwapCandidates(res.results[0]?.suggestions ?? []);
      })
      .catch(() => {
        if (cancelled || reqId !== swapSeqRef.current) return;
        setSwapCandidates([]);
      })
      .finally(() => {
        if (!cancelled && reqId === swapSeqRef.current) {
          setIsLoadingSwaps(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    match,
    showBudgetSwaps,
    findBudgetSwaps,
    commanders,
    excludeCardIds,
    effectiveIdentity,
    swapCapUsd,
  ]);

  if (!match) return null;

  const { card, synergyScore, matchedReasons } = match;
  const faces = Array.isArray(card.faces) ? card.faces : [];
  const hasBackFaceImage = faces.length > 1 && Boolean(faces[1]?.imageNormal);
  const displayImage =
    flipped && hasBackFaceImage ? faces[1]!.imageNormal! : card.imageNormal;
  const displayName =
    flipped && faces.length > 1 && faces[1]?.name ? faces[1].name : card.name;

  const addCheck = canAddCardToDeck(
    card,
    quantityInDeck,
    commanders,
    enforceColorIdentity,
  );
  const canPair =
    !isCommander &&
    commanders.length === 1 &&
    canPairCommanders(commanders[0]!, card);

  const scryfallUrl = `https://scryfall.com/search?q=${encodeURIComponent(`!"${card.name}"`)}`;
  const canShowBudgetSwaps =
    Boolean(findBudgetSwaps) &&
    card.priceUsd !== null &&
    card.priceUsd >= 1.5 &&
    !isBasicLandCard(card);

  const ptLabel = formatCardPowerToughness(card);

  const tagGroupCount =
    (card.roles.length > 0 ? 1 : 0) +
    (card.themes.length > 0 ? 1 : 0) +
    (card.keywords.length > 0 ? 1 : 0);

  return (
    <SubmenuDialog
      open={Boolean(match)}
      onClose={onClose}
      size="md"
      heightMode="auto"
      zIndexClass="z-[60]"
      ariaLabel={card.name}
    >
      {/* Modal Header */}
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-800 px-4 py-3 sm:px-6 sm:py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-lg font-bold text-slate-100 sm:text-xl">{card.name}</h2>
            <ManaCostDisplay manaCost={card.manaCost} size="sm" />
          </div>
          <p className="mt-0.5 text-xs text-slate-400">{card.typeLine}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close card details"
          className="shrink-0 rounded-lg border border-slate-700 bg-slate-950 p-1.5 text-slate-400 transition hover:border-slate-500 hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Modal Body */}
      <div className="grid min-h-0 flex-1 gap-5 overflow-y-auto overscroll-contain p-4 sm:p-6 md:grid-cols-[300px_1fr] lg:grid-cols-[340px_1fr] lg:gap-6 xl:grid-cols-[380px_1fr]">
        {/* Left Column: Art & Quick Controls */}
        <div className="mx-auto flex w-full max-w-[300px] flex-col gap-3 md:mx-0 md:max-w-none">
          <div className="mtg-card-corners relative aspect-[5/7] w-full overflow-hidden border border-slate-800 bg-slate-950">
            {displayImage ? (
              <img
                src={displayImage}
                alt={displayName}
                className="h-full w-full scale-[1.015] object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center p-4 text-center text-sm text-slate-400">
                {displayName}
              </div>
            )}

            {hasBackFaceImage && (
              <button
                type="button"
                onClick={() => setFlipped((f) => !f)}
                className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1.5 rounded-lg bg-slate-950/90 px-2.5 py-1.5 text-xs font-semibold text-slate-100 ring-1 ring-slate-600 transition hover:bg-slate-800"
              >
                <FlipHorizontal2 className="h-3.5 w-3.5" />
                {flipped ? 'Show Front Face' : 'Flip Card'}
              </button>
            )}
          </div>

          {/* Front / Back face switcher for DFC cards */}
          {faces.length > 1 && (
            <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 p-1 text-[11px]">
              {faces.slice(0, 2).map((face, idx) => {
                const active = (idx === 1) === flipped;
                return (
                  <button
                    key={`${face.name}-${idx}`}
                    type="button"
                    disabled={idx === 1 && !hasBackFaceImage}
                    onClick={() => setFlipped(idx === 1)}
                    className={`truncate rounded-md px-2 py-1 font-medium transition ${
                      active
                        ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40'
                        : 'text-slate-400 hover:text-slate-200 disabled:opacity-40'
                    }`}
                    title={face.name}
                  >
                    {idx === 0 ? 'Front' : 'Back'}: {face.name}
                  </button>
                );
              })}
            </div>
          )}

          {/* Deck Action Buttons */}
          <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
            {isCommander ? (
              <div className="flex items-center justify-center gap-1.5 rounded-lg bg-amber-500/20 px-3 py-2 text-xs font-semibold text-amber-200 ring-1 ring-amber-400/40">
                <Crown className="h-4 w-4" />
                In Command Zone
              </div>
            ) : (
              <div className="flex items-center gap-1.5">
                {quantityInDeck > 0 && (
                  <button
                    type="button"
                    onClick={() => onRemoveOneCard(card.id)}
                    aria-label="Remove one copy from deck"
                    className="inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-2 text-xs font-semibold text-slate-200 transition hover:border-rose-500/50 hover:text-rose-200"
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onAddCard(card)}
                  disabled={!addCheck.allowed}
                  title={
                    addCheck.allowed
                      ? 'Add copy to deck'
                      : addCheck.reason === 'Singleton limit (1 copy)'
                        ? undefined
                        : addCheck.reason
                  }
                  className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition ${
                    quantityInDeck > 0
                      ? 'bg-emerald-500/20 text-emerald-200 ring-1 ring-emerald-500/40 hover:bg-emerald-500/30 disabled:opacity-70'
                      : addCheck.allowed
                        ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40 hover:bg-amber-500/30'
                        : 'cursor-not-allowed bg-slate-800 text-slate-500 ring-1 ring-slate-700'
                  }`}
                >
                  {quantityInDeck > 0 ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      {addCheck.allowed
                        ? `Add Another (${quantityInDeck} in deck)`
                        : quantityInDeck === 1
                          ? 'In Deck'
                          : `In Deck (${quantityInDeck})`}
                    </>
                  ) : (
                    <>
                      <Plus className="h-3.5 w-3.5" />
                      Add to Deck
                    </>
                  )}
                </button>
              </div>
            )}

            {!isCommander &&
              !addCheck.allowed &&
              addCheck.reason &&
              addCheck.reason !== 'Singleton limit (1 copy)' && (
                <p className="text-[11px] text-rose-300">{addCheck.reason}</p>
              )}

            {canPair && (
              <button
                type="button"
                onClick={() => onAddPartner(card)}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-violet-500/20 px-3 py-2 text-xs font-semibold text-violet-200 ring-1 ring-violet-400/40 transition hover:bg-violet-500/30"
              >
                <Users className="h-3.5 w-3.5" />
                Pair as 2nd Commander
              </button>
            )}

            {!isCommander && card.isCommanderEligible && (
              <button
                type="button"
                onClick={() => onSetCommander(card)}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200"
              >
                <Crown className="h-3.5 w-3.5 text-amber-400" />
                Set as Commander
              </button>
            )}

            <div className="flex items-center gap-1.5 pt-1">
              {(card.themes.length > 0 ||
                card.roles.length > 0 ||
                card.oracleText.trim().length > 0 ||
                card.isCommanderEligible) && (
                <button
                  type="button"
                  onClick={() => {
                    onFindSimilar(card);
                    onClose();
                  }}
                  title="Build a Ripple mix around this card (Starters, Payoffs & Hidden Gems)"
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-violet-500/40 bg-violet-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-violet-100 transition hover:bg-violet-500/25"
                >
                  <Waves className="h-3.5 w-3.5 text-violet-300" />
                  Find Similar
                </button>
              )}

              <a
                href={scryfallUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 transition hover:border-slate-500 hover:text-white"
              >
                Scryfall
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>

            {canShowBudgetSwaps && (
              <button
                type="button"
                onClick={() => setShowBudgetSwaps((prev) => !prev)}
                className={`inline-flex w-full items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
                  showBudgetSwaps
                    ? 'border-emerald-400 bg-emerald-500/20 text-emerald-100'
                    : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200 hover:bg-emerald-500/20'
                }`}
              >
                <Coins className="h-3.5 w-3.5 text-emerald-300" />
                {showBudgetSwaps ? 'Hide Budget Alternatives' : 'Budget Alternatives'}
              </button>
            )}
          </div>
        </div>

        {/* Right Column: Rules Text, Stats, Tags */}
        <div className="flex min-w-0 flex-col gap-4">
          {/* Key Metadata Badges */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-slate-300">
              <span>Identity</span>
              <ColorIdentityBadges colors={card.colorIdentity} size="xs" />
            </div>

            <span className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-slate-300">
              MV {card.cmc}
            </span>

            {ptLabel && (
              <span
                data-testid="card-detail-pt-badge"
                title="Power / Toughness"
                className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono font-semibold text-slate-200"
              >
                P/T {ptLabel}
              </span>
            )}

            <span className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-slate-300">
              {card.priceUsd !== null ? `$${card.priceUsd.toFixed(2)}` : 'Price N/A'}
            </span>

            <span className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-slate-300">
              {card.edhrecRank !== null
                ? `EDHREC #${card.edhrecRank.toLocaleString()}`
                : 'Unranked'}
            </span>
          </div>

          {/* Commander / Partner Tags */}
          {(card.isCommanderEligible || card.partnerType) && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {card.isCommanderEligible && (
                <span className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1 font-semibold text-amber-200 ring-1 ring-amber-400/35">
                  <Crown className="h-3.5 w-3.5" />
                  Commander Eligible
                </span>
              )}
              {card.partnerType && (
                <span className="inline-flex items-center gap-1 rounded-lg bg-violet-500/15 px-2.5 py-1 font-semibold text-violet-200 ring-1 ring-violet-400/35">
                  <Users className="h-3.5 w-3.5" />
                  {PARTNER_TYPE_LABELS[card.partnerType]}
                  {card.partnerWithName ? `: ${card.partnerWithName}` : ''}
                </span>
              )}
            </div>
          )}

          {/* Ripple Match Reasons */}
          {(synergyScore > 0 || matchedReasons.length > 0) && (
            <div className="rounded-xl border border-violet-500/30 bg-violet-950/25 p-3.5">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-violet-200">
                  <Waves className="h-3.5 w-3.5" />
                  Ripple Match
                </span>
                <span className="rounded bg-violet-500/30 px-2 py-0.5 font-mono text-[11px] font-bold text-violet-100">
                  Ripple {synergyScore}
                </span>
              </div>
              {matchedReasons.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {matchedReasons.map((reason) => (
                    <span
                      key={reason}
                      className={`rounded-md px-2 py-0.5 text-[11px] ${getSynergyReasonBadgeClass(reason)}`}
                    >
                      {reason}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Inline Budget Alternatives */}
          {canShowBudgetSwaps && showBudgetSwaps && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/20 p-3.5 text-xs">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-200">
                  <Coins className="h-3.5 w-3.5 text-emerald-300" />
                  Budget Alternatives (&le; ${swapCapUsd})
                </span>
                <div className="flex items-center gap-1">
                  {[1, 2, 5].map((cap) => (
                    <button
                      key={cap}
                      type="button"
                      onClick={() => setSwapCapUsd(cap)}
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold transition ${
                        swapCapUsd === cap
                          ? 'border-emerald-400 bg-emerald-500/25 text-emerald-100'
                          : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      &le; ${cap}
                    </button>
                  ))}
                </div>
              </div>

              {swapNotice && (
                <p className="mb-2 rounded-lg bg-emerald-500/15 px-2.5 py-1 text-[11px] font-medium text-emerald-200">
                  {swapNotice}
                </p>
              )}

              {isLoadingSwaps || swapCandidates === null ? (
                <div className="grid gap-2 xl:grid-cols-2">
                  {Array.from({ length: 4 }).map((_, idx) => (
                    <div
                      key={idx}
                      className="h-14 animate-pulse rounded-lg border border-slate-800 bg-slate-950/70"
                    />
                  ))}
                </div>
              ) : swapCandidates.length === 0 ? (
                <p className="text-[11px] text-slate-400">
                  No close same-job replacement found at &le; ${swapCapUsd}.00
                  {swapCapUsd < 5 ? ' — try raising the cap to ≤ $5.' : '.'}
                </p>
              ) : (
                <div className="grid gap-2 xl:grid-cols-2">
                  {swapCandidates.map((cand) => {
                    const canSwapInDeck = quantityInDeck > 0 && !isCommander && Boolean(onSwapInDeck);
                    const addEligible = canAddCardToDeck(
                      cand.card,
                      0,
                      commanders,
                      enforceColorIdentity,
                    ).allowed;

                    return (
                      <div
                        key={cand.card.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/85 px-2.5 py-2"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {onInspectCard ? (
                              <button
                                type="button"
                                onClick={() => onInspectCard(cand.card)}
                                className="truncate font-semibold text-slate-100 hover:text-amber-200"
                              >
                                {cand.card.name}
                              </button>
                            ) : (
                              <span className="truncate font-semibold text-slate-100">
                                {cand.card.name}
                              </span>
                            )}
                            <ManaCostDisplay manaCost={cand.card.manaCost} size="xs" />
                            <span className="font-mono text-[10px] font-bold text-emerald-300">
                              ${cand.card.priceUsd?.toFixed(2)}
                            </span>
                            {cand.savingsUsd > 0 && (
                              <span className="rounded bg-emerald-500/15 px-1 py-0.5 font-mono text-[10px] text-emerald-200">
                                -${cand.savingsUsd.toFixed(2)}
                              </span>
                            )}
                          </div>
                          {cand.reasons.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {cand.reasons.slice(0, 3).map((r) => (
                                <span
                                  key={r}
                                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300"
                                >
                                  {r}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        {canSwapInDeck ? (
                          <button
                            type="button"
                            onClick={() => {
                              const ok = onSwapInDeck!(card.id, cand.card);
                              if (ok) {
                                setSwapNotice(
                                  `Swapped ${card.name} → ${cand.card.name}.`,
                                );
                              }
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 text-[11px] font-bold text-emerald-200 ring-1 ring-emerald-400/40 transition hover:bg-emerald-500 hover:text-slate-950"
                          >
                            <ArrowRightLeft className="h-3 w-3" />
                            Swap in Deck
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={!addEligible}
                            onClick={() => {
                              onAddCard(cand.card);
                              setSwapNotice(`Added ${cand.card.name} to deck.`);
                            }}
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-bold text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500 hover:text-slate-950 disabled:opacity-40"
                          >
                            <Plus className="h-3 w-3" />
                            Add
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Oracle Text */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/75 p-4 md:text-sm md:leading-relaxed">
            <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Rules Text
            </h3>
            <OracleTextDisplay text={card.oracleText} />
          </div>

          {/* Roles, Themes & Keywords */}
          {tagGroupCount > 0 && (
            <div className={`grid gap-4 ${tagGroupCount > 1 ? 'sm:grid-cols-2' : ''}`}>
              {/* Functional Roles (clickable to filter) */}
              {card.roles.length > 0 && (
                <div>
                  <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Functional Roles (click to filter)
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {card.roles.map((role) => {
                      const meta = ROLE_BY_ID[role];
                      return (
                        <button
                          key={role}
                          type="button"
                          onClick={() => {
                            onFilterByRole(role);
                            onClose();
                          }}
                          className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition hover:brightness-110 ${meta.badgeClass}`}
                          title={`Filter by role: ${meta.label}`}
                        >
                          {meta.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Mechanical Themes (clickable to filter) */}
              {card.themes.length > 0 && (
                <div>
                  <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Mechanical Themes (click to filter)
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {card.themes.map((themeId) => {
                      const theme = THEME_BY_ID[themeId];
                      return (
                        <button
                          key={themeId}
                          type="button"
                          onClick={() => {
                            onFilterByTheme(themeId);
                            onClose();
                          }}
                          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-medium text-slate-200 transition hover:border-violet-400/60 hover:bg-violet-500/15 hover:text-violet-100"
                          title={`Filter by mechanic: ${theme?.label ?? themeId}`}
                        >
                          {theme?.label ?? themeId}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Keywords */}
              {card.keywords.length > 0 && (
                <div className={tagGroupCount === 3 ? 'sm:col-span-2' : ''}>
                  <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Keywords
                  </h3>
                  <div className="flex flex-wrap gap-1.5">
                    {card.keywords.map((kw) => (
                      <span
                        key={kw}
                        className="rounded-md border border-slate-800 bg-slate-950 px-2 py-0.5 text-[11px] text-slate-300"
                      >
                        {kw}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </SubmenuDialog>
  );
}
