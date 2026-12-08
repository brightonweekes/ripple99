/**
 * Targeted region crops, CTC decoding, and OCR-aware constrained fuzzy matching for:
 *   1. Card Title Bar (verifies card name against all ~35k MTG Oracle names)
 *   2. Bottom-Left Collector Info Line (resolves exact modern M15+ set code + collector #
 *      + foil star cue strictly against the identified card's valid printings)
 *   3. Expansion Set Symbol ROI (for pre-2014 / unreadable-bottom-line disambiguation)
 */

import { alignOcrAlphabetToVocab } from './onnxModels.js';
import type { ScannerPrintingsIndex } from './scannerBinaryCodec.js';
import {
  extractTrigrams,
  normalizeCardNameForMatch,
  type ScannerLookupTables,
} from './vectorSearch.js';
import type { RgbaImageData } from './visualDescriptor.js';

export interface TitleMatchCandidate {
  oracleIdx: number;
  name: string;
  score: number;
}

export interface ParsedCollectorInfo {
  rawText: string;
  setCodeCandidates: string[];
  collectorNumberCandidates: string[];
  copyrightYear: number | null;
  foilHint: 'foil' | 'nonfoil' | null;
}

export interface CollectorMatchCandidate {
  printingIdx: number;
  setCode: string;
  collectorNumber: string;
  score: number;
  setScore: number;
  numberScore: number;
}

/** Canonical ROIs on a rectified upright `360 x 504` MTG card. */
export const CARD_TEXT_ROIS = {
  titleBar: { x0: 0.06, y0: 0.044, x1: 0.79, y1: 0.122 },
  setSymbol: { x0: 0.825, y0: 0.555, x1: 0.935, y1: 0.635 },
  /** Full M15+ bottom-left collector block (used for debug preview crops). */
  collectorLine: { x0: 0.03, y0: 0.915, x1: 0.46, y1: 0.99 },
  /** Single-line upper M15+ collector strip (`0328 U` / `249/274 R`) for 1-line PP-OCR models. */
  collectorTopLine: { x0: 0.03, y0: 0.913, x1: 0.41, y1: 0.957 },
  /** Single-line lower M15+ collector strip (`CMM • EN` / `CMM ★ EN`) for 1-line PP-OCR models. */
  collectorBottomLine: { x0: 0.03, y0: 0.948, x1: 0.44, y1: 0.992 },
  copyrightLine: { x0: 0.14, y0: 0.915, x1: 0.86, y1: 0.985 },
  theListCorner: { x0: 0.032, y0: 0.922, x1: 0.105, y1: 0.978 },
} as const;

/**
 * Crops a fractional ROI from a rectified card image, optionally upscaling with bilinear
 * interpolation and normalizing contrast (dark text on bright background for OCR).
 */
export function extractCardRoiCrop(
  card: RgbaImageData,
  roi: { x0: number; y0: number; x1: number; y1: number },
  options: { scale?: number; invertIfDarkBackground?: boolean } = {},
): RgbaImageData {
  const scale = Math.max(1, Math.min(4, options.scale ?? 1));
  const sx0 = Math.max(0, Math.floor(roi.x0 * card.width));
  const sy0 = Math.max(0, Math.floor(roi.y0 * card.height));
  const sx1 = Math.min(card.width, Math.ceil(roi.x1 * card.width));
  const sy1 = Math.min(card.height, Math.ceil(roi.y1 * card.height));
  const srcW = Math.max(2, sx1 - sx0);
  const srcH = Math.max(2, sy1 - sy0);

  const outW = Math.max(2, Math.round(srcW * scale));
  const outH = Math.max(2, Math.round(srcH * scale));
  const out = new Uint8Array(outW * outH * 4);

  let lumSum = 0;
  for (let y = 0; y < outH; y++) {
    const sy = sy0 + ((y + 0.5) / outH) * srcH - 0.5;
    const y0 = Math.min(card.height - 1, Math.max(0, Math.floor(sy)));
    const y1 = Math.min(card.height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sy - y0));

    for (let x = 0; x < outW; x++) {
      const sx = sx0 + ((x + 0.5) / outW) * srcW - 0.5;
      const x0 = Math.min(card.width - 1, Math.max(0, Math.floor(sx)));
      const x1 = Math.min(card.width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sx - x0));

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * card.width + x0) * 4;
      const i10 = (y0 * card.width + x1) * 4;
      const i01 = (y1 * card.width + x0) * 4;
      const i11 = (y1 * card.width + x1) * 4;
      const dst = (y * outW + x) * 4;

      const r = Math.round(
        card.data[i00]! * w00 +
          card.data[i10]! * w10 +
          card.data[i01]! * w01 +
          card.data[i11]! * w11,
      );
      const g = Math.round(
        card.data[i00 + 1]! * w00 +
          card.data[i10 + 1]! * w10 +
          card.data[i01 + 1]! * w01 +
          card.data[i11 + 1]! * w11,
      );
      const b = Math.round(
        card.data[i00 + 2]! * w00 +
          card.data[i10 + 2]! * w10 +
          card.data[i01 + 2]! * w01 +
          card.data[i11 + 2]! * w11,
      );

      out[dst] = r;
      out[dst + 1] = g;
      out[dst + 2] = b;
      out[dst + 3] = 255;
      lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }

  // Invert white-on-black text (e.g. M15+ bottom collector line or dark showcase titles)
  if (options.invertIfDarkBackground && lumSum / (outW * outH) < 110) {
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 255 - out[i]!;
      out[i + 1] = 255 - out[i + 1]!;
      out[i + 2] = 255 - out[i + 2]!;
    }
  }

  return { data: out, width: outW, height: outH };
}

/**
 * Pairwise visual OCR confusion matrix: substitutions between visually similar glyphs
 * (e.g. `0/O/D`, `1/I/L`, `5/S`, `8/B`, `M/N`) incur a reduced penalty (`0.35`) compared
 * to unrelated character mismatches (`1.0`).
 */
const CONFUSABLE_GROUPS: readonly string[] = [
  '0odq',
  '1iljt',
  '2z',
  '5s',
  '6g',
  '8b',
  'mn',
  'uv',
  'cg',
  'rn',
];

const CONFUSABLE_PAIR_SET = new Set<string>();
for (const group of CONFUSABLE_GROUPS) {
  for (let i = 0; i < group.length; i++) {
    for (let j = i + 1; j < group.length; j++) {
      CONFUSABLE_PAIR_SET.add(`${group[i]}${group[j]}`);
      CONFUSABLE_PAIR_SET.add(`${group[j]}${group[i]}`);
    }
  }
}

/** Computes OCR-confusion-weighted Levenshtein edit distance between two lowercase strings. */
export function ocrWeightedEditDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Float32Array(n + 1);
  let curr = new Float32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a[i - 1]!;
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1]!;
      let subCost = 0;
      if (ca !== cb) {
        subCost = CONFUSABLE_PAIR_SET.has(ca + cb) ? 0.35 : 1.0;
      }
      const del = prev[j]! + 1;
      const ins = curr[j - 1]! + 1;
      const sub = prev[j - 1]! + subCost;
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub;
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n]!;
}

/** Converts OCR-weighted edit distance into a `[0, 1]` similarity score. */
export function ocrStringSimilarity(a: string, b: string): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return Math.max(0, 1 - ocrWeightedEditDistance(a, b) / maxLen);
}

/**
 * Fuzzy-matches a raw Title Bar OCR string strictly against all MTG card names using
 * the precomputed trigram inverted index (`< 2 ms`).
 */
export function matchTitleAgainstOracles(
  rawOcrTitle: string,
  printingsIndex: ScannerPrintingsIndex,
  tables: ScannerLookupTables,
  topK = 5,
): TitleMatchCandidate[] {
  const query = normalizeCardNameForMatch(rawOcrTitle);
  if (query.length < 2) return [];

  const queryTrigrams = extractTrigrams(query);
  const hitCounts = new Map<number, number>();

  for (const tri of queryTrigrams) {
    const bucket = tables.nameTrigrams.get(tri);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i++) {
      const oIdx = bucket[i]!;
      hitCounts.set(oIdx, (hitCounts.get(oIdx) ?? 0) + 1);
    }
  }

  // Keep top ~80 trigram-overlap candidates for exact OCR-weighted edit-distance scoring
  const shortlist = Array.from(hitCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 80);

  const scored: TitleMatchCandidate[] = [];
  for (const [oracleIdx] of shortlist) {
    const oracleName = printingsIndex.oracles[oracleIdx]!.name;
    const normFull = tables.normalizedOracleNames[oracleIdx]!;
    let bestSim = ocrStringSimilarity(query, normFull);

    // Also compare against front/back face individually for MDFC/Split cards (`A // B`)
    if (oracleName.includes('//')) {
      const parts = oracleName.split('//');
      for (const part of parts) {
        const partSim = ocrStringSimilarity(query, normalizeCardNameForMatch(part));
        if (partSim > bestSim) bestSim = partSim;
      }
    }

    if (bestSim >= 0.45) {
      scored.push({ oracleIdx, name: oracleName, score: bestSim });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

/** Normalizes collector numbers (`"0328"` -> `"328"`, `"0042a"` -> `"42a"`). */
export function normalizeCollectorNumber(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/\/.*$/, ''); // strip `/274` denominator from older M15 printings
  // Strip leading zeros while keeping `"0"` intact and preserving trailing letters/stars
  return cleaned.replace(/^0+(?=[0-9])/, '');
}

/**
 * Extracts copyright year (`1993..2035`), foil star cue (`★` vs `•`), set-code tokens,
 * and collector-number tokens from raw bottom-left OCR text.
 */
export function parseCollectorLineTokens(rawOcrText: string): ParsedCollectorInfo {
  const text = rawOcrText.trim();
  const foilHint: 'foil' | 'nonfoil' | null = text.includes('★') || text.includes('*')
    ? 'foil'
    : text.includes('•') || text.includes('·')
      ? 'nonfoil'
      : null;

  // Look for 4-digit copyright years (e.g. `1995`, `1993-2011`, `2023`)
  let copyrightYear: number | null = null;
  const yearMatches = text.match(/\b(199[3-9]|20[0-3][0-9])\b/g);
  if (yearMatches && yearMatches.length > 0) {
    // Take the latest year in ranges like `1993-2011`
    copyrightYear = Number.parseInt(yearMatches[yearMatches.length - 1]!, 10);
  }

  // Split into clean tokens (also split glued rarity letter after 3-4 digit collector # like `0328U` -> `0328 U`)
  const tokens = text
    .replace(/[•·★*©™&|]+/g, ' ')
    .replace(/\b([0-9oO]{3,4})([CURMSLP])\b/g, '$1 $2')
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const setCodeCandidates: string[] = [];
  const collectorNumberCandidates: string[] = [];
  const IGNORED_LANG_CODES = new Set(['en', 'jp', 'ja', 'de', 'fr', 'es', 'it', 'pt', 'ko', 'ru', 'zhs', 'zht']);

  for (const tok of tokens) {
    const lower = tok.toLowerCase();

    // The List / Mystery Booster hyphenated collector numbers (`C19-221`, `EMA-42`, `MH2-123`)
    if (/^[a-z0-9]{2,4}-[0-9oilsbz]{1,4}[a-z]?$/i.test(tok)) {
      const normList = lower.replace(/-([0-9oilsbz]+)/, (_m, digits: string) =>
        '-' +
        normalizeCollectorNumber(
          digits
            .replace(/o/g, '0')
            .replace(/[il]/g, '1')
            .replace(/s/g, '5')
            .replace(/b/g, '8')
            .replace(/z/g, '2'),
        ),
      );
      if (normList && !collectorNumberCandidates.includes(normList)) {
        collectorNumberCandidates.push(normList);
      }
    }

    // Fraction format `249/274` or numeric/alphanumeric collector number (`0328`, `O328`, `123a`, `690★`)
    if (/^[0-9oilsbz]{1,4}(?:\/[0-9oilsbz]{1,4})?[a-z★†]?$/i.test(tok) && /\d/.test(tok.replace(/[oO]/g, '0'))) {
      // Skip 4-digit copyright years when also clearly a year range, unless it could be a high collector number
      const digitFixed = lower
        .replace(/\/.*$/, '')
        .replace(/^([0-9oilsbz]+)/i, (m) =>
          m
            .replace(/o/g, '0')
            .replace(/[il]/g, '1')
            .replace(/s/g, '5')
            .replace(/b/g, '8')
            .replace(/z/g, '2'),
        );
      const asNum = Number.parseInt(digitFixed, 10);
      if (asNum >= 1993 && asNum <= 2035 && yearMatches?.includes(String(asNum))) {
        continue;
      }
      const normNum = normalizeCollectorNumber(digitFixed);
      if (normNum && !collectorNumberCandidates.includes(normNum)) {
        collectorNumberCandidates.push(normNum);
      }
    }

    // 3-4 character set code candidate (`cmm`, `mh3`, `2xm`, `plst`, `c21`, `blc`, `cmn`)
    if (/^[a-z0-9]{3,4}$/i.test(tok) && !IGNORED_LANG_CODES.has(lower)) {
      // Skip pure 4-digit years
      if (/^(199[3-9]|20[0-3][0-9])$/.test(lower)) continue;
      if (!setCodeCandidates.includes(lower)) {
        setCodeCandidates.push(lower);
      }
    }
  }

  return {
    rawText: text,
    setCodeCandidates,
    collectorNumberCandidates,
    copyrightYear,
    foilHint,
  };
}

/**
 * Matches parsed bottom-left collector-line tokens **strictly against the candidate
 * printings of the identified card**, leveraging OCR confusable-character tolerance.
 */
export function matchCollectorLineToCandidates(
  parsed: ParsedCollectorInfo,
  candidatePrintingIndices: readonly number[],
  printingsIndex: ScannerPrintingsIndex,
): CollectorMatchCandidate[] {
  if (
    candidatePrintingIndices.length === 0 ||
    (parsed.setCodeCandidates.length === 0 && parsed.collectorNumberCandidates.length === 0)
  ) {
    return [];
  }

  const results: CollectorMatchCandidate[] = [];

  for (const pIdx of candidatePrintingIndices) {
    const setCode = printingsIndex.sets[printingsIndex.setIdx[pIdx]!]!.setCode.toLowerCase();
    const rawCollector = printingsIndex.collectorNumbers[pIdx]!;
    const normCollector = normalizeCollectorNumber(rawCollector);

    let bestSetScore = 0;
    for (const token of parsed.setCodeCandidates) {
      const sim = ocrStringSimilarity(token, setCode);
      if (sim > bestSetScore) bestSetScore = sim;
    }

    let bestNumScore = 0;
    for (const numTok of parsed.collectorNumberCandidates) {
      const sim = ocrStringSimilarity(numTok, normCollector);
      if (sim > bestNumScore) bestNumScore = sim;
    }

    let combined = 0;
    if (parsed.setCodeCandidates.length > 0 && parsed.collectorNumberCandidates.length > 0) {
      combined = bestSetScore * 0.52 + bestNumScore * 0.48;
      // Bonus when both set code AND collector number match cleanly together
      if (bestSetScore >= 0.72 && bestNumScore >= 0.8) {
        combined = Math.min(1, combined + 0.08);
      }
    } else if (parsed.setCodeCandidates.length > 0) {
      combined = bestSetScore * 0.85;
    } else {
      combined = bestNumScore * 0.82;
    }

    if (combined >= 0.5) {
      results.push({
        printingIdx: pIdx,
        setCode,
        collectorNumber: rawCollector,
        score: combined,
        setScore: bestSetScore,
        numberScore: bestNumScore,
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results;
}

/**
 * Standard greedy CTC decoder for PP-OCRv4/v5 mobile ONNX recognition outputs
 * (`shape = [1, timeSteps, vocabSize]`, where index `0` is the CTC blank token).
 *
 * Automatically aligns `use_space_char` when `vocabSize === alphabet.length + 2` and
 * handles both pre-softmaxed probabilities (`[0, 1]`, standard PP-OCR ONNX exports) and
 * raw logits with numerically-stable softmax confidence scoring.
 */
export function decodeCtcLogitsToText(
  logits: Float32Array,
  timeSteps: number,
  vocabSize: number,
  alphabet: readonly string[],
  options: { offset?: number; useSpaceChar?: boolean } = {},
): { text: string; confidence: number } {
  const effectiveAlphabet = alignOcrAlphabetToVocab(
    alphabet,
    vocabSize,
    options.useSpaceChar ?? true,
  );
  const baseOffset = options.offset ?? 0;

  let prevIdx = 0;
  let text = '';
  let confSum = 0;
  let charCount = 0;

  for (let t = 0; t < timeSteps; t++) {
    const rowOff = baseOffset + t * vocabSize;
    let bestIdx = 0;
    let bestVal = logits[rowOff]!;
    let minVal = bestVal;
    let rowSum = bestVal;

    for (let c = 1; c < vocabSize; c++) {
      const v = logits[rowOff + c]!;
      rowSum += v;
      if (v > bestVal) {
        bestVal = v;
        bestIdx = c;
      }
      if (v < minVal) minVal = v;
    }

    if (bestIdx !== 0 && bestIdx !== prevIdx) {
      const ch = effectiveAlphabet[bestIdx - 1];
      if (ch !== undefined) {
        text += ch;
        // Detect if the ONNX head already outputs softmax probabilities (non-negative, sum ~= 1)
        let prob: number;
        if (minVal >= -1e-4 && bestVal <= 1.0001 && Math.abs(rowSum - 1) < 0.05) {
          prob = Math.max(0, Math.min(1, bestVal));
        } else {
          let expSum = 0;
          for (let c = 0; c < vocabSize; c++) {
            expSum += Math.exp(logits[rowOff + c]! - bestVal);
          }
          prob = expSum > 0 ? 1 / expSum : 0;
        }
        confSum += prob;
        charCount++;
      }
    }
    prevIdx = bestIdx;
  }

  return {
    text: text.trim(),
    confidence: charCount > 0 ? confSum / charCount : 0,
  };
}

/**
 * Decodes a batched CTC output tensor (`shape = [batchSize, timeSteps, vocabSize]`)
 * into per-crop `{ text, confidence }` results.
 */
export function decodeBatchedCtcLogitsToTexts(
  logits: Float32Array,
  batchSize: number,
  timeSteps: number,
  vocabSize: number,
  alphabet: readonly string[],
  useSpaceChar = true,
): Array<{ text: string; confidence: number }> {
  const stride = timeSteps * vocabSize;
  const results: Array<{ text: string; confidence: number }> = [];
  for (let b = 0; b < batchSize; b++) {
    results.push(
      decodeCtcLogitsToText(logits, timeSteps, vocabSize, alphabet, {
        offset: b * stride,
        useSpaceChar,
      }),
    );
  }
  return results;
}
