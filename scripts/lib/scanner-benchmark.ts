import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { computeGuideRect } from '../../src/scanner/cardGeometry.js';
import { CARD_TEXT_ROIS, extractCardRoiCrop } from '../../src/scanner/ocrPostProcess.js';
import {
  decodeArtVectorsBinary,
  decodePrintingsBinary,
  decodeSetSymbolsBinary,
  readUuidBytes,
  type ScannerManifest,
} from '../../src/scanner/scannerBinaryCodec.js';
import { SCANNER_ASSET_PATHS } from '../../src/scanner/scannerConfig.js';
import type { RgbaImageData } from '../../src/scanner/visualDescriptor.js';
import type {
  CardQuad,
  FrameQualityMetrics,
  LoadedScannerIndexes,
  ScannedPrintingResult,
} from '../../src/types/scanner.js';
import {
  ScannerWorkerController,
  type ScannerWorkerResponse,
} from '../../src/workers/scannerWorker.js';

export const BENCHMARK_TARGETS = {
  cardNameAccuracy: 0.998,
  artStyleAccuracy: 0.995,
  exactSetAccuracy: 0.995,
  maxFalseAutoLockRate: 0.005,
} as const;

export const SAMPLE_BENCHMARK_MANIFEST_CSV = [
  '# Ripple99 Physical Card Scanner Benchmark Manifest (Phase 6)',
  '# Collect ~200+ real phone photos across 6 buckets to statistically prove >= 99.5% accuracy.',
  '# Buckets: daylight, dim-lamp, glare-sleeves, alt-art, multi-reprint, pre-2014-foil',
  'photo_path,expected_name,expected_set,expected_collector_number,condition_tag,expected_art_style,cropped',
  'daylight/sol-ring-cmm-703.jpg,Sol Ring,cmm,703,daylight,Borderless,false',
  'dim-lamp/atraxa-2xm-190.jpg,"Atraxa, Praetors\' Voice",2xm,190,dim-lamp,Borderless,false',
  'glare-sleeves/command-tower-cmm-705.jpg,Command Tower,cmm,705,glare-sleeves,,false',
  'multi-reprint/swords-to-plowshares-ice-54.jpg,Swords to Plowshares,ice,54,pre-2014-foil,Retro Frame,false',
].join('\n') + '\n';

export interface BenchmarkPhotoSpec {
  rowIndex: number;
  photoPath: string;
  resolvedPath: string;
  expectedName: string;
  expectedSet: string;
  expectedCollectorNumber: string;
  conditionTag: string;
  expectedArtStyle: string;
  cropped: boolean;
}

export interface BenchmarkPhotoEvaluation {
  spec: BenchmarkPhotoSpec;
  expectedInIndex: boolean;
  matched: boolean;
  predictedName: string | null;
  predictedSet: string | null;
  predictedCollectorNumber: string | null;
  predictedTreatments: string[];
  matchMethod: string | null;
  confidence: number;
  autoLocked: boolean;
  needsSetDisambiguation: boolean;
  nameCorrect: boolean;
  artCorrect: boolean;
  setExactCorrect: boolean;
  setInTop3: boolean;
  falseAutoLock: boolean;
  latencyMs: number;
  quality: FrameQualityMetrics | null;
  quad: CardQuad | null;
  error?: string;
  debugFiles?: {
    overlayPath?: string;
    normalizedPath?: string;
    collectorCropPath?: string;
  };
}

export interface BenchmarkBucketSummary {
  bucket: string;
  total: number;
  inIndex: number;
  nameCorrect: number;
  artCorrect: number;
  setExactCorrect: number;
  setInTop3: number;
  falseAutoLocks: number;
  nameAccuracy: number;
  artAccuracy: number;
  setExactAccuracy: number;
  setTop3Accuracy: number;
  falseAutoLockRate: number;
  medianLatencyMs: number;
}

export interface BenchmarkScorecard {
  generatedAt: string;
  indexVersion: string;
  embedderModelId: string;
  onnxVisionEnabled: boolean;
  onnxOcrEnabled: boolean;
  totalPhotos: number;
  evaluatedInIndex: number;
  missingFromIndex: number;
  readErrors: number;
  cardNameAccuracy: number;
  artStyleAccuracy: number;
  exactSetAccuracy: number;
  exactSetTop3Accuracy: number;
  falseAutoLockRate: number;
  medianLatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  passes995Target: boolean;
  buckets: BenchmarkBucketSummary[];
  recommendations: string[];
  evaluations: BenchmarkPhotoEvaluation[];
}

/* -------------------------------------------------------------------------- */
/* RFC-4180 CSV Manifest Parser                                               */
/* -------------------------------------------------------------------------- */

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Parses a benchmark CSV manifest (`photo_path,expected_name,expected_set,expected_collector_number,...`)
 * supporting RFC-4180 quoted commas (e.g. `"Atraxa, Praetors' Voice"`) and `#` comment lines.
 */
export function parseBenchmarkManifestCsv(
  csvText: string,
  baseDir: string,
): BenchmarkPhotoSpec[] {
  const rawLines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  if (rawLines.length === 0) return [];

  const headerCells = parseCsvLine(rawLines[0]!).map((h) => h.toLowerCase());
  const colIdx = (name: string): number => headerCells.indexOf(name);

  const photoCol = colIdx('photo_path');
  const nameCol = colIdx('expected_name');
  const setCol = colIdx('expected_set');
  const numCol = colIdx('expected_collector_number');
  const condCol = colIdx('condition_tag');
  const styleCol = colIdx('expected_art_style');
  const croppedCol = colIdx('cropped');

  if (photoCol < 0 || nameCol < 0 || setCol < 0 || numCol < 0) {
    throw new Error(
      'Benchmark CSV header must include photo_path, expected_name, expected_set, expected_collector_number.',
    );
  }

  const specs: BenchmarkPhotoSpec[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cells = parseCsvLine(rawLines[i]!);
    const photoPath = cells[photoCol] ?? '';
    const expectedName = cells[nameCol] ?? '';
    const expectedSet = (cells[setCol] ?? '').toLowerCase();
    const expectedCollectorNumber = cells[numCol] ?? '';
    if (!photoPath || !expectedName) continue;

    const conditionTag = (condCol >= 0 ? cells[condCol] : '') || 'untagged';
    const expectedArtStyle = (styleCol >= 0 ? cells[styleCol] : '') || '';
    const croppedRaw = (croppedCol >= 0 ? cells[croppedCol] : '')?.toLowerCase() ?? '';
    const cropped = croppedRaw === 'true' || croppedRaw === '1' || croppedRaw === 'yes';

    specs.push({
      rowIndex: i,
      photoPath,
      resolvedPath: path.isAbsolute(photoPath)
        ? photoPath
        : path.resolve(baseDir, photoPath),
      expectedName,
      expectedSet,
      expectedCollectorNumber,
      conditionTag,
      expectedArtStyle,
      cropped,
    });
  }

  return specs;
}

/* -------------------------------------------------------------------------- */
/* Matching & Statistical Helpers                                             */
/* -------------------------------------------------------------------------- */

function normalizeCardNameForMatch(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9/ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cardNamesMatch(expected: string, predicted: string | null): boolean {
  if (!predicted) return false;
  const a = normalizeCardNameForMatch(expected);
  const b = normalizeCardNameForMatch(predicted);
  if (!a || !b) return false;
  if (a === b) return true;
  // Support matching either face of MDFC / Transform cards (e.g. "Front // Back")
  const aFaces = a.split('//').map((s) => s.trim());
  const bFaces = b.split('//').map((s) => s.trim());
  return aFaces.some((af) => af.length > 0 && bFaces.includes(af));
}

function normalizeCollector(value: string): string {
  return value.trim().toLowerCase().replace(/^0+(?=\d)/, '');
}

export function printingMatchesExpected(
  candidate: { setCode: string; collectorNumber: string },
  expectedSet: string,
  expectedCollectorNumber: string,
): boolean {
  if (candidate.setCode.toLowerCase() !== expectedSet.toLowerCase()) return false;
  if (!expectedCollectorNumber.trim()) return true;
  return (
    normalizeCollector(candidate.collectorNumber) ===
    normalizeCollector(expectedCollectorNumber)
  );
}

function findExpectedPrintingIdx(
  indexes: LoadedScannerIndexes,
  spec: BenchmarkPhotoSpec,
): number {
  const { printingsIndex } = indexes;
  const count = printingsIndex.oracleIdx.length;
  for (let i = 0; i < count; i++) {
    const oracle = printingsIndex.oracles[printingsIndex.oracleIdx[i]!]!;
    if (!cardNamesMatch(spec.expectedName, oracle.name)) continue;
    const set = printingsIndex.sets[printingsIndex.setIdx[i]!]!;
    const collector = printingsIndex.collectorNumbers[i]!;
    if (
      printingMatchesExpected(
        { setCode: set.setCode, collectorNumber: collector },
        spec.expectedSet,
        spec.expectedCollectorNumber,
      )
    ) {
      return i;
    }
  }
  return -1;
}

export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx]!;
}

/* -------------------------------------------------------------------------- */
/* Local Disk Scanner Index & Model Loader (Node.js)                          */
/* -------------------------------------------------------------------------- */

export async function loadLocalScannerIndexesFromDisk(
  indexDir: string,
): Promise<LoadedScannerIndexes> {
  const t0 = performance.now();
  const manifestPath = path.join(indexDir, SCANNER_ASSET_PATHS.manifest);
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Scanner manifest not found at ${manifestPath}. Run "npm run build:scanner" first.`,
    );
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ScannerManifest;
  const [printingsBuf, artBuf, setBuf] = await Promise.all([
    readFile(path.join(indexDir, manifest.files.printings.path)),
    readFile(path.join(indexDir, manifest.files.artVectors.path)),
    readFile(path.join(indexDir, manifest.files.setSymbols.path)),
  ]);

  const toAb = (b: Buffer): ArrayBuffer => {
    const copy = new Uint8Array(b.byteLength);
    copy.set(b);
    return copy.buffer;
  };

  return {
    manifest,
    printingsIndex: decodePrintingsBinary(toAb(printingsBuf)),
    artVectorsIndex: decodeArtVectorsBinary(toAb(artBuf)),
    setSymbolsIndex: decodeSetSymbolsBinary(toAb(setBuf)),
    fromCache: true,
    loadTimeMs: performance.now() - t0,
  };
}

/**
 * Decodes a photo file from disk into a bounded RGBA buffer using `sharp` (auto-orienting EXIF!).
 */
export async function loadPhotoFileToRgba(
  filePath: string,
  maxLongEdge = 1280,
): Promise<RgbaImageData> {
  const sharp = (await import('sharp')).default;
  const pipeline = sharp(filePath).rotate().ensureAlpha();
  const meta = await pipeline.metadata();
  const rawW = meta.width ?? 0;
  const rawH = meta.height ?? 0;
  if (rawW <= 0 || rawH <= 0) {
    throw new Error(`Invalid or unreadable image at ${filePath}`);
  }

  const longEdge = Math.max(rawW, rawH);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  const width = Math.max(1, Math.round(rawW * scale));
  const height = Math.max(1, Math.round(rawH * scale));

  const buf = await pipeline.resize(width, height, { fit: 'fill' }).raw().toBuffer();
  return {
    data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
    width,
    height,
  };
}

/**
 * Saves failure diagnostic PNGs (quad overlay + rectified 360x504 CLAHE + 2x collector crop)
 * so every miss can be inspected visually.
 */
export async function saveFailureDebugArtifacts(args: {
  outDir: string;
  filePrefix: string;
  sourceFrame: RgbaImageData;
  quad: CardQuad | null;
  debugNormalizedRgba?: ArrayBuffer;
  debugWidth?: number;
  debugHeight?: number;
}): Promise<{
  overlayPath?: string;
  normalizedPath?: string;
  collectorCropPath?: string;
}> {
  const sharp = (await import('sharp')).default;
  const failuresDir = path.join(args.outDir, 'failures');
  await mkdir(failuresDir, { recursive: true });

  const out: {
    overlayPath?: string;
    normalizedPath?: string;
    collectorCropPath?: string;
  } = {};

  // 1. Source image with SVG guide & detected quad overlay
  const { width, height } = args.sourceFrame;
  const guide = computeGuideRect(width, height);
  const quadPoly = args.quad
    ? `<polygon points="${args.quad.topLeft.x},${args.quad.topLeft.y} ${args.quad.topRight.x},${args.quad.topRight.y} ${args.quad.bottomRight.x},${args.quad.bottomRight.y} ${args.quad.bottomLeft.x},${args.quad.bottomLeft.y}" fill="rgba(244,63,94,0.18)" stroke="${args.quad.isGuideFallback ? '#f59e0b' : '#22c55e'}" stroke-width="4" />`
    : '';
  const overlaySvg = Buffer.from(
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <rect x="${guide.x}" y="${guide.y}" width="${guide.width}" height="${guide.height}" fill="none" stroke="#38bdf8" stroke-dasharray="10 6" stroke-width="3" />
      ${quadPoly}
    </svg>`,
  );

  const overlayPath = path.join(failuresDir, `${args.filePrefix}-overlay.png`);
  await sharp(Buffer.from(args.sourceFrame.data), {
    raw: { width, height, channels: 4 },
  })
    .composite([{ input: overlaySvg, top: 0, left: 0 }])
    .png()
    .toFile(overlayPath);
  out.overlayPath = overlayPath;

  // 2. Rectified 360x504 CLAHE normalized crop + collector ROI crop
  if (args.debugNormalizedRgba && args.debugWidth && args.debugHeight) {
    const normBytes = new Uint8Array(args.debugNormalizedRgba);
    const normalizedPath = path.join(failuresDir, `${args.filePrefix}-normalized.png`);
    await sharp(Buffer.from(normBytes), {
      raw: { width: args.debugWidth, height: args.debugHeight, channels: 4 },
    })
      .png()
      .toFile(normalizedPath);
    out.normalizedPath = normalizedPath;

    const collectorCrop = extractCardRoiCrop(
      { data: normBytes, width: args.debugWidth, height: args.debugHeight },
      CARD_TEXT_ROIS.collectorLine,
      { scale: 2, invertIfDarkBackground: true },
    );
    const collectorCropPath = path.join(failuresDir, `${args.filePrefix}-collector.png`);
    await sharp(Buffer.from(collectorCrop.data), {
      raw: { width: collectorCrop.width, height: collectorCrop.height, channels: 4 },
    })
      .png()
      .toFile(collectorCropPath);
    out.collectorCropPath = collectorCropPath;
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* Benchmark Runner Over ScannerWorkerController                              */
/* -------------------------------------------------------------------------- */

export interface RunBenchmarkOptions {
  indexes: LoadedScannerIndexes;
  specs: readonly BenchmarkPhotoSpec[];
  modelsDir?: string;
  enableOnnxModels?: boolean;
  maxLongEdge?: number;
  outDir?: string;
  saveFailureOverlays?: boolean;
  loadPhoto?: (spec: BenchmarkPhotoSpec) => Promise<RgbaImageData>;
}

/**
 * Executes the exact Phase 3 + Phase 4 `ScannerWorkerController` pipeline across a list
 * of benchmark photos and produces a complete 99.5% accuracy scorecard.
 */
export async function runScannerBenchmark(
  options: RunBenchmarkOptions,
): Promise<BenchmarkScorecard> {
  const responses: ScannerWorkerResponse[] = [];
  const modelsDir = options.modelsDir;

  const controller = new ScannerWorkerController(
    (msg) => {
      responses.push(msg);
    },
    {
      syncAssets: async () => options.indexes,
      loadRuntime: async () => {
        const ort = await import('onnxruntime-web');
        return {
          ort,
          executionProviders: ['wasm'],
          wasmPaths: '',
        };
      },
      fetchModel: async (relativePath) => {
        if (!modelsDir) {
          throw new Error('No local modelsDir configured.');
        }
        const fullPath = path.join(modelsDir, relativePath);
        const buf = await readFile(fullPath);
        const copy = new Uint8Array(buf.byteLength);
        copy.set(buf);
        return { buffer: copy.buffer, fromCache: true };
      },
    },
  );

  await controller.handleMessage({
    type: 'INIT_SCANNER',
    enableOnnxModels: options.enableOnnxModels ?? Boolean(modelsDir),
  });

  const readyMsg = responses.find(
    (m): m is Extract<ScannerWorkerResponse, { type: 'SCANNER_READY' }> =>
      m.type === 'SCANNER_READY',
  );
  const onnxVisionEnabled = readyMsg?.onnxVisionEnabled ?? false;
  const onnxOcrEnabled = readyMsg?.onnxOcrEnabled ?? false;

  const evaluations: BenchmarkPhotoEvaluation[] = [];
  const loadPhoto =
    options.loadPhoto ??
    ((spec: BenchmarkPhotoSpec) =>
      loadPhotoFileToRgba(spec.resolvedPath, options.maxLongEdge ?? 1280));

  for (let idx = 0; idx < options.specs.length; idx++) {
    const spec = options.specs[idx]!;
    const expectedPrintingIdx = findExpectedPrintingIdx(options.indexes, spec);
    const expectedInIndex = expectedPrintingIdx >= 0;
    const expectedArtIdx = expectedInIndex
      ? options.indexes.printingsIndex.artIdx[expectedPrintingIdx]!
      : -1;

    let frame: RgbaImageData;
    try {
      frame = await loadPhoto(spec);
    } catch (err) {
      evaluations.push({
        spec,
        expectedInIndex,
        matched: false,
        predictedName: null,
        predictedSet: null,
        predictedCollectorNumber: null,
        predictedTreatments: [],
        matchMethod: null,
        confidence: 0,
        autoLocked: false,
        needsSetDisambiguation: false,
        nameCorrect: false,
        artCorrect: false,
        setExactCorrect: false,
        setInTop3: false,
        falseAutoLock: false,
        latencyMs: 0,
        quality: null,
        quad: null,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    responses.length = 0;
    await controller.handleMessage({ type: 'RESET_CONSENSUS' });

    const copy = new Uint8Array(frame.data.byteLength);
    copy.set(frame.data);

    await controller.handleMessage({
      type: 'SCAN_FRAME',
      requestId: idx + 1,
      width: frame.width,
      height: frame.height,
      rgbaBuffer: copy.buffer,
      guideRect: spec.cropped
        ? { x: 0, y: 0, width: frame.width, height: frame.height }
        : computeGuideRect(frame.width, frame.height),
      isStaticImage: true,
      includeDebugCrop: Boolean(options.saveFailureOverlays && options.outDir),
    });

    const frameMsg = responses.find(
      (m): m is Extract<ScannerWorkerResponse, { type: 'SCANNER_FRAME_RESULT' }> =>
        m.type === 'SCANNER_FRAME_RESULT',
    );

    const result: ScannedPrintingResult | null = frameMsg?.result ?? null;
    const primary = result?.primary ?? null;

    const nameCorrect = cardNamesMatch(spec.expectedName, primary?.name ?? null);
    const setExactCorrect = Boolean(
      primary &&
        nameCorrect &&
        printingMatchesExpected(
          primary,
          spec.expectedSet,
          spec.expectedCollectorNumber,
        ),
    );

    const top3 = result
      ? [result.primary, ...result.alternatives.slice(0, 2)]
      : [];
    const setInTop3 = top3.some(
      (cand) =>
        cardNamesMatch(spec.expectedName, cand.name) &&
        printingMatchesExpected(
          cand,
          spec.expectedSet,
          spec.expectedCollectorNumber,
        ),
    );

    let artCorrect = false;
    if (primary && nameCorrect) {
      if (expectedArtIdx >= 0) {
        const predictedArtIdx =
          options.indexes.printingsIndex.artIdx[primary.printingIdx];
        artCorrect = predictedArtIdx === expectedArtIdx;
      } else if (spec.expectedArtStyle) {
        const needle = spec.expectedArtStyle.toLowerCase();
        artCorrect = primary.treatmentLabels.some((t) =>
          t.toLowerCase().includes(needle),
        );
      } else {
        artCorrect = setExactCorrect;
      }
    }

    const falseAutoLock = Boolean(result?.autoLocked && !setExactCorrect);
    const evaluation: BenchmarkPhotoEvaluation = {
      spec,
      expectedInIndex,
      matched: primary !== null,
      predictedName: primary?.name ?? null,
      predictedSet: primary?.setCode ?? null,
      predictedCollectorNumber: primary?.collectorNumber ?? null,
      predictedTreatments: primary ? [...primary.treatmentLabels] : [],
      matchMethod: primary?.matchMethod ?? null,
      confidence: result?.confidence ?? 0,
      autoLocked: result?.autoLocked ?? false,
      needsSetDisambiguation: result?.needsSetDisambiguation ?? false,
      nameCorrect,
      artCorrect,
      setExactCorrect,
      setInTop3,
      falseAutoLock,
      latencyMs: frameMsg?.latencyMs ?? 0,
      quality: frameMsg?.quality ?? null,
      quad: frameMsg?.quad ?? null,
    };

    if (
      options.saveFailureOverlays &&
      options.outDir &&
      expectedInIndex &&
      (!nameCorrect || !artCorrect || !setExactCorrect)
    ) {
      const slug = spec.expectedName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32);
      evaluation.debugFiles = await saveFailureDebugArtifacts({
        outDir: options.outDir,
        filePrefix: `${String(idx + 1).padStart(3, '0')}-${slug}`,
        sourceFrame: frame,
        quad: frameMsg?.quad ?? null,
        debugNormalizedRgba: frameMsg?.debugNormalizedRgba,
        debugWidth: frameMsg?.debugWidth,
        debugHeight: frameMsg?.debugHeight,
      });
    }

    evaluations.push(evaluation);
  }

  await controller.handleMessage({ type: 'DISPOSE_SCANNER' });

  return aggregateBenchmarkScorecard(evaluations, {
    indexVersion: options.indexes.manifest.version,
    embedderModelId: options.indexes.manifest.embedderModelId,
    onnxVisionEnabled,
    onnxOcrEnabled,
  });
}

/* -------------------------------------------------------------------------- */
/* Scorecard Aggregator, Tuning Advisor & Markdown Reporter                   */
/* -------------------------------------------------------------------------- */

export function generateTuningRecommendations(
  scorecard: Omit<BenchmarkScorecard, 'recommendations'>,
): string[] {
  const recs: string[] = [];
  const inIndexFailures = scorecard.evaluations.filter(
    (e) => e.expectedInIndex && !e.error && (!e.nameCorrect || !e.artCorrect || !e.setExactCorrect),
  );

  if (scorecard.missingFromIndex > 0) {
    recs.push(
      `${scorecard.missingFromIndex} benchmark photo(s) were not present in the loaded index. Rebuild the full index with \`npm run build:scanner\` (without \`--limit\`) so all physical printings are indexed.`,
    );
  }

  if (inIndexFailures.length === 0 && scorecard.evaluatedInIndex > 0) {
    recs.push(
      'All in-index benchmark photos matched exact Card Name, Art Style, and Set with 0 false auto-locks!',
    );
    return recs;
  }

  const nameMisses = inIndexFailures.filter((e) => !e.nameCorrect);
  const setOnlyMisses = inIndexFailures.filter((e) => e.nameCorrect && !e.setExactCorrect);
  const guideFallbacksOnMiss = inIndexFailures.filter((e) => e.quad?.isGuideFallback);
  const glareMisses = inIndexFailures.filter((e) => e.quality?.hasHeavyGlare);

  if (nameMisses.length > 0 && scorecard.embedderModelId.startsWith('descriptor-')) {
    recs.push(
      `${nameMisses.length} card-name/art miss(es) occurred on the lightweight \`${scorecard.embedderModelId}\` baseline. Upgrade to a quantized neural ONNX vision encoder (\`public/scanner-data/models/vision-encoder-int8.onnx\`) and rebuild vectors with \`npm run build:scanner -- --onnx-model=...\`.`,
    );
  }

  if (setOnlyMisses.length > 0 && !scorecard.onnxOcrEnabled) {
    recs.push(
      `${setOnlyMisses.length} card(s) matched Name/Art correctly but missed exact Set without Mobile OCR active. Drop quantized PP-OCRv4 recognition weights (\`ocr-rec-int8.onnx\` + \`ocr-dict.txt\`) into \`public/scanner-data/models/\` to unlock M15+ collector-code disambiguation.`,
    );
  }

  if (guideFallbacksOnMiss.length > 0) {
    recs.push(
      `${guideFallbacksOnMiss.length} failure(s) fell back to the static guide rectangle. Inspect \`failures/*-overlay.png\` — if card borders are cropped/tilted, tune \`detectCardQuad\` edge thresholds in \`src/scanner/cardGeometry.ts\`.`,
    );
  }

  if (glareMisses.length > 0) {
    recs.push(
      `${glareMisses.length} failure(s) had high specular glare (\`glareRatio > 0.18\`). On live video these frames are rejected cleanly; for static photos, inspect \`failures/*-normalized.png\` and consider tightening CLAHE clip limits.`,
    );
  }

  if (scorecard.falseAutoLockRate > BENCHMARK_TARGETS.maxFalseAutoLockRate) {
    recs.push(
      `False auto-lock rate (${(scorecard.falseAutoLockRate * 100).toFixed(2)}%) exceeded the 0.50% safety cap. Raise \`autoLockScore\` or \`autoLockMargin\` in \`src/scanner/setDisambiguator.ts\` so uncertain printings route to the 1-tap disambiguator instead.`,
    );
  }

  return recs;
}

export function aggregateBenchmarkScorecard(
  evaluations: readonly BenchmarkPhotoEvaluation[],
  meta: {
    indexVersion: string;
    embedderModelId: string;
    onnxVisionEnabled: boolean;
    onnxOcrEnabled: boolean;
    generatedAt?: string;
  },
): BenchmarkScorecard {
  const readErrors = evaluations.filter((e) => Boolean(e.error)).length;
  const inIndex = evaluations.filter((e) => e.expectedInIndex && !e.error);
  const missingFromIndex = evaluations.filter((e) => !e.expectedInIndex && !e.error).length;
  const denom = inIndex.length;

  const nameCorrect = inIndex.filter((e) => e.nameCorrect).length;
  const artCorrect = inIndex.filter((e) => e.artCorrect).length;
  const setExactCorrect = inIndex.filter((e) => e.setExactCorrect).length;
  const setInTop3 = inIndex.filter((e) => e.setInTop3).length;
  const falseAutoLocks = inIndex.filter((e) => e.falseAutoLock).length;

  const latencies = inIndex.map((e) => e.latencyMs).sort((a, b) => a - b);

  const byBucket = new Map<string, BenchmarkPhotoEvaluation[]>();
  for (const e of evaluations) {
    const key = e.spec.conditionTag || 'untagged';
    let list = byBucket.get(key);
    if (!list) {
      list = [];
      byBucket.set(key, list);
    }
    list.push(e);
  }

  const buckets: BenchmarkBucketSummary[] = Array.from(byBucket.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, items]) => {
      const valid = items.filter((e) => e.expectedInIndex && !e.error);
      const n = valid.length;
      const bName = valid.filter((e) => e.nameCorrect).length;
      const bArt = valid.filter((e) => e.artCorrect).length;
      const bSet = valid.filter((e) => e.setExactCorrect).length;
      const bTop3 = valid.filter((e) => e.setInTop3).length;
      const bFalse = valid.filter((e) => e.falseAutoLock).length;
      const bLat = valid.map((e) => e.latencyMs).sort((a, b) => a - b);
      return {
        bucket,
        total: items.length,
        inIndex: n,
        nameCorrect: bName,
        artCorrect: bArt,
        setExactCorrect: bSet,
        setInTop3: bTop3,
        falseAutoLocks: bFalse,
        nameAccuracy: n > 0 ? bName / n : 0,
        artAccuracy: n > 0 ? bArt / n : 0,
        setExactAccuracy: n > 0 ? bSet / n : 0,
        setTop3Accuracy: n > 0 ? bTop3 / n : 0,
        falseAutoLockRate: n > 0 ? bFalse / n : 0,
        medianLatencyMs: percentile(bLat, 50),
      };
    });

  const cardNameAccuracy = denom > 0 ? nameCorrect / denom : 0;
  const artStyleAccuracy = denom > 0 ? artCorrect / denom : 0;
  const exactSetAccuracy = denom > 0 ? setExactCorrect / denom : 0;
  const exactSetTop3Accuracy = denom > 0 ? setInTop3 / denom : 0;
  const falseAutoLockRate = denom > 0 ? falseAutoLocks / denom : 0;

  const passes995Target =
    denom > 0 &&
    cardNameAccuracy >= BENCHMARK_TARGETS.artStyleAccuracy &&
    artStyleAccuracy >= BENCHMARK_TARGETS.artStyleAccuracy &&
    exactSetAccuracy >= BENCHMARK_TARGETS.exactSetAccuracy &&
    falseAutoLockRate <= BENCHMARK_TARGETS.maxFalseAutoLockRate;

  const baseScorecard: Omit<BenchmarkScorecard, 'recommendations'> = {
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    indexVersion: meta.indexVersion,
    embedderModelId: meta.embedderModelId,
    onnxVisionEnabled: meta.onnxVisionEnabled,
    onnxOcrEnabled: meta.onnxOcrEnabled,
    totalPhotos: evaluations.length,
    evaluatedInIndex: denom,
    missingFromIndex,
    readErrors,
    cardNameAccuracy,
    artStyleAccuracy,
    exactSetAccuracy,
    exactSetTop3Accuracy,
    falseAutoLockRate,
    medianLatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    maxLatencyMs: latencies.length > 0 ? latencies[latencies.length - 1]! : 0,
    passes995Target,
    buckets,
    evaluations: [...evaluations],
  };

  return {
    ...baseScorecard,
    recommendations: generateTuningRecommendations(baseScorecard),
  };
}

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/** Formats the scorecard as a clean GitHub-flavored Markdown report. */
export function formatBenchmarkReportMarkdown(scorecard: BenchmarkScorecard): string {
  const lines: string[] = [
    '# Ripple99 Card Scanner — Accuracy Benchmark Scorecard',
    '',
    `- **Generated:** ${scorecard.generatedAt}`,
    `- **Index Version:** \`${scorecard.indexVersion}\` · **Embedder:** \`${scorecard.embedderModelId}\``,
    `- **ONNX Vision:** ${scorecard.onnxVisionEnabled ? 'Enabled' : 'Baseline Descriptor'} · **ONNX Mobile OCR:** ${scorecard.onnxOcrEnabled ? 'Enabled' : 'Off'}`,
    `- **Photos Evaluated:** ${scorecard.evaluatedInIndex} in-index (${scorecard.totalPhotos} total, ${scorecard.missingFromIndex} missing from index, ${scorecard.readErrors} read errors)`,
    `- **Overall 99.5% Gate:** ${scorecard.passes995Target ? 'PASS' : 'NEEDS TUNING'}`,
    '',
    '## Overall Accuracy & Latency',
    '',
    '| Metric | Result | Target | Status |',
    '| :--- | :---: | :---: | :---: |',
    `| Card Name Accuracy | **${pct(scorecard.cardNameAccuracy)}** | >= 99.80% | ${scorecard.cardNameAccuracy >= BENCHMARK_TARGETS.cardNameAccuracy ? 'PASS' : 'BELOW'} |`,
    `| Art Style Accuracy | **${pct(scorecard.artStyleAccuracy)}** | >= 99.50% | ${scorecard.artStyleAccuracy >= BENCHMARK_TARGETS.artStyleAccuracy ? 'PASS' : 'BELOW'} |`,
    `| Exact Set Auto-Match | **${pct(scorecard.exactSetAccuracy)}** | >= 99.50% | ${scorecard.exactSetAccuracy >= BENCHMARK_TARGETS.exactSetAccuracy ? 'PASS' : 'BELOW'} |`,
    `| Exact Set in Top-3 (1-Tap) | **${pct(scorecard.exactSetTop3Accuracy)}** | >= 99.80% | ${scorecard.exactSetTop3Accuracy >= 0.998 ? 'PASS' : 'BELOW'} |`,
    `| False Auto-Lock Rate | **${pct(scorecard.falseAutoLockRate)}** | <= 0.50% | ${scorecard.falseAutoLockRate <= BENCHMARK_TARGETS.maxFalseAutoLockRate ? 'PASS' : 'ABOVE'} |`,
    `| Latency (p50 / p95 / max) | **${scorecard.medianLatencyMs.toFixed(1)} ms / ${scorecard.p95LatencyMs.toFixed(1)} ms / ${scorecard.maxLatencyMs.toFixed(1)} ms** | <= 150 ms p95 | ${scorecard.p95LatencyMs <= 150 ? 'PASS' : 'SLOW'} |`,
    '',
    '## Per-Condition Bucket Breakdown',
    '',
    '| Bucket | Evaluated | Name | Art Style | Exact Set | Top-3 Set | False Auto-Lock | p50 Latency |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |',
  ];

  for (const b of scorecard.buckets) {
    lines.push(
      `| ${b.bucket} | ${b.inIndex}/${b.total} | ${pct(b.nameAccuracy)} | ${pct(b.artAccuracy)} | ${pct(b.setExactAccuracy)} | ${pct(b.setTop3Accuracy)} | ${pct(b.falseAutoLockRate)} | ${b.medianLatencyMs.toFixed(1)} ms |`,
    );
  }

  const failures = scorecard.evaluations.filter(
    (e) => e.error || (e.expectedInIndex && (!e.nameCorrect || !e.artCorrect || !e.setExactCorrect)),
  );
  if (failures.length > 0) {
    lines.push('', '## Failures & Misses', '');
    lines.push('| # | Bucket | Photo | Expected | Predicted | Method | Auto-Locked |');
    lines.push('| :---: | :--- | :--- | :--- | :--- | :--- | :---: |');
    for (const f of failures) {
      const exp = `${f.spec.expectedName} (${f.spec.expectedSet.toUpperCase()} #${f.spec.expectedCollectorNumber})`;
      const pred = f.error
        ? `ERROR: ${f.error}`
        : f.predictedName
          ? `${f.predictedName} (${(f.predictedSet ?? '').toUpperCase()} #${f.predictedCollectorNumber ?? ''})`
          : 'No match';
      lines.push(
        `| ${f.spec.rowIndex} | ${f.spec.conditionTag} | ${f.spec.photoPath} | ${exp} | ${pred} | ${f.matchMethod ?? '-'} | ${f.autoLocked ? 'YES' : 'no'} |`,
      );
    }
  }

  if (scorecard.recommendations.length > 0) {
    lines.push('', '## Tuning Recommendations', '');
    for (const rec of scorecard.recommendations) {
      lines.push(`- ${rec}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/** Writes `scorecard.json` and `scorecard.md` into `outDir`. */
export async function writeBenchmarkReports(
  outDir: string,
  scorecard: BenchmarkScorecard,
): Promise<{ jsonPath: string; markdownPath: string }> {
  await mkdir(outDir, { recursive: true });
  const jsonPath = path.join(outDir, 'scorecard.json');
  const markdownPath = path.join(outDir, 'scorecard.md');
  await Promise.all([
    writeFile(jsonPath, JSON.stringify(scorecard, null, 2), 'utf8'),
    writeFile(markdownPath, formatBenchmarkReportMarkdown(scorecard), 'utf8'),
  ]);
  return { jsonPath, markdownPath };
}

/** Helper used by `--synthetic-smoke` to list sample printings from a loaded index. */
export function describeIndexPrinting(
  indexes: LoadedScannerIndexes,
  printingIdx: number,
): { scryfallId: string; name: string; setCode: string; collectorNumber: string } {
  const { printingsIndex } = indexes;
  const scryfallId = readUuidBytes(printingsIndex.scryfallIdBytes, printingIdx * 16);
  const oracle = printingsIndex.oracles[printingsIndex.oracleIdx[printingIdx]!]!;
  const set = printingsIndex.sets[printingsIndex.setIdx[printingIdx]!]!;
  return {
    scryfallId,
    name: oracle.name,
    setCode: set.setCode,
    collectorNumber: printingsIndex.collectorNumbers[printingIdx]!,
  };
}
