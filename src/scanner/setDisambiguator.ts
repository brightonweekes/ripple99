/**
 * Cascading exact-set & printing disambiguator + multi-frame temporal consensus engine.
 *
 * Once Artwork Embedding + Title OCR narrow ~100,000 paper printings down to a single
 * card + art treatment (~1 to ~50 printings), this module applies 4 ordered discriminators:
 *   1. Unique Printing fast-path (when only 1 paper printing shares that card + art)
 *   2. Modern M15+ Collector-Line OCR (constrained strictly to the card's valid set/collector #)
 *   3. Pre-2014 / Fallback Expansion Set Symbol Shape Match (constrained to candidate sets)
 *   4. Classic Border Color + Copyright Year + "The List" Planeswalker Corner Stamp
 */

import type {
  CardFinish,
  ScannedPrintingCandidate,
  ScannedPrintingResult,
  ScanMatchMethod,
} from '../types/scanner.js';
import {
  CARD_TEXT_ROIS,
  extractCardRoiCrop,
  matchCollectorLineToCandidates,
  matchTitleAgainstOracles,
  parseCollectorLineTokens,
  type TitleMatchCandidate,
} from './ocrPostProcess.js';
import {
  cosineSimilarityFloatVsInt8,
  decodeBorderColor,
  decodeFrameEra,
  decodeTreatmentLabels,
  ORACLE_FLAG,
  priceCentsToUsd,
  PRINTING_FLAG,
  readUuidBytes,
  type BorderColorName,
  type ScannerArtVectorsIndex,
  type ScannerPrintingsIndex,
  type ScannerSetSymbolsIndex,
} from './scannerBinaryCodec.js';
import {
  findBestArtworkForOracle,
  type ArtworkSearchHit,
  type ArtworkSearchResult,
  type ScannerLookupTables,
} from './vectorSearch.js';
import { computeSetSymbolDescriptor, type RgbaImageData } from './visualDescriptor.js';

export interface BorderClassification {
  border: BorderColorName;
  confidence: number;
  meanLuminance: number;
  luminanceStd: number;
}

export interface FrameRecognitionSignals {
  artworkSearch: ArtworkSearchResult;
  warpedCard: RgbaImageData;
  normalizedCard: RgbaImageData;
  /** Optional unit-normalized vision query vector for sub-ms OCR-guided Oracle artwork rescue. */
  queryVector?: Float32Array;
  /** Optional artwork index paired with `queryVector` for OCR-guided rescue. */
  artVectorsIndex?: ScannerArtVectorsIndex;
  /** Optional OCR text read from the top title bar. */
  titleOcrText?: string | null;
  /** Optional CTC recognition confidence `[0, 1]` for `titleOcrText`. */
  titleOcrConfidence?: number;
  /** Optional OCR text read from the bottom-left collector line(s). */
  collectorOcrText?: string | null;
  /** Optional CTC recognition confidence `[0, 1]` for `collectorOcrText`. */
  collectorOcrConfidence?: number;
  /** Optional OCR text read from the bottom-center copyright line. */
  copyrightOcrText?: string | null;
  /** Optional lowercase set code when user enabled Set Lock (e.g. `'cmm'`, `'fdn'`). */
  lockedSetCode?: string | null;
}

export interface SingleFrameResolution {
  primary: ScannedPrintingCandidate;
  alternatives: ScannedPrintingCandidate[];
  cardArtConfidence: number;
  exactPrintingConfidence: number;
  printingMargin: number;
  /** Cosine margin between #1 and #2 artwork vector hits (used by adaptive fast-lock). */
  artMargin?: number;
}

/**
 * Classifies the outer 3.5% border of a rectified card as `'black'`, `'white'`,
 * `'silver'`, or `'borderless'` using perimeter luminance mean and variance.
 */
export function classifyCardBorder(warpedCard: RgbaImageData): BorderClassification {
  const { width, height, data } = warpedCard;
  const marginX = Math.max(2, Math.floor(width * 0.032));
  const marginY = Math.max(2, Math.floor(height * 0.025));

  let sum = 0;
  let sumSq = 0;
  let satSum = 0;
  let count = 0;

  for (let y = 0; y < height; y++) {
    const inTopOrBot = y < marginY || y >= height - marginY;
    for (let x = 0; x < width; x++) {
      if (!inTopOrBot && x >= marginX && x < width - marginX) continue;
      // Skip extreme rounded corners (outer 8%) where table background leaks in
      const inCornerX = x < width * 0.08 || x > width * 0.92;
      const inCornerY = y < height * 0.08 || y > height * 0.92;
      if (inCornerX && inCornerY) continue;

      const i = (y * width + x) * 4;
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;

      sum += lum;
      sumSq += lum * lum;
      satSum += maxC - minC;
      count++;
    }
  }

  if (count === 0) {
    return { border: 'black', confidence: 0, meanLuminance: 0, luminanceStd: 0 };
  }

  const mean = sum / count;
  const std = Math.sqrt(Math.max(0, sumSq / count - mean * mean));
  const meanSat = satSum / count;

  // High variance or high chromatic saturation along the outer perimeter indicates borderless art
  if (std > 36 || meanSat > 32) {
    return {
      border: 'borderless',
      confidence: Math.min(0.95, (std / 55 + meanSat / 50) * 0.5),
      meanLuminance: mean,
      luminanceStd: std,
    };
  }
  if (mean < 68) {
    return {
      border: 'black',
      confidence: Math.min(0.95, (68 - mean) / 50 + 0.5),
      meanLuminance: mean,
      luminanceStd: std,
    };
  }
  if (mean > 195) {
    return {
      border: 'white',
      confidence: Math.min(0.95, (mean - 195) / 45 + 0.5),
      meanLuminance: mean,
      luminanceStd: std,
    };
  }
  return {
    border: 'silver',
    confidence: 0.65,
    meanLuminance: mean,
    luminanceStd: std,
  };
}

/**
 * Detects the distinctive small white Planeswalker micro-stamp in the bottom-left
 * black border of "The List" (`PLST`) and Mystery Booster (`MB1`/`MB2`) reprints.
 */
export function detectTheListStamp(warpedCard: RgbaImageData): {
  detected: boolean;
  score: number;
} {
  const crop = extractCardRoiCrop(warpedCard, CARD_TEXT_ROIS.theListCorner, { scale: 1 });
  const n = crop.width * crop.height;
  if (n < 16) return { detected: false, score: 0 };

  let darkCount = 0;
  let brightCount = 0;
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    const lum =
      0.299 * crop.data[off]! + 0.587 * crop.data[off + 1]! + 0.114 * crop.data[off + 2]!;
    if (lum < 70) darkCount++;
    else if (lum > 185) brightCount++;
  }

  const darkFrac = darkCount / n;
  const brightFrac = brightCount / n;

  // The List Planeswalker icon is a crisp small bright glyph (7%-30% area) surrounded by dark border (>= 55%)
  const detected = darkFrac >= 0.55 && brightFrac >= 0.07 && brightFrac <= 0.34;
  const score = detected ? Math.min(0.95, 0.65 + (darkFrac - 0.55) * 0.7) : 0;
  return { detected, score };
}

function buildPrintingCandidate(
  printingsIndex: ScannerPrintingsIndex,
  printingIdx: number,
  params: {
    artScore: number;
    setScore: number;
    combinedScore: number;
    matchMethod: ScanMatchMethod;
    foilHint?: 'foil' | 'nonfoil' | null;
  },
): ScannedPrintingCandidate {
  const oracleIdx = printingsIndex.oracleIdx[printingIdx]!;
  const oracle = printingsIndex.oracles[oracleIdx]!;
  const set = printingsIndex.sets[printingsIndex.setIdx[printingIdx]!]!;
  const flags = printingsIndex.treatmentFlags[printingIdx]!;

  const finishes: CardFinish[] = [];
  if (flags & PRINTING_FLAG.HAS_NONFOIL) finishes.push('nonfoil');
  if (flags & PRINTING_FLAG.HAS_FOIL) finishes.push('foil');
  if (flags & PRINTING_FLAG.HAS_ETCHED) finishes.push('etched');
  if (finishes.length === 0) finishes.push('nonfoil');

  let suggestedFinish: CardFinish = finishes[0]!;
  if (params.foilHint === 'foil' && finishes.includes('foil')) {
    suggestedFinish = 'foil';
  } else if (params.foilHint === 'nonfoil' && finishes.includes('nonfoil')) {
    suggestedFinish = 'nonfoil';
  }

  return {
    printingIdx,
    scryfallId: readUuidBytes(printingsIndex.scryfallIdBytes, printingIdx * 16),
    oracleId: oracle.oracleId,
    name: oracle.name,
    setCode: set.setCode,
    setName: set.setName,
    collectorNumber: printingsIndex.collectorNumbers[printingIdx]!,
    releaseYear: printingsIndex.releaseYear[printingIdx]!,
    borderColor: decodeBorderColor(printingsIndex.borderCode[printingIdx]!),
    frameEra: decodeFrameEra(printingsIndex.frameEra[printingIdx]!),
    treatmentLabels: decodeTreatmentLabels(flags),
    finishes,
    suggestedFinish,
    commanderLegal: Boolean(oracle.flags & ORACLE_FLAG.COMMANDER_LEGAL),
    cachedPriceUsd: priceCentsToUsd(printingsIndex.priceUsdCents[printingIdx]!),
    cachedPriceFoil: priceCentsToUsd(printingsIndex.priceFoilCents[printingIdx]!),
    cachedPriceEtched: priceCentsToUsd(printingsIndex.priceEtchedCents[printingIdx]!),
    score: Math.max(0, Math.min(1, params.combinedScore)),
    artScore: Math.max(0, Math.min(1, params.artScore)),
    setScore: Math.max(0, Math.min(1, params.setScore)),
    matchMethod: params.matchMethod,
  };
}

/**
 * Resolves a single preprocessed card frame into a ranked primary printing + alternatives
 * using Artwork Vectors + Title OCR fusion followed by the 4-layer Set Disambiguation Cascade.
 */
export function resolveCardAndPrinting(
  signals: FrameRecognitionSignals,
  printingsIndex: ScannerPrintingsIndex,
  setSymbolsIndex: ScannerSetSymbolsIndex,
  tables: ScannerLookupTables,
): SingleFrameResolution | null {
  const artHits = signals.artworkSearch.hits;
  if (artHits.length === 0) return null;

  // 1. Optional Title OCR cross-verification against all ~34k MTG Oracle names
  const titleMatches: TitleMatchCandidate[] = signals.titleOcrText
    ? matchTitleAgainstOracles(signals.titleOcrText, printingsIndex, tables, 5)
    : [];
  const rawTitleConf = signals.titleOcrConfidence ?? 1;
  const titleTrust = Math.max(0.45, Math.min(1, 0.45 + 0.55 * rawTitleConf));
  const titleScoreByOracle = new Map<number, number>();
  for (const m of titleMatches) {
    titleScoreByOracle.set(m.oracleIdx, m.score * titleTrust);
  }

  // OCR-Guided Oracle Artwork Rescue:
  // If Title OCR is confident on an Oracle card that harsh sleeve glare / foil sheen pushed
  // outside the global top-K artwork hits, score `queryVector` directly against THAT card's
  // 1–10 artworks (< 0.05 ms) and inject its best-matching artwork into the candidate pool!
  const candidateHits: ArtworkSearchHit[] = [...artHits];
  const seenArtIndices = new Set<number>(artHits.map((h) => h.artIdx));
  if (signals.queryVector && signals.artVectorsIndex && titleMatches.length > 0) {
    for (const tm of titleMatches.slice(0, 2)) {
      if (tm.score * titleTrust < 0.78) continue;
      const rescued = findBestArtworkForOracle(
        signals.queryVector,
        tm.oracleIdx,
        signals.artVectorsIndex,
        tables,
      );
      if (rescued && !seenArtIndices.has(rescued.artIdx)) {
        seenArtIndices.add(rescued.artIdx);
        candidateHits.push(rescued);
      }
    }
  }

  // Fuse Artwork Vector score with Title OCR verification
  let bestArtHit = candidateHits[0]!;
  let bestFusedArtScore = -Infinity;

  for (const hit of candidateHits) {
    const titleScore = titleScoreByOracle.get(hit.oracleIdx) ?? 0;
    const fused =
      titleMatches.length > 0
        ? hit.score * 0.68 +
          titleScore * 0.32 +
          (titleScore >= 0.84 && hit.score >= 0.6 ? 0.08 : 0) +
          (titleScore >= 0.9 && hit.score >= 0.45 ? 0.06 : 0)
        : hit.score;
    if (fused > bestFusedArtScore) {
      bestFusedArtScore = fused;
      bestArtHit = hit;
    }
  }

  // If Title OCR is super confident (>= 0.90 effective) on an oracle whose artwork still
  // had low visual score (e.g. brutal art-box glare), fall back cleanly to that oracle
  const topTitle = titleMatches[0];
  const topTitleEffective = topTitle ? topTitle.score * titleTrust : 0;
  let matchedOracleIdx = bestArtHit.oracleIdx;
  let candidatePrintings = tables.printingsByArt.get(bestArtHit.artIdx) ?? [];
  let cardArtConfidence = Math.min(0.995, Math.max(0, bestFusedArtScore));

  if (
    topTitle &&
    topTitleEffective >= 0.9 &&
    bestArtHit.oracleIdx !== topTitle.oracleIdx &&
    bestArtHit.score < 0.82
  ) {
    matchedOracleIdx = topTitle.oracleIdx;
    const rescuedArt =
      signals.queryVector && signals.artVectorsIndex
        ? findBestArtworkForOracle(
            signals.queryVector,
            matchedOracleIdx,
            signals.artVectorsIndex,
            tables,
          )
        : null;
    if (rescuedArt) {
      bestArtHit = rescuedArt;
      candidatePrintings = tables.printingsByArt.get(rescuedArt.artIdx) ?? [];
    } else {
      candidatePrintings = tables.printingsByOracle.get(matchedOracleIdx) ?? [];
    }
    cardArtConfidence = Math.min(0.96, topTitleEffective * 0.95);
  }

  if (candidatePrintings.length === 0) {
    candidatePrintings = tables.printingsByOracle.get(matchedOracleIdx) ?? [
      bestArtHit.representativePrintingIdx,
    ];
  }

  // Optional Set Lock filter: constrain candidate printings strictly to the locked set when present
  const lockedSetLower = signals.lockedSetCode?.trim().toLowerCase() || null;
  if (lockedSetLower) {
    const inLockedSet = candidatePrintings.filter(
      (pIdx) => printingsIndex.sets[printingsIndex.setIdx[pIdx]!]?.setCode.toLowerCase() === lockedSetLower,
    );
    if (inLockedSet.length > 0) {
      candidatePrintings = inLockedSet;
    }
  }

  // Parse bottom collector/copyright OCR cues once
  const combinedBottomText = [signals.collectorOcrText ?? '', signals.copyrightOcrText ?? '']
    .join(' ')
    .trim();
  const parsedCollector = combinedBottomText
    ? parseCollectorLineTokens(combinedBottomText)
    : null;

  // Fast-path Layer 1: Only 1 paper printing exists for this card + art style (or within locked set)!
  if (candidatePrintings.length === 1) {
    const onlyIdx = candidatePrintings[0]!;
    const primary = buildPrintingCandidate(printingsIndex, onlyIdx, {
      artScore: bestArtHit.score,
      setScore: 1,
      combinedScore: Math.min(0.995, cardArtConfidence + 0.03),
      matchMethod: 'unique-printing',
      foilHint: parsedCollector?.foilHint ?? null,
    });
    return {
      primary,
      alternatives: [],
      cardArtConfidence,
      exactPrintingConfidence: primary.score,
      printingMargin: 1,
      artMargin: signals.artworkSearch.margin,
    };
  }

  // Layer 2: Constrained Bottom-Left Collector-Code OCR (modern M15+ cards)
  const collectorMatches = parsedCollector
    ? matchCollectorLineToCandidates(parsedCollector, candidatePrintings, printingsIndex)
    : [];
  const collectorScoreByPrinting = new Map<number, number>();
  for (const cm of collectorMatches) {
    collectorScoreByPrinting.set(cm.printingIdx, cm.score);
  }

  // Layer 3: Constrained Expansion Set Symbol Shape Match (only across candidate sets!)
  const setSymbolScoreByPrinting = new Map<number, number>();
  if (setSymbolsIndex.setCodes.length > 0 && setSymbolsIndex.descriptorDim > 0) {
    const symbolCrop = extractCardRoiCrop(signals.normalizedCard, CARD_TEXT_ROIS.setSymbol);
    const symbolQuery = computeSetSymbolDescriptor(symbolCrop);
    const dim = setSymbolsIndex.descriptorDim;
    const scoreBySetCode = new Map<string, number>();

    for (const pIdx of candidatePrintings) {
      const code = printingsIndex.sets[printingsIndex.setIdx[pIdx]!]!.setCode.toLowerCase();
      let symScore = scoreBySetCode.get(code);
      if (symScore === undefined) {
        const symRow = tables.setSymbolIdxByCode.get(code);
        symScore =
          symRow !== undefined
            ? Math.max(
                0,
                cosineSimilarityFloatVsInt8(
                  symbolQuery,
                  setSymbolsIndex.descriptors,
                  symRow * dim,
                  dim,
                ),
              )
            : 0;
        scoreBySetCode.set(code, symScore);
      }
      setSymbolScoreByPrinting.set(pIdx, symScore);
    }
  }

  // Layer 4: Classic Border Color + "The List" Stamp + Copyright Year tie-breakers
  const borderObs = classifyCardBorder(signals.warpedCard);
  const theListObs = detectTheListStamp(signals.warpedCard);
  const observedYear = parsedCollector?.copyrightYear ?? null;

  const scoredCandidates: ScannedPrintingCandidate[] = [];

  for (const pIdx of candidatePrintings) {
    const collectorScore = collectorScoreByPrinting.get(pIdx) ?? 0;
    const symbolScore = setSymbolScoreByPrinting.get(pIdx) ?? 0;
    const printingBorder = decodeBorderColor(printingsIndex.borderCode[pIdx]!);
    const printingFlags = printingsIndex.treatmentFlags[pIdx]!;
    const isTheListPrinting = Boolean(printingFlags & PRINTING_FLAG.THE_LIST);
    const printingYear = printingsIndex.releaseYear[pIdx]!;

    // Compute tie-breaker bonus/penalty from physical border, The List stamp, and copyright year
    let tieScore = 0.5;
    if (borderObs.confidence >= 0.65) {
      tieScore += printingBorder === borderObs.border ? 0.2 : -0.25;
    }
    if (theListObs.detected) {
      tieScore += isTheListPrinting ? 0.3 : -0.15;
    } else if (isTheListPrinting) {
      tieScore -= 0.08;
    }
    if (observedYear !== null && printingYear > 0) {
      const yearDiff = Math.abs(observedYear - printingYear);
      if (yearDiff === 0) tieScore += 0.28;
      else if (yearDiff === 1) tieScore += 0.1;
      else if (yearDiff >= 3) tieScore -= 0.2;
    }
    tieScore = Math.max(0, Math.min(1, tieScore));

    // Determine dominant disambiguation method and combined set score
    let setScore: number;
    let matchMethod: ScanMatchMethod;

    if (collectorScore >= 0.72) {
      // When ONNX OCR matches BOTH set code & collector number cleanly (`collectorScore >= 0.88`),
      // do not penalize a missing/glared expansion set symbol (e.g. borderless/promo/foil symbols).
      const blended = collectorScore * 0.78 + symbolScore * 0.12 + tieScore * 0.1;
      const strongCollector = collectorScore >= 0.88 ? Math.min(0.99, collectorScore * 0.94 + tieScore * 0.06) : blended;
      setScore = Math.min(1, Math.max(blended, strongCollector));
      matchMethod = 'collector-code-ocr';
    } else if (symbolScore >= 0.65) {
      setScore = Math.min(1, symbolScore * 0.65 + collectorScore * 0.15 + tieScore * 0.2);
      matchMethod = 'set-symbol-match';
    } else if (observedYear !== null || theListObs.detected || borderObs.confidence >= 0.7) {
      setScore = Math.min(0.88, tieScore * 0.6 + symbolScore * 0.25 + collectorScore * 0.15);
      matchMethod = 'frame-border-tiebreak';
    } else {
      setScore = Math.min(0.6, symbolScore * 0.5 + tieScore * 0.5);
      matchMethod = 'artwork-only-ambiguous';
    }

    const combinedScore = Math.min(0.995, cardArtConfidence * 0.52 + setScore * 0.48);

    scoredCandidates.push(
      buildPrintingCandidate(printingsIndex, pIdx, {
        artScore: bestArtHit.score,
        setScore,
        combinedScore,
        matchMethod,
        foilHint: parsedCollector?.foilHint ?? null,
      }),
    );
  }

  scoredCandidates.sort((a, b) => b.score - a.score);
  const primary = scoredCandidates[0]!;
  const runnerUp = scoredCandidates[1];
  const printingMargin = runnerUp ? Math.max(0, primary.score - runnerUp.score) : 1;

  return {
    primary,
    alternatives: scoredCandidates.slice(1, 5),
    cardArtConfidence,
    exactPrintingConfidence: primary.score,
    printingMargin,
    artMargin: signals.artworkSearch.margin,
  };
}

export interface ConsensusConfig {
  windowSize: number;
  requiredFrames: number;
  autoLockThreshold: number;
  autoLockMinMargin: number;
  cardDisambiguateThreshold: number;
  staleWindowMs: number;
  /** Opt-in 1-frame instant lock for settled high-confidence neural Vision frames. */
  enableInstantLock?: boolean;
  /** Minimum artwork cosine similarity for 1-frame instant lock (default `0.92`). */
  instantLockArtScore?: number;
  /** Minimum #1 vs #2 artwork margin for 1-frame instant lock (default `0.14`). */
  instantLockArtMargin?: number;
}

export const DEFAULT_CONSENSUS_CONFIG: ConsensusConfig = {
  windowSize: 5,
  requiredFrames: 3,
  autoLockThreshold: 0.92,
  autoLockMinMargin: 0.08,
  cardDisambiguateThreshold: 0.74,
  staleWindowMs: 2500,
  enableInstantLock: false,
  instantLockArtScore: 0.92,
  instantLockArtMargin: 0.14,
};

interface ConsensusFrameRecord {
  timestampMs: number;
  resolution: SingleFrameResolution;
}

/**
 * Sliding-window multi-frame temporal consensus tracker.
 *
 * Defaults to `requiredFrames = 3` (immune to single-frame glare outliers), with optional
 * 1-frame instant lock & 2-frame fast consensus for settled ONNX neural Vision sessions.
 */
export class TemporalConsensusTracker {
  private readonly frames: ConsensusFrameRecord[] = [];
  private cfg: ConsensusConfig;

  constructor(config: Partial<ConsensusConfig> = {}) {
    this.cfg = { ...DEFAULT_CONSENSUS_CONFIG, ...config };
  }

  updateConfig(config: Partial<ConsensusConfig>): void {
    this.cfg = { ...this.cfg, ...config };
  }

  reset(): void {
    this.frames.length = 0;
  }

  getWindowLength(): number {
    return this.frames.length;
  }

  /**
   * Pushes a new single-frame resolution and returns a locked `ScannedPrintingResult`
   * (either `autoLocked: true` or `needsSetDisambiguation: true`) once consensus is reached,
   * or `null` while still accumulating frames.
   */
  push(
    resolution: SingleFrameResolution,
    latencyMs: number,
    nowMs = Date.now(),
    isStaticSingleImage = false,
    options?: { hasStrongQuad?: boolean },
  ): ScannedPrintingResult | null {
    if (isStaticSingleImage) {
      const autoLocked =
        resolution.exactPrintingConfidence >= this.cfg.autoLockThreshold &&
        resolution.printingMargin >= this.cfg.autoLockMinMargin;
      return {
        primary: resolution.primary,
        alternatives: resolution.alternatives,
        confidence: resolution.exactPrintingConfidence,
        autoLocked,
        needsSetDisambiguation: !autoLocked && resolution.alternatives.length > 0,
        framesAgreed: 1,
        latencyMs,
      };
    }

    // Optional 1-frame instant lock for overwhelming settled neural Vision matches
    if (this.cfg.enableInstantLock && options?.hasStrongQuad !== false) {
      const minArtScore = this.cfg.instantLockArtScore ?? 0.92;
      const minArtMargin = this.cfg.instantLockArtMargin ?? 0.14;
      const isUnique =
        resolution.primary.matchMethod === 'unique-printing' &&
        resolution.alternatives.length === 0;
      const isStrongCollector =
        resolution.primary.matchMethod === 'collector-code-ocr' &&
        resolution.exactPrintingConfidence >= this.cfg.autoLockThreshold &&
        resolution.printingMargin >= Math.max(this.cfg.autoLockMinMargin, 0.1);

      if (
        resolution.primary.artScore >= minArtScore &&
        (resolution.artMargin ?? 0) >= minArtMargin &&
        (isUnique || isStrongCollector)
      ) {
        return {
          primary: resolution.primary,
          alternatives: resolution.alternatives,
          confidence: resolution.exactPrintingConfidence,
          autoLocked: true,
          needsSetDisambiguation: false,
          framesAgreed: 1,
          latencyMs,
        };
      }
    }

    // Prune stale frames if the user put the card down and picked up another
    const cutoff = nowMs - this.cfg.staleWindowMs;
    while (this.frames.length > 0 && this.frames[0]!.timestampMs < cutoff) {
      this.frames.shift();
    }

    this.frames.push({ timestampMs: nowMs, resolution });
    while (this.frames.length > this.cfg.windowSize) {
      this.frames.shift();
    }

    if (this.frames.length < this.cfg.requiredFrames) {
      return null;
    }

    // Vote by Oracle card first (so card identity locks even if exact set alternates between 2 reprints)
    const oracleVotes = new Map<string, ConsensusFrameRecord[]>();
    for (const f of this.frames) {
      const key = f.resolution.primary.oracleId;
      let list = oracleVotes.get(key);
      if (!list) {
        list = [];
        oracleVotes.set(key, list);
      }
      list.push(f);
    }

    let winningOracleFrames: ConsensusFrameRecord[] = [];
    for (const list of oracleVotes.values()) {
      if (list.length > winningOracleFrames.length) {
        winningOracleFrames = list;
      }
    }

    if (winningOracleFrames.length < this.cfg.requiredFrames) {
      return null;
    }

    // Now vote on exact `printingIdx` among the agreeing frames
    const printingStats = new Map<
      number,
      { count: number; scoreSum: number; bestFrame: SingleFrameResolution }
    >();
    let cardArtConfSum = 0;

    for (const f of winningOracleFrames) {
      cardArtConfSum += f.resolution.cardArtConfidence;
      const pIdx = f.resolution.primary.printingIdx;
      const prev = printingStats.get(pIdx);
      if (!prev) {
        printingStats.set(pIdx, {
          count: 1,
          scoreSum: f.resolution.exactPrintingConfidence,
          bestFrame: f.resolution,
        });
      } else {
        prev.count++;
        prev.scoreSum += f.resolution.exactPrintingConfidence;
        if (
          f.resolution.exactPrintingConfidence > prev.bestFrame.exactPrintingConfidence
        ) {
          prev.bestFrame = f.resolution;
        }
      }
    }

    const rankedPrintings = Array.from(printingStats.values()).sort(
      (a, b) => b.count - a.count || b.scoreSum - a.scoreSum,
    );
    const bestPrinting = rankedPrintings[0]!;
    const avgCardArtConf = cardArtConfSum / winningOracleFrames.length;
    const avgPrintingConf = bestPrinting.scoreSum / bestPrinting.count;
    // Temporal consensus bonus when 3+ frames agree unanimously on exact printing
    const consensusBoost = bestPrinting.count >= this.cfg.requiredFrames ? 0.03 : 0;
    const finalConfidence = Math.min(0.995, avgPrintingConf + consensusBoost);

    const exactPrintingAgreed = bestPrinting.count >= this.cfg.requiredFrames;
    const isUniquePrinting =
      bestPrinting.bestFrame.primary.matchMethod === 'unique-printing' &&
      bestPrinting.bestFrame.alternatives.length === 0;
    const effectiveAutoLockThreshold = isUniquePrinting
      ? Math.min(this.cfg.autoLockThreshold, 0.82)
      : this.cfg.autoLockThreshold;

    const autoLocked =
      exactPrintingAgreed &&
      finalConfidence >= effectiveAutoLockThreshold &&
      bestPrinting.bestFrame.printingMargin >= this.cfg.autoLockMinMargin;

    const needsSetDisambiguation =
      !autoLocked &&
      avgCardArtConf >= this.cfg.cardDisambiguateThreshold &&
      (bestPrinting.bestFrame.alternatives.length > 0 || rankedPrintings.length > 1);

    if (!autoLocked && !needsSetDisambiguation) {
      return null;
    }

    // Merge runner-up voted printings into alternatives list (deduplicated)
    const mergedAlts: ScannedPrintingCandidate[] = [];
    const seen = new Set<number>([bestPrinting.bestFrame.primary.printingIdx]);
    for (let i = 1; i < rankedPrintings.length; i++) {
      const cand = rankedPrintings[i]!.bestFrame.primary;
      if (!seen.has(cand.printingIdx)) {
        seen.add(cand.printingIdx);
        mergedAlts.push(cand);
      }
    }
    for (const alt of bestPrinting.bestFrame.alternatives) {
      if (!seen.has(alt.printingIdx) && mergedAlts.length < 4) {
        seen.add(alt.printingIdx);
        mergedAlts.push(alt);
      }
    }

    return {
      primary: {
        ...bestPrinting.bestFrame.primary,
        score: finalConfidence,
      },
      alternatives: mergedAlts.slice(0, 4),
      confidence: finalConfidence,
      autoLocked,
      needsSetDisambiguation,
      framesAgreed: bestPrinting.count,
      latencyMs,
    };
  }
}
