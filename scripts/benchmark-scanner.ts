#!/usr/bin/env tsx
/**
 * Ripple99 Phase 6 — Real-World Physical Card Accuracy Benchmark Runner
 *
 * Runs the exact Phase 3 + Phase 4 CV geometry, vision embedding, optional ONNX Vision/OCR,
 * and cascading exact-set disambiguator pipeline against real phone photos listed in
 * `benchmark-photos/manifest.csv`.
 *
 * Usage:
 *   npm run benchmark:scanner -- --init
 *   npm run benchmark:scanner -- --manifest=benchmark-photos/manifest.csv
 *   npm run benchmark:scanner -- --synthetic-smoke
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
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
} from '../src/scanner/scannerBinaryCodec.js';
import {
  CANONICAL_WARP_HEIGHT,
  CANONICAL_WARP_WIDTH,
} from '../src/scanner/scannerConfig.js';
import {
  computeDualCardDescriptorInt8,
  type RgbaImageData,
} from '../src/scanner/visualDescriptor.js';
import type { LoadedScannerIndexes } from '../src/types/scanner.js';
import {
  formatBenchmarkReportMarkdown,
  loadLocalScannerIndexesFromDisk,
  parseBenchmarkManifestCsv,
  runScannerBenchmark,
  SAMPLE_BENCHMARK_MANIFEST_CSV,
  writeBenchmarkReports,
  type BenchmarkPhotoSpec,
} from './lib/scanner-benchmark.js';

interface BenchmarkCliArgs {
  init: boolean;
  syntheticSmoke: boolean;
  manifestPath: string;
  indexDir: string;
  outDir: string;
  maxLongEdge: number;
  enableOnnx: boolean;
  failBelowTarget: boolean;
  saveFailureOverlays: boolean;
}

function parseCliArgs(argv: readonly string[]): BenchmarkCliArgs {
  const args: BenchmarkCliArgs = {
    init: false,
    syntheticSmoke: false,
    manifestPath: path.resolve(process.cwd(), 'benchmark-photos/manifest.csv'),
    indexDir: path.resolve(process.cwd(), 'public/scanner-data'),
    outDir: path.resolve(process.cwd(), 'benchmark-photos/report'),
    maxLongEdge: 1280,
    enableOnnx: true,
    failBelowTarget: false,
    saveFailureOverlays: true,
  };

  for (const raw of argv) {
    if (raw === '--init') {
      args.init = true;
    } else if (raw === '--synthetic-smoke') {
      args.syntheticSmoke = true;
    } else if (raw === '--no-onnx') {
      args.enableOnnx = false;
    } else if (raw === '--fail-below-target') {
      args.failBelowTarget = true;
    } else if (raw === '--no-overlays') {
      args.saveFailureOverlays = false;
    } else if (raw.startsWith('--manifest=')) {
      args.manifestPath = path.resolve(process.cwd(), raw.slice('--manifest='.length));
    } else if (raw.startsWith('--index-dir=')) {
      args.indexDir = path.resolve(process.cwd(), raw.slice('--index-dir='.length));
    } else if (raw.startsWith('--out-dir=')) {
      args.outDir = path.resolve(process.cwd(), raw.slice('--out-dir='.length));
    } else if (raw.startsWith('--max-long-edge=')) {
      const parsed = Number.parseInt(raw.slice('--max-long-edge='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 320) args.maxLongEdge = parsed;
    }
  }

  return args;
}

/** Generates a deterministic synthetic MTG-like card image with distinct spatial artwork. */
function makeSyntheticCardRgba(seed: number, width = CANONICAL_WARP_WIDTH, height = CANONICAL_WARP_HEIGHT): RgbaImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  const cx = Math.floor(width * (0.28 + ((seed * 19) % 44) / 100));
  const cy = Math.floor(height * (0.24 + ((seed * 31) % 30) / 100));
  const baseR = 45 + ((seed * 53) % 165);
  const baseG = 45 + ((seed * 97) % 165);
  const baseB = 45 + ((seed * 139) % 165);
  const freqX = 0.04 + ((seed % 5) + 1) * 0.015;
  const freqY = 0.04 + (((seed >> 2) % 5) + 1) * 0.015;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inBorder = x < 14 || x >= width - 14 || y < 14 || y >= height - 14;
      if (inBorder) {
        data[idx] = 18;
        data[idx + 1] = 18;
        data[idx + 2] = 20;
        data[idx + 3] = 255;
        continue;
      }

      const inArt = x >= 26 && x <= width - 26 && y >= 56 && y <= Math.floor(height * 0.56);
      if (inArt) {
        const dx = x - cx;
        const dy = y - cy;
        const dist = Math.hypot(dx, dy);
        const wave = Math.sin(x * freqX + seed) * Math.cos(y * freqY - seed);
        const ring = Math.sin(dist * 0.09 + seed * 0.7);
        data[idx] = Math.max(0, Math.min(255, Math.round(baseR + wave * 65 + ring * 35)));
        data[idx + 1] = Math.max(0, Math.min(255, Math.round(baseG - wave * 55 + ring * 40)));
        data[idx + 2] = Math.max(0, Math.min(255, Math.round(baseB + ring * 65)));
      } else {
        // Card frame + text box
        const stripe = ((x + y + seed * 7) % 17 === 0) ? 18 : 0;
        data[idx] = Math.min(255, 210 + stripe);
        data[idx + 1] = Math.min(255, 204 + stripe);
        data[idx + 2] = Math.min(255, 192 + stripe);
      }
      data[idx + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Perturbs a synthetic card photo with warm-lamp tint, dim exposure, or mild glare. */
function applySyntheticLightingCondition(
  src: RgbaImageData,
  condition: 'daylight' | 'dim-lamp' | 'glare-sleeves',
): RgbaImageData {
  const out = new Uint8ClampedArray(src.data.length);
  const { width, height } = src;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      let r = src.data[i]!;
      let g = src.data[i + 1]!;
      let b = src.data[i + 2]!;

      if (condition === 'dim-lamp') {
        r = r * 0.72 + 12;
        g = g * 0.65 + 7;
        b = b * 0.56 + 3;
      } else if (condition === 'glare-sleeves') {
        const d = Math.hypot((x - width * 0.72) / (width * 0.2), (y - height * 0.25) / (height * 0.16));
        const glare = Math.max(0, 1 - d) * 85;
        r = r * 0.94 + glare;
        g = g * 0.94 + glare;
        b = b * 0.94 + glare;
      }

      out[i] = Math.max(0, Math.min(255, Math.round(r)));
      out[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      out[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
      out[i + 3] = 255;
    }
  }
  return { data: out, width, height };
}

async function runSyntheticSmokeBenchmark(outDir: string): Promise<void> {
  const cardCount = 24;
  const scryfallIdBytes = new Uint8Array(cardCount * 16);
  const oracleIdx = new Uint32Array(cardCount);
  const artIdx = new Uint32Array(cardCount);
  const setIdx = new Uint16Array(cardCount);
  const releaseYear = new Uint16Array(cardCount);
  const borderCode = new Uint8Array(cardCount);
  const frameEra = new Uint8Array(cardCount);
  const treatmentFlags = new Uint16Array(cardCount);
  const priceUsdCents = new Uint32Array(cardCount);
  const priceFoilCents = new Uint32Array(cardCount);
  const priceEtchedCents = new Uint32Array(cardCount);
  const collectorNumbers: string[] = [];
  const oracles = [];
  const vectors = new Int8Array(cardCount * DEFAULT_ART_VECTOR_DIM);
  const repPrinting = new Uint32Array(cardCount);
  const faceIndex = new Uint8Array(cardCount);
  const baseImages: RgbaImageData[] = [];

  for (let i = 0; i < cardCount; i++) {
    const hex = i.toString(16).padStart(4, '0');
    writeUuidBytes(`00000000-0000-4000-8000-00000000${hex}`, scryfallIdBytes, i * 16);
    oracles.push({
      oracleId: `10000000-0000-4000-8000-00000000${hex}`,
      name: `Synthetic Test Card ${i + 1}`,
      flags: ORACLE_FLAG.COMMANDER_LEGAL,
    });
    oracleIdx[i] = i;
    artIdx[i] = i;
    setIdx[i] = 0;
    releaseYear[i] = 2024;
    borderCode[i] = BORDER_CODE.black;
    frameEra[i] = FRAME_ERA['2015'];
    treatmentFlags[i] = PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL;
    priceUsdCents[i] = 250 + i * 50;
    priceFoilCents[i] = 600 + i * 75;
    priceEtchedCents[i] = 0xffffffff;
    collectorNumbers.push(String(100 + i));
    repPrinting[i] = i;

    const img = makeSyntheticCardRgba(i + 11);
    baseImages.push(img);
    const vec = computeDualCardDescriptorInt8(img);
    vectors.set(vec, i * DEFAULT_ART_VECTOR_DIM);
  }

  const printingsIndex: ScannerPrintingsIndex = {
    schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
    sets: [{ setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: SET_TYPE_CODE.masters }],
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
    artworkCount: cardCount,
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
    setCodes: ['cmm'],
    descriptors: new Int8Array(DEFAULT_SET_SYMBOL_DIM),
  };

  const indexes: LoadedScannerIndexes = {
    manifest: {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      version: 'synthetic-smoke-v1',
      generatedAt: new Date().toISOString(),
      scryfallUpdatedAt: new Date().toISOString(),
      embedderModelId: 'descriptor-dual-128d-v1',
      vectorDim: DEFAULT_ART_VECTOR_DIM,
      setSymbolDim: DEFAULT_SET_SYMBOL_DIM,
      counts: { oracles: cardCount, printings: cardCount, artworks: cardCount, setSymbols: 1 },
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

  const conditions: ReadonlyArray<'daylight' | 'dim-lamp' | 'glare-sleeves'> = [
    'daylight',
    'dim-lamp',
    'glare-sleeves',
  ];
  const specs: BenchmarkPhotoSpec[] = [];
  const syntheticPhotos = new Map<string, RgbaImageData>();

  for (let i = 0; i < cardCount; i++) {
    const cond = conditions[i % conditions.length]!;
    const key = `synthetic/${cond}/card-${i + 1}.png`;
    syntheticPhotos.set(key, applySyntheticLightingCondition(baseImages[i]!, cond));
    specs.push({
      rowIndex: i + 1,
      photoPath: key,
      resolvedPath: key,
      expectedName: `Synthetic Test Card ${i + 1}`,
      expectedSet: 'cmm',
      expectedCollectorNumber: String(100 + i),
      conditionTag: cond,
      expectedArtStyle: '',
      cropped: true,
    });
  }

  const scorecard = await runScannerBenchmark({
    indexes,
    specs,
    enableOnnxModels: false,
    outDir,
    saveFailureOverlays: false,
    loadPhoto: async (spec) => syntheticPhotos.get(spec.photoPath)!,
  });

  const { markdownPath, jsonPath } = await writeBenchmarkReports(outDir, scorecard);
  console.log(formatBenchmarkReportMarkdown(scorecard));
  console.log(`Reports written to:\n  - ${markdownPath}\n  - ${jsonPath}`);
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.init) {
    const dir = path.dirname(args.manifestPath);
    await mkdir(dir, { recursive: true });
    if (existsSync(args.manifestPath)) {
      console.log(`Manifest already exists at ${args.manifestPath} (left untouched).`);
    } else {
      await writeFile(args.manifestPath, SAMPLE_BENCHMARK_MANIFEST_CSV, 'utf8');
      console.log(`Created starter benchmark manifest at ${args.manifestPath}`);
      console.log(
        'Next: drop your phone photos into benchmark-photos/, list them in manifest.csv, and run:\n  npm run benchmark:scanner',
      );
    }
    return;
  }

  if (args.syntheticSmoke) {
    await runSyntheticSmokeBenchmark(args.outDir);
    return;
  }

  if (!existsSync(args.manifestPath)) {
    console.error(`Benchmark manifest not found at ${args.manifestPath}`);
    console.error('Run "npm run benchmark:scanner -- --init" to create a starter manifest, or "--synthetic-smoke" for a quick self-test.');
    process.exitCode = 1;
    return;
  }

  const csvText = await readFile(args.manifestPath, 'utf8');
  const specs = parseBenchmarkManifestCsv(csvText, path.dirname(args.manifestPath));
  if (specs.length === 0) {
    console.error(`No photo rows found in ${args.manifestPath}.`);
    process.exitCode = 1;
    return;
  }

  console.log(`Loading local scanner index from ${args.indexDir}...`);
  const indexes = await loadLocalScannerIndexesFromDisk(args.indexDir);
  console.log(
    `Loaded ${indexes.manifest.counts.printings.toLocaleString()} printings & ${indexes.manifest.counts.artworks.toLocaleString()} artworks (${indexes.loadTimeMs.toFixed(0)} ms).`,
  );
  console.log(`Evaluating ${specs.length} physical card photos...`);

  const scorecard = await runScannerBenchmark({
    indexes,
    specs,
    modelsDir: args.indexDir,
    enableOnnxModels: args.enableOnnx,
    maxLongEdge: args.maxLongEdge,
    outDir: args.outDir,
    saveFailureOverlays: args.saveFailureOverlays,
  });

  const { markdownPath, jsonPath } = await writeBenchmarkReports(args.outDir, scorecard);
  console.log('\n' + formatBenchmarkReportMarkdown(scorecard));
  console.log(`Reports saved:\n  - ${markdownPath}\n  - ${jsonPath}`);

  if (args.failBelowTarget && !scorecard.passes995Target) {
    console.error('Benchmark did not meet the >= 99.5% accuracy / <= 0.5% false-auto-lock gate.');
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
