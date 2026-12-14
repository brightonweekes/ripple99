import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  assessFrameQuality,
  computeGuideRect,
  detectCardQuad,
  normalizeCardLighting,
  smoothCardQuad,
  warpCardPerspective,
} from '../scanner/cardGeometry.js';
import {
  decodeBatchedCtcLogitsToTexts,
  decodeCtcLogitsToText,
  parseCollectorLineTokens,
} from '../scanner/ocrPostProcess.js';
import {
  alignOcrAlphabetToVocab,
  batchOcrCropsToNchwFloat32,
  batchRgbaToVisionNchwFloat32,
  DEFAULT_OCR_MODEL_PROFILE,
  extractBatchedVisionEmbeddingsFromTensor,
  extractVisionEmbeddingFromTensor,
  parseOcrDictionaryText,
  prepareOcrCropForRecognition,
  projectEmbeddingDeterministic,
  resolveVisionModelProfile,
  rgbaToOcrNchwFloat32,
  rgbaToVisionNchwFloat32,
  selectVisionOutputTensor,
  VISION_MODEL_PROFILES,
  type ScannerModelsManifest,
} from '../scanner/onnxModels.js';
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
import { resolveCardAndPrinting } from '../scanner/setDisambiguator.js';
import { buildScannerLookupTables, findBestArtworkForOracle } from '../scanner/vectorSearch.js';
import type { RgbaImageData } from '../scanner/visualDescriptor.js';
import type { LoadedScannerIndexes } from '../types/scanner.js';
import {
  ScannerWorkerController,
  type ScannerWorkerResponse,
} from '../workers/scannerWorker.js';

function makeSparseTextStrip(
  width: number,
  height: number,
  textX0: number,
  textX1: number,
  textY0: number,
  textY1: number,
  bgRgb: readonly [number, number, number] = [235, 228, 214],
  fgRgb: readonly [number, number, number] = [22, 22, 22],
): RgbaImageData {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBox = x >= textX0 && x <= textX1 && y >= textY0 && y <= textY1;
      const isStroke = inBox && ((x - textX0) % 4 < 2 || y === textY0 || y === textY1);
      const rgb = isStroke ? fgRgb : bgRgb;
      const off = (y * width + x) * 4;
      data[off] = rgb[0];
      data[off + 1] = rgb[1];
      data[off + 2] = rgb[2];
      data[off + 3] = 255;
    }
  }
  return { data, width, height };
}

function makeMonoRedCard(width = 180, height = 252, lumScale = 1): RgbaImageData {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const yn = y / height;
    for (let x = 0; x < width; x++) {
      const xn = x / width;
      const isBorder = xn < 0.05 || xn > 0.95 || yn < 0.04 || yn > 0.96;
      const isTextBox = xn > 0.1 && xn < 0.9 && yn > 0.58 && yn < 0.88;
      let r = 200;
      let g = 58;
      let b = 46;
      if (isBorder) {
        r = 18;
        g = 18;
        b = 20;
      } else if (isTextBox) {
        // Neutral parchment text box with sharp horizontal text bars
        const isLine = Math.floor(yn * 50) % 2 === 0;
        r = isLine ? 35 : 220;
        g = isLine ? 34 : 214;
        b = isLine ? 32 : 202;
      }
      const off = (y * width + x) * 4;
      data[off] = Math.round(r * lumScale);
      data[off + 1] = Math.round(g * lumScale);
      data[off + 2] = Math.round(b * lumScale);
      data[off + 3] = 255;
    }
  }
  return { data, width, height };
}

function makeCtcLogitsForString(
  text: string,
  alphabet: readonly string[],
  useSpaceChar = true,
): { logits: Float32Array; timeSteps: number; vocabSize: number } {
  const vocabSize = alphabet.length + (useSpaceChar ? 2 : 1);
  const effective = alignOcrAlphabetToVocab(alphabet, vocabSize, useSpaceChar);
  const charToIdx = new Map<string, number>();
  effective.forEach((ch, idx) => charToIdx.set(ch, idx + 1));

  // Emit [blank, ch, blank, ch, ...] so consecutive identical characters never collapse
  const seq: number[] = [];
  for (const ch of text) {
    seq.push(0);
    seq.push(charToIdx.get(ch) ?? 0);
  }
  seq.push(0);

  const timeSteps = seq.length;
  const logits = new Float32Array(timeSteps * vocabSize);
  const bgProb = (1 - 0.99) / Math.max(1, vocabSize - 1);
  for (let t = 0; t < timeSteps; t++) {
    const off = t * vocabSize;
    logits.fill(bgProb, off, off + vocabSize);
    logits[off + seq[t]!] = 0.99;
  }
  return { logits, timeSteps, vocabSize };
}

describe('ONNX Vision & Mobile OCR Pipeline — Models, Lighting Resilience & Cascaded Inference', () => {
  it('resolves vision model profiles, extracts 2D/3D-ViT/4D-CNN embeddings, and runs fast cached projection', () => {
    const mcFp16 = resolveVisionModelProfile('mobileclip-s0-fp16-v1');
    expect(mcFp16.inputSize).toBe(256);
    expect(mcFp16.mean).toEqual([0, 0, 0]);

    const dino = resolveVisionModelProfile('dinov2-small-int8-v1');
    expect(dino.inputSize).toBe(224);
    expect(dino.pooling).toBe('cls-mean');

    // Manifest overrides take precedence cleanly
    const manifest: ScannerModelsManifest = {
      schemaVersion: 1,
      generatedAt: '2026-12-08T00:00:00.000Z',
      vision: {
        path: 'models/vision-encoder-int8.onnx',
        modelId: 'custom-clip-v2',
        label: 'Custom CLIP',
        inputSize: 288,
        mean: [0.5, 0.5, 0.5],
        std: [0.5, 0.5, 0.5],
        preferredOutputName: 'image_embeds',
        pooling: 'pooled',
      },
    };
    const resolvedManifest = resolveVisionModelProfile('custom-clip-v2', manifest);
    expect(resolvedManifest.inputSize).toBe(288);
    expect(resolvedManifest.label).toBe('Custom CLIP');

    // 3D ViT `[1, 5, 4]` output -> fuses [CLS] with mean of 4 spatial patch tokens
    const vitOut = new Float32Array([
      1, 0, 0, 0, // CLS
      0, 1, 0, 0, // patch 1
      0, 1, 0, 0, // patch 2
      0, 1, 0, 0, // patch 3
      0, 1, 0, 0, // patch 4
    ]);
    const vitEmb = extractVisionEmbeddingFromTensor({ data: vitOut, dims: [1, 5, 4] }, 'cls-mean');
    expect(vitEmb).not.toBeNull();
    expect(vitEmb!.length).toBe(4);
    expect(vitEmb![0]!).toBeGreaterThan(vitEmb![1]!); // CLS weighted 0.65 vs patch mean 0.35
    expect(vitEmb![1]!).toBeGreaterThan(0.3);

    // 4D CNN `[1, 2, 2, 2]` -> Global Average Pooling
    const cnnOut = new Float32Array([
      2, 2, 2, 2, // channel 0 mean = 2
      0, 0, 0, 0, // channel 1 mean = 0
    ]);
    const cnnEmb = extractVisionEmbeddingFromTensor({ data: cnnOut, dims: [1, 2, 2, 2] }, 'auto');
    expect(cnnEmb![0]).toBeCloseTo(1, 4);
    expect(cnnEmb![1]).toBeCloseTo(0, 4);

    // Output selector prioritizes `image_embeds` over raw hidden states
    const picked = selectVisionOutputTensor(
      {
        last_hidden_state: { data: vitOut, dims: [1, 5, 4] },
        image_embeds: { data: new Float32Array([0.5, 0.5]), dims: [1, 2] },
      },
      ['last_hidden_state', 'image_embeds'],
    );
    expect(picked?.dims).toEqual([1, 2]);

    // Cached Rademacher projection is deterministic and ultra-fast (< 15 ms for 100 calls)
    const raw512 = Float32Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.13));
    const p1 = projectEmbeddingDeterministic(raw512, 128);
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) {
      projectEmbeddingDeterministic(raw512, 128);
    }
    const elapsed = performance.now() - t0;
    const p2 = projectEmbeddingDeterministic(raw512, 128);
    expect(Array.from(p1)).toEqual(Array.from(p2));
    expect(elapsed).toBeLessThan(25);

    // Unconditional CI coverage for rgbaToVisionNchwFloat32, batchRgbaToVisionNchwFloat32,
    // extractBatchedVisionEmbeddingsFromTensor, and invalid/fallback model profiles
    const clipProfile = resolveVisionModelProfile('mobileclip-s0-fp16');
    const tinyA = makeMonoRedCard(64, 90, 1);
    const tinyB = makeMonoRedCard(64, 90, 0.5);
    const singleA = rgbaToVisionNchwFloat32(tinyA, clipProfile);
    const singleB = rgbaToVisionNchwFloat32(tinyB, clipProfile);
    const batched = batchRgbaToVisionNchwFloat32([tinyA, tinyB], clipProfile);
    expect(Array.from(batched.subarray(0, singleA.length))).toEqual(Array.from(singleA));
    expect(Array.from(batched.subarray(singleA.length))).toEqual(Array.from(singleB));

    const batchedOut = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]);
    const extracted = extractBatchedVisionEmbeddingsFromTensor({ data: batchedOut, dims: [2, 4] }, 2, 'auto');
    expect(extracted).toHaveLength(2);
    expect(extracted![0]![0]).toBeCloseTo(1, 5);
    expect(extracted![1]![1]).toBeCloseTo(1, 5);
    expect(extractBatchedVisionEmbeddingsFromTensor({ data: batchedOut, dims: [2, 4] }, 0, 'auto')).toBeNull();
    expect(extractVisionEmbeddingFromTensor({ data: new Uint8Array([1, 2]), dims: [1, 2] }, 'auto')).toBeNull();
    expect(resolveVisionModelProfile('unknown-custom-model').inputSize).toBeGreaterThanOrEqual(64);
  });

  it('tight-crops sparse OCR strips, packs batched NCHW tensors, and restores spaces in PP-OCR CTC output', () => {
    // Short title occupying only left 35% of a wide 260x44 strip
    const sparse = makeSparseTextStrip(260, 44, 14, 104, 12, 32);
    const tightened = prepareOcrCropForRecognition(sparse, { tightenBounds: true });
    expect(tightened.width).toBeLessThan(150);
    expect(tightened.width).toBeGreaterThan(85);
    expect(tightened.height).toBeLessThan(44);

    // Bilinear NCHW packing produces valid `[-1, 1]` range values with dynamic width
    const single = rgbaToOcrNchwFloat32(tightened, DEFAULT_OCR_MODEL_PROFILE);
    expect(single.height).toBe(48);
    expect(single.width).toBeGreaterThanOrEqual(32);
    expect(single.width).toBeLessThanOrEqual(320);

    // Batched packing aligns two different-width crops to the wider crop's width
    const wider = makeSparseTextStrip(240, 36, 10, 210, 8, 28);
    const batched = batchOcrCropsToNchwFloat32([tightened, wider], DEFAULT_OCR_MODEL_PROFILE);
    expect(batched.batchSize).toBe(2);
    expect(batched.tensor.length).toBe(2 * 3 * 48 * batched.width);

    // Dictionary parsing + space-char alignment (`vocabSize = dict.length + 2`)
    const dict = parseOcrDictionaryText('0\n1\n2\n3\n8\nC\nE\nM\nN\nR\nS\nU\ng\ni\nl\nn\no\n');
    const ctcTitle = makeCtcLogitsForString('Sol Ring', dict, true);
    const decoded = decodeCtcLogitsToText(
      ctcTitle.logits,
      ctcTitle.timeSteps,
      ctcTitle.vocabSize,
      dict,
      { useSpaceChar: true },
    );
    expect(decoded.text).toBe('Sol Ring');
    expect(decoded.confidence).toBeGreaterThan(0.95);

    // Batched CTC decoding decodes 2 stacked collector lines cleanly
    const ctcLine1 = makeCtcLogitsForString('0328 U', dict, true);
    const ctcLine2 = makeCtcLogitsForString('CMM EN', dict, true);
    // Pad shorter line to same timeSteps for batching
    const maxT = Math.max(ctcLine1.timeSteps, ctcLine2.timeSteps);
    const vSize = ctcLine1.vocabSize;
    const batchLogits = new Float32Array(2 * maxT * vSize);
    batchLogits.set(ctcLine1.logits, 0);
    batchLogits.set(ctcLine2.logits, maxT * vSize);

    const batchDec = decodeBatchedCtcLogitsToTexts(batchLogits, 2, maxT, vSize, dict, true);
    expect(batchDec[0]?.text).toBe('0328 U');
    expect(batchDec[1]?.text).toBe('CMM EN');

    // Collector token parser handles glued rarity (`0328U`) and hyphenated The List numbers (`C19-221`)
    const glued = parseCollectorLineTokens('0328U\nCMM ★ EN');
    expect(glued.collectorNumberCandidates).toContain('328');
    expect(glued.setCodeCandidates).toContain('cmm');
    expect(glued.foilHint).toBe('foil');

    const theList = parseCollectorLineTokens('C19-221\nPLST • EN');
    expect(theList.collectorNumberCandidates).toContain('c19-221');
    expect(theList.setCodeCandidates).toContain('plst');
  });

  it('passes sharp dim-lamp cards, detects colored sleeves on equal-luminance tables, and preserves Mono-Red chroma', () => {
    // 1. Sharp dim-lamp card (meanLum ~45) MUST NOT be falsely flagged blurry thanks to exposure-normalized sharpness!
    const dimRedCard = makeMonoRedCard(240, 336, 0.38);
    const dimQuality = assessFrameQuality(dimRedCard, { x: 0, y: 0, width: 240, height: 336 });
    expect(dimQuality.meanLuminance).toBeGreaterThan(24);
    expect(dimQuality.meanLuminance).toBeLessThan(65);
    expect(dimQuality.isTooDark).toBe(false);
    expect(dimQuality.isBlurry).toBe(false);

    // 2. Multi-channel quad detection: bright red sleeve `(190, 42, 42)` (lum ~86) over
    //    equal-luminance green playmat `(42, 118, 42)` (lum ~86 -> ZERO grayscale edge contrast!)
    const fw = 400;
    const fh = 520;
    const guide = computeGuideRect(fw, fh);
    const sceneData = new Uint8Array(fw * fh * 4);
    const cardX0 = Math.round(guide.x + 8);
    const cardY0 = Math.round(guide.y + 6);
    const cardX1 = Math.round(guide.x + guide.width - 8);
    const cardY1 = Math.round(guide.y + guide.height - 6);
    for (let y = 0; y < fh; y++) {
      for (let x = 0; x < fw; x++) {
        const inside = x >= cardX0 && x <= cardX1 && y >= cardY0 && y <= cardY1;
        const off = (y * fw + x) * 4;
        sceneData[off] = inside ? 190 : 42;
        sceneData[off + 1] = inside ? 42 : 118;
        sceneData[off + 2] = inside ? 42 : 42;
        sceneData[off + 3] = 255;
      }
    }
    const detected = detectCardQuad({ data: sceneData, width: fw, height: fh }, guide);
    expect(detected.isGuideFallback).toBe(false);
    expect(Math.abs(detected.topLeft.x - cardX0)).toBeLessThan(12);
    expect(Math.abs(detected.bottomRight.y - cardY1)).toBeLessThan(12);

    // 3. Neutral-pixel white balance preserves authentic Mono-Red card hue (doesn't turn Red cards gray!)
    const redCard = makeMonoRedCard(CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT, 1);
    const normRed = normalizeCardLighting(redCard, { claheStrength: 0.2 });
    // Sample red border-interior frame region (top-left of art/frame)
    let rSum = 0;
    let bSum = 0;
    let cnt = 0;
    for (let y = 80; y < 220; y += 4) {
      for (let x = 40; x < 320; x += 4) {
        const off = (y * CANONICAL_WARP_WIDTH + x) * 4;
        rSum += normRed.data[off]!;
        bSum += normRed.data[off + 2]!;
        cnt++;
      }
    }
    expect(rSum / cnt - bSum / cnt).toBeGreaterThan(80);
  });

  it('executes smart cascaded ONNX Vision + batched dual-line OCR and OCR-guided Oracle artwork rescue in ScannerWorkerController', async () => {
    // Build a 3-card fixture where Sol Ring has 2 identical-art printings (c21 #263 vs cmm #328)
    // and Rhystic Study is a unique printing
    const uuids = [
      '00000000-0000-4000-8000-000000000011',
      '00000000-0000-4000-8000-000000000012',
      '00000000-0000-4000-8000-000000000013',
    ];
    const scryfallIdBytes = new Uint8Array(uuids.length * 16);
    uuids.forEach((u, i) => writeUuidBytes(u, scryfallIdBytes, i * 16));

    const printingsIndex: ScannerPrintingsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      sets: [
        { setCode: 'c21', setName: 'Commander 2021', releaseYear: 2021, setTypeCode: 4 },
        { setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 },
        { setCode: 'pcy', setName: 'Prophecy', releaseYear: 2000, setTypeCode: 2 },
      ],
      oracles: [
        { oracleId: '10000000-0000-4000-8000-000000000011', name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL },
        { oracleId: '10000000-0000-4000-8000-000000000012', name: 'Rhystic Study', flags: ORACLE_FLAG.COMMANDER_LEGAL },
      ],
      scryfallIdBytes,
      oracleIdx: new Uint32Array([0, 0, 1]),
      artIdx: new Uint32Array([0, 0, 1]),
      setIdx: new Uint16Array([0, 1, 2]),
      releaseYear: new Uint16Array([2021, 2023, 2000]),
      borderCode: new Uint8Array([BORDER_CODE.black, BORDER_CODE.black, BORDER_CODE.black]),
      frameEra: new Uint8Array([FRAME_ERA['2015'], FRAME_ERA['2015'], FRAME_ERA['1997']]),
      treatmentFlags: new Uint16Array([
        PRINTING_FLAG.HAS_NONFOIL,
        PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL,
        PRINTING_FLAG.HAS_NONFOIL,
      ]),
      priceUsdCents: new Uint32Array([usdToPriceCents(1.2), usdToPriceCents(1.5), usdToPriceCents(42)]),
      priceFoilCents: new Uint32Array([PRICE_CENTS_UNKNOWN, usdToPriceCents(3.5), PRICE_CENTS_UNKNOWN]),
      priceEtchedCents: new Uint32Array(3).fill(PRICE_CENTS_UNKNOWN),
      collectorNumbers: ['263', '328', '45'],
      artworkCount: 2,
    };

    // Orthogonal 512-dim raw vision embeddings projected identically via `projectEmbeddingDeterministic`
    const rawSol = new Float32Array(512);
    const rawRhystic = new Float32Array(512);
    for (let i = 0; i < 256; i++) rawSol[i] = 1;
    for (let i = 256; i < 512; i++) rawRhystic[i] = 1;

    const artVectors = new Int8Array(2 * DEFAULT_ART_VECTOR_DIM);
    artVectors.set(quantizeUnitVectorToInt8(projectEmbeddingDeterministic(rawSol, DEFAULT_ART_VECTOR_DIM)), 0);
    artVectors.set(
      quantizeUnitVectorToInt8(projectEmbeddingDeterministic(rawRhystic, DEFAULT_ART_VECTOR_DIM)),
      DEFAULT_ART_VECTOR_DIM,
    );

    const artVectorsIndex: ScannerArtVectorsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      modelId: 'mobileclip-s0-fp16-v1',
      oracleIdx: new Uint32Array([0, 1]),
      representativePrintingIdx: new Uint32Array([0, 2]),
      faceIndex: new Uint8Array([0, 0]),
      vectors: artVectors,
    };
    const setSymbolsIndex: ScannerSetSymbolsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      descriptorDim: DEFAULT_SET_SYMBOL_DIM,
      setCodes: [],
      descriptors: new Int8Array(0),
    };
    const manifest: ScannerManifest = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      version: 'onnx-worker-test-v1',
      generatedAt: '2026-12-08T00:00:00.000Z',
      scryfallUpdatedAt: '2026-12-08T00:00:00.000Z',
      embedderModelId: 'mobileclip-s0-fp16-v1',
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      setSymbolDim: DEFAULT_SET_SYMBOL_DIM,
      counts: { oracles: 2, printings: 3, artworks: 2, setSymbols: 0 },
      files: {
        printings: { path: 'scanner-printings.bin', sha256: 'a', bytes: 1 },
        artVectors: { path: 'scanner-art-vectors.bin', sha256: 'b', bytes: 1 },
        setSymbols: { path: 'scanner-set-symbols.bin', sha256: 'c', bytes: 1 },
      },
    };
    const loaded: LoadedScannerIndexes = {
      manifest,
      printingsIndex,
      artVectorsIndex,
      setSymbolsIndex,
      fromCache: true,
      loadTimeMs: 2,
    };

    // Test 1: OCR-guided Oracle artwork rescue when global art hits missed the true card
    const tables = buildScannerLookupTables(printingsIndex, setSymbolsIndex);
    const queryRhystic = l2NormalizeInPlace(
      projectEmbeddingDeterministic(rawRhystic, DEFAULT_ART_VECTOR_DIM),
    );
    const rescuedArt = findBestArtworkForOracle(queryRhystic, 1, artVectorsIndex, tables);
    expect(rescuedArt?.artIdx).toBe(1);
    expect(rescuedArt!.score).toBeGreaterThan(0.95);

    const fakeWrongGlobalHits = {
      hits: [
        { artIdx: 0, oracleIdx: 0, representativePrintingIdx: 0, faceIndex: 0, score: 0.62 },
      ],
      margin: 0.62,
      elapsedMs: 1,
    };
    const cardImg = makeMonoRedCard(CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT);
    const rescuedRes = resolveCardAndPrinting(
      {
        artworkSearch: fakeWrongGlobalHits,
        warpedCard: cardImg,
        normalizedCard: cardImg,
        queryVector: queryRhystic,
        artVectorsIndex,
        titleOcrText: 'Rhystic Study',
        titleOcrConfidence: 0.96,
      },
      printingsIndex,
      setSymbolsIndex,
      tables,
    );
    expect(rescuedRes?.primary.name).toBe('Rhystic Study');
    expect(rescuedRes?.primary.setCode).toBe('pcy');

    // Test 2: Full ScannerWorkerController with mocked ONNX Vision & Batched OCR sessions
    const dictChars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz★'.split('');
    const dictText = dictChars.join('\n') + '\n';
    let currentVisionRaw = rawRhystic;
    let ocrRunCalls = 0;
    let ocrBatchCalls = 0;

    const fakeVisionSession = {
      inputNames: ['pixel_values'],
      outputNames: ['image_embeds'],
      run: vi.fn(async () => ({
        image_embeds: { data: currentVisionRaw, dims: [1, 512] },
      })),
      release: vi.fn(async () => {}),
    };

    const fakeOcrSession = {
      inputNames: ['x'],
      outputNames: ['fetch_name_0'],
      run: vi.fn(async (feeds: Record<string, { dims: number[] }>) => {
        ocrRunCalls++;
        const tensor = feeds['x']!;
        const batchSize = tensor.dims[0]!;
        if (batchSize === 2) {
          ocrBatchCalls++;
          const line1 = makeCtcLogitsForString('0328 U', dictChars, true);
          const line2 = makeCtcLogitsForString('CMM ★ EN', dictChars, true);
          const maxT = Math.max(line1.timeSteps, line2.timeSteps);
          const v = line1.vocabSize;
          const out = new Float32Array(2 * maxT * v);
          out.set(line1.logits, 0);
          out.set(line2.logits, maxT * v);
          return { fetch_name_0: { data: out, dims: [2, maxT, v] } };
        }
        const single = makeCtcLogitsForString('Sol Ring', dictChars, true);
        return { fetch_name_0: { data: single.logits, dims: [1, single.timeSteps, single.vocabSize] } };
      }),
      release: vi.fn(async () => {}),
    };

    let sessionCreateIdx = 0;
    const fakeOrt = {
      Tensor: class FakeTensor {
        constructor(
          public type: string,
          public data: Float32Array,
          public dims: number[],
        ) {}
      },
      InferenceSession: {
        create: vi.fn(async () => {
          sessionCreateIdx++;
          return sessionCreateIdx === 1 ? fakeVisionSession : fakeOcrSession;
        }),
      },
    };

    const posted: ScannerWorkerResponse[] = [];
    const controller = new ScannerWorkerController(
      (msg) => posted.push(msg),
      {
        syncAssets: async () => loaded,
        loadRuntime: async () => ({
          ort: fakeOrt as unknown as Awaited<ReturnType<typeof import('../scanner/lazyScannerRuntime.js').loadOnnxRuntime>>['ort'],
          executionProviders: ['webgpu', 'wasm'],
          wasmPaths: '/scanner-data/wasm/',
        }),
        fetchModel: async (rel) => {
          if (rel.endsWith('ocr-dict.txt')) {
            return { buffer: new TextEncoder().encode(dictText).buffer, fromCache: true };
          }
          if (rel.endsWith('models-manifest.json')) {
            throw new Error('no manifest override');
          }
          return { buffer: new ArrayBuffer(16), fromCache: true };
        },
      },
    );

    await controller.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: true });
    const ready = posted.find((m) => m.type === 'SCANNER_READY');
    expect(ready?.type === 'SCANNER_READY' && ready.onnxVisionEnabled).toBe(true);
    expect(ready?.type === 'SCANNER_READY' && ready.onnxOcrEnabled).toBe(true);
    expect(ready?.type === 'SCANNER_READY' && ready.executionProvider).toBe('webgpu');

    // A) Live video frame of unique printing (`Rhystic Study`) with super-confident neural Vision:
    //    Smart cascade MUST skip OCR completely (0 OCR calls!) for minimum mobile latency!
    currentVisionRaw = rawRhystic;
    ocrRunCalls = 0;
    posted.length = 0;
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 1,
      width: cardImg.width,
      height: cardImg.height,
      rgbaBuffer: new Uint8Array(cardImg.data).buffer,
      guideRect: { x: 0, y: 0, width: cardImg.width, height: cardImg.height },
      isStaticImage: false,
    });
    expect(ocrRunCalls).toBe(0);

    // B) Live video frame of multi-reprint (`Sol Ring`) with confident Vision:
    //    Smart cascade skips Title OCR and runs ONE batched dual-line Collector OCR (`batchSize=2`)
    //    to lock exact set `CMM #328` (foil) cleanly!
    currentVisionRaw = rawSol;
    ocrRunCalls = 0;
    ocrBatchCalls = 0;
    posted.length = 0;
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 2,
      width: cardImg.width,
      height: cardImg.height,
      rgbaBuffer: new Uint8Array(cardImg.data).buffer,
      guideRect: { x: 0, y: 0, width: cardImg.width, height: cardImg.height },
      isStaticImage: true,
    });
    expect(ocrBatchCalls).toBe(1);
    const solFrame = posted.find(
      (m): m is Extract<ScannerWorkerResponse, { type: 'SCANNER_FRAME_RESULT' }> =>
        m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 2,
    );
    expect(solFrame?.result?.primary.name).toBe('Sol Ring');
    expect(solFrame?.result?.primary.setCode).toBe('cmm');
    expect(solFrame?.result?.primary.collectorNumber).toBe('328');
    expect(solFrame?.result?.primary.suggestedFinish).toBe('foil');
    expect(solFrame?.result?.autoLocked).toBe(true);
    expect(solFrame?.stageTimingMs).toBeDefined();

    await controller.handleMessage({ type: 'DISPOSE_SCANNER' });
  });

  it('verifies provisioned local ONNX Vision & OCR models when present in public/scanner-data/models/', async () => {
    const visionPath = path.resolve(process.cwd(), 'public/scanner-data/models/vision-encoder-int8.onnx');
    const ocrPath = path.resolve(process.cwd(), 'public/scanner-data/models/ocr-rec-int8.onnx');
    const dictPath = path.resolve(process.cwd(), 'public/scanner-data/models/ocr-dict.txt');
    if (!existsSync(visionPath) || !existsSync(ocrPath) || !existsSync(dictPath)) {
      return; // Cleanly skipped in CI where git-ignored ONNX binaries aren't present
    }

    const ort = await import('onnxruntime-web');
    const visionSession = await ort.InferenceSession.create(readFileSync(visionPath), {
      executionProviders: ['wasm'],
    });
    const cardA = makeMonoRedCard(CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT, 1);
    const cardADim = makeMonoRedCard(CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT, 0.45);
    const profile = VISION_MODEL_PROFILES['mobileclip-s0-fp16']!;

    const embed = async (img: RgbaImageData) => {
      const td = rgbaToVisionNchwFloat32(img, profile);
      const out = await visionSession.run({
        [visionSession.inputNames[0]!]: new ort.Tensor('float32', td, [
          1,
          3,
          profile.inputSize,
          profile.inputSize,
        ]),
      });
      return extractVisionEmbeddingFromTensor(
        selectVisionOutputTensor(
          out as unknown as Record<string, { data: unknown; dims?: readonly number[] }>,
          visionSession.outputNames,
          profile.preferredOutputName,
        )!,
        profile.pooling,
      )!;
    };

    const embClean = await embed(cardA);
    const embDim = await embed(normalizeCardLighting(cardADim, { claheStrength: 0.15 }));
    let cosine = 0;
    for (let i = 0; i < embClean.length; i++) cosine += embClean[i]! * embDim[i]!;
    expect(cosine).toBeGreaterThan(0.92);

    // Verify batched tensor packing & batched embedding extraction match single-frame math identically
    const singleA = rgbaToVisionNchwFloat32(cardA, profile);
    const singleB = rgbaToVisionNchwFloat32(cardADim, profile);
    const batched = batchRgbaToVisionNchwFloat32([cardA, cardADim], profile);
    expect(Array.from(batched.subarray(0, singleA.length))).toEqual(Array.from(singleA));
    expect(Array.from(batched.subarray(singleA.length))).toEqual(Array.from(singleB));

    const batchedOut = new Float32Array(embClean.length * 2);
    batchedOut.set(embClean, 0);
    batchedOut.set(embDim, embClean.length);
    const extracted = extractBatchedVisionEmbeddingsFromTensor(
      { data: batchedOut, dims: [2, embClean.length] },
      2,
      'auto',
    );
    expect(extracted).toHaveLength(2);
    expect(extracted![0]![0]).toBeCloseTo(embClean[0]!, 5);
    expect(extracted![1]![0]).toBeCloseTo(embDim[0]!, 5);

    await visionSession.release?.();
  });

  it('serializes Vision and OCR InferenceSession.create() calls and preserves root-cause WASM init errors', async () => {
    const idBytes = new Uint8Array(16);
    writeUuidBytes('a1b2c3d4-e5f6-4789-abcd-012345678901', idBytes, 0);
    const printingsIndex: ScannerPrintingsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      sets: [{ setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 }],
      oracles: [{ oracleId: '11111111-1111-4111-8111-111111111111', name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL }],
      scryfallIdBytes: idBytes,
      oracleIdx: new Uint32Array([0]),
      artIdx: new Uint32Array([0]),
      setIdx: new Uint16Array([0]),
      releaseYear: new Uint16Array([2023]),
      borderCode: new Uint8Array([BORDER_CODE.black]),
      frameEra: new Uint8Array([FRAME_ERA['2015']]),
      treatmentFlags: new Uint16Array([PRINTING_FLAG.HAS_NONFOIL]),
      priceUsdCents: new Uint32Array([150]),
      priceFoilCents: new Uint32Array([PRICE_CENTS_UNKNOWN]),
      priceEtchedCents: new Uint32Array([PRICE_CENTS_UNKNOWN]),
      collectorNumbers: ['328'],
      artworkCount: 1,
    };
    const artVectorsIndex: ScannerArtVectorsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: 4,
      modelId: 'mobileclip-s0-fp16-v1',
      oracleIdx: new Uint32Array([0]),
      representativePrintingIdx: new Uint32Array([0]),
      faceIndex: new Uint8Array([0]),
      vectors: new Int8Array([127, 0, 0, 0]),
    };
    const setSymbolsIndex: ScannerSetSymbolsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      descriptorDim: 4,
      setCodes: ['cmm'],
      descriptors: new Int8Array([127, 0, 0, 0]),
    };
    const loaded: LoadedScannerIndexes = {
      manifest: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        version: 'v-serial-test',
        generatedAt: '2026-12-08T00:00:00.000Z',
        scryfallUpdatedAt: '2026-12-08T00:00:00.000Z',
        embedderModelId: 'mobileclip-s0-fp16-v1',
        vectorDim: 4,
        setSymbolDim: 4,
        counts: { oracles: 1, printings: 1, artworks: 1, setSymbols: 1 },
        files: {
          printings: { path: 'scanner-printings.bin', sha256: 'a', bytes: 1 },
          artVectors: { path: 'scanner-art-vectors.bin', sha256: 'b', bytes: 1 },
          setSymbols: { path: 'scanner-set-symbols.bin', sha256: 'c', bytes: 1 },
        },
      },
      printingsIndex,
      artVectorsIndex,
      setSymbolsIndex,
      fromCache: true,
      loadTimeMs: 1,
    };

    // Case 1: OCR downloads faster than Vision, yet Vision session MUST initialize first
    // and never concurrently with OCR (preventing ORT's "multiple calls to initWasm()").
    let activeCreates = 0;
    let maxConcurrentCreates = 0;
    const createdModelTags: number[] = [];
    const fakeOrtSerial = {
      Tensor: class {},
      InferenceSession: {
        create: vi.fn(async (buf: ArrayBuffer) => {
          activeCreates++;
          maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
          const tag = new Uint8Array(buf)[0] ?? 0;
          createdModelTags.push(tag);
          await Promise.resolve();
          await Promise.resolve();
          activeCreates--;
          return { inputNames: ['x'], outputNames: ['y'], run: vi.fn(async () => ({})) };
        }),
      },
    };

    const posted1: ScannerWorkerResponse[] = [];
    const controller1 = new ScannerWorkerController((msg) => posted1.push(msg), {
      syncAssets: async () => loaded,
      loadRuntime: async () => ({
        ort: fakeOrtSerial as unknown as Awaited<
          ReturnType<typeof import('../scanner/lazyScannerRuntime.js').loadOnnxRuntime>
        >['ort'],
        executionProviders: ['webgpu', 'wasm'],
        wasmPaths: '/scanner-data/wasm/',
      }),
      fetchModel: async (rel) => {
        if (rel.endsWith('models-manifest.json')) throw new Error('missing manifest');
        if (rel.endsWith('vision-encoder-int8.onnx')) {
          // Yield a couple microtasks so OCR resolves first while Vision is still in flight
          await Promise.resolve();
          await Promise.resolve();
          return { buffer: new Uint8Array([1]).buffer, fromCache: true };
        }
        if (rel.endsWith('ocr-rec-int8.onnx')) {
          return { buffer: new Uint8Array([2]).buffer, fromCache: true };
        }
        return { buffer: new TextEncoder().encode('A\nB\n').buffer, fromCache: true };
      },
    });

    await controller1.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: true });
    expect(maxConcurrentCreates).toBe(1);
    expect(createdModelTags).toEqual([1, 2]);
    const ready1 = posted1.find((m) => m.type === 'SCANNER_READY');
    expect(ready1?.type === 'SCANNER_READY' && ready1.onnxVisionEnabled).toBe(true);
    expect(ready1?.type === 'SCANNER_READY' && ready1.onnxOcrEnabled).toBe(true);

    // Case 2: WASM module load error must NOT be masked by a retry throwing "previous call to 'initWasm()' failed."
    let failCalls = 0;
    const fakeOrtWasmFail = {
      Tensor: class {},
      InferenceSession: {
        create: vi.fn(async () => {
          failCalls++;
          if (failCalls === 1) {
            throw new Error(
              'Failed to fetch dynamically imported module: https://pub-example.r2.dev/wasm/ort-wasm-simd-threaded.jsep.mjs',
            );
          }
          throw new Error("no available backend found. ERR: [wasm] Error: previous call to 'initWasm()' failed.");
        }),
      },
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const posted2: ScannerWorkerResponse[] = [];
      const controller2 = new ScannerWorkerController((msg) => posted2.push(msg), {
        syncAssets: async () => loaded,
        loadRuntime: async () => ({
          ort: fakeOrtWasmFail as unknown as Awaited<
            ReturnType<typeof import('../scanner/lazyScannerRuntime.js').loadOnnxRuntime>
          >['ort'],
          executionProviders: ['webgpu', 'wasm'],
          wasmPaths: 'https://pub-example.r2.dev/wasm/',
        }),
        fetchModel: async (rel) => {
          if (rel.endsWith('models-manifest.json')) throw new Error('missing manifest');
          return { buffer: new Uint8Array([1]).buffer, fromCache: true };
        },
      });

      await controller2.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: true });
      const errMsg = posted2.find((m) => m.type === 'SCANNER_ERROR');
      expect(errMsg?.type).toBe('SCANNER_ERROR');
      if (errMsg?.type === 'SCANNER_ERROR') {
        expect(errMsg.message).toContain('Failed to fetch dynamically imported module');
        expect(errMsg.message).not.toContain("previous call to 'initWasm()' failed");
      }
      expect(failCalls).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('grabs card borders rapidly with 3-edge recovery, sub-pixel smoothing, and zero-alloc warp/CLAHE', () => {
    const fw = 640;
    const fh = 480;
    const guide = computeGuideRect(fw, fh);
    const left = Math.round(guide.x + 6);
    const right = Math.round(guide.x + guide.width - 6);
    const top = Math.round(guide.y + 8);
    const bottom = Math.round(guide.y + guide.height - 8);

    // Build a realistic 640x480 scene with a distinct card + distracting outer desk line
    const makeScene = (occludeLeftEdge: boolean): RgbaImageData => {
      const data = new Uint8Array(fw * fh * 4);
      for (let y = 0; y < fh; y++) {
        for (let x = 0; x < fw; x++) {
          const idx = (y * fw + x) * 4;
          const inCard = x >= left && x <= right && y >= top && y <= bottom;
          if (inCard) {
            const onBorder = x < left + 10 || x > right - 10 || y < top + 10 || y > bottom - 10;
            if (onBorder) {
              data[idx] = 20;
              data[idx + 1] = 20;
              data[idx + 2] = 24;
            } else {
              // Textured interior art
              const stripe = ((x >> 3) + (y >> 3)) & 1;
              data[idx] = stripe ? 180 : 90;
              data[idx + 1] = stripe ? 130 : 70;
              data[idx + 2] = stripe ? 65 : 145;
            }
          } else {
            // Light table surface; if occluding left edge, blend dark playmat on the left side
            const darkLeft = occludeLeftEdge && x < left + 8 && y >= top - 4 && y <= bottom + 4;
            const bg = darkLeft ? 20 : 220;
            data[idx] = bg;
            data[idx + 1] = bg;
            data[idx + 2] = bg;
          }
          data[idx + 3] = 255;
        }
      }
      return { data, width: fw, height: fh };
    };

    const fullScene = makeScene(false);
    // Warm up JIT once, then measure median of 3 runs (immune to parallel worker preemption spikes)
    let quad = detectCardQuad(fullScene, guide);
    const quadSamples: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      quad = detectCardQuad(fullScene, guide);
      quadSamples.push(performance.now() - t0);
    }
    quadSamples.sort((a, b) => a - b);
    const quadMs = quadSamples[1]!;

    expect(quad.isGuideFallback).toBe(false);
    expect(quad.score).toBeGreaterThan(0.75);
    expect(Math.abs(quad.topLeft.x - left)).toBeLessThan(4.5);
    expect(Math.abs(quad.topLeft.y - top)).toBeLessThan(4.5);
    expect(Math.abs(quad.bottomRight.x - right)).toBeLessThan(4.5);
    expect(Math.abs(quad.bottomRight.y - bottom)).toBeLessThan(4.5);
    expect(quadMs).toBeLessThan(process.env.CI ? 40 : 25);

    // 3-edge geometric recovery when left border blends into a dark sleeve/playmat
    const occludedScene = makeScene(true);
    const recovered = detectCardQuad(occludedScene, guide);
    expect(recovered.isGuideFallback).toBe(false);
    expect(Math.abs(recovered.topRight.x - right)).toBeLessThan(5);
    expect(Math.abs(recovered.topLeft.x - left)).toBeLessThan(12);

    // Temporal quad EMA smoothing damps tiny hand-jitter and snaps on large card swap
    const jittered = {
      ...quad,
      topLeft: { x: quad.topLeft.x + 4, y: quad.topLeft.y + 4 },
    };
    const smoothed = smoothCardQuad(quad, jittered, 0.45, 22);
    expect(smoothed.topLeft.x).toBeCloseTo(quad.topLeft.x + 4 * 0.45, 3);

    const jumped = {
      ...quad,
      topLeft: { x: quad.topLeft.x + 40, y: quad.topLeft.y },
    };
    const snapped = smoothCardQuad(quad, jumped, 0.45, 22);
    expect(snapped.topLeft.x).toBe(jumped.topLeft.x);

    // Zero-alloc warp + LUT CLAHE runs fast and writes cleanly into reusable buffers
    const warpBuf = new Uint8Array(CANONICAL_WARP_WIDTH * CANONICAL_WARP_HEIGHT * 4);
    const normBuf = new Uint8Array(CANONICAL_WARP_WIDTH * CANONICAL_WARP_HEIGHT * 4);
    const warped = warpCardPerspective(fullScene, quad, CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT, warpBuf);
    const norm = normalizeCardLighting(warped, { claheStrength: 0.15, outBuffer: normBuf });
    expect(warped.data.buffer).toBe(warpBuf.buffer);
    expect(norm.data.buffer).toBe(normBuf.buffer);
  });

  it('skips Vision & OCR on dark/blurry/moving/empty frames, instant-locks settled cards, enforces Rapid duplicate guard, and accelerates Set Lock', async () => {
    const idBytes = new Uint8Array(32);
    writeUuidBytes('a1b2c3d4-e5f6-4789-abcd-012345678901', idBytes, 0);
    writeUuidBytes('a1b2c3d4-e5f6-4789-abcd-012345678902', idBytes, 16);

    const rawSol = new Float32Array(512);
    for (let i = 0; i < 512; i++) rawSol[i] = Math.sin(i * 0.19);
    const qSol = quantizeUnitVectorToInt8(
      l2NormalizeInPlace(projectEmbeddingDeterministic(rawSol, DEFAULT_ART_VECTOR_DIM)),
    );

    const printingsIndex: ScannerPrintingsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      sets: [
        { setCode: 'c21', setName: 'Commander 2021', releaseYear: 2021, setTypeCode: 4 },
        { setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 },
      ],
      oracles: [{ oracleId: '11111111-1111-4111-8111-111111111111', name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL }],
      scryfallIdBytes: idBytes,
      oracleIdx: new Uint32Array([0, 0]),
      artIdx: new Uint32Array([0, 0]),
      setIdx: new Uint16Array([0, 1]),
      releaseYear: new Uint16Array([2021, 2023]),
      borderCode: new Uint8Array([BORDER_CODE.black, BORDER_CODE.black]),
      frameEra: new Uint8Array([FRAME_ERA['2015'], FRAME_ERA['2015']]),
      treatmentFlags: new Uint16Array([PRINTING_FLAG.HAS_NONFOIL, PRINTING_FLAG.HAS_NONFOIL]),
      priceUsdCents: new Uint32Array([120, 150]),
      priceFoilCents: new Uint32Array([PRICE_CENTS_UNKNOWN, PRICE_CENTS_UNKNOWN]),
      priceEtchedCents: new Uint32Array([PRICE_CENTS_UNKNOWN, PRICE_CENTS_UNKNOWN]),
      collectorNumbers: ['263', '328'],
      artworkCount: 1,
    };

    const artVectorsIndex: ScannerArtVectorsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      modelId: 'mobileclip-s0-fp16-v1',
      oracleIdx: new Uint32Array([0]),
      representativePrintingIdx: new Uint32Array([0]),
      faceIndex: new Uint8Array([0]),
      vectors: qSol,
    };

    const setSymbolsIndex: ScannerSetSymbolsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      descriptorDim: 4,
      setCodes: ['c21', 'cmm'],
      descriptors: new Int8Array(8),
    };

    const loaded: LoadedScannerIndexes = {
      manifest: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        version: 'v-tier1-gates',
        generatedAt: '2026-12-08T00:00:00.000Z',
        scryfallUpdatedAt: '2026-12-08T00:00:00.000Z',
        embedderModelId: 'mobileclip-s0-fp16-v1',
        vectorDim: DEFAULT_ART_VECTOR_DIM,
        setSymbolDim: 4,
        counts: { oracles: 1, printings: 2, artworks: 1, setSymbols: 2 },
        files: {
          printings: { path: 'scanner-printings.bin', sha256: 'a', bytes: 1 },
          artVectors: { path: 'scanner-art-vectors.bin', sha256: 'b', bytes: 1 },
          setSymbols: { path: 'scanner-set-symbols.bin', sha256: 'c', bytes: 1 },
        },
      },
      printingsIndex,
      artVectorsIndex,
      setSymbolsIndex,
      fromCache: true,
      loadTimeMs: 1,
    };

    const visionRun = vi.fn(async () => ({
      image_embeds: { data: rawSol, dims: [1, 512] },
    }));
    const ocrRun = vi.fn(async () => ({
      fetch_name_0: { data: new Float32Array(2 * 4 * 5), dims: [2, 4, 5] },
    }));
    let createCalls = 0;
    const fakeOrt = {
      Tensor: class {
        constructor(public type: string, public data: Float32Array, public dims: number[]) {}
      },
      InferenceSession: {
        create: vi.fn(async () => {
          createCalls++;
          return createCalls === 1
            ? { inputNames: ['pixel_values'], outputNames: ['image_embeds'], run: visionRun }
            : { inputNames: ['x'], outputNames: ['fetch_name_0'], run: ocrRun };
        }),
      },
    };

    const posted: ScannerWorkerResponse[] = [];
    const controller = new ScannerWorkerController((m) => posted.push(m), {
      syncAssets: async () => loaded,
      loadRuntime: async () => ({
        ort: fakeOrt as unknown as Awaited<
          ReturnType<typeof import('../scanner/lazyScannerRuntime.js').loadOnnxRuntime>
        >['ort'],
        executionProviders: ['webgpu', 'wasm'],
        wasmPaths: '/scanner-data/wasm/',
      }),
      fetchModel: async (rel) => {
        if (rel.endsWith('models-manifest.json')) throw new Error('no manifest');
        if (rel.endsWith('ocr-dict.txt')) {
          return { buffer: new TextEncoder().encode('A\nB\nC\n').buffer, fromCache: true };
        }
        return { buffer: new Uint8Array([1]).buffer, fromCache: true };
      },
    });

    await controller.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: true });
    const ready = posted.find((m) => m.type === 'SCANNER_READY');
    expect(ready?.type === 'SCANNER_READY' && ready.availableSets?.length).toBe(2);

    // 1. Pitch-dark live frame -> early exit with 0 Vision & 0 OCR calls
    const dark = new Uint8Array(320 * 240 * 4).fill(8);
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 10,
      width: 320,
      height: 240,
      rgbaBuffer: dark.buffer,
      isStaticImage: false,
      rapidMode: true,
    });
    const rDark = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 10);
    expect(rDark?.type === 'SCANNER_FRAME_RESULT' && rDark.skipReason).toBe('dark');
    expect(visionRun).toHaveBeenCalledTimes(0);
    expect(ocrRun).toHaveBeenCalledTimes(0);

    // 2. Flat bright empty desk -> early exit with 0 Vision & 0 OCR calls
    const flatDesk = new Uint8Array(320 * 240 * 4).fill(180);
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 11,
      width: 320,
      height: 240,
      rgbaBuffer: flatDesk.buffer,
      isStaticImage: false,
      rapidMode: true,
    });
    const rDesk = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 11);
    expect(rDesk?.type === 'SCANNER_FRAME_RESULT' && rDesk.droppedForBlur).toBe(true);
    expect(visionRun).toHaveBeenCalledTimes(0);
    expect(ocrRun).toHaveBeenCalledTimes(0);

    // 3. Set Lock to 'cmm' + sharp bordered card: first frame triggers motion vs flat desk (0 AI),
    //    second settled frame hits 1-frame instant lock via Set Lock with 0 OCR calls!
    await controller.handleMessage({ type: 'SET_LOCK_SET', setCode: 'cmm' });
    const gw = 320;
    const gh = 240;
    const gRect = computeGuideRect(gw, gh);
    const makeSharpCardFrame = () => {
      const buf = new Uint8Array(gw * gh * 4);
      const l = Math.round(gRect.x + 4);
      const r = Math.round(gRect.x + gRect.width - 4);
      const t = Math.round(gRect.y + 4);
      const b = Math.round(gRect.y + gRect.height - 4);
      for (let y = 0; y < gh; y++) {
        for (let x = 0; x < gw; x++) {
          const i = (y * gw + x) * 4;
          const inside = x >= l && x <= r && y >= t && y <= b;
          if (inside) {
            const border = x < l + 5 || x > r - 5 || y < t + 5 || y > b - 5;
            const v = border ? 18 : ((x >> 2) + (y >> 2)) & 1 ? 210 : 60;
            buf[i] = v;
            buf[i + 1] = border ? 18 : 140;
            buf[i + 2] = border ? 20 : 90;
          } else {
            buf[i] = 230;
            buf[i + 1] = 230;
            buf[i + 2] = 230;
          }
          buf[i + 3] = 255;
        }
      }
      return buf;
    };

    // Frame A (card just slid in over desk -> motion gate skips AI!)
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 12,
      width: gw,
      height: gh,
      rgbaBuffer: makeSharpCardFrame().buffer,
      guideRect: gRect,
      isStaticImage: false,
      rapidMode: true,
    });
    const rMotion = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 12);
    expect(rMotion?.type === 'SCANNER_FRAME_RESULT' && rMotion.skipReason).toBe('motion');
    expect(visionRun).toHaveBeenCalledTimes(0);

    // Frame B (settled sharp card -> 1-frame instant lock to CMM #328 with 0 OCR calls!)
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 13,
      width: gw,
      height: gh,
      rgbaBuffer: makeSharpCardFrame().buffer,
      guideRect: gRect,
      isStaticImage: false,
      rapidMode: true,
    });
    const rLocked = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 13);
    expect(rLocked?.type).toBe('SCANNER_FRAME_RESULT');
    if (rLocked?.type === 'SCANNER_FRAME_RESULT') {
      expect(rLocked.result?.autoLocked).toBe(true);
      expect(rLocked.result?.framesAgreed).toBe(1);
      expect(rLocked.result?.primary.setCode).toBe('cmm');
      expect(rLocked.result?.primary.collectorNumber).toBe('328');
    }
    expect(visionRun).toHaveBeenCalledTimes(1);
    expect(ocrRun).toHaveBeenCalledTimes(0);

    // Frame C (same card still sitting motionless in Rapid mode -> duplicate guard skips AI completely!)
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 14,
      width: gw,
      height: gh,
      rgbaBuffer: makeSharpCardFrame().buffer,
      guideRect: gRect,
      isStaticImage: false,
      rapidMode: true,
    });
    const rDup = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 14);
    expect(rDup?.type === 'SCANNER_FRAME_RESULT' && rDup.skipReason).toBe('duplicate');
    expect(rDup?.type === 'SCANNER_FRAME_RESULT' && rDup.result).toBeNull();
    expect(visionRun).toHaveBeenCalledTimes(1);

    // Rearm (+1 Scan Same Card) -> locks same card cleanly on the very next frame!
    await controller.handleMessage({ type: 'REARM_RAPID_SCAN' });
    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: 15,
      width: gw,
      height: gh,
      rgbaBuffer: makeSharpCardFrame().buffer,
      guideRect: gRect,
      isStaticImage: false,
      rapidMode: true,
    });
    const rRearmed = posted.find((m) => m.type === 'SCANNER_FRAME_RESULT' && m.requestId === 15);
    expect(rRearmed?.type === 'SCANNER_FRAME_RESULT' && rRearmed.result?.autoLocked).toBe(true);
    expect(visionRun).toHaveBeenCalledTimes(2);
  });

  it('ignores another card of the same name (including alternate arts) for 3 seconds in live mode', async () => {
    const idBytes = new Uint8Array(48);
    writeUuidBytes('b1b2c3d4-e5f6-4789-abcd-012345678901', idBytes, 0);
    writeUuidBytes('b1b2c3d4-e5f6-4789-abcd-012345678902', idBytes, 16);
    writeUuidBytes('b1b2c3d4-e5f6-4789-abcd-012345678903', idBytes, 32);

    // Three orthogonal embeddings: Sol Ring Art A, Sol Ring Art B, and Lightning Bolt
    const rawArtA = new Float32Array(512);
    const rawArtB = new Float32Array(512);
    const rawBolt = new Float32Array(512);
    for (let i = 0; i < 160; i++) rawArtA[i] = 1;
    for (let i = 160; i < 320; i++) rawArtB[i] = 1;
    for (let i = 320; i < 480; i++) rawBolt[i] = 1;

    const artVectors = new Int8Array(3 * DEFAULT_ART_VECTOR_DIM);
    [rawArtA, rawArtB, rawBolt].forEach((raw, idx) => {
      artVectors.set(
        quantizeUnitVectorToInt8(
          l2NormalizeInPlace(projectEmbeddingDeterministic(raw, DEFAULT_ART_VECTOR_DIM)),
        ),
        idx * DEFAULT_ART_VECTOR_DIM,
      );
    });

    const loaded: LoadedScannerIndexes = {
      manifest: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        version: 'v-name-cooldown',
        generatedAt: '2026-12-13T00:00:00.000Z',
        scryfallUpdatedAt: '2026-12-13T00:00:00.000Z',
        embedderModelId: 'mobileclip-s0-fp16-v1',
        vectorDim: DEFAULT_ART_VECTOR_DIM,
        setSymbolDim: 4,
        counts: { oracles: 2, printings: 3, artworks: 3, setSymbols: 0 },
        files: {
          printings: { path: 'scanner-printings.bin', sha256: 'a', bytes: 1 },
          artVectors: { path: 'scanner-art-vectors.bin', sha256: 'b', bytes: 1 },
          setSymbols: { path: 'scanner-set-symbols.bin', sha256: 'c', bytes: 1 },
        },
      },
      printingsIndex: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        sets: [
          { setCode: 'c21', setName: 'Commander 2021', releaseYear: 2021, setTypeCode: 4 },
          { setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 },
          { setCode: '4ed', setName: 'Fourth Edition', releaseYear: 1995, setTypeCode: 1 },
        ],
        oracles: [
          { oracleId: '22222222-2222-4222-8222-222222222221', name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL },
          { oracleId: '22222222-2222-4222-8222-222222222222', name: 'Lightning Bolt', flags: ORACLE_FLAG.COMMANDER_LEGAL },
        ],
        scryfallIdBytes: idBytes,
        oracleIdx: new Uint32Array([0, 0, 1]),
        artIdx: new Uint32Array([0, 1, 2]),
        setIdx: new Uint16Array([0, 1, 2]),
        releaseYear: new Uint16Array([2021, 2023, 1995]),
        borderCode: new Uint8Array([BORDER_CODE.black, BORDER_CODE.borderless, BORDER_CODE.white]),
        frameEra: new Uint8Array([FRAME_ERA['2015'], FRAME_ERA['2015'], FRAME_ERA['1993']]),
        treatmentFlags: new Uint16Array([
          PRINTING_FLAG.HAS_NONFOIL,
          PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.BORDERLESS,
          PRINTING_FLAG.HAS_NONFOIL,
        ]),
        priceUsdCents: new Uint32Array([120, 450, 250]),
        priceFoilCents: new Uint32Array(3).fill(PRICE_CENTS_UNKNOWN),
        priceEtchedCents: new Uint32Array(3).fill(PRICE_CENTS_UNKNOWN),
        collectorNumbers: ['263', '703', '208'],
        artworkCount: 3,
      },
      artVectorsIndex: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        vectorDim: DEFAULT_ART_VECTOR_DIM,
        modelId: 'mobileclip-s0-fp16-v1',
        oracleIdx: new Uint32Array([0, 0, 1]),
        representativePrintingIdx: new Uint32Array([0, 1, 2]),
        faceIndex: new Uint8Array([0, 0, 0]),
        vectors: artVectors,
      },
      setSymbolsIndex: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        descriptorDim: 4,
        setCodes: [],
        descriptors: new Int8Array(0),
      },
      fromCache: true,
      loadTimeMs: 1,
    };

    let currentEmbedding = rawArtA;
    let nowMs = 50_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      const fakeOrt = {
        Tensor: class {
          constructor(public type: string, public data: Float32Array, public dims: number[]) {}
        },
        InferenceSession: {
          create: vi.fn(async () => ({
            inputNames: ['pixel_values'],
            outputNames: ['image_embeds'],
            run: vi.fn(async () => ({ image_embeds: { data: currentEmbedding, dims: [1, 512] } })),
          })),
        },
      };

      const posted: ScannerWorkerResponse[] = [];
      const controller = new ScannerWorkerController((m) => posted.push(m), {
        syncAssets: async () => loaded,
        loadRuntime: async () => ({
          ort: fakeOrt as unknown as Awaited<
            ReturnType<typeof import('../scanner/lazyScannerRuntime.js').loadOnnxRuntime>
          >['ort'],
          executionProviders: ['webgpu', 'wasm'],
          wasmPaths: '/scanner-data/wasm/',
        }),
        fetchModel: async (rel) => {
          if (rel.endsWith('vision-encoder-int8.onnx')) {
            return { buffer: new Uint8Array([1]).buffer, fromCache: true };
          }
          throw new Error('optional asset skipped');
        },
      });

      await controller.handleMessage({ type: 'INIT_SCANNER', enableOnnxModels: true });

      const gw = 320;
      const gh = 240;
      const gRect = computeGuideRect(gw, gh);
      const makeSharpCard = (invert: boolean) => {
        const buf = new Uint8Array(gw * gh * 4);
        const l = Math.round(gRect.x + 4);
        const r = Math.round(gRect.x + gRect.width - 4);
        const t = Math.round(gRect.y + 4);
        const b = Math.round(gRect.y + gRect.height - 4);
        for (let y = 0; y < gh; y++) {
          for (let x = 0; x < gw; x++) {
            const i = (y * gw + x) * 4;
            const inside = x >= l && x <= r && y >= t && y <= b;
            const border = inside && (x < l + 5 || x > r - 5 || y < t + 5 || y > b - 5);
            const odd = (((x >> 2) + (y >> 2)) & 1) === (invert ? 0 : 1);
            buf[i] = inside ? (border ? 18 : odd ? 215 : 55) : 230;
            buf[i + 1] = inside ? (border ? 18 : odd ? 145 : 70) : 230;
            buf[i + 2] = inside ? (border ? 20 : odd ? 85 : 195) : 230;
            buf[i + 3] = 255;
          }
        }
        return buf;
      };

      const sendLive = async (requestId: number, buf: Uint8Array<ArrayBuffer>) => {
        await controller.handleMessage({
          type: 'SCAN_FRAME',
          requestId,
          width: gw,
          height: gh,
          rgbaBuffer: buf.buffer,
          guideRect: gRect,
          isStaticImage: false,
          rapidMode: true,
        });
        return posted.find(
          (m): m is Extract<ScannerWorkerResponse, { type: 'SCANNER_FRAME_RESULT' }> =>
            m.type === 'SCANNER_FRAME_RESULT' && m.requestId === requestId,
        )!;
      };

      // t = 50.0s: Sol Ring (Art A, c21 #263) locks
      currentEmbedding = rawArtA;
      const r1 = await sendLive(1, makeSharpCard(false));
      expect(r1.result?.primary.name).toBe('Sol Ring');
      expect(r1.result?.primary.setCode).toBe('c21');

      // t = 51.0s: Pull card away and swap in Sol Ring (Art B, cmm #703) -> blocked by 3s cooldown
      nowMs = 50_600;
      await sendLive(2, new Uint8Array(gw * gh * 4).fill(210));
      nowMs = 51_000;
      currentEmbedding = rawArtB;
      await sendLive(3, makeSharpCard(true)); // motion frame
      nowMs = 51_200;
      const rBlocked = await sendLive(4, makeSharpCard(true));
      expect(rBlocked.result).toBeNull();
      expect(rBlocked.skipReason).toBe('duplicate');

      // t = 51.6s: Different card name (Lightning Bolt) is accepted immediately
      nowMs = 51_600;
      currentEmbedding = rawBolt;
      const rBolt = await sendLive(5, makeSharpCard(true));
      expect(rBolt.result?.primary.name).toBe('Lightning Bolt');

      // t = 52.5s: Swap Lightning Bolt out for Sol Ring (Art B) -> STILL blocked until t = 53.0s
      nowMs = 52_000;
      await sendLive(6, new Uint8Array(gw * gh * 4).fill(210));
      nowMs = 52_300;
      currentEmbedding = rawArtB;
      await sendLive(7, makeSharpCard(false)); // motion frame
      nowMs = 52_500;
      const rStillBlocked = await sendLive(8, makeSharpCard(false));
      expect(rStillBlocked.result).toBeNull();
      expect(rStillBlocked.skipReason).toBe('duplicate');

      // t = 53.0s: 3 seconds elapsed -> Sol Ring (Art B, cmm #703) is now accepted
      nowMs = 53_000;
      const rAccepted = await sendLive(9, makeSharpCard(false));
      expect(rAccepted.result?.primary.name).toBe('Sol Ring');
      expect(rAccepted.result?.primary.setCode).toBe('cmm');
      expect(rAccepted.result?.primary.collectorNumber).toBe('703');
    } finally {
      nowSpy.mockRestore();
    }
  });
});
