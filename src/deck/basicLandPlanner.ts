import {
  getCombinedColorIdentity,
  isCardWithinColorIdentity,
} from '../search/commanderRules.js';
import type { CompactCard, ManaColor } from '../types/card.js';
import type { DeckDraft } from '../types/deck.js';
import {
  detectProducedColors,
  isPrimaryLandCard,
  resolveDeckRoleTargets,
  type ColorDistribution,
  type DeckAnalyticsReport,
} from './deckAnalytics.js';

export const BASIC_LAND_COLORS: readonly ManaColor[] = ['W', 'U', 'B', 'R', 'G'] as const;

export const BASIC_LAND_NAMES: Readonly<Record<ManaColor, string>> = {
  W: 'Plains',
  U: 'Island',
  B: 'Swamp',
  R: 'Mountain',
  G: 'Forest',
};

export const ALL_BASIC_LAND_NAMES: readonly string[] = [
  'Plains',
  'Island',
  'Swamp',
  'Mountain',
  'Forest',
] as const;

export const BASIC_LAND_NAME_TO_COLOR: Readonly<Record<string, ManaColor>> = {
  plains: 'W',
  island: 'U',
  swamp: 'B',
  mountain: 'R',
  forest: 'G',
};

export const MIN_BASIC_LAND_COUNT = 0;
export const MAX_BASIC_LAND_COUNT = 99;

export type BasicLandCounts = Record<ManaColor, number>;
export type BasicLandCardMap = Partial<Record<ManaColor, CompactCard>>;
export type BasicLandPresetMode = 'to-100' | 'to-land-target' | 'current';

export interface BasicLandTargetSummary {
  slotsTo100: number;
  landTarget: number;
  slotsToLandTarget: number;
  currentBasicTotal: number;
  defaultAddCount: number;
  defaultPreset: BasicLandPresetMode;
}

export interface BasicLandPlanOptions {
  /**
   * Desired FINAL total count of standard colored basic lands across candidate colors.
   * When omitted (and `addCount` is omitted), uses the smart default from
   * `computeDefaultBasicLandTarget`.
   */
  targetTotalBasics?: number;
  /**
   * Convenience alternative to `targetTotalBasics`: number of basics to add on top of
   * existing candidate basics. Ignored if `targetTotalBasics` is provided.
   */
  addCount?: number;
  /**
   * - `'fill'`: preserves existing basic counts as a floor whenever `targetTotalBasics`
   *   is at least the current basic total, so opening the planner doesn't unexpectedly
   *   remove basics the user already added.
   * - `'rebalance'`: freely redistributes all `targetTotalBasics` from scratch across
   *   candidate colors to optimize the overall mana base.
   */
  mode?: 'fill' | 'rebalance';
}

export interface BasicLandRecommendation {
  counts: BasicLandCounts;
  candidateColors: ManaColor[];
  targetTotalBasics: number;
  deltaFromCurrent: number;
  demandWeights: Record<ManaColor, number>;
  existingNonBasicCredit: Record<ManaColor, number>;
}

export interface ApplyBasicLandsResult {
  draft: DeckDraft;
  changed: boolean;
  totalAdded: number;
  totalRemoved: number;
  summaryParts: string[];
  blockedColors: ManaColor[];
}

const RE_MANA_TOKEN = /\{([^}]+)\}/g;
const RE_REMINDER_TEXT = /\([^)]*\)/g;
const EARLY_FILL_TOLERANCE = 4;

export function createEmptyBasicLandCounts(): BasicLandCounts {
  return { W: 0, U: 0, B: 0, R: 0, G: 0 };
}

export function clampBasicLandCount(value: number): number {
  if (!Number.isFinite(value)) return MIN_BASIC_LAND_COUNT;
  return Math.min(MAX_BASIC_LAND_COUNT, Math.max(MIN_BASIC_LAND_COUNT, Math.round(value)));
}

export function getStandardBasicLandColor(card: Pick<CompactCard, 'name'>): ManaColor | null {
  const color = BASIC_LAND_NAME_TO_COLOR[card.name.trim().toLowerCase()];
  return color ?? null;
}

export function sumBasicLandCounts(counts: BasicLandCounts): number {
  return counts.W + counts.U + counts.B + counts.R + counts.G;
}

/**
 * Counts the 5 standard colored basic lands currently in `deck.mainboard`.
 * Snow-Covered basics and Wastes are intentionally excluded so they remain untouched.
 */
export function getCurrentBasicLandCounts(deck: DeckDraft): BasicLandCounts {
  const counts = createEmptyBasicLandCounts();
  for (const entry of Object.values(deck.mainboard)) {
    if (entry.quantity <= 0) continue;
    const color = getStandardBasicLandColor(entry.card);
    if (color) {
      counts[color] += entry.quantity;
    }
  }
  return counts;
}

/**
 * Returns the colored basic land colors legally addable under the deck's current Commander
 * identity and Identity Lock setting.
 */
export function getLegalBasicColors(deck: DeckDraft): ManaColor[] {
  if (deck.commanders.length > 0 && deck.lockSearchToCommanderIdentity) {
    return getCombinedColorIdentity(deck.commanders);
  }
  return [...BASIC_LAND_COLORS];
}

/**
 * Computes how many basics are needed to reach 100 cards vs. the deck's resolved Lands Role
 * Target, plus the smart default count when opening the inline planner.
 */
export function computeDefaultBasicLandTarget(
  deck: DeckDraft,
  analytics: DeckAnalyticsReport,
): BasicLandTargetSummary {
  const currentBasics = getCurrentBasicLandCounts(deck);
  const currentBasicTotal = sumBasicLandCounts(currentBasics);
  const slotsTo100 = Math.max(0, 100 - analytics.totalCount);

  const resolvedTargets = resolveDeckRoleTargets(deck.roleTargets);
  const landTarget = resolvedTargets.find((t) => t.role === 'lands')?.recommended ?? 36;
  const slotsToLandTarget = Math.max(0, landTarget - analytics.landCount);

  let defaultAddCount = 0;
  let defaultPreset: BasicLandPresetMode = 'current';

  if (slotsTo100 === 0) {
    defaultAddCount = 0;
    defaultPreset = 'current';
  } else if (slotsTo100 <= slotsToLandTarget + EARLY_FILL_TOLERANCE) {
    defaultAddCount = slotsTo100;
    defaultPreset = 'to-100';
  } else if (slotsToLandTarget > 0) {
    defaultAddCount = Math.min(slotsTo100, slotsToLandTarget);
    defaultPreset = 'to-land-target';
  } else {
    defaultAddCount = 0;
    defaultPreset = 'current';
  }

  return {
    slotsTo100,
    landTarget,
    slotsToLandTarget,
    currentBasicTotal,
    defaultAddCount,
    defaultPreset,
  };
}

function addWeightedManaTokens(
  manaStr: string,
  multiplier: number,
  target: Record<ManaColor, number>,
): void {
  if (!manaStr || multiplier <= 0) return;
  RE_MANA_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RE_MANA_TOKEN.exec(manaStr)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    const parts = raw.toUpperCase().split('/');
    const coloredParts: ManaColor[] = [];
    let isPhyrexianOrGenericHybrid = false;

    for (const part of parts) {
      if (part === 'W' || part === 'U' || part === 'B' || part === 'R' || part === 'G') {
        coloredParts.push(part);
      } else if (part === 'P' || /^\d+$/.test(part)) {
        isPhyrexianOrGenericHybrid = true;
      }
    }

    if (coloredParts.length === 0) continue;

    // Standard single pip = 1.0; hybrid {W/U} = 0.5 each; Phyrexian {G/P} or {2/W} = 0.5
    const perPartWeight =
      coloredParts.length > 1
        ? multiplier / coloredParts.length
        : isPhyrexianOrGenericHybrid
          ? multiplier * 0.5
          : multiplier;

    for (const color of coloredParts) {
      target[color] += perPartWeight;
    }
  }
}

function addActivatedAbilityDemand(
  oracleText: string,
  multiplier: number,
  target: Record<ManaColor, number>,
): void {
  if (!oracleText || !oracleText.includes(':')) return;
  const cleaned = oracleText.replace(RE_REMINDER_TEXT, '');
  const lines = cleaned.split('\n');
  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const costPortion = line.slice(0, colonIdx);
    addWeightedManaTokens(costPortion, multiplier, target);
  }
}

function computeCurveMultiplier(cmc: number): number {
  if (cmc <= 2) return 1.2;
  if (cmc <= 3) return 1.08;
  return 1.0;
}

function computeDemandWeights(deck: DeckDraft): Record<ManaColor, number> {
  const weights: Record<ManaColor, number> = { W: 0, U: 0, B: 0, R: 0, G: 0 };

  for (const cmd of deck.commanders) {
    const cmdBoost = 1.25 * computeCurveMultiplier(cmd.cmc);
    addWeightedManaTokens(cmd.manaCost, cmdBoost, weights);
    addActivatedAbilityDemand(cmd.oracleText, 0.35 * 1.25, weights);
  }

  for (const entry of Object.values(deck.mainboard)) {
    if (entry.quantity <= 0) continue;
    const { card, quantity } = entry;
    if (getStandardBasicLandColor(card) !== null) continue;

    const curveMult = isPrimaryLandCard(card) ? 1.0 : computeCurveMultiplier(card.cmc);
    addWeightedManaTokens(card.manaCost, quantity * curveMult, weights);
    addActivatedAbilityDemand(card.oracleText, quantity * 0.35, weights);
  }

  return weights;
}

function computeExistingNonBasicCredit(
  deck: DeckDraft,
  candidateSet: ReadonlySet<ManaColor>,
  allowedIdentity: readonly ManaColor[],
): Record<ManaColor, number> {
  const credit: Record<ManaColor, number> = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  if (candidateSet.size === 0) return credit;

  for (const entry of Object.values(deck.mainboard)) {
    if (entry.quantity <= 0) continue;
    const { card, quantity } = entry;
    // Skip the 5 standard colored basics we are actively planning;
    // Snow-Covered basics, nonbasic lands, and mana ramp ARE credited.
    if (getStandardBasicLandColor(card) !== null) continue;

    const produced = detectProducedColors(card, allowedIdentity);
    const matching: ManaColor[] = [];
    for (const c of BASIC_LAND_COLORS) {
      if (candidateSet.has(c) && produced.has(c)) {
        matching.push(c);
      }
    }
    if (matching.length === 0) continue;

    // Non-basic lands count at full 1.0 total land weight (split fractionally across their
    // produced colors); non-land mana ramp counts at 0.4 total weight.
    const baseWeight = isPrimaryLandCard(card) ? 1.0 : 0.4;
    const perColor = (baseWeight * quantity) / matching.length;
    for (const col of matching) {
      credit[col] += perColor;
    }
  }

  return credit;
}

function allocateByHamiltonRounding(
  colors: readonly ManaColor[],
  weights: Readonly<Record<ManaColor, number>>,
  tieBreakWeights: Readonly<Record<ManaColor, number>>,
  totalToAllocate: number,
): BasicLandCounts {
  const result = createEmptyBasicLandCounts();
  if (totalToAllocate <= 0 || colors.length === 0) return result;

  let weightSum = 0;
  for (const c of colors) {
    weightSum += Math.max(0, weights[c]);
  }
  const useEqual = weightSum <= 1e-9;
  const denom = useEqual ? colors.length : weightSum;

  const items = colors.map((color, orderIdx) => {
    const w = useEqual ? 1 : Math.max(0, weights[color]);
    const exact = (totalToAllocate * w) / denom;
    const floorVal = Math.floor(exact);
    return {
      color,
      floorVal,
      remainder: exact - floorVal,
      tieBreak: tieBreakWeights[color],
      orderIdx,
    };
  });

  let distributed = 0;
  for (const item of items) {
    result[item.color] = item.floorVal;
    distributed += item.floorVal;
  }

  const leftover = totalToAllocate - distributed;
  if (leftover > 0) {
    items.sort(
      (a, b) =>
        b.remainder - a.remainder ||
        b.tieBreak - a.tieBreak ||
        a.orderIdx - b.orderIdx,
    );
    for (let i = 0; i < leftover; i++) {
      const pick = items[i % items.length]!;
      result[pick.color] += 1;
    }
  }

  return result;
}

/**
 * Computes a robust recommended distribution of the 5 standard colored basic lands
 * (Plains, Island, Swamp, Mountain, Forest) factoring in:
 * - Weighted casting & activated-ability pip demand (with hybrid/Phyrexian, early-curve,
 *   and commander reliability adjustments)
 * - Fractional credit for existing non-basic lands, Snow-Covered basics, and mana ramp
 * - Active-color fetchability floor (at least 1 basic for colors with demand when slots allow)
 * - Exact integer rounding via Hamilton largest-remainder method
 */
export function computeBasicLandRecommendation(
  deck: DeckDraft,
  analytics: DeckAnalyticsReport,
  options: BasicLandPlanOptions = {},
): BasicLandRecommendation {
  const currentBasics = getCurrentBasicLandCounts(deck);
  const currentTotal = sumBasicLandCounts(currentBasics);
  const mode = options.mode ?? 'fill';
  const identity = getCombinedColorIdentity(deck.commanders);
  const demandWeights = computeDemandWeights(deck);

  // Determine candidate colors for auto-allocation (never recommends off-identity colors)
  let candidateColors: ManaColor[] = [];
  if (deck.commanders.length > 0) {
    candidateColors = [...identity];
  } else {
    const demandActive = BASIC_LAND_COLORS.filter((c) => demandWeights[c] > 0);
    if (demandActive.length > 0) {
      candidateColors = demandActive;
    } else {
      const existingActive = BASIC_LAND_COLORS.filter(
        (c) => currentBasics[c] > 0 || analytics.sourceCounts[c] > 0,
      );
      candidateColors = existingActive.length > 0 ? existingActive : [...BASIC_LAND_COLORS];
    }
  }

  const candidateSet = new Set<ManaColor>(candidateColors);
  const existingNonBasicCredit = computeExistingNonBasicCredit(deck, candidateSet, identity);

  // Preserve any non-candidate basics untouched (only candidate colors are planned)
  const nonCandidateCurrentTotal = BASIC_LAND_COLORS.reduce(
    (sum, c) => (candidateSet.has(c) ? sum : sum + currentBasics[c]),
    0,
  );
  const candidateCurrentTotal = currentTotal - nonCandidateCurrentTotal;

  let targetCandidateTotal: number;
  if (options.targetTotalBasics !== undefined) {
    targetCandidateTotal = Math.max(0, Math.round(options.targetTotalBasics));
  } else if (options.addCount !== undefined) {
    targetCandidateTotal = Math.max(0, candidateCurrentTotal + Math.round(options.addCount));
  } else {
    const targetSummary = computeDefaultBasicLandTarget(deck, analytics);
    targetCandidateTotal = candidateCurrentTotal + targetSummary.defaultAddCount;
  }

  const finalCounts: BasicLandCounts = { ...currentBasics };
  for (const c of candidateColors) {
    finalCounts[c] = 0;
  }

  if (candidateColors.length === 0 || targetCandidateTotal <= 0) {
    const nextTotal = sumBasicLandCounts(finalCounts);
    return {
      counts: finalCounts,
      candidateColors,
      targetTotalBasics: 0,
      deltaFromCurrent: nextTotal - currentTotal,
      demandWeights,
      existingNonBasicCredit,
    };
  }

  // Base floor: in 'fill' mode keep existing candidate basics as floor when adding or holding steady
  const baseAlloc = createEmptyBasicLandCounts();
  let remaining = targetCandidateTotal;

  if (mode === 'fill' && candidateCurrentTotal <= targetCandidateTotal) {
    for (const c of candidateColors) {
      baseAlloc[c] = currentBasics[c];
      remaining -= currentBasics[c];
    }
  }

  // Build normalized effective demand share across candidates
  const effectiveDemand: Record<ManaColor, number> = { W: 0, U: 0, B: 0, R: 0, G: 0 };
  let demandSum = 0;
  for (const c of candidateColors) {
    demandSum += demandWeights[c];
  }
  const useEqualDemand = demandSum <= 1e-9;
  for (const c of candidateColors) {
    effectiveDemand[c] = useEqualDemand ? 1 / candidateColors.length : demandWeights[c] / demandSum;
  }

  // Ensure at least 1 basic for every candidate color that has genuine demand (fetchability floor)
  if (remaining > 0) {
    const colorsNeedingOne = candidateColors.filter(
      (c) => baseAlloc[c] === 0 && (useEqualDemand || demandWeights[c] > 0),
    );
    if (colorsNeedingOne.length > 0 && remaining >= colorsNeedingOne.length) {
      for (const c of colorsNeedingOne) {
        baseAlloc[c] += 1;
        remaining -= 1;
      }
    }
  }

  // Water-filling deficit distribution for all remaining slots
  if (remaining > 0) {
    let existingEffectiveSum = 0;
    for (const c of candidateColors) {
      existingEffectiveSum += existingNonBasicCredit[c] + baseAlloc[c];
    }
    const totalEffectivePool = existingEffectiveSum + remaining;

    const deficits: Record<ManaColor, number> = { W: 0, U: 0, B: 0, R: 0, G: 0 };
    let totalDeficit = 0;
    for (const c of candidateColors) {
      const ideal = totalEffectivePool * effectiveDemand[c];
      const currentEff = existingNonBasicCredit[c] + baseAlloc[c];
      const d = Math.max(0, ideal - currentEff);
      deficits[c] = d;
      totalDeficit += d;
    }

    const extraAlloc = allocateByHamiltonRounding(
      candidateColors,
      totalDeficit > 1e-9 ? deficits : effectiveDemand,
      effectiveDemand,
      remaining,
    );

    for (const c of candidateColors) {
      finalCounts[c] = baseAlloc[c] + extraAlloc[c];
    }
  } else {
    for (const c of candidateColors) {
      finalCounts[c] = baseAlloc[c];
    }
  }

  const nextTotal = sumBasicLandCounts(finalCounts);
  return {
    counts: finalCounts,
    candidateColors,
    targetTotalBasics: targetCandidateTotal,
    deltaFromCurrent: nextTotal - currentTotal,
    demandWeights,
    existingNonBasicCredit,
  };
}

/**
 * Computes projected `sourceCounts` for live preview in the Pips vs. Mana Sources chart
 * as the user adjusts basic land counts before committing.
 */
export function computeProjectedSourceCounts(
  currentBasics: BasicLandCounts,
  analytics: DeckAnalyticsReport,
  draftCounts: BasicLandCounts,
): ColorDistribution {
  const projected: ColorDistribution = { ...analytics.sourceCounts };
  for (const c of BASIC_LAND_COLORS) {
    const delta = clampBasicLandCount(draftCounts[c]) - currentBasics[c];
    projected[c] = Math.max(0, projected[c] + delta);
  }
  return projected;
}

/**
 * Pure atomic mutation applying desired final standard colored basic land counts to a
 * `DeckDraft`, respecting Commander color identity lock and pruning zero-count entries.
 */
export function applyBasicLandCountsToDraft(
  draft: DeckDraft,
  nextCounts: Partial<Record<ManaColor, number>>,
  basicLandCards: BasicLandCardMap,
): ApplyBasicLandsResult {
  const allowedIdentity = getCombinedColorIdentity(draft.commanders);
  const enforceIdentity = draft.lockSearchToCommanderIdentity && draft.commanders.length > 0;

  // Group existing mainboard entries by standard basic land color
  const existingByColor: Record<ManaColor, Array<{ id: string; card: CompactCard; quantity: number }>> = {
    W: [],
    U: [],
    B: [],
    R: [],
    G: [],
  };
  for (const [id, entry] of Object.entries(draft.mainboard)) {
    if (entry.quantity <= 0) continue;
    const color = getStandardBasicLandColor(entry.card);
    if (color) {
      existingByColor[color].push({ id, card: entry.card, quantity: entry.quantity });
    }
  }

  const nextMainboard = { ...draft.mainboard };
  let changed = false;
  let totalAdded = 0;
  let totalRemoved = 0;
  const summaryParts: string[] = [];
  const blockedColors: ManaColor[] = [];

  for (const color of BASIC_LAND_COLORS) {
    const requestedRaw = nextCounts[color];
    if (requestedRaw === undefined) continue;

    const requested = clampBasicLandCount(requestedRaw);
    const existingList = existingByColor[color];
    const currentQty = existingList.reduce((acc, item) => acc + item.quantity, 0);

    if (requested === currentQty) continue;

    const resolvedCard = basicLandCards[color] ?? existingList[0]?.card;
    if (requested > currentQty) {
      if (!resolvedCard) {
        blockedColors.push(color);
        continue;
      }
      if (enforceIdentity && !isCardWithinColorIdentity(resolvedCard, allowedIdentity)) {
        blockedColors.push(color);
        continue;
      }
    }

    // Remove all existing entries for this basic first so duplicates consolidate cleanly
    for (const item of existingList) {
      delete nextMainboard[item.id];
    }

    if (requested > 0 && resolvedCard) {
      const targetId = existingList[0]?.id ?? resolvedCard.id;
      const targetCard = existingList[0]?.card ?? resolvedCard;
      nextMainboard[targetId] = {
        card: targetCard,
        quantity: requested,
      };
    }

    const delta = requested - currentQty;
    if (delta > 0) {
      totalAdded += delta;
      summaryParts.push(`+${delta} ${BASIC_LAND_NAMES[color]}`);
    } else if (delta < 0) {
      totalRemoved += Math.abs(delta);
      summaryParts.push(`${delta} ${BASIC_LAND_NAMES[color]}`);
    }
    changed = true;
  }

  if (!changed) {
    return {
      draft,
      changed: false,
      totalAdded: 0,
      totalRemoved: 0,
      summaryParts: [],
      blockedColors,
    };
  }

  return {
    draft: {
      ...draft,
      mainboard: nextMainboard,
      updatedAt: new Date().toISOString(),
    },
    changed: true,
    totalAdded,
    totalRemoved,
    summaryParts,
    blockedColors,
  };
}
