/**
 * Ultra-fast in-memory vector retrieval and lookup indices for the scanner Web Worker.
 *
 * Scans ~45,000 128-dim quantized `int8` artwork vectors in < 15 ms using a tight
 * unrolled inner loop and a bounded top-K insertion buffer (zero full-array sort).
 */

import type {
  ScannerArtVectorsIndex,
  ScannerPrintingsIndex,
  ScannerSetSymbolsIndex,
} from './scannerBinaryCodec.js';

export interface ArtworkSearchHit {
  artIdx: number;
  oracleIdx: number;
  representativePrintingIdx: number;
  faceIndex: number;
  score: number;
}

export interface ArtworkSearchResult {
  hits: ArtworkSearchHit[];
  margin: number;
  elapsedMs: number;
}

export interface ScannerLookupTables {
  printingsByOracle: Map<number, number[]>;
  printingsByArt: Map<number, number[]>;
  /** Maps each `oracleIdx` to its deduplicated `artIdx` entries for sub-ms OCR-guided art re-ranking. */
  artworksByOracle: Map<number, number[]>;
  /** Maps each lowercase `setCode` to its deduplicated `artIdx` list for `< 0.2 ms` Set-Lock search. */
  artworksBySet: Map<string, Uint32Array>;
  setSymbolIdxByCode: Map<string, number>;
  /** Trigram inverted index over lowercase alphanumeric card names -> oracleIdx[] */
  nameTrigrams: Map<string, Uint32Array>;
  normalizedOracleNames: string[];
}

/** Normalizes a card name for fast trigram indexing and fuzzy comparison. */
export function normalizeCardNameForMatch(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Extracts unique character trigrams (padded with spaces) from a normalized string. */
export function extractTrigrams(normalized: string): string[] {
  if (!normalized) return [];
  const padded = ` ${normalized} `;
  if (padded.length < 3) return [padded];
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return Array.from(set);
}

/**
 * Builds O(1) lookup maps and the card-name trigram index once when the scanner loads
 * (`< 40 ms` for ~100,000 printings and ~35,000 oracle cards).
 */
export function buildScannerLookupTables(
  printingsIndex: ScannerPrintingsIndex,
  setSymbolsIndex?: ScannerSetSymbolsIndex,
): ScannerLookupTables {
  const printingsByOracle = new Map<number, number[]>();
  const printingsByArt = new Map<number, number[]>();
  const artworksByOracleSet = new Map<number, Set<number>>();
  const artworksBySetIdx = new Map<number, Set<number>>();
  const nPrintings = printingsIndex.oracleIdx.length;

  for (let p = 0; p < nPrintings; p++) {
    const oIdx = printingsIndex.oracleIdx[p]!;
    const aIdx = printingsIndex.artIdx[p]!;
    const sIdx = printingsIndex.setIdx[p]!;

    let oList = printingsByOracle.get(oIdx);
    if (!oList) {
      oList = [];
      printingsByOracle.set(oIdx, oList);
    }
    oList.push(p);

    let aList = printingsByArt.get(aIdx);
    if (!aList) {
      aList = [];
      printingsByArt.set(aIdx, aList);
    }
    aList.push(p);

    let artSet = artworksByOracleSet.get(oIdx);
    if (!artSet) {
      artSet = new Set<number>();
      artworksByOracleSet.set(oIdx, artSet);
    }
    artSet.add(aIdx);

    let setArts = artworksBySetIdx.get(sIdx);
    if (!setArts) {
      setArts = new Set<number>();
      artworksBySetIdx.set(sIdx, setArts);
    }
    setArts.add(aIdx);
  }

  const artworksByOracle = new Map<number, number[]>();
  for (const [oIdx, artSet] of artworksByOracleSet) {
    artworksByOracle.set(oIdx, Array.from(artSet));
  }

  const artworksBySet = new Map<string, Uint32Array>();
  for (const [sIdx, setArts] of artworksBySetIdx) {
    const setMeta = printingsIndex.sets[sIdx];
    if (setMeta) {
      artworksBySet.set(setMeta.setCode.toLowerCase(), Uint32Array.from(setArts));
    }
  }

  const setSymbolIdxByCode = new Map<string, number>();
  if (setSymbolsIndex) {
    for (let i = 0; i < setSymbolsIndex.setCodes.length; i++) {
      setSymbolIdxByCode.set(setSymbolsIndex.setCodes[i]!.toLowerCase(), i);
    }
  }

  // Build compact trigram inverted index for fast constrained Title OCR fuzzy search
  const tempBuckets = new Map<string, number[]>();
  const normalizedOracleNames: string[] = new Array(printingsIndex.oracles.length);

  for (let o = 0; o < printingsIndex.oracles.length; o++) {
    const norm = normalizeCardNameForMatch(printingsIndex.oracles[o]!.name);
    normalizedOracleNames[o] = norm;
    const tris = extractTrigrams(norm);
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t]!;
      let bucket = tempBuckets.get(tri);
      if (!bucket) {
        bucket = [];
        tempBuckets.set(tri, bucket);
      }
      bucket.push(o);
    }
  }

  const nameTrigrams = new Map<string, Uint32Array>();
  for (const [tri, arr] of tempBuckets) {
    nameTrigrams.set(tri, Uint32Array.from(arr));
  }

  return {
    printingsByOracle,
    printingsByArt,
    artworksByOracle,
    artworksBySet,
    setSymbolIdxByCode,
    nameTrigrams,
    normalizedOracleNames,
  };
}

/**
 * Scores a query vector strictly against the artworks belonging to a single Oracle card
 * (typically 1–10 artworks, `< 0.05 ms`). Used when Title Bar OCR rescues a glared/foiled
 * card outside the global top-K so we STILL pick its exact art treatment (Borderless, Retro, etc.).
 */
export function findBestArtworkForOracle(
  unitQuery: Float32Array,
  oracleIdx: number,
  artIndex: ScannerArtVectorsIndex,
  tables: ScannerLookupTables,
): ArtworkSearchHit | null {
  const dim = artIndex.vectorDim;
  if (unitQuery.length !== dim) return null;
  const candidateArts = tables.artworksByOracle.get(oracleIdx);
  if (!candidateArts || candidateArts.length === 0) return null;

  const vectors = artIndex.vectors;
  const artCount = artIndex.oracleIdx.length;
  const inv127 = 1 / 127;

  let bestArtIdx = -1;
  let bestScore = -Infinity;

  for (let c = 0; c < candidateArts.length; c++) {
    const artIdx = candidateArts[c]!;
    if (artIdx < 0 || artIdx >= artCount) continue;
    const base = artIdx * dim;
    let dot = 0;
    for (let d = 0; d < dim; d++) {
      dot += unitQuery[d]! * vectors[base + d]!;
    }
    const score = dot * inv127;
    if (score > bestScore) {
      bestScore = score;
      bestArtIdx = artIdx;
    }
  }

  if (bestArtIdx < 0) return null;
  return {
    artIdx: bestArtIdx,
    oracleIdx: artIndex.oracleIdx[bestArtIdx]!,
    representativePrintingIdx: artIndex.representativePrintingIdx[bestArtIdx]!,
    faceIndex: artIndex.faceIndex[bestArtIdx]!,
    score: bestScore,
  };
}

/**
 * Finds the top-K closest artwork vectors in `artIndex` by cosine similarity against
 * an L2-normalized `Float32Array` query vector.
 *
 * Uses a 4x-unrolled inner dot product and a tiny insertion-sorted top-K buffer for
 * `< 15 ms` query latency across 45,000+ 128-dim artworks, or `< 0.2 ms` when
 * constrained to a Set-Lock `allowedArtIndices` subset.
 */
export function searchTopKArtworks(
  unitQuery: Float32Array,
  artIndex: ScannerArtVectorsIndex,
  topK = 10,
  allowedArtIndices?: Uint32Array,
): ArtworkSearchResult {
  const t0 = performance.now();
  const dim = artIndex.vectorDim;
  const count = artIndex.oracleIdx.length;
  const searchLen = allowedArtIndices ? allowedArtIndices.length : count;
  if (count === 0 || searchLen === 0 || unitQuery.length !== dim || topK <= 0) {
    return { hits: [], margin: 0, elapsedMs: 0 };
  }

  const k = Math.min(topK, searchLen);
  const vectors = artIndex.vectors;
  const topScores = new Float32Array(k);
  const topIndices = new Int32Array(k);
  topScores.fill(-Infinity);
  topIndices.fill(-1);

  let minTopScore = -Infinity;
  const unrollEnd = dim - (dim % 4);
  const inv127 = 1 / 127;

  for (let s = 0; s < searchLen; s++) {
    const i = allowedArtIndices ? allowedArtIndices[s]! : s;
    if (i >= count) continue;
    const base = i * dim;
    let dot = 0;
    let d = 0;
    for (; d < unrollEnd; d += 4) {
      dot +=
        unitQuery[d]! * vectors[base + d]! +
        unitQuery[d + 1]! * vectors[base + d + 1]! +
        unitQuery[d + 2]! * vectors[base + d + 2]! +
        unitQuery[d + 3]! * vectors[base + d + 3]!;
    }
    for (; d < dim; d++) {
      dot += unitQuery[d]! * vectors[base + d]!;
    }

    const score = dot * inv127;
    if (score <= minTopScore) continue;

    // Insert into descending top-K buffer
    let pos = k - 1;
    while (pos > 0 && score > topScores[pos - 1]!) {
      topScores[pos] = topScores[pos - 1]!;
      topIndices[pos] = topIndices[pos - 1]!;
      pos--;
    }
    topScores[pos] = score;
    topIndices[pos] = i;
    minTopScore = topScores[k - 1]!;
  }

  const hits: ArtworkSearchHit[] = [];
  for (let i = 0; i < k; i++) {
    const artIdx = topIndices[i]!;
    if (artIdx < 0) break;
    hits.push({
      artIdx,
      oracleIdx: artIndex.oracleIdx[artIdx]!,
      representativePrintingIdx: artIndex.representativePrintingIdx[artIdx]!,
      faceIndex: artIndex.faceIndex[artIdx]!,
      score: topScores[i]!,
    });
  }

  // Margin between #1 and the highest-scoring hit from a *different* artwork
  const margin = hits.length >= 2 ? Math.max(0, hits[0]!.score - hits[1]!.score) : hits[0]?.score ?? 0;

  return {
    hits,
    margin,
    elapsedMs: performance.now() - t0,
  };
}
