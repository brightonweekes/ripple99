import {
  rectifyAndNormalizeCardFrame,
  type GuideRect,
} from '../scanner/cardGeometry.js';
import {
  loadOnnxRuntime,
  type LoadedScannerRuntime,
} from '../scanner/lazyScannerRuntime.js';
import {
  CARD_TEXT_ROIS,
  decodeCtcLogitsToText,
  extractCardRoiCrop,
} from '../scanner/ocrPostProcess.js';
import {
  fetchAndCacheScannerModel,
  syncScannerAssets,
} from '../scanner/scannerAssets.js';
import {
  l2NormalizeInPlace,
  type ScannerManifest,
} from '../scanner/scannerBinaryCodec.js';
import {
  getScannerAssetBaseUrl,
  SCANNER_ASSET_PATHS,
} from '../scanner/scannerConfig.js';
import {
  resolveCardAndPrinting,
  TemporalConsensusTracker,
} from '../scanner/setDisambiguator.js';
import {
  buildScannerLookupTables,
  searchTopKArtworks,
  type ScannerLookupTables,
} from '../scanner/vectorSearch.js';
import {
  computeDualCardDescriptor,
  type RgbaImageData,
} from '../scanner/visualDescriptor.js';
import type {
  CardQuad,
  FrameQualityMetrics,
  LoadedScannerIndexes,
  ScannedPrintingResult,
  ScannerAssetProgress,
} from '../types/scanner.js';

export type ScannerWorkerRequest =
  | {
      type: 'INIT_SCANNER';
      baseUrl?: string;
      forceRefresh?: boolean;
      enableOnnxModels?: boolean;
    }
  | {
      type: 'SCAN_FRAME';
      requestId: number;
      width: number;
      height: number;
      rgbaBuffer: ArrayBuffer;
      guideRect?: GuideRect;
      isStaticImage?: boolean;
      includeDebugCrop?: boolean;
    }
  | {
      type: 'RESET_CONSENSUS';
    }
  | {
      type: 'DISPOSE_SCANNER';
    };

export type ScannerWorkerResponse =
  | {
      type: 'SCANNER_STATUS';
      payload: ScannerAssetProgress;
    }
  | {
      type: 'SCANNER_READY';
      manifest: ScannerManifest;
      fromCache: boolean;
      loadTimeMs: number;
      onnxVisionEnabled: boolean;
      onnxOcrEnabled: boolean;
    }
  | {
      type: 'SCANNER_FRAME_RESULT';
      requestId: number;
      quality: FrameQualityMetrics;
      quad: CardQuad;
      result: ScannedPrintingResult | null;
      droppedForBlur: boolean;
      latencyMs: number;
      debugNormalizedRgba?: ArrayBuffer;
      debugWidth?: number;
      debugHeight?: number;
    }
  | {
      type: 'SCANNER_ERROR';
      requestId?: number;
      message: string;
    };

export interface ScannerWorkerOps {
  syncAssets: typeof syncScannerAssets;
  loadRuntime: typeof loadOnnxRuntime;
  fetchModel: typeof fetchAndCacheScannerModel;
}

const DEFAULT_WORKER_OPS: ScannerWorkerOps = {
  syncAssets: syncScannerAssets,
  loadRuntime: loadOnnxRuntime,
  fetchModel: fetchAndCacheScannerModel,
};

interface OnnxSessionLike {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: unknown; dims?: readonly number[] }>>;
  release?: () => Promise<void>;
}

/** Deterministic Rademacher projection matching `scripts/lib/scanner-embedder.ts`. */
function projectEmbeddingDeterministic(
  raw: Float32Array,
  targetDim: number,
  seed = 0x52393956,
): Float32Array {
  if (raw.length === targetDim) return new Float32Array(raw);
  const out = new Float32Array(targetDim);
  let state = seed >>> 0;
  const nextRand = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  const scale = 1 / Math.sqrt(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i]! * scale;
    if (val === 0) continue;
    for (let j = 0; j < targetDim; j++) {
      out[j] = nextRand() < 0.5 ? out[j]! + val : out[j]! - val;
    }
  }
  return out;
}

/** Resizes an RGBA crop into a normalized NCHW `Float32Array` tensor for ONNX Vision / OCR models. */
function rgbaToNchwFloat32(
  src: RgbaImageData,
  outW: number,
  outH: number,
  mean: readonly [number, number, number],
  std: readonly [number, number, number],
): Float32Array {
  const hw = outW * outH;
  const tensor = new Float32Array(3 * hw);

  for (let y = 0; y < outH; y++) {
    const sy = Math.min(src.height - 1, Math.floor(((y + 0.5) * src.height) / outH));
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(src.width - 1, Math.floor(((x + 0.5) * src.width) / outW));
      const srcIdx = (sy * src.width + sx) * 4;
      const dstIdx = y * outW + x;

      tensor[dstIdx] = (src.data[srcIdx]! / 255 - mean[0]) / std[0];
      tensor[hw + dstIdx] = (src.data[srcIdx + 1]! / 255 - mean[1]) / std[1];
      tensor[2 * hw + dstIdx] = (src.data[srcIdx + 2]! / 255 - mean[2]) / std[2];
    }
  }

  return tensor;
}

/**
 * Stateful request router for the Card Scanner Web Worker.
 * Runs geometry rectification, neural/descriptor embedding, constrained OCR,
 * cascading set disambiguation, and multi-frame consensus completely off the UI thread.
 */
export class ScannerWorkerController {
  private indexes: LoadedScannerIndexes | null = null;
  private tables: ScannerLookupTables | null = null;
  private runtime: LoadedScannerRuntime | null = null;
  private visionSession: OnnxSessionLike | null = null;
  private ocrSession: OnnxSessionLike | null = null;
  private ocrAlphabet: string[] = [];
  private isInitializing = false;
  private readonly consensus = new TemporalConsensusTracker();

  constructor(
    private readonly post: (message: ScannerWorkerResponse, transfer?: Transferable[]) => void,
    private readonly ops: ScannerWorkerOps = DEFAULT_WORKER_OPS,
  ) {}

  private async tryInitializeOptionalOnnxModels(baseUrl: string, version: string): Promise<void> {
    try {
      const runtime = await this.ops.loadRuntime({ assetBaseUrl: baseUrl });
      this.runtime = runtime;
      const providers = [...runtime.executionProviders];

      // 1. Optional ONNX Vision Encoder (only activated if index uses an ONNX model, not descriptor-dual)
      const needsOnnxVision =
        this.indexes !== null &&
        !this.indexes.manifest.embedderModelId.startsWith('descriptor-');

      if (needsOnnxVision) {
        try {
          const { buffer } = await this.ops.fetchModel(SCANNER_ASSET_PATHS.visionModel, {
            baseUrl,
            version,
          });
          this.visionSession = (await runtime.ort.InferenceSession.create(buffer, {
            executionProviders: providers,
          })) as unknown as OnnxSessionLike;
        } catch {
          this.visionSession = null;
        }
      }

      // 2. Optional ONNX Mobile OCR (PP-OCRv4 recognition + dictionary)
      try {
        const [{ buffer: ocrBuf }, { buffer: dictBuf }] = await Promise.all([
          this.ops.fetchModel(SCANNER_ASSET_PATHS.ocrModel, { baseUrl, version }),
          this.ops.fetchModel(SCANNER_ASSET_PATHS.ocrDict, { baseUrl, version }),
        ]);
        const dictText = new TextDecoder('utf-8').decode(new Uint8Array(dictBuf));
        this.ocrAlphabet = dictText
          .split(/\r?\n/)
          .map((l) => l.replace(/\r$/, ''))
          .filter((l) => l.length > 0);
        this.ocrSession = (await runtime.ort.InferenceSession.create(ocrBuf, {
          executionProviders: providers,
        })) as unknown as OnnxSessionLike;
      } catch {
        this.ocrSession = null;
        this.ocrAlphabet = [];
      }
    } catch {
      // Gracefully operate in pure descriptor + set-symbol + border mode
      this.visionSession = null;
      this.ocrSession = null;
    }
  }

  private async embedNormalizedCard(card: RgbaImageData): Promise<Float32Array> {
    if (this.visionSession && this.runtime && this.indexes) {
      const inputName = this.visionSession.inputNames[0];
      const outputName = this.visionSession.outputNames[0];
      if (inputName && outputName) {
        const tensorData = rgbaToNchwFloat32(
          card,
          224,
          224,
          [0.48145466, 0.4578275, 0.40821073],
          [0.26862954, 0.26130258, 0.27577711],
        );
        const inputTensor = new this.runtime.ort.Tensor('float32', tensorData, [1, 3, 224, 224]);
        const output = await this.visionSession.run({ [inputName]: inputTensor });
        const raw = output[outputName]?.data;
        if (raw instanceof Float32Array) {
          const projected = projectEmbeddingDeterministic(
            raw,
            this.indexes.artVectorsIndex.vectorDim,
          );
          return l2NormalizeInPlace(projected);
        }
      }
    }

    return computeDualCardDescriptor(card);
  }

  private async runMobileOcrOnCrop(crop: RgbaImageData): Promise<string | null> {
    if (!this.ocrSession || !this.runtime || this.ocrAlphabet.length === 0) {
      return null;
    }
    const inputName = this.ocrSession.inputNames[0];
    const outputName = this.ocrSession.outputNames[0];
    if (!inputName || !outputName) return null;

    // Standard PP-OCRv4 mobile recognition input: height 48, dynamic width up to 320
    const targetH = 48;
    const targetW = Math.min(320, Math.max(48, Math.round((crop.width / crop.height) * targetH)));
    const tensorData = rgbaToNchwFloat32(crop, targetW, targetH, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
    const inputTensor = new this.runtime.ort.Tensor('float32', tensorData, [
      1,
      3,
      targetH,
      targetW,
    ]);
    const output = await this.ocrSession.run({ [inputName]: inputTensor });
    const outObj = output[outputName];
    if (!(outObj?.data instanceof Float32Array) || !outObj.dims || outObj.dims.length < 3) {
      return null;
    }
    const timeSteps = outObj.dims[1]!;
    const vocabSize = outObj.dims[2]!;
    const decoded = decodeCtcLogitsToText(outObj.data, timeSteps, vocabSize, this.ocrAlphabet);
    return decoded.text || null;
  }

  async handleMessage(message: ScannerWorkerRequest): Promise<void> {
    if (message.type === 'RESET_CONSENSUS') {
      this.consensus.reset();
      return;
    }

    if (message.type === 'DISPOSE_SCANNER') {
      this.consensus.reset();
      await this.visionSession?.release?.();
      await this.ocrSession?.release?.();
      this.visionSession = null;
      this.ocrSession = null;
      return;
    }

    if (message.type === 'INIT_SCANNER') {
      if (this.isInitializing) return;
      this.isInitializing = true;
      try {
        const baseUrl = message.baseUrl ?? getScannerAssetBaseUrl();
        const loaded = await this.ops.syncAssets({
          baseUrl,
          forceRefresh: message.forceRefresh,
          onProgress: (payload) => {
            this.post({ type: 'SCANNER_STATUS', payload });
          },
        });
        this.indexes = loaded;
        this.tables = buildScannerLookupTables(loaded.printingsIndex, loaded.setSymbolsIndex);
        this.consensus.reset();

        if (message.enableOnnxModels !== false) {
          await this.tryInitializeOptionalOnnxModels(baseUrl, loaded.manifest.version);
        }

        this.post({
          type: 'SCANNER_READY',
          manifest: loaded.manifest,
          fromCache: loaded.fromCache,
          loadTimeMs: loaded.loadTimeMs,
          onnxVisionEnabled: this.visionSession !== null,
          onnxOcrEnabled: this.ocrSession !== null,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to initialize card scanner.';
        this.post({
          type: 'SCANNER_STATUS',
          payload: { stage: 'error', progressPercent: 0, message: msg },
        });
        this.post({ type: 'SCANNER_ERROR', message: msg });
      } finally {
        this.isInitializing = false;
      }
      return;
    }

    if (message.type === 'SCAN_FRAME') {
      if (!this.indexes || !this.tables) {
        this.post({
          type: 'SCANNER_ERROR',
          requestId: message.requestId,
          message: 'Scanner index is not initialized yet.',
        });
        return;
      }

      const t0 = performance.now();
      const frame: RgbaImageData = {
        data: new Uint8Array(message.rgbaBuffer),
        width: message.width,
        height: message.height,
      };

      const rectified = rectifyAndNormalizeCardFrame(frame, {
        guideRect: message.guideRect,
      });

      // Skip blurry / pitch-dark live video frames early (< 2 ms!) unless it's a static photo upload
      if (!message.isStaticImage && (rectified.quality.isBlurry || rectified.quality.isTooDark)) {
        this.post({
          type: 'SCANNER_FRAME_RESULT',
          requestId: message.requestId,
          quality: rectified.quality,
          quad: rectified.quad,
          result: null,
          droppedForBlur: true,
          latencyMs: performance.now() - t0,
        });
        return;
      }

      const queryVector = await this.embedNormalizedCard(rectified.normalized);
      const artworkSearch = searchTopKArtworks(
        queryVector,
        this.indexes.artVectorsIndex,
        10,
      );

      // Run optional ONNX mobile OCR on targeted crops when OCR session is available
      let titleOcrText: string | null = null;
      let collectorOcrText: string | null = null;
      if (this.ocrSession) {
        const titleCrop = extractCardRoiCrop(rectified.normalized, CARD_TEXT_ROIS.titleBar, {
          scale: 1.5,
          invertIfDarkBackground: true,
        });
        const collectorCrop = extractCardRoiCrop(
          rectified.warped,
          CARD_TEXT_ROIS.collectorLine,
          { scale: 2, invertIfDarkBackground: true },
        );
        titleOcrText = await this.runMobileOcrOnCrop(titleCrop);
        collectorOcrText = await this.runMobileOcrOnCrop(collectorCrop);
      }

      const singleResolution = resolveCardAndPrinting(
        {
          artworkSearch,
          warpedCard: rectified.warped,
          normalizedCard: rectified.normalized,
          titleOcrText,
          collectorOcrText,
        },
        this.indexes.printingsIndex,
        this.indexes.setSymbolsIndex,
        this.tables,
      );

      const latencyMs = performance.now() - t0;
      const result = singleResolution
        ? this.consensus.push(
            singleResolution,
            latencyMs,
            Date.now(),
            Boolean(message.isStaticImage),
          )
        : null;

      if (message.includeDebugCrop) {
        const debugCopy = new Uint8Array(rectified.normalized.data).buffer;
        this.post(
          {
            type: 'SCANNER_FRAME_RESULT',
            requestId: message.requestId,
            quality: rectified.quality,
            quad: rectified.quad,
            result,
            droppedForBlur: false,
            latencyMs,
            debugNormalizedRgba: debugCopy,
            debugWidth: rectified.normalized.width,
            debugHeight: rectified.normalized.height,
          },
          [debugCopy],
        );
      } else {
        this.post({
          type: 'SCANNER_FRAME_RESULT',
          requestId: message.requestId,
          quality: rectified.quality,
          quad: rectified.quad,
          result,
          droppedForBlur: false,
          latencyMs,
        });
      }
    }
  }
}

// Bind module Web Worker listener cleanly when executed in a real Worker context
const isDedicatedWorker =
  typeof self !== 'undefined' &&
  typeof (self as unknown as DedicatedWorkerGlobalScope).postMessage === 'function' &&
  typeof window === 'undefined';

if (isDedicatedWorker) {
  const workerGlobal = self as unknown as DedicatedWorkerGlobalScope;
  const controller = new ScannerWorkerController((msg, transfer) => {
    if (transfer && transfer.length > 0) {
      workerGlobal.postMessage(msg, transfer);
    } else {
      workerGlobal.postMessage(msg);
    }
  });

  // Latest-frame-wins drop guard so mobile devices never build up a processing backlog
  let activeScanInFlight = false;
  let queuedScanFrame: Extract<ScannerWorkerRequest, { type: 'SCAN_FRAME' }> | null = null;

  const drainQueuedScan = async (): Promise<void> => {
    while (queuedScanFrame) {
      const next = queuedScanFrame;
      queuedScanFrame = null;
      await controller.handleMessage(next);
    }
  };

  workerGlobal.onmessage = (event: MessageEvent<ScannerWorkerRequest>) => {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === 'SCAN_FRAME' && !msg.isStaticImage) {
      if (activeScanInFlight) {
        queuedScanFrame = msg;
        return;
      }
      activeScanInFlight = true;
      void controller
        .handleMessage(msg)
        .then(drainQueuedScan)
        .finally(() => {
          activeScanInFlight = false;
        });
      return;
    }

    void controller.handleMessage(msg);
  };
}
