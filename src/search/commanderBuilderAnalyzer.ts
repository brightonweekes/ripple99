import { FUNCTIONAL_ROLES, type CompactCard } from '../types/card.js';
import type {
  AnalyzeBuildCommandersRequest,
  CommanderBuildCandidate,
} from '../types/search.js';
import type { RippleIndex } from './rippleEngine.js';

const ROLE_RAMP = 1 << FUNCTIONAL_ROLES.indexOf('ramp');
const ROLE_DRAW = 1 << FUNCTIONAL_ROLES.indexOf('draw');
const ROLE_REMOVAL = 1 << FUNCTIONAL_ROLES.indexOf('removal');
const ROLE_WIPE = 1 << FUNCTIONAL_ROLES.indexOf('wipe');
const ROLE_PROTECTION = 1 << FUNCTIONAL_ROLES.indexOf('protection');

function popcount32(x: number): number {
  let v = x | 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export interface CommanderAnalyzerEngineData {
  cards: readonly CompactCard[];
  ciMasks: Uint8Array;
  roleMasks: Uint32Array;
  themeMaskLos: Int32Array;
  themeMaskHis: Int32Array;
  typeLineLowers: readonly string[];
  subtypesLowers: readonly string[];
  rippleIndex: RippleIndex;
}

/**
 * Evaluates Commander-eligible cards against a player's owned card bitmask using
 * Method A role/theme bitmasks and directional Ripple Chain hooks inside the Search Web Worker.
 */
export function analyzeBuildableCommanders(
  data: CommanderAnalyzerEngineData,
  ownedMask: Uint8Array,
  request: AnalyzeBuildCommandersRequest,
  allowedColorMask: number | null,
): { candidates: CommanderBuildCandidate[]; ownedPoolSize: number } {
  const { cards, ciMasks, roleMasks, themeMaskLos, themeMaskHis, typeLineLowers, rippleIndex } =
    data;
  const totalCards = cards.length;
  const limit = Math.max(1, Math.min(80, Math.floor(request.limit ?? 36)));
  const maxCmdPrice = request.maxCommanderPriceUsd ?? null;

  // Compact list of owned catalog card indices (usually 50..3000 cards)
  const ownedIndices: number[] = [];
  const isOwnedLand: Uint8Array = new Uint8Array(totalCards);
  for (let i = 0; i < totalCards; i++) {
    if (ownedMask[i] === 1) {
      ownedIndices.push(i);
      if (typeLineLowers[i]!.includes('land')) {
        isOwnedLand[i] = 1;
      }
    }
  }

  const ownedPoolSize = ownedIndices.length;
  if (ownedPoolSize === 0) {
    return { candidates: [], ownedPoolSize: 0 };
  }

  // Pre-cache owned card hot attributes in flat arrays for ultra-fast inner loop
  const ownedCount = ownedIndices.length;
  const oCi = new Uint8Array(ownedCount);
  const oRole = new Uint8Array(ownedCount);
  const oThemeLo = new Int32Array(ownedCount);
  const oThemeHi = new Int32Array(ownedCount);
  const oEn = new Uint32Array(ownedCount);
  const oPay = new Uint32Array(ownedCount);
  const oLand = new Uint8Array(ownedCount);

  for (let k = 0; k < ownedCount; k++) {
    const idx = ownedIndices[k]!;
    oCi[k] = ciMasks[idx]!;
    oRole[k] = roleMasks[idx]!;
    oThemeLo[k] = themeMaskLos[idx]!;
    oThemeHi[k] = themeMaskHis[idx]!;
    oEn[k] = rippleIndex.enablerMasks[idx]!;
    oPay[k] = rippleIndex.payoffMasks[idx]!;
    oLand[k] = isOwnedLand[idx]!;
  }

  const candidates: CommanderBuildCandidate[] = [];

  for (let cmdIdx = 0; cmdIdx < totalCards; cmdIdx++) {
    const cmd = cards[cmdIdx]!;
    if (!cmd.isCommanderEligible) continue;

    const isOwnedCommander = ownedMask[cmdIdx] === 1;
    if (request.mode === 'owned-commanders' && !isOwnedCommander) continue;
    if (request.mode === 'discover-unowned' && isOwnedCommander) continue;

    const cmdCi = ciMasks[cmdIdx]!;
    if (allowedColorMask !== null && (cmdCi & ~allowedColorMask) !== 0) continue;

    if (maxCmdPrice !== null && (cmd.priceUsd === null || cmd.priceUsd > maxCmdPrice)) {
      continue;
    }

    const cmdThemeLo = themeMaskLos[cmdIdx]!;
    const cmdThemeHi = themeMaskHis[cmdIdx]!;
    const cmdEn = rippleIndex.enablerMasks[cmdIdx]!;
    const cmdPay = rippleIndex.payoffMasks[cmdIdx]!;
    const cmdHasDirectional = (cmdEn | cmdPay) !== 0;
    const cmdHasThemes = (cmdThemeLo | cmdThemeHi) !== 0;

    let ownedLegalPoolCount = 0;
    let ownedSynergyCount = 0;
    let totalSynergyWeight = 0;
    let ramp = 0;
    let draw = 0;
    let removal = 0;
    let wipe = 0;
    let protection = 0;
    let lands = 0;

    // Track top 6 owned synergy card indices & scores without allocating per card
    const topIdx = [-1, -1, -1, -1, -1, -1];
    const topScore = [0, 0, 0, 0, 0, 0];

    for (let k = 0; k < ownedCount; k++) {
      const cardIdx = ownedIndices[k]!;
      if (cardIdx === cmdIdx) continue;

      if ((oCi[k]! & ~cmdCi) !== 0) continue;
      ownedLegalPoolCount += 1;

      if (oLand[k] === 1) {
        lands += 1;
      }

      const rMask = oRole[k]!;
      if (rMask !== 0) {
        if (rMask & ROLE_RAMP) ramp += 1;
        if (rMask & ROLE_DRAW) draw += 1;
        if (rMask & ROLE_REMOVAL) removal += 1;
        if (rMask & ROLE_WIPE) wipe += 1;
        if (rMask & ROLE_PROTECTION) protection += 1;
      }

      // Compute synergy score between Commander and this owned card
      let cardSyn = 0;
      if (cmdHasDirectional) {
        const payHit = cmdEn & oPay[k]!;
        const enHit = cmdPay & oEn[k]!;
        if (payHit !== 0) cardSyn += popcount32(payHit) * 24;
        if (enHit !== 0) cardSyn += popcount32(enHit) * 20;
      }
      if (cmdHasThemes) {
        const loHit = cmdThemeLo & oThemeLo[k]!;
        const hiHit = cmdThemeHi & oThemeHi[k]!;
        if (loHit !== 0 || hiHit !== 0) {
          cardSyn += (popcount32(loHit) + popcount32(hiHit)) * 18;
        }
      }

      if (cardSyn > 0) {
        ownedSynergyCount += 1;
        totalSynergyWeight += Math.min(60, cardSyn);

        // Insert into fixed top-6 list
        if (cardSyn > topScore[5]!) {
          let pos = 5;
          while (pos > 0 && cardSyn > topScore[pos - 1]!) {
            topScore[pos] = topScore[pos - 1]!;
            topIdx[pos] = topIdx[pos - 1]!;
            pos -= 1;
          }
          topScore[pos] = cardSyn;
          topIdx[pos] = cardIdx;
        }
      }
    }

    if (ownedLegalPoolCount === 0) continue;
    // For discover-unowned, require at least some synergy overlap so we surface meaningful matches
    if (request.mode === 'discover-unowned' && ownedSynergyCount < 3) continue;

    // Build Readiness Score (0..100):
    // - 52% synergy depth (saturates around 28 owned synergy cards or strong directional weight)
    // - 26% owned legal pool (saturates around 65 legal cards)
    // - 22% core role coverage (ramp/draw/removal/wipe/protection/lands)
    const synergyRatio = Math.min(
      1,
      0.65 * Math.min(1, ownedSynergyCount / 26) + 0.35 * Math.min(1, totalSynergyWeight / 750),
    );
    const poolRatio = Math.min(1, ownedLegalPoolCount / 65);
    const roleCoverage =
      (Math.min(1, ramp / 8) +
        Math.min(1, draw / 8) +
        Math.min(1, removal / 6) +
        Math.min(1, wipe / 2) +
        Math.min(1, protection / 2) +
        Math.min(1, lands / 20)) /
      6;

    const readinessScore = Math.max(
      1,
      Math.min(100, Math.round((synergyRatio * 0.52 + poolRatio * 0.26 + roleCoverage * 0.22) * 100)),
    );

    const topOwnedSynergyCards: CompactCard[] = [];
    for (let t = 0; t < 6; t++) {
      if (topIdx[t]! >= 0) {
        topOwnedSynergyCards.push(cards[topIdx[t]!]!);
      }
    }

    candidates.push({
      commander: cmd,
      isOwnedCommander,
      readinessScore,
      ownedLegalPoolCount,
      ownedSynergyCount,
      ownedRoleCounts: {
        ramp,
        draw,
        removal,
        wipe,
        protection,
        lands,
      },
      topOwnedSynergyCards,
      matchedThemes: cmd.themes.slice(0, 4),
    });
  }

  candidates.sort((a, b) => {
    if (b.readinessScore !== a.readinessScore) return b.readinessScore - a.readinessScore;
    if (b.ownedSynergyCount !== a.ownedSynergyCount) return b.ownedSynergyCount - a.ownedSynergyCount;
    if (b.ownedLegalPoolCount !== a.ownedLegalPoolCount) {
      return b.ownedLegalPoolCount - a.ownedLegalPoolCount;
    }
    const rankA = a.commander.edhrecRank ?? 999999;
    const rankB = b.commander.edhrecRank ?? 999999;
    return rankA - rankB;
  });

  return {
    candidates: candidates.slice(0, limit),
    ownedPoolSize,
  };
}
