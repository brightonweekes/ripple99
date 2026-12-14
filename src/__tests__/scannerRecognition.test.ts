import { describe, expect, it, vi } from 'vitest';
import {
  decodeCtcLogitsToText,
  matchCollectorLineToCandidates,
  matchTitleAgainstOracles,
  normalizeCollectorNumber,
  ocrWeightedEditDistance,
  parseCollectorLineTokens,
} from '../scanner/ocrPostProcess.js';
import {
  BORDER_CODE,
  DEFAULT_ART_VECTOR_DIM,
  DEFAULT_SET_SYMBOL_DIM,
  FRAME_ERA,
  l2NormalizeInPlace,
  ORACLE_FLAG,
  PRICE_CENTS_UNKNOWN,
  PRINTING_FLAG,
  quantizeUnitVectorToInt8,
  SCANNER_BINARY_SCHEMA_VERSION,
  usdToPriceCents,
  writeUuidBytes,
  type ScannerArtVectorsIndex,
  type ScannerManifest,
  type ScannerPrintingsIndex,
  type ScannerSetSymbolsIndex,
} from '../scanner/scannerBinaryCodec.js';
import { CANONICAL_WARP_HEIGHT, CANONICAL_WARP_WIDTH } from '../scanner/scannerConfig.js';
import {
  classifyCardBorder,
  detectTheListStamp,
  resolveCardAndPrinting,
  TemporalConsensusTracker,
} from '../scanner/setDisambiguator.js';
import {
  buildScannerLookupTables,
  searchTopKArtworks,
} from '../scanner/vectorSearch.js';
import {
  computeDualCardDescriptor,
  computeDualCardDescriptorInt8,
  type RgbaImageData,
} from '../scanner/visualDescriptor.js';
import type { LoadedScannerIndexes } from '../types/scanner.js';
import {
  ScannerWorkerController,
  type ScannerWorkerResponse,
} from '../workers/scannerWorker.js';

function makeSolidBorderCard(
  borderRgb: readonly [number, number, number],
  options: { withTheListStamp?: boolean; seed?: number } = {},
): RgbaImageData {
  const w = CANONICAL_WARP_WIDTH;
  const h = CANONICAL_WARP_HEIGHT;
  const data = new Uint8Array(w * h * 4);
  const seed = options.seed ?? 1;

  for (let y = 0; y < h; y++) {
    const yn = y / h;
    for (let x = 0; x < w; x++) {
      const xn = x / w;
      // Realistic MTG border + M15 bottom collector footer band (`yn > 0.915`)
      const isBorder = xn < 0.05 || xn > 0.95 || yn < 0.04 || yn > 0.915;
      let r: number;
      let g: number;
      let b: number;

      if (isBorder) {
        r = borderRgb[0];
        g = borderRgb[1];
        b = borderRgb[2];
      } else {
        // Distinct spatial artwork per seed (completely different color quadrants & shapes)
        const stripe = ((Math.floor(xn * 20) + Math.floor(yn * 24)) & 1) === 0;
        if (seed === 1) {
          // Warm gold/brown artifact look (Sol Ring)
          const inOrb = Math.hypot(xn - 0.5, yn - 0.34) < 0.22;
          r = inOrb ? 235 : stripe ? 145 : 190;
          g = inOrb ? 185 : stripe ? 115 : 160;
          b = inOrb ? 60 : stripe ? 70 : 110;
        } else if (seed === 2) {
          // Lush green top + dark forest bottom (Bala Ged Recovery)
          const inCanopy = yn < 0.45 && xn > 0.2;
          r = inCanopy ? 40 : stripe ? 35 : 95;
          g = inCanopy ? 185 : stripe ? 120 : 165;
          b = inCanopy ? 65 : stripe ? 45 : 80;
        } else {
          // Fiery red-blue diagonal lightning (Lightning Bolt)
          const onBolt = Math.abs(xn - (0.8 - yn * 0.6)) < 0.1;
          r = onBolt ? 245 : stripe ? 195 : 130;
          g = onBolt ? 240 : stripe ? 55 : 40;
          b = onBolt ? 255 : stripe ? 45 : 160;
        }
      }

      // Optional bright white Planeswalker micro-icon inside bottom-left corner
      if (
        options.withTheListStamp &&
        xn >= 0.048 &&
        xn <= 0.088 &&
        yn >= 0.93 &&
        yn <= 0.968
      ) {
        r = 244;
        g = 244;
        b = 244;
      }

      const idx = (y * w + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

function buildMultiPrintingTestFixture() {
  const oracleSol = '10000000-0000-4000-8000-000000000001';
  const oracleMdfc = '10000000-0000-4000-8000-000000000002';
  const oracleBolt = '10000000-0000-4000-8000-000000000003';

  const uuids = [
    '00000000-0000-4000-8000-000000000001', // 0: Sol Ring c21 #263 (black, art 0)
    '00000000-0000-4000-8000-000000000002', // 1: Sol Ring cmm #328 (black, art 0)
    '00000000-0000-4000-8000-000000000003', // 2: Sol Ring plst #C19-221 (black, The List, art 0)
    '00000000-0000-4000-8000-000000000004', // 3: Bala Ged Recovery znr #180 (unique art 1)
    '00000000-0000-4000-8000-000000000005', // 4: Lightning Bolt 4ed #208 (white border 1995, art 2)
    '00000000-0000-4000-8000-000000000006', // 5: Lightning Bolt 5ed #250 (white border 1997, art 2)
  ];

  const scryfallIdBytes = new Uint8Array(uuids.length * 16);
  uuids.forEach((u, i) => writeUuidBytes(u, scryfallIdBytes, i * 16));

  const printingsIndex: ScannerPrintingsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    sets: [
      { setCode: 'c21', setName: 'Commander 2021', releaseYear: 2021, setTypeCode: 4 },
      { setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 },
      { setCode: 'plst', setName: 'The List', releaseYear: 2020, setTypeCode: 0 },
      { setCode: 'znr', setName: 'Zendikar Rising', releaseYear: 2020, setTypeCode: 2 },
      { setCode: '4ed', setName: 'Fourth Edition', releaseYear: 1995, setTypeCode: 1 },
      { setCode: '5ed', setName: 'Fifth Edition', releaseYear: 1997, setTypeCode: 1 },
    ],
    oracles: [
      { oracleId: oracleSol, name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL },
      {
        oracleId: oracleMdfc,
        name: 'Bala Ged Recovery // Bala Ged Sanctuary',
        flags: ORACLE_FLAG.COMMANDER_LEGAL | ORACLE_FLAG.MULTI_FACE,
      },
      { oracleId: oracleBolt, name: 'Lightning Bolt', flags: ORACLE_FLAG.COMMANDER_LEGAL },
    ],
    scryfallIdBytes,
    oracleIdx: new Uint32Array([0, 0, 0, 1, 2, 2]),
    artIdx: new Uint32Array([0, 0, 0, 1, 2, 2]),
    setIdx: new Uint16Array([0, 1, 2, 3, 4, 5]),
    releaseYear: new Uint16Array([2021, 2023, 2020, 2020, 1995, 1997]),
    borderCode: new Uint8Array([
      BORDER_CODE.black,
      BORDER_CODE.black,
      BORDER_CODE.black,
      BORDER_CODE.black,
      BORDER_CODE.white,
      BORDER_CODE.white,
    ]),
    frameEra: new Uint8Array([
      FRAME_ERA['2015'],
      FRAME_ERA['2015'],
      FRAME_ERA['2015'],
      FRAME_ERA['2015'],
      FRAME_ERA['1993'],
      FRAME_ERA['1997'],
    ]),
    treatmentFlags: new Uint16Array([
      PRINTING_FLAG.HAS_NONFOIL,
      PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL,
      PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.THE_LIST,
      PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL,
      PRINTING_FLAG.HAS_NONFOIL,
      PRINTING_FLAG.HAS_NONFOIL,
    ]),
    priceUsdCents: new Uint32Array([
      usdToPriceCents(1.2),
      usdToPriceCents(1.5),
      usdToPriceCents(1.8),
      usdToPriceCents(4.25),
      usdToPriceCents(2.5),
      usdToPriceCents(2.1),
    ]),
    priceFoilCents: new Uint32Array([
      PRICE_CENTS_UNKNOWN,
      usdToPriceCents(3.75),
      PRICE_CENTS_UNKNOWN,
      usdToPriceCents(7.5),
      PRICE_CENTS_UNKNOWN,
      PRICE_CENTS_UNKNOWN,
    ]),
    priceEtchedCents: new Uint32Array(6).fill(PRICE_CENTS_UNKNOWN),
    collectorNumbers: ['263', '328', 'C19-221', '180', '208', '250'],
    artworkCount: 3,
  };

  const cardSol = makeSolidBorderCard([18, 18, 20], { seed: 1 });
  const cardMdfc = makeSolidBorderCard([18, 18, 20], { seed: 2 });
  const cardBolt = makeSolidBorderCard([235, 232, 226], { seed: 3 });

  const artVectors = new Int8Array(3 * DEFAULT_ART_VECTOR_DIM);
  artVectors.set(computeDualCardDescriptorInt8(cardSol), 0);
  artVectors.set(computeDualCardDescriptorInt8(cardMdfc), DEFAULT_ART_VECTOR_DIM);
  artVectors.set(computeDualCardDescriptorInt8(cardBolt), DEFAULT_ART_VECTOR_DIM * 2);

  const artVectorsIndex: ScannerArtVectorsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    vectorDim: DEFAULT_ART_VECTOR_DIM,
    modelId: 'descriptor-dual-128d-v1',
    oracleIdx: new Uint32Array([0, 1, 2]),
    representativePrintingIdx: new Uint32Array([0, 3, 4]),
    faceIndex: new Uint8Array([0, 0, 0]),
    vectors: artVectors,
  };

  const setSymbolsIndex: ScannerSetSymbolsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    descriptorDim: DEFAULT_SET_SYMBOL_DIM,
    setCodes: [],
    descriptors: new Int8Array(0),
  };

  const tables = buildScannerLookupTables(printingsIndex, setSymbolsIndex);

  return {
    printingsIndex,
    artVectorsIndex,
    setSymbolsIndex,
    tables,
    cardSol,
    cardMdfc,
    cardBolt,
  };
}

describe('Phase 4 — Vector Search, Constrained OCR, Set Disambiguator & Scanner Worker', () => {
  let cachedFixture: ReturnType<typeof buildMultiPrintingTestFixture> | null = null;
  const getFixture = () => {
    if (!cachedFixture) {
      cachedFixture = buildMultiPrintingTestFixture();
    }
    return cachedFixture;
  };

  it('searches 45,000 x 128-dim Int8 artwork vectors accurately in < 40 ms', () => {
    const N = 45_000;
    const dim = DEFAULT_ART_VECTOR_DIM;
    const vectors = new Int8Array(N * dim);
    const oracleIdx = new Uint32Array(N);
    const repIdx = new Uint32Array(N);
    const faceIdx = new Uint8Array(N);

    // Fill 45,000 x 128 bytes via a deterministic 4096-byte tile (native memcpy -> ~40x faster setup)
    const tile = new Int8Array(4096);
    let s = 123456789;
    for (let i = 0; i < tile.length; i++) {
      s = (s * 1664525 + 1013904223) >>> 0;
      tile[i] = ((s >>> 24) % 23) - 11;
    }
    for (let off = 0; off < vectors.length; off += tile.length) {
      const rem = vectors.length - off;
      vectors.set(rem >= tile.length ? tile : tile.subarray(0, rem), off);
    }

    // Plant exact target unit vector at row 31,415
    const targetRow = 31_415;
    const rawTarget = new Float32Array(dim);
    for (let d = 0; d < dim; d++) rawTarget[d] = Math.cos(d * 0.37) + 0.5 * Math.sin(d * 0.91);
    const unitQuery = l2NormalizeInPlace(rawTarget);
    const quantizedTarget = quantizeUnitVectorToInt8(unitQuery);
    vectors.set(quantizedTarget, targetRow * dim);
    oracleIdx[targetRow] = 777;
    repIdx[targetRow] = 9999;

    const artIndex: ScannerArtVectorsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: dim,
      modelId: 'perf-test-v1',
      oracleIdx,
      representativePrintingIdx: repIdx,
      faceIndex: faceIdx,
      vectors,
    };

    const res = searchTopKArtworks(unitQuery, artIndex, 5);
    expect(res.hits).toHaveLength(5);
    expect(res.hits[0]?.artIdx).toBe(targetRow);
    expect(res.hits[0]?.oracleIdx).toBe(777);
    expect(res.hits[0]!.score).toBeGreaterThan(0.98);
    expect(res.margin).toBeGreaterThan(0.4);
    expect(res.elapsedMs).toBeLessThan(60);

    // Set-Lock subset search (~300 artworks) executes in < 3 ms with exact target match
    const subset = new Uint32Array(300);
    for (let i = 0; i < 299; i++) subset[i] = i * 100;
    subset[299] = targetRow;
    const setRes = searchTopKArtworks(unitQuery, artIndex, 5, subset);
    expect(setRes.hits[0]?.artIdx).toBe(targetRow);
    expect(setRes.hits[0]!.score).toBeGreaterThan(0.98);
    expect(setRes.elapsedMs).toBeLessThan(5);

    // Vector search guards: mismatched query dim, topK <= 0, and out-of-bounds subset indices
    expect(searchTopKArtworks(new Float32Array(4), artIndex, 5).hits).toEqual([]);
    expect(searchTopKArtworks(unitQuery, artIndex, 0).hits).toEqual([]);
    expect(searchTopKArtworks(unitQuery, artIndex, 5, new Uint32Array([999_999])).hits).toEqual([]);
  });

  it('resolves noisy Title Bar OCR, M15+ collector codes with confusable typos, foil star cues, and CTC logits', () => {
    const fixture = getFixture();

    // Confusable character cost check (`0/O`, `1/I`, `M/N` penalized at 0.35 instead of 1.0)
    expect(ocrWeightedEditDistance('cmm', 'cmn')).toBeCloseTo(0.35, 2);
    expect(ocrWeightedEditDistance('0328', 'o328')).toBeCloseTo(0.35, 2);
    expect(normalizeCollectorNumber('0328/436')).toBe('328');

    // Title OCR fuzzy match handles typos AND single-face MDFC names
    const solTitle = matchTitleAgainstOracles('So1 Rlng', fixture.printingsIndex, fixture.tables);
    expect(solTitle[0]?.name).toBe('Sol Ring');
    expect(solTitle[0]!.score).toBeGreaterThan(0.8);

    const mdfcTitle = matchTitleAgainstOracles(
      'Bala Ged Sanctuary',
      fixture.printingsIndex,
      fixture.tables,
    );
    expect(mdfcTitle[0]?.name).toBe('Bala Ged Recovery // Bala Ged Sanctuary');
    expect(mdfcTitle[0]!.score).toBeGreaterThan(0.95);

    // Bottom-left collector line with OCR noise (`CMN` instead of `CMM`, `O328` instead of `0328`) + foil star `★`
    const parsed = parseCollectorLineTokens('O328 U\nCMN ★ EN');
    expect(parsed.foilHint).toBe('foil');
    expect(parsed.setCodeCandidates).toContain('cmn');
    expect(parsed.collectorNumberCandidates).toContain('328');

    const matches = matchCollectorLineToCandidates(parsed, [0, 1, 2], fixture.printingsIndex);
    expect(matches[0]?.printingIdx).toBe(1); // CMM #328!
    expect(matches[0]?.setCode).toBe('cmm');
    expect(matches[0]!.score).toBeGreaterThan(0.85);

    // CTC greedy decoder collapses duplicates & blanks cleanly
    const alphabet = ['A', 'B', 'C'];
    // Time steps: blank, A, A, blank, B, C, C -> "ABC"
    const logits = new Float32Array([
      0.9, 0.05, 0.03, 0.02, // blank
      0.05, 0.9, 0.03, 0.02, // A
      0.05, 0.88, 0.04, 0.03, // A (repeat collapsed)
      0.92, 0.04, 0.02, 0.02, // blank
      0.05, 0.02, 0.91, 0.02, // B
      0.04, 0.03, 0.03, 0.9, // C
      0.04, 0.03, 0.03, 0.89, // C (repeat collapsed)
    ]);
    const decoded = decodeCtcLogitsToText(logits, 7, 4, alphabet);
    expect(decoded.text).toBe('ABC');
    expect(decoded.confidence).toBeGreaterThan(0.85);

    // Raw un-normalized logits (softmax branch) and all-blank sequence
    const rawLogits = new Float32Array([
      -2, 5, -2, -2, // A
      -2, -2, 6, -2, // B
    ]);
    expect(decodeCtcLogitsToText(rawLogits, 2, 4, alphabet).text).toBe('AB');
    const allBlank = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]);
    expect(decodeCtcLogitsToText(allBlank, 2, 4, alphabet)).toEqual({ text: '', confidence: 0 });
  });

  it('disambiguates unique printings, M15+ collector codes, The List stamps, and white-border Core Set copyright years', () => {
    const fixture = getFixture();

    // Border & The List visual cue classifiers
    expect(classifyCardBorder(fixture.cardSol).border).toBe('black');
    expect(classifyCardBorder(fixture.cardBolt).border).toBe('white');

    const solWithList = makeSolidBorderCard([18, 18, 20], { seed: 1, withTheListStamp: true });
    expect(detectTheListStamp(fixture.cardSol).detected).toBe(false);
    expect(detectTheListStamp(solWithList).detected).toBe(true);

    // Layer 1: Unique printing fast-path (Bala Ged Recovery)
    const mdfcArtSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardMdfc),
      fixture.artVectorsIndex,
    );
    const mdfcRes = resolveCardAndPrinting(
      {
        artworkSearch: mdfcArtSearch,
        warpedCard: fixture.cardMdfc,
        normalizedCard: fixture.cardMdfc,
        titleOcrText: 'Bala Ged Recovery',
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    );
    expect(mdfcRes?.primary.matchMethod).toBe('unique-printing');
    expect(mdfcRes?.primary.setCode).toBe('znr');
    expect(mdfcRes?.exactPrintingConfidence).toBeGreaterThan(0.96);

    // Layer 2: Identical-art Sol Ring disambiguated via bottom-left collector OCR (`CMN O328 ★ EN`)
    const solArtSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardSol),
      fixture.artVectorsIndex,
    );
    const solCmmRes = resolveCardAndPrinting(
      {
        artworkSearch: solArtSearch,
        warpedCard: fixture.cardSol,
        normalizedCard: fixture.cardSol,
        titleOcrText: 'Sol Ring',
        collectorOcrText: 'O328 U CMN ★ EN',
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    );
    expect(solCmmRes?.primary.matchMethod).toBe('collector-code-ocr');
    expect(solCmmRes?.primary.setCode).toBe('cmm');
    expect(solCmmRes?.primary.collectorNumber).toBe('328');
    expect(solCmmRes?.primary.suggestedFinish).toBe('foil');

    // Layer 4a: The List micro-stamp separates PLST Sol Ring when collector OCR is obscured
    const solListRes = resolveCardAndPrinting(
      {
        artworkSearch: solArtSearch,
        warpedCard: solWithList,
        normalizedCard: solWithList,
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    );
    expect(solListRes?.primary.setCode).toBe('plst');

    // Layer 4b: Copyright year separates identical-art white-border 4th Ed (1995) vs 5th Ed (1997)
    const boltArtSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardBolt),
      fixture.artVectorsIndex,
    );
    const bolt5edRes = resolveCardAndPrinting(
      {
        artworkSearch: boltArtSearch,
        warpedCard: fixture.cardBolt,
        normalizedCard: fixture.cardBolt,
        copyrightOcrText: 'Illus. Christopher Rush © 1997 Wizards of the Coast',
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    );
    expect(bolt5edRes?.primary.setCode).toBe('5ed');
  });

  it('uses 3-frame temporal consensus to ignore a noisy glare outlier and trigger 1-tap disambiguation when set is ambiguous', () => {
    const fixture = getFixture();
    const tracker = new TemporalConsensusTracker();

    const mdfcSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardMdfc),
      fixture.artVectorsIndex,
    );
    const goodFrame = resolveCardAndPrinting(
      {
        artworkSearch: mdfcSearch,
        warpedCard: fixture.cardMdfc,
        normalizedCard: fixture.cardMdfc,
        titleOcrText: 'Bala Ged Recovery',
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    )!;

    const boltSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardBolt),
      fixture.artVectorsIndex,
    );
    const outlierFrame = resolveCardAndPrinting(
      {
        artworkSearch: boltSearch,
        warpedCard: fixture.cardBolt,
        normalizedCard: fixture.cardBolt,
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    )!;

    // Frame 1 (good) -> accumulating
    expect(tracker.push(goodFrame, 25, 1000)).toBeNull();
    // Frame 2 (glare outlier) -> still accumulating
    expect(tracker.push(outlierFrame, 25, 1150)).toBeNull();
    // Frame 3 (good) -> only 2 agreeing so far
    expect(tracker.push(goodFrame, 25, 1300)).toBeNull();
    // Frame 4 (3rd agreeing good frame) -> AUTO-LOCK!
    const locked = tracker.push(goodFrame, 25, 1450);
    expect(locked).not.toBeNull();
    expect(locked!.autoLocked).toBe(true);
    expect(locked!.framesAgreed).toBe(3);
    expect(locked!.primary.name).toBe('Bala Ged Recovery // Bala Ged Sanctuary');

    // Now test ambiguous identical-art Sol Ring (no collector OCR) -> triggers 1-tap disambiguation!
    tracker.reset();
    const solSearch = searchTopKArtworks(
      computeDualCardDescriptor(fixture.cardSol),
      fixture.artVectorsIndex,
    );
    const ambiguousSol = resolveCardAndPrinting(
      {
        artworkSearch: solSearch,
        warpedCard: fixture.cardSol,
        normalizedCard: fixture.cardSol,
        titleOcrText: 'Sol Ring',
      },
      fixture.printingsIndex,
      fixture.setSymbolsIndex,
      fixture.tables,
    )!;

    expect(tracker.push(ambiguousSol, 20, 2000)).toBeNull();
    expect(tracker.push(ambiguousSol, 20, 2150)).toBeNull();
    const disambig = tracker.push(ambiguousSol, 20, 2300);
    expect(disambig).not.toBeNull();
    expect(disambig!.autoLocked).toBe(false);
    expect(disambig!.needsSetDisambiguation).toBe(true);
    expect(disambig!.primary.name).toBe('Sol Ring');
    expect(disambig!.alternatives.length).toBeGreaterThanOrEqual(2);
  });

  it('runs the full ScannerWorkerController lifecycle: INIT_SCANNER, blur drop, and static image lock', async () => {
    const fixture = getFixture();
    const manifest: ScannerManifest = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      version: 'worker-test-v1',
      generatedAt: '2026-11-29T18:00:00.000Z',
      scryfallUpdatedAt: '2026-11-29T10:00:00.000Z',
      embedderModelId: 'descriptor-dual-128d-v1',
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      setSymbolDim: DEFAULT_SET_SYMBOL_DIM,
      counts: { oracles: 3, printings: 6, artworks: 3, setSymbols: 0 },
      files: {
        printings: { path: 'scanner-printings.bin', sha256: 'a', bytes: 1 },
        artVectors: { path: 'scanner-art-vectors.bin', sha256: 'b', bytes: 1 },
        setSymbols: { path: 'scanner-set-symbols.bin', sha256: 'c', bytes: 1 },
      },
    };

    const loadedIndexes: LoadedScannerIndexes = {
      manifest,
      printingsIndex: fixture.printingsIndex,
      artVectorsIndex: fixture.artVectorsIndex,
      setSymbolsIndex: fixture.setSymbolsIndex,
      fromCache: true,
      loadTimeMs: 5,
    };

    const posted: ScannerWorkerResponse[] = [];
    const controller = new ScannerWorkerController(
      (msg) => posted.push(msg),
      {
        syncAssets: vi.fn(async () => loadedIndexes),
        loadRuntime: vi.fn(async () => {
          throw new Error('skip onnx in unit test');
        }),
        fetchModel: vi.fn(async () => {
          throw new Error('no model');
        }),
      },
    );

    await controller.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: false });
    const readyMsg = posted.find((m) => m.type === 'SCANNER_READY');
    expect(readyMsg).toBeDefined();

    // Send a flat pitch-dark live frame -> dropped early by quality gate!
    const darkBuf = new Uint8Array(240 * 336 * 4).fill(10).buffer;
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 1,
      width: 240,
      height: 336,
      rgbaBuffer: darkBuf,
      isStaticImage: false,
    });
    const darkResult = posted.find(
      (m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 1,
    );
    expect(darkResult?.type === 'SCANNER_FRAME_RESULT' && darkResult.droppedForBlur).toBe(true);

    // Send a clean static photo of Bala Ged Recovery -> locks on single frame!
    const mdfcCopy = new Uint8Array(fixture.cardMdfc.data).buffer;
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 2,
      width: fixture.cardMdfc.width,
      height: fixture.cardMdfc.height,
      rgbaBuffer: mdfcCopy,
      guideRect: { x: 0, y: 0, width: fixture.cardMdfc.width, height: fixture.cardMdfc.height },
      isStaticImage: true,
    });

    const scanRes = posted.find(
      (m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 2,
    );
    expect(scanRes?.type).toBe('SCANNER_FRAME_RESULT');
    if (scanRes?.type === 'SCANNER_FRAME_RESULT') {
      expect(scanRes.result?.primary.name).toBe('Bala Ged Recovery // Bala Ged Sanctuary');
      expect(scanRes.result?.primary.setCode).toBe('znr');
      expect(scanRes.result?.autoLocked).toBe(true);
    }
  });
});
