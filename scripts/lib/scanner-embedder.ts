import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  batchRgbaToVisionNchwFloat32,
  extractBatchedVisionEmbeddingsFromTensor,
  extractVisionEmbeddingFromTensor,
  isValidScannerModelsManifest,
  projectEmbeddingDeterministic,
  resolveVisionModelProfile,
  rgbaToVisionNchwFloat32,
  selectVisionOutputTensor,
  type ScannerModelsManifest,
  type VisionModelProfile,
} from '../../src/scanner/onnxModels.js';
import {
  DEFAULT_ART_VECTOR_DIM,
  DEFAULT_SET_SYMBOL_DIM,
  quantizeUnitVectorToInt8,
  type ScannerArtVectorsIndex,
  type ScannerSetSymbolsIndex,
  SCANNER_BINARY_SCHEMA_VERSION,
} from '../../src/scanner/scannerBinaryCodec.js';
import {
  computeDualCardDescriptorInt8,
  computeSetSymbolDescriptorInt8,
  type RgbaImageData,
} from '../../src/scanner/visualDescriptor.js';
import { CANONICAL_WARP_HEIGHT, CANONICAL_WARP_WIDTH } from '../../src/scanner/scannerConfig.js';
import type { ScannerArtworkJob } from './scanner-catalog.js';
import { SCRYFALL_HEADERS } from './scryfall-fetcher.js';

export const DESCRIPTOR_MODEL_ID = 'descriptor-dual-128d-v1';
const VECTOR_CACHE_MAGIC = 'R99C';
const VECTOR_CACHE_VERSION = 1;

export interface CardEmbedder {
  readonly modelId: string;
  readonly vectorDim: number;
  /** Optional runtime label (e.g. `'onnxruntime-node (native CPU, 8 threads)'`). */
  readonly backendLabel?: string;
  /** Suggested batch size when `embedRgbaBatch` is implemented. */
  readonly preferredBatchSize?: number;
  embedRgba(image: RgbaImageData): Promise<Int8Array>;
  embedRgbaBatch?: (images: readonly RgbaImageData[]) => Promise<Int8Array[]>;
  dispose?: () => Promise<void>;
}

export interface VectorDiskCacheData {
  modelId: string;
  vectorDim: number;
  entries: Map<string, Int8Array>;
}

export interface ScryfallSetApiEntry {
  code: string;
  name: string;
  icon_svg_uri?: string;
}

/**
 * Deterministic seeded projection from any raw neural embedding dimension (e.g. 384/512)
 * down to `targetDim` (e.g. 128) using a fixed Rademacher/sparse-random projection matrix.
 * Re-exported from `src/scanner/onnxModels.ts` so offline indexing and live browser
 * inference execute bit-for-bit identical math.
 */
export function projectVectorDeterministic(
  raw: Float32Array | readonly number[],
  targetDim: number,
  seed = 0x52393956, // "R99V"
): Float32Array {
  return projectEmbeddingDeterministic(raw, targetDim, seed);
}

/** Creates the zero-dependency deterministic dual-region card descriptor embedder. */
export function createDescriptorCardEmbedder(): CardEmbedder {
  return {
    modelId: DESCRIPTOR_MODEL_ID,
    vectorDim: DEFAULT_ART_VECTOR_DIM,
    async embedRgba(image: RgbaImageData): Promise<Int8Array> {
      return computeDualCardDescriptorInt8(image);
    },
  };
}

interface OrtModuleLike {
  Tensor: new (
    type: 'float32',
    data: Float32Array,
    dims: readonly number[],
  ) => unknown;
  InferenceSession: {
    create: (
      model: Uint8Array | string,
      options?: Record<string, unknown>,
    ) => Promise<{
      inputNames: readonly string[];
      outputNames: readonly string[];
      run: (
        feeds: Record<string, unknown>,
      ) => Promise<Record<string, { data: unknown; dims?: readonly number[] }>>;
      release?: () => Promise<void>;
    }>;
  };
}

/**
 * Creates an ONNX neural vision embedder for encoding canonical cards with a `.onnx`
 * image backbone (`MobileCLIP-S0`, `DINOv2-Small`, `CLIP`, etc.).
 *
 * Automatically prefers native multi-threaded C++ `onnxruntime-node` (AVX2/AVX-512) with
 * dynamic batched inference (`embedRgbaBatch`) for 10x–20x faster offline index builds,
 * falling back seamlessly to `onnxruntime-web` WASM if `onnxruntime-node` is unavailable.
 *
 * Uses the EXACT same bilinear tensor preprocessing, multi-rank pooling, and deterministic
 * Rademacher projection as `src/workers/scannerWorker.ts` (`src/scanner/onnxModels.ts`)
 * so offline indexing and live camera scanning have zero train/serve skew.
 */
export async function createOnnxCardEmbedder(options: {
  modelPath: string;
  modelId?: string;
  vectorDim?: number;
  inputSize?: number;
  batchSize?: number;
  threads?: number;
  preferWebRuntime?: boolean;
  modelsManifestPath?: string;
  profileOverride?: VisionModelProfile;
}): Promise<CardEmbedder> {
  const vectorDim = options.vectorDim ?? DEFAULT_ART_VECTOR_DIM;
  // Empirically optimal default on CPU (`batch=1` stays L2/L3 cache-resident on FastViT/MobileCLIP
  // depthwise convs: ~11.3 ms/card = 88.5 cards/s vs 25.3 ms/card at batch=16, and maintains 1.0000
  // bit-exact parity with single-frame browser inference). Override with `--batch-size=N` if desired.
  const preferredBatchSize = Math.max(1, Math.min(64, options.batchSize ?? 1));

  // Auto-load sibling `models-manifest.json` when present so modelId/inputSize/mean/std stay in sync
  let modelsManifest: ScannerModelsManifest | null = null;
  const manifestCandidate =
    options.modelsManifestPath ?? path.join(path.dirname(options.modelPath), 'models-manifest.json');
  if (existsSync(manifestCandidate)) {
    try {
      const parsed: unknown = JSON.parse(await readFile(manifestCandidate, 'utf8'));
      if (isValidScannerModelsManifest(parsed)) {
        modelsManifest = parsed;
      }
    } catch {
      modelsManifest = null;
    }
  }

  const inferredModelId =
    options.modelId ?? modelsManifest?.vision?.modelId ?? path.basename(options.modelPath, '.onnx');
  const baseProfile =
    options.profileOverride ?? resolveVisionModelProfile(inferredModelId, modelsManifest);
  const profile: VisionModelProfile =
    options.inputSize !== undefined
      ? { ...baseProfile, inputSize: options.inputSize }
      : baseProfile;

  const logicalCpus = Math.max(1, os.cpus().length);
  // Physical core count (logical / 2 on SMT CPUs, clamped [2..16]) gives peak ONNX GEMM throughput
  const defaultThreads = Math.max(1, Math.min(16, logicalCpus >= 4 ? Math.floor(logicalCpus / 2) : logicalCpus));
  const intraOpNumThreads = options.threads ?? defaultThreads;

  let ort: OrtModuleLike;
  let usingNativeNode = false;
  if (!options.preferWebRuntime) {
    try {
      ort = (await import('onnxruntime-node')) as unknown as OrtModuleLike;
      usingNativeNode = true;
    } catch {
      ort = (await import('onnxruntime-web')) as unknown as OrtModuleLike;
    }
  } else {
    ort = (await import('onnxruntime-web')) as unknown as OrtModuleLike;
  }

  const session = usingNativeNode
    ? await ort.InferenceSession.create(options.modelPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
        executionMode: 'sequential',
        intraOpNumThreads,
        interOpNumThreads: 1,
        enableCpuMemArena: true,
        enableMemPattern: true,
      })
    : await ort.InferenceSession.create(await readFile(options.modelPath), {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });

  const inputName = session.inputNames[0];
  if (!inputName || session.outputNames.length === 0) {
    throw new Error(`ONNX model at ${options.modelPath} has no valid input/output tensors.`);
  }

  const backendLabel = usingNativeNode
    ? `onnxruntime-node (native CPU, ${intraOpNumThreads} threads, batch=${preferredBatchSize})`
    : `onnxruntime-web (WASM, batch=${preferredBatchSize})`;

  // Serialize `session.run()` calls cleanly so concurrent async workers never race on ORT state or buffers
  let runQueue: Promise<unknown> = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = runQueue.then(fn, fn);
    runQueue = next.catch(() => {});
    return next;
  };

  let batchSupported = true;
  const singleTensorBuf = new Float32Array(3 * profile.inputSize * profile.inputSize);
  let batchTensorBuf: Float32Array | null = null;

  const embedSingleUnlocked = async (image: RgbaImageData): Promise<Int8Array> => {
    const tensorData = rgbaToVisionNchwFloat32(image, profile, singleTensorBuf);
    const inputTensor = new ort.Tensor('float32', tensorData, [
      1,
      3,
      profile.inputSize,
      profile.inputSize,
    ]);
    const results = await session.run({ [inputName]: inputTensor });
    const selected = selectVisionOutputTensor(
      results,
      session.outputNames,
      profile.preferredOutputName,
    );
    if (!selected) {
      throw new Error(`No readable output tensor from ONNX model "${profile.id}".`);
    }
    const pooled = extractVisionEmbeddingFromTensor(selected, profile.pooling);
    if (!pooled) {
      throw new Error(`Expected Float32Array embedding from ONNX model "${profile.id}".`);
    }
    const projected = projectEmbeddingDeterministic(pooled, vectorDim);
    return quantizeUnitVectorToInt8(projected);
  };

  const embedBatchUnlocked = async (images: readonly RgbaImageData[]): Promise<Int8Array[]> => {
    const n = images.length;
    if (n === 0) return [];
    if (n === 1 || !batchSupported) {
      const out: Int8Array[] = [];
      for (const img of images) {
        out.push(await embedSingleUnlocked(img));
      }
      return out;
    }

    const neededLen = n * 3 * profile.inputSize * profile.inputSize;
    if (!batchTensorBuf || batchTensorBuf.length !== neededLen) {
      batchTensorBuf = new Float32Array(neededLen);
    }

    try {
      const tensorData = batchRgbaToVisionNchwFloat32(images, profile, batchTensorBuf);
      const inputTensor = new ort.Tensor('float32', tensorData, [
        n,
        3,
        profile.inputSize,
        profile.inputSize,
      ]);
      const results = await session.run({ [inputName]: inputTensor });
      const selected = selectVisionOutputTensor(
        results,
        session.outputNames,
        profile.preferredOutputName,
      );
      const pooledBatch = selected
        ? extractBatchedVisionEmbeddingsFromTensor(selected, n, profile.pooling)
        : null;
      if (!pooledBatch || pooledBatch.length !== n) {
        throw new Error('Model output did not match requested batch dimension.');
      }
      return pooledBatch.map((emb) =>
        quantizeUnitVectorToInt8(projectEmbeddingDeterministic(emb, vectorDim)),
      );
    } catch {
      // Custom model exported with static batch=1 -> fall back transparently to sequential
      batchSupported = false;
      const out: Int8Array[] = [];
      for (const img of images) {
        out.push(await embedSingleUnlocked(img));
      }
      return out;
    }
  };

  return {
    modelId: profile.id,
    vectorDim,
    backendLabel,
    preferredBatchSize,
    embedRgba(image: RgbaImageData): Promise<Int8Array> {
      return runSerialized(() => embedSingleUnlocked(image));
    },
    embedRgbaBatch(images: readonly RgbaImageData[]): Promise<Int8Array[]> {
      return runSerialized(() => embedBatchUnlocked(images));
    },
    async dispose(): Promise<void> {
      await runQueue.catch(() => {});
      if (typeof session.release === 'function') {
        await session.release();
      }
    },
  };
}

/** Decodes an encoded image buffer (JPEG/PNG/WebP) into a canonical RGBA pixel buffer. */
export async function decodeImageBufferToRgba(
  buffer: Buffer | Uint8Array,
  targetWidth = CANONICAL_WARP_WIDTH,
  targetHeight = CANONICAL_WARP_HEIGHT,
): Promise<RgbaImageData> {
  const sharp = (await import('sharp')).default;
  const raw = await sharp(Buffer.from(buffer))
    .ensureAlpha()
    .resize(targetWidth, targetHeight, { fit: 'fill' })
    .raw()
    .toBuffer();
  return {
    data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    width: targetWidth,
    height: targetHeight,
  };
}

/** Rasterizes a Scryfall SVG set icon into a transparent `32 x 32` RGBA pixel buffer. */
export async function rasterizeSvgToRgba(
  svgBuffer: Buffer | Uint8Array | string,
  size = 32,
): Promise<RgbaImageData> {
  const sharp = (await import('sharp')).default;
  const input = typeof svgBuffer === 'string' ? Buffer.from(svgBuffer, 'utf8') : Buffer.from(svgBuffer);
  const raw = await sharp(input, { density: 144 })
    .ensureAlpha()
    .resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .raw()
    .toBuffer();
  return {
    data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    width: size,
    height: size,
  };
}

/**
 * Reads an incremental binary vector cache (`R99C` v1) from disk.
 * Automatically returns an empty cache if the file is missing or its `modelId`/`vectorDim`
 * does not match the currently requested embedder.
 */
export async function readVectorDiskCache(
  cachePath: string,
  expectedModelId: string,
  expectedDim: number,
): Promise<VectorDiskCacheData> {
  const empty: VectorDiskCacheData = {
    modelId: expectedModelId,
    vectorDim: expectedDim,
    entries: new Map(),
  };

  if (!existsSync(cachePath)) return empty;
  try {
    const raw = await readFile(cachePath);
    if (raw.byteLength < 14) return empty;
    const magic = raw.subarray(0, 4).toString('ascii');
    if (magic !== VECTOR_CACHE_MAGIC) return empty;

    let pos = 4;
    const version = raw.readUInt16LE(pos);
    pos += 2;
    if (version !== VECTOR_CACHE_VERSION) return empty;

    const vectorDim = raw.readUInt16LE(pos);
    pos += 2;
    const count = raw.readUInt32LE(pos);
    pos += 4;
    const modelLen = raw.readUInt8(pos++);
    const modelId = raw.subarray(pos, pos + modelLen).toString('utf8');
    pos += modelLen;

    if (modelId !== expectedModelId || vectorDim !== expectedDim) {
      return empty;
    }

    const entries = new Map<string, Int8Array>();
    for (let i = 0; i < count; i++) {
      if (pos + 2 > raw.byteLength) break;
      const keyLen = raw.readUInt16LE(pos);
      pos += 2;
      if (pos + keyLen + vectorDim > raw.byteLength) break;
      const key = raw.subarray(pos, pos + keyLen).toString('utf8');
      pos += keyLen;
      const vecSlice = raw.subarray(pos, pos + vectorDim);
      const vec = new Int8Array(vectorDim);
      for (let d = 0; d < vectorDim; d++) {
        vec[d] = (vecSlice[d]! << 24) >> 24;
      }
      pos += vectorDim;
      entries.set(key, vec);
    }

    return { modelId, vectorDim, entries };
  } catch {
    return empty;
  }
}

/** Atomically writes the incremental binary vector cache (`R99C` v1) to disk. */
export async function writeVectorDiskCache(
  cachePath: string,
  cache: VectorDiskCacheData,
): Promise<void> {
  await mkdir(path.dirname(cachePath), { recursive: true });
  const modelBuf = Buffer.from(cache.modelId, 'utf8');
  const encodedKeys: Buffer[] = [];
  const vectors: Int8Array[] = [];
  let totalBytes = 4 + 2 + 2 + 4 + 1 + modelBuf.byteLength;

  for (const [key, vec] of cache.entries) {
    if (vec.length !== cache.vectorDim) continue;
    const keyBuf = Buffer.from(key, 'utf8');
    encodedKeys.push(keyBuf);
    vectors.push(vec);
    totalBytes += 2 + keyBuf.byteLength + cache.vectorDim;
  }

  const out = Buffer.allocUnsafe(totalBytes);
  let pos = 0;
  out.write(VECTOR_CACHE_MAGIC, pos, 'ascii');
  pos += 4;
  out.writeUInt16LE(VECTOR_CACHE_VERSION, pos);
  pos += 2;
  out.writeUInt16LE(cache.vectorDim, pos);
  pos += 2;
  out.writeUInt32LE(encodedKeys.length, pos);
  pos += 4;
  out.writeUInt8(modelBuf.byteLength, pos++);
  modelBuf.copy(out, pos);
  pos += modelBuf.byteLength;

  for (let i = 0; i < encodedKeys.length; i++) {
    const keyBuf = encodedKeys[i]!;
    const vec = vectors[i]!;
    out.writeUInt16LE(keyBuf.byteLength, pos);
    pos += 2;
    keyBuf.copy(out, pos);
    pos += keyBuf.byteLength;
    Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).copy(out, pos);
    pos += cache.vectorDim;
  }

  const tmpPath = `${cachePath}.tmp`;
  await writeFile(tmpPath, out);
  await rename(tmpPath, cachePath);
}

async function fetchBufferWithRetry(
  url: string,
  fetchImpl: typeof fetch,
  maxAttempts = 3,
): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(url, { headers: SCRYFALL_HEADERS });
      if (res.ok) {
        const ab = await res.arrayBuffer();
        return Buffer.from(ab);
      }
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${url}`);
}

export interface BuildArtworkVectorsOptions {
  jobs: readonly ScannerArtworkJob[];
  embedder: CardEmbedder;
  cachePath: string;
  offline?: boolean;
  concurrency?: number;
  batchSize?: number;
  checkpointEvery?: number;
  fetchImpl?: typeof fetch;
  onProgress?: (done: number, total: number, cacheHits: number, newlyEmbedded: number) => void;
}

export interface BuildArtworkVectorsResult {
  index: ScannerArtVectorsIndex;
  cacheHits: number;
  newlyEmbedded: number;
  missingCount: number;
}

/**
 * Incrementally computes `scanner-art-vectors.bin` for all deduplicated artwork jobs.
 * Existing entries in `cachePath` are reused immediately; only brand-new artworks are
 * fetched and embedded, with periodic atomic checkpoints so interrupted runs resume cleanly.
 */
export async function buildArtworkVectorsIncremental(
  options: BuildArtworkVectorsOptions,
): Promise<BuildArtworkVectorsResult> {
  const { jobs, embedder, cachePath } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const useBatchedPipeline = typeof embedder.embedRgbaBatch === 'function';
  const batchSize = Math.max(1, Math.min(64, options.batchSize ?? embedder.preferredBatchSize ?? 1));
  const defaultConcurrency = useBatchedPipeline ? 16 : 6;
  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? defaultConcurrency));
  const checkpointEvery = Math.max(50, options.checkpointEvery ?? 500);

  const cache = await readVectorDiskCache(cachePath, embedder.modelId, embedder.vectorDim);
  const missingJobs: ScannerArtworkJob[] = [];
  let cacheHits = 0;

  for (const job of jobs) {
    if (cache.entries.has(job.dedupeKey)) {
      cacheHits++;
    } else {
      missingJobs.push(job);
    }
  }

  let newlyEmbedded = 0;
  let missingCount = 0;

  if (!options.offline && missingJobs.length > 0) {
    let sinceCheckpoint = 0;
    let lastProgressReported = cacheHits;
    let checkpointInFlight: Promise<void> = Promise.resolve();

    const maybeCheckpointAndReport = async (forceReport = false): Promise<void> => {
      if (sinceCheckpoint >= checkpointEvery) {
        sinceCheckpoint = 0;
        checkpointInFlight = checkpointInFlight.then(() => writeVectorDiskCache(cachePath, cache));
        await checkpointInFlight;
      }
      const totalDone = cacheHits + newlyEmbedded + missingCount;
      if (forceReport || totalDone - lastProgressReported >= 100 || totalDone === jobs.length) {
        lastProgressReported = totalDone;
        options.onProgress?.(totalDone, jobs.length, cacheHits, newlyEmbedded);
      }
    };

    if (useBatchedPipeline && embedder.embedRgbaBatch) {
      // Pipelined producer/consumer: network workers prefetch & decode images into a bounded
      // queue (`maxBuffered = batchSize * 3`) while native ONNX embeds full batches in parallel!
      const maxBuffered = Math.max(batchSize * 3, 32);
      const readyQueue: Array<{ job: ScannerArtworkJob; rgba: RgbaImageData }> = [];
      let producersDone = false;
      let wakeConsumer: (() => void) | null = null;
      const wakeProducers: Array<() => void> = [];

      const notifyConsumer = () => {
        const fn = wakeConsumer;
        wakeConsumer = null;
        fn?.();
      };
      const notifyProducers = () => {
        while (wakeProducers.length > 0 && readyQueue.length < maxBuffered) {
          wakeProducers.shift()?.();
        }
      };

      let cursor = 0;
      const producer = async (): Promise<void> => {
        while (true) {
          while (readyQueue.length >= maxBuffered) {
            await new Promise<void>((resolve) => wakeProducers.push(resolve));
          }
          const idx = cursor++;
          if (idx >= missingJobs.length) return;
          const job = missingJobs[idx]!;
          try {
            const imgBuf = await fetchBufferWithRetry(job.imageUrl, fetchImpl);
            const rgba = await decodeImageBufferToRgba(imgBuf);
            readyQueue.push({ job, rgba });
            notifyConsumer();
          } catch {
            missingCount++;
            notifyConsumer();
          }
        }
      };

      const consumer = async (): Promise<void> => {
        while (true) {
          while (readyQueue.length < batchSize && !producersDone) {
            await new Promise<void>((resolve) => {
              wakeConsumer = resolve;
            });
          }
          if (readyQueue.length === 0) {
            if (producersDone) break;
            continue;
          }

          const batch = readyQueue.splice(0, batchSize);
          notifyProducers();

          try {
            const vecs = await embedder.embedRgbaBatch!(batch.map((b) => b.rgba));
            for (let i = 0; i < batch.length; i++) {
              const vec = vecs[i];
              if (vec) {
                cache.entries.set(batch[i]!.job.dedupeKey, vec);
                newlyEmbedded++;
                sinceCheckpoint++;
              } else {
                missingCount++;
              }
            }
          } catch {
            // Isolate any single corrupt frame by retrying items individually
            for (const item of batch) {
              try {
                const vec = await embedder.embedRgba(item.rgba);
                cache.entries.set(item.job.dedupeKey, vec);
                newlyEmbedded++;
                sinceCheckpoint++;
              } catch {
                missingCount++;
              }
            }
          }

          await maybeCheckpointAndReport();
        }
      };

      const producerPool = Promise.all(
        Array.from({ length: Math.min(concurrency, missingJobs.length) }, () => producer()),
      ).finally(() => {
        producersDone = true;
        notifyConsumer();
      });

      await Promise.all([producerPool, consumer()]);
      await checkpointInFlight;
      if (newlyEmbedded > 0) {
        await writeVectorDiskCache(cachePath, cache);
      }
      await maybeCheckpointAndReport(true);
    } else {
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const idx = cursor++;
          if (idx >= missingJobs.length) return;
          const job = missingJobs[idx]!;
          try {
            const imgBuf = await fetchBufferWithRetry(job.imageUrl, fetchImpl);
            const rgba = await decodeImageBufferToRgba(imgBuf);
            const vec = await embedder.embedRgba(rgba);
            cache.entries.set(job.dedupeKey, vec);
            newlyEmbedded++;
            sinceCheckpoint++;
            await maybeCheckpointAndReport();
          } catch {
            missingCount++;
            await maybeCheckpointAndReport();
          }
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, missingJobs.length) }, () =>
        worker(),
      );
      await Promise.all(workers);
      await checkpointInFlight;
      if (newlyEmbedded > 0) {
        await writeVectorDiskCache(cachePath, cache);
      }
    }
  } else if (options.offline) {
    missingCount = missingJobs.length;
  }

  const dim = embedder.vectorDim;
  const oracleIdx = new Uint32Array(jobs.length);
  const representativePrintingIdx = new Uint32Array(jobs.length);
  const faceIndex = new Uint8Array(jobs.length);
  const vectors = new Int8Array(jobs.length * dim);

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    oracleIdx[i] = job.oracleIdx;
    representativePrintingIdx[i] = job.representativePrintingIdx;
    faceIndex[i] = job.faceIndex;
    const vec = cache.entries.get(job.dedupeKey);
    if (vec) {
      vectors.set(vec, i * dim);
    }
  }

  return {
    index: {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: dim,
      modelId: embedder.modelId,
      oracleIdx,
      representativePrintingIdx,
      faceIndex,
      vectors,
    },
    cacheHits,
    newlyEmbedded,
    missingCount,
  };
}

export interface BuildSetSymbolsOptions {
  targetSetCodes: readonly string[];
  cachePath: string;
  setsMetaCachePath: string;
  offline?: boolean;
  concurrency?: number;
  fetchImpl?: typeof fetch;
}

export interface BuildSetSymbolsResult {
  index: ScannerSetSymbolsIndex;
  cacheHits: number;
  newlyBuilt: number;
}

/**
 * Incrementally fetches Scryfall SVG set symbols and computes 64-dim color-invariant
 * shape descriptors (`scanner-set-symbols.bin`).
 */
export async function buildSetSymbolsIncremental(
  options: BuildSetSymbolsOptions,
): Promise<BuildSetSymbolsResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const symbolModelId = 'set-symbol-edge-64d-v1';

  const cache = await readVectorDiskCache(
    options.cachePath,
    symbolModelId,
    DEFAULT_SET_SYMBOL_DIM,
  );

  const uniqueCodes = Array.from(
    new Set(options.targetSetCodes.map((c) => c.toLowerCase().trim()).filter(Boolean)),
  ).sort();

  const missingCodes = uniqueCodes.filter((code) => !cache.entries.has(code));
  const cacheHits = uniqueCodes.length - missingCodes.length;
  let newlyBuilt = 0;

  if (!options.offline && missingCodes.length > 0) {
    // Load or fetch Scryfall /sets metadata for icon_svg_uri
    let setEntries: ScryfallSetApiEntry[] = [];
    if (existsSync(options.setsMetaCachePath)) {
      try {
        const parsed = JSON.parse(await readFile(options.setsMetaCachePath, 'utf8')) as {
          data?: ScryfallSetApiEntry[];
        };
        if (Array.isArray(parsed.data)) setEntries = parsed.data;
      } catch {
        setEntries = [];
      }
    }

    const svgUriByCode = new Map<string, string>();
    for (const entry of setEntries) {
      if (entry.code && entry.icon_svg_uri) {
        svgUriByCode.set(entry.code.toLowerCase(), entry.icon_svg_uri);
      }
    }

    const stillUnmapped = missingCodes.some((c) => !svgUriByCode.has(c));
    if (stillUnmapped) {
      const resp = await fetchImpl('https://api.scryfall.com/sets', { headers: SCRYFALL_HEADERS });
      if (resp.ok) {
        const json = (await resp.json()) as { data?: ScryfallSetApiEntry[] };
        if (Array.isArray(json.data)) {
          await mkdir(path.dirname(options.setsMetaCachePath), { recursive: true });
          await writeFile(options.setsMetaCachePath, JSON.stringify(json), 'utf8');
          for (const entry of json.data) {
            if (entry.code && entry.icon_svg_uri) {
              svgUriByCode.set(entry.code.toLowerCase(), entry.icon_svg_uri);
            }
          }
        }
      }
    }

    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (true) {
        const i = cursor++;
        if (i >= missingCodes.length) return;
        const code = missingCodes[i]!;
        const svgUrl = svgUriByCode.get(code);
        if (!svgUrl) continue;
        try {
          const svgBuf = await fetchBufferWithRetry(svgUrl, fetchImpl);
          const rgba = await rasterizeSvgToRgba(svgBuf, 32);
          const desc = computeSetSymbolDescriptorInt8(rgba);
          cache.entries.set(code, desc);
          newlyBuilt++;
        } catch {
          // Skip unavailable SVG icons cleanly
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, missingCodes.length) }, () =>
      worker(),
    );
    await Promise.all(workers);

    if (newlyBuilt > 0) {
      await writeVectorDiskCache(options.cachePath, cache);
    }
  }

  const finalCodes: string[] = [];
  const finalVecs: Int8Array[] = [];
  for (const code of uniqueCodes) {
    const vec = cache.entries.get(code);
    if (vec) {
      finalCodes.push(code);
      finalVecs.push(vec);
    }
  }

  const descriptors = new Int8Array(finalCodes.length * DEFAULT_SET_SYMBOL_DIM);
  for (let i = 0; i < finalVecs.length; i++) {
    descriptors.set(finalVecs[i]!, i * DEFAULT_SET_SYMBOL_DIM);
  }

  return {
    index: {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      descriptorDim: DEFAULT_SET_SYMBOL_DIM,
      setCodes: finalCodes,
      descriptors,
    },
    cacheHits,
    newlyBuilt,
  };
}
