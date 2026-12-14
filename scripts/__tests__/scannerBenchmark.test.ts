import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BORDER_CODE,
  DEFAULT_ART_VECTOR_DIM,
  DEFAULT_SET_SYMBOL_DIM,
  FRAME_ERA,
  ORACLE_FLAG,
  PRINTING_FLAG,
  SCANNER_BINARY_SCHEMA_VERSION,
  SET_TYPE_CODE,
  writeUuidBytes,
  type ScannerArtVectorsIndex,
  type ScannerPrintingsIndex,
  type ScannerSetSymbolsIndex,
} from '../../src/scanner/scannerBinaryCodec.js';
import {
  CANONICAL_WARP_HEIGHT,
  CANONICAL_WARP_WIDTH,
} from '../../src/scanner/scannerConfig.js';
import {
  computeDualCardDescriptorInt8,
  type RgbaImageData,
} from '../../src/scanner/visualDescriptor.js';
import type { LoadedScannerIndexes } from '../../src/types/scanner.js';
import {
  aggregateBenchmarkScorecard,
  cardNamesMatch,
  formatBenchmarkReportMarkdown,
  parseBenchmarkManifestCsv,
  printingMatchesExpected,
  runScannerBenchmark,
  SAMPLE_BENCHMARK_MANIFEST_CSV,
  writeBenchmarkReports,
  type BenchmarkPhotoEvaluation,
  type BenchmarkPhotoSpec,
} from '../lib/scanner-benchmark.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeDistinctSyntheticCard(seed: number): RgbaImageData {
  // 5:7 aspect ratio at 150x210 (keeps worker warp + descriptor fidelity while 5.7x fewer pixels than 360x504)
  const width = Math.round((CANONICAL_WARP_WIDTH * 5) / 12);
  const height = Math.round((CANONICAL_WARP_HEIGHT * 5) / 12);
  const data = new Uint8ClampedArray(width * height * 4);
  const cx = Math.floor(width * (0.25 + ((seed * 23) % 50) / 100));
  const cy = Math.floor(height * (0.22 + ((seed * 37) % 32) / 100));
  const r0 = 50 + ((seed * 67) % 160);
  const g0 = 50 + ((seed * 113) % 160);
  const b0 = 50 + ((seed * 149) % 160);
  const borderPad = Math.max(4, Math.round(width * 0.04));
  const artXPad = Math.round(width * 0.07);
  const artYMin = Math.round(height * 0.11);
  const artYMax = Math.floor(height * 0.56);
  const wx = 0.09 + (seed % 4) * 0.045;
  const wy = 0.09 + ((seed >> 1) % 4) * 0.045;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const border = x < borderPad || x >= width - borderPad || y < borderPad || y >= height - borderPad;
      if (border) {
        data[idx] = 16;
        data[idx + 1] = 16;
        data[idx + 2] = 18;
      } else if (x >= artXPad && x <= width - artXPad && y >= artYMin && y <= artYMax) {
        const d = Math.hypot(x - cx, y - cy);
        const w = Math.sin(x * wx) * Math.cos(y * wy);
        const ring = Math.sin(d * 0.18 + seed);
        data[idx] = Math.max(0, Math.min(255, Math.round(r0 + w * 60 + ring * 35)));
        data[idx + 1] = Math.max(0, Math.min(255, Math.round(g0 - w * 50 + ring * 45)));
        data[idx + 2] = Math.max(0, Math.min(255, Math.round(b0 + ring * 60)));
      } else {
        data[idx] = 212;
        data[idx + 1] = 206;
        data[idx + 2] = 194;
      }
      data[idx + 3] = 255;
    }
  }
  return { data, width, height };
}

function buildMiniIndexes(cards: ReadonlyArray<{ name: string; setCode: string; collector: string; seed: number }>): {
  indexes: LoadedScannerIndexes;
  images: RgbaImageData[];
} {
  const n = cards.length;
  const scryfallIdBytes = new Uint8Array(n * 16);
  const oracleIdx = new Uint32Array(n);
  const artIdx = new Uint32Array(n);
  const setIdx = new Uint16Array(n);
  const releaseYear = new Uint16Array(n);
  const borderCode = new Uint8Array(n);
  const frameEra = new Uint8Array(n);
  const treatmentFlags = new Uint16Array(n);
  const priceUsdCents = new Uint32Array(n);
  const priceFoilCents = new Uint32Array(n);
  const priceEtchedCents = new Uint32Array(n);
  const collectorNumbers: string[] = [];
  const oracles = [];
  const vectors = new Int8Array(n * DEFAULT_ART_VECTOR_DIM);
  const repPrinting = new Uint32Array(n);
  const faceIndex = new Uint8Array(n);
  const images: RgbaImageData[] = [];

  const setMap = new Map<string, number>();
  const sets: ScannerPrintingsIndex['sets'] = [];

  for (let i = 0; i < n; i++) {
    const c = cards[i]!;
    let sIdx = setMap.get(c.setCode);
    if (sIdx === undefined) {
      sIdx = sets.length;
      setMap.set(c.setCode, sIdx);
      sets.push({
        setCode: c.setCode,
        setName: c.setCode.toUpperCase(),
        releaseYear: 2023,
        setTypeCode: SET_TYPE_CODE.masters,
      });
    }

    const hex = i.toString(16).padStart(4, '0');
    writeUuidBytes(`00000000-0000-4000-8000-00000000${hex}`, scryfallIdBytes, i * 16);
    oracles.push({
      oracleId: `20000000-0000-4000-8000-00000000${hex}`,
      name: c.name,
      flags: ORACLE_FLAG.COMMANDER_LEGAL,
    });
    oracleIdx[i] = i;
    artIdx[i] = i;
    setIdx[i] = sIdx;
    releaseYear[i] = 2023;
    borderCode[i] = BORDER_CODE.black;
    frameEra[i] = FRAME_ERA['2015'];
    treatmentFlags[i] = PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL;
    priceUsdCents[i] = 450;
    priceFoilCents[i] = 1100;
    priceEtchedCents[i] = 0xffffffff;
    collectorNumbers.push(c.collector);
    repPrinting[i] = i;

    const img = makeDistinctSyntheticCard(c.seed);
    images.push(img);
    vectors.set(computeDualCardDescriptorInt8(img), i * DEFAULT_ART_VECTOR_DIM);
  }

  const printingsIndex: ScannerPrintingsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    sets,
    oracles,
    scryfallIdBytes,
    oracleIdx,
    artIdx,
    setIdx,
    releaseYear,
    borderCode,
    frameEra,
    treatmentFlags,
    priceUsdCents,
    priceFoilCents,
    priceEtchedCents,
    collectorNumbers,
    artworkCount: n,
  };

  const artVectorsIndex: ScannerArtVectorsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    vectorDim: DEFAULT_ART_VECTOR_DIM,
    modelId: 'descriptor-dual-128d-v1',
    oracleIdx,
    representativePrintingIdx: repPrinting,
    faceIndex,
    vectors,
  };

  const setSymbolsIndex: ScannerSetSymbolsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    descriptorDim: DEFAULT_SET_SYMBOL_DIM,
    setCodes: sets.map((s) => s.setCode),
    descriptors: new Int8Array(sets.length * DEFAULT_SET_SYMBOL_DIM),
  };

  const indexes: LoadedScannerIndexes = {
    manifest: {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      version: 'test-v1',
      generatedAt: '2026-11-29T18:30:00.000Z',
      scryfallUpdatedAt: '2026-11-29T18:00:00.000Z',
      embedderModelId: 'descriptor-dual-128d-v1',
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      setSymbolDim: DEFAULT_SET_SYMBOL_DIM,
      counts: { oracles: n, printings: n, artworks: n, setSymbols: sets.length },
      files: {
        printings: { path: 'scanner-printings.bin', sha256: '', bytes: 0 },
        artVectors: { path: 'scanner-art-vectors.bin', sha256: '', bytes: 0 },
        setSymbols: { path: 'scanner-set-symbols.bin', sha256: '', bytes: 0 },
      },
    },
    printingsIndex,
    artVectorsIndex,
    setSymbolsIndex,
    fromCache: true,
    loadTimeMs: 0,
  };

  return { indexes, images };
}

describe('Phase 6: Physical Card Accuracy Benchmark Harness & Tuning Loop', () => {
  it('parses RFC-4180 benchmark CSV manifests with quoted commas, comments, and relative paths', () => {
    const specs = parseBenchmarkManifestCsv(
      SAMPLE_BENCHMARK_MANIFEST_CSV,
      '/tmp/bench-photos',
    );
    expect(specs.length).toBe(4);
    expect(specs[0]!.expectedName).toBe('Sol Ring');
    expect(specs[0]!.resolvedPath).toBe(path.resolve('/tmp/bench-photos', 'daylight/sol-ring-cmm-703.jpg'));
    expect(specs[1]!.expectedName).toBe("Atraxa, Praetors' Voice");
    expect(specs[1]!.conditionTag).toBe('dim-lamp');
    expect(specs[1]!.expectedArtStyle).toBe('Borderless');
    expect(specs[2]!.expectedSet).toBe('cmm');

    expect(() => parseBenchmarkManifestCsv('wrong_col,foo\na,b', '/tmp')).toThrow(
      /Benchmark CSV header must include/,
    );

    // Edge cases: comment-only/empty CSV, CRLF, escaped quotes "", default conditionTag, skipped blank rows, absolute paths
    expect(parseBenchmarkManifestCsv('# comment only\r\n\r\n', '/tmp')).toEqual([]);
    const absPath = path.resolve('/tmp/abs-card.jpg');
    const edgeSpecs = parseBenchmarkManifestCsv(
      `photo_path,expected_name,expected_set,expected_collector_number,cropped\r\n${absPath},"Card ""Quoted"", Name",cmm,12,yes\r\n,Missing Path,cmm,13,true\r\n`,
      '/tmp/base',
    );
    expect(edgeSpecs).toHaveLength(1);
    expect(edgeSpecs[0]!.expectedName).toBe('Card "Quoted", Name');
    expect(edgeSpecs[0]!.resolvedPath).toBe(absPath);
    expect(edgeSpecs[0]!.conditionTag).toBe('untagged');
    expect(edgeSpecs[0]!.cropped).toBe(true);
  });

  it('matches MDFC face names and normalized collector numbers accurately', () => {
    expect(cardNamesMatch('Valki, God of Lies // Tibalt, Cosmic Impostor', 'Valki, God of Lies')).toBe(true);
    expect(cardNamesMatch("Atraxa, Praetors' Voice", "atraxa, praetors' voice")).toBe(true);
    expect(cardNamesMatch('Lim-Dûl’s Vault', "Lim-Dul's Vault")).toBe(true);
    expect(cardNamesMatch('Sol Ring', null)).toBe(false);
    expect(cardNamesMatch('Sol Ring', 'Command Tower')).toBe(false);

    expect(printingMatchesExpected({ setCode: 'cmm', collectorNumber: '0328' }, 'CMM', '328')).toBe(true);
    expect(printingMatchesExpected({ setCode: 'cmm', collectorNumber: '703' }, 'cmm', '703')).toBe(true);
    expect(printingMatchesExpected({ setCode: 'cmm', collectorNumber: '703' }, 'cmm', '')).toBe(true);
    expect(printingMatchesExpected({ setCode: 'c21', collectorNumber: '263' }, 'cmm', '263')).toBe(false);
  });

  it('runs end-to-end ScannerWorkerController benchmark, flags out-of-index photos, and saves failure debug PNGs', async () => {
    const { indexes, images } = buildMiniIndexes([
      { name: 'Sol Ring', setCode: 'cmm', collector: '703', seed: 11 },
      { name: "Atraxa, Praetors' Voice", setCode: '2xm', collector: '190', seed: 29 },
      { name: 'Command Tower', setCode: 'cmm', collector: '705', seed: 47 },
      { name: 'Arcane Signet', setCode: 'eld', collector: '331', seed: 73 },
    ]);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'r99-bench-'));
    tempDirs.push(tmpDir);

    // Perturb card 1 slightly warm-tinted (should still pass 100%)
    const warmAtraxa: RgbaImageData = {
      width: images[1]!.width,
      height: images[1]!.height,
      data: new Uint8ClampedArray(images[1]!.data.length),
    };
    for (let i = 0; i < images[1]!.data.length; i += 4) {
      warmAtraxa.data[i] = Math.min(255, Math.round(images[1]!.data[i]! * 0.8 + 14));
      warmAtraxa.data[i + 1] = Math.min(255, Math.round(images[1]!.data[i + 1]! * 0.73 + 8));
      warmAtraxa.data[i + 2] = Math.min(255, Math.round(images[1]!.data[i + 2]! * 0.65 + 4));
      warmAtraxa.data[i + 3] = 255;
    }

    const specs: BenchmarkPhotoSpec[] = [
      {
        rowIndex: 1,
        photoPath: 'daylight/sol-ring.png',
        resolvedPath: 'daylight/sol-ring.png',
        expectedName: 'Sol Ring',
        expectedSet: 'cmm',
        expectedCollectorNumber: '703',
        conditionTag: 'daylight',
        expectedArtStyle: '',
        cropped: true,
      },
      {
        rowIndex: 2,
        photoPath: 'dim-lamp/atraxa.png',
        resolvedPath: 'dim-lamp/atraxa.png',
        expectedName: "Atraxa, Praetors' Voice",
        expectedSet: '2xm',
        expectedCollectorNumber: '190',
        conditionTag: 'dim-lamp',
        expectedArtStyle: '',
        cropped: true,
      },
      {
        rowIndex: 3,
        photoPath: 'daylight/missing-card.png',
        resolvedPath: 'daylight/missing-card.png',
        expectedName: 'Black Lotus',
        expectedSet: 'lea',
        expectedCollectorNumber: '232',
        conditionTag: 'daylight',
        expectedArtStyle: '',
        cropped: true,
      },
      {
        rowIndex: 4,
        photoPath: 'glare/intentional-miss.png',
        resolvedPath: 'glare/intentional-miss.png',
        expectedName: 'Arcane Signet',
        expectedSet: 'eld',
        expectedCollectorNumber: '331',
        conditionTag: 'glare-sleeves',
        expectedArtStyle: '',
        cropped: true,
      },
    ];

    const photoMap = new Map<string, RgbaImageData>([
      ['daylight/sol-ring.png', images[0]!],
      ['dim-lamp/atraxa.png', warmAtraxa],
      ['daylight/missing-card.png', images[2]!],
      // Feed Command Tower's pixels when Arcane Signet is expected to force a failure overlay export
      ['glare/intentional-miss.png', images[2]!],
    ]);

    const scorecard = await runScannerBenchmark({
      indexes,
      specs,
      enableOnnxModels: false,
      outDir: tmpDir,
      saveFailureOverlays: true,
      loadPhoto: async (s) => photoMap.get(s.photoPath)!,
    });

    expect(scorecard.totalPhotos).toBe(4);
    expect(scorecard.evaluatedInIndex).toBe(3);
    expect(scorecard.missingFromIndex).toBe(1);
    expect(scorecard.cardNameAccuracy).toBeCloseTo(2 / 3, 4);
    expect(scorecard.exactSetAccuracy).toBeCloseTo(2 / 3, 4);
    expect(scorecard.passes995Target).toBe(false);
    expect(scorecard.buckets.map((b) => b.bucket)).toEqual([
      'daylight',
      'dim-lamp',
      'glare-sleeves',
    ]);

    // Verify failure debug PNG artifacts were written for the missed photo
    const missEval = scorecard.evaluations[3]!;
    expect(missEval.nameCorrect).toBe(false);
    expect(missEval.debugFiles?.overlayPath).toBeDefined();
    expect(missEval.debugFiles?.normalizedPath).toBeDefined();
    expect(missEval.debugFiles?.collectorCropPath).toBeDefined();
    expect(existsSync(missEval.debugFiles!.overlayPath!)).toBe(true);
    expect(existsSync(missEval.debugFiles!.normalizedPath!)).toBe(true);
    expect(existsSync(missEval.debugFiles!.collectorCropPath!)).toBe(true);

    // Verify PNG magic signature on overlay image
    const overlayBytes = await readFile(missEval.debugFiles!.overlayPath!);
    expect(overlayBytes.subarray(0, 4).toString('hex')).toBe('89504e47');

    // Verify markdown & JSON reports write cleanly
    const { markdownPath, jsonPath } = await writeBenchmarkReports(tmpDir, scorecard);
    expect(existsSync(markdownPath)).toBe(true);
    expect(existsSync(jsonPath)).toBe(true);
    const md = await readFile(markdownPath, 'utf8');
    expect(md).toContain('Ripple99 Card Scanner — Accuracy Benchmark Scorecard');
    expect(md).toContain('Per-Condition Bucket Breakdown');
    expect(md).toContain('Tuning Recommendations');
  });

  it('produces actionable tuning recommendations for descriptor baseline misses, missing OCR, and false auto-locks', () => {
    const fakeEval = (overrides: Partial<BenchmarkPhotoEvaluation>): BenchmarkPhotoEvaluation => ({
      spec: {
        rowIndex: 1,
        photoPath: 'test.jpg',
        resolvedPath: 'test.jpg',
        expectedName: 'Sol Ring',
        expectedSet: 'cmm',
        expectedCollectorNumber: '703',
        conditionTag: 'multi-reprint',
        expectedArtStyle: '',
        cropped: false,
      },
      expectedInIndex: true,
      matched: true,
      predictedName: 'Sol Ring',
      predictedSet: 'c21',
      predictedCollectorNumber: '263',
      predictedTreatments: [],
      matchMethod: 'set-symbol-match',
      confidence: 0.97,
      autoLocked: true,
      needsSetDisambiguation: false,
      nameCorrect: true,
      artCorrect: true,
      setExactCorrect: false,
      setInTop3: true,
      falseAutoLock: true,
      latencyMs: 32,
      quality: null,
      quad: null,
      ...overrides,
    });

    const scorecard = aggregateBenchmarkScorecard(
      [
        fakeEval({}),
        fakeEval({
          predictedName: 'Arcane Signet',
          nameCorrect: false,
          artCorrect: false,
          setExactCorrect: false,
          setInTop3: false,
          falseAutoLock: false,
        }),
      ],
      {
        indexVersion: 'v1',
        embedderModelId: 'descriptor-dual-128d-v1',
        onnxVisionEnabled: false,
        onnxOcrEnabled: false,
      },
    );

    expect(scorecard.passes995Target).toBe(false);
    expect(scorecard.recommendations.some((r) => r.includes('vision-encoder-int8.onnx'))).toBe(true);
    expect(scorecard.recommendations.some((r) => r.includes('ocr-rec-int8.onnx'))).toBe(true);
    expect(scorecard.recommendations.some((r) => r.includes('False auto-lock rate'))).toBe(true);

    const md = formatBenchmarkReportMarkdown(scorecard);
    expect(md).toContain('NEEDS TUNING');

    // Edge cases: 100% passing run -> PASS, zero in-index photos -> 0 (no NaN), glare & guide-fallback recs
    const passCard = aggregateBenchmarkScorecard(
      [
        fakeEval({
          predictedSet: 'cmm',
          predictedCollectorNumber: '703',
          setExactCorrect: true,
          falseAutoLock: false,
        }),
      ],
      {
        indexVersion: 'v1',
        embedderModelId: 'mobileclip-s0-int8',
        onnxVisionEnabled: true,
        onnxOcrEnabled: true,
      },
    );
    expect(passCard.passes995Target).toBe(true);
    expect(formatBenchmarkReportMarkdown(passCard)).toContain('PASS');

    const emptyCard = aggregateBenchmarkScorecard([], {
      indexVersion: 'v1',
      embedderModelId: 'descriptor-dual-128d-v1',
      onnxVisionEnabled: false,
      onnxOcrEnabled: false,
    });
    expect(emptyCard.passes995Target).toBe(false);
    expect(emptyCard.cardNameAccuracy).toBe(0);
    expect(Number.isNaN(emptyCard.exactSetAccuracy)).toBe(false);

    const glareAndGuideCard = aggregateBenchmarkScorecard(
      [
        fakeEval({
          nameCorrect: false,
          artCorrect: false,
          setExactCorrect: false,
          falseAutoLock: false,
          quality: {
            sharpness: 200,
            glareRatio: 0.25,
            meanLuminance: 140,
            hasHeavyGlare: true,
            isTooDark: false,
            isBlurry: false,
            hint: 'reduce-glare',
          },
          quad: {
            topLeft: { x: 0, y: 0 },
            topRight: { x: 100, y: 0 },
            bottomRight: { x: 100, y: 140 },
            bottomLeft: { x: 0, y: 140 },
            score: 0.2,
            isGuideFallback: true,
          },
        }),
      ],
      {
        indexVersion: 'v1',
        embedderModelId: 'mobileclip-s0-int8',
        onnxVisionEnabled: true,
        onnxOcrEnabled: true,
      },
    );
    expect(glareAndGuideCard.recommendations.some((r) => r.toLowerCase().includes('glare'))).toBe(true);
    expect(glareAndGuideCard.recommendations.some((r) => r.toLowerCase().includes('quad') || r.toLowerCase().includes('guide'))).toBe(true);
  });
});
