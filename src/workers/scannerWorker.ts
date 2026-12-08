import {
  rectifyAndNormalizeCardFrame,
  type GuideRect,
} from '../scanner/cardGeometry.js';
import {
  loadOnnxRuntime,
  type LoadedScannerRuntime,
  type ScannerExecutionProvider,
} from '../scanner/lazyScannerRuntime.js';
import {
  CARD_TEXT_ROIS,
  decodeBatchedCtcLogitsToTexts,
  decodeCtcLogitsToText,
  extractCardRoiCrop,
  matchCollectorLineToCandidates,
  matchTitleAgainstOracles,
  parseCollectorLineTokens,
} from '../scanner/ocrPostProcess.js';
import {
  batchOcrCropsToNchwFloat32,
  DEFAULT_OCR_MODEL_PROFILE,
  extractVisionEmbeddingFromTensor,
  isValidScannerModelsManifest,
  parseOcrDictionaryText,
  prepareOcrCropForRecognition,
  projectEmbeddingDeterministic,
  resolveOcrModelProfile,
  resolveVisionModelProfile,
  rgbaToOcrNchwFloat32,
  rgbaToVisionNchwFloat32,
  selectVisionOutputTensor,
  type OcrModelProfile,
  type ScannerModelsManifest,
  type VisionModelProfile,
} from '../scanner/onnxModels.js';
import {
  fetchAndCacheScannerModel,
  syncScannerAssets,
} from '../scanner/scannerAssets.js';
import {
  FRAME_ERA,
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
  type ArtworkSearchResult,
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

export interface FrameStageTimingMs {
  preprocess: number;
  vision: number;
  search: number;
  ocr: number;
  disambiguate: number;
}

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
      executionProvider?: ScannerExecutionProvider | 'none';
      visionModelLabel?: string;
    }
  | {
      type: 'SCANNER_FRAME_RESULT';
      requestId: number;
      quality: FrameQualityMetrics;
      quad: CardQuad;
      result: ScannedPrintingResult | null;
      droppedForBlur: boolean;
      latencyMs: number;
      stageTimingMs?: FrameStageTimingMs;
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
  run: (
    feeds: Record<string, unknown>,
  ) => Promise<Record<string, { data: unknown; dims?: readonly number[] }>>;
  release?: () => Promise<void>;
}

interface OcrLineResult {
  text: string;
  confidence: number;
}

/**
 * Stateful request router for the Card Scanner Web Worker.
 * Runs lighting-resilient geometry rectification, local AI ONNX neural embedding
 * (with fast dual-descriptor fallback), smart cascaded & batched PP-OCRv4/v5 mobile OCR,
 * OCR-guided Oracle artwork rescue, 4-layer exact-set disambiguation, and temporal
 * multi-frame consensus completely off the UI thread.
 */
export class ScannerWorkerController {
  private indexes: LoadedScannerIndexes | null = null;
  private tables: ScannerLookupTables | null = null;
  private runtime: LoadedScannerRuntime | null = null;
  private visionSession: OnnxSessionLike | null = null;
  private ocrSession: OnnxSessionLike | null = null;
  private visionProfile: VisionModelProfile | null = null;
  private ocrProfile: OcrModelProfile = DEFAULT_OCR_MODEL_PROFILE;
  private ocrAlphabet: string[] = [];
  private ocrSupportsBatch = true;
  private activeProvider: ScannerExecutionProvider | 'none' = 'none';
  private visionTensorBuffer: Float32Array | null = null;
  private isInitializing = false;
  private readonly consensus = new TemporalConsensusTracker();

  constructor(
    private readonly post: (message: ScannerWorkerResponse, transfer?: Transferable[]) => void,
    private readonly ops: ScannerWorkerOps = DEFAULT_WORKER_OPS,
  ) {}

  private static isWasmInitError(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    return /initWasm|initializeWebAssembly|wasm backend|\[wasm\]|ort-wasm|dynamically imported module/i.test(
      msg,
    );
  }

  private async createOptimizedSession(
    runtime: LoadedScannerRuntime,
    modelBuffer: ArrayBuffer,
  ): Promise<{ session: OnnxSessionLike; provider: ScannerExecutionProvider }> {
    const providers = [...runtime.executionProviders];
    const baseOpts = {
      graphOptimizationLevel: 'all' as const,
      enableCpuMemArena: true,
      enableMemPattern: true,
    };

    try {
      const session = (await runtime.ort.InferenceSession.create(modelBuffer, {
        ...baseOpts,
        executionProviders: providers,
      })) as unknown as OnnxSessionLike;
      return { session, provider: providers[0] ?? 'wasm' };
    } catch (primaryErr) {
      // If WebGPU session creation fails on a quirky GPU driver (not WASM init itself),
      // retry cleanly on WASM SIMD. Never mask a WASM init error with a secondary
      // "previous call to 'initWasm()' failed" error.
      if (
        providers.includes('webgpu') &&
        providers.includes('wasm') &&
        !ScannerWorkerController.isWasmInitError(primaryErr)
      ) {
        try {
          const session = (await runtime.ort.InferenceSession.create(modelBuffer, {
            ...baseOpts,
            executionProviders: ['wasm'],
          })) as unknown as OnnxSessionLike;
          return { session, provider: 'wasm' };
        } catch (fallbackErr) {
          const fallbackMsg =
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          if (
            /previous call to ['"]?(?:initWasm|initializeWebAssembly)\(\)['"]? failed/i.test(
              fallbackMsg,
            )
          ) {
            throw primaryErr;
          }
          throw fallbackErr;
        }
      }
      throw primaryErr;
    }
  }

  private async tryLoadModelsManifest(
    baseUrl: string,
    version: string,
  ): Promise<ScannerModelsManifest | null> {
    try {
      const { buffer } = await this.ops.fetchModel(SCANNER_ASSET_PATHS.modelsManifest, {
        baseUrl,
        version,
      });
      const text = new TextDecoder('utf-8').decode(new Uint8Array(buffer));
      const parsed: unknown = JSON.parse(text);
      return isValidScannerModelsManifest(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  private async tryInitializeOptionalOnnxModels(
    baseUrl: string,
    version: string,
  ): Promise<{ requiredVisionError?: string }> {
    const embedderModelId = this.indexes?.manifest.embedderModelId ?? '';
    const needsOnnxVision =
      this.indexes !== null && !embedderModelId.startsWith('descriptor-');

    try {
      this.post({
        type: 'SCANNER_STATUS',
        payload: {
          stage: 'loading-models',
          progressPercent: 92,
          message: 'Loading local AI vision & OCR models...',
        },
      });

      const [runtime, modelsManifest] = await Promise.all([
        this.ops.loadRuntime({ assetBaseUrl: baseUrl }),
        this.tryLoadModelsManifest(baseUrl, version),
      ]);
      this.runtime = runtime;
      this.ocrProfile = resolveOcrModelProfile(modelsManifest);

      let requiredVisionError: string | undefined;

      // Download Vision & OCR model assets in parallel for minimal cold-start latency,
      // then initialize ORT sessions sequentially so onnxruntime-web's internal
      // initWasm() is never called concurrently or masked by optional OCR failures.
      const visionDownloadTask = (async (): Promise<
        { buffer: ArrayBuffer } | { error: unknown } | null
      > => {
        if (!needsOnnxVision) return null;
        try {
          const visionRelPath = modelsManifest?.vision?.path ?? SCANNER_ASSET_PATHS.visionModel;
          const visionVersion = modelsManifest?.vision?.sha256?.slice(0, 12) ?? version;
          const { buffer } = await this.ops.fetchModel(visionRelPath, {
            baseUrl,
            version: visionVersion,
          });
          return { buffer };
        } catch (error) {
          return { error };
        }
      })();

      const ocrDownloadTask = (async (): Promise<
        { ocrBuf: ArrayBuffer; alphabet: string[] } | { error: unknown }
      > => {
        try {
          const ocrRelPath = modelsManifest?.ocr?.path ?? SCANNER_ASSET_PATHS.ocrModel;
          const dictRelPath = modelsManifest?.ocr?.dictPath ?? SCANNER_ASSET_PATHS.ocrDict;
          const ocrVersion = modelsManifest?.ocr?.sha256?.slice(0, 12) ?? version;
          const [{ buffer: ocrBuf }, { buffer: dictBuf }] = await Promise.all([
            this.ops.fetchModel(ocrRelPath, { baseUrl, version: ocrVersion }),
            this.ops.fetchModel(dictRelPath, { baseUrl, version: ocrVersion }),
          ]);
          const dictText = new TextDecoder('utf-8').decode(new Uint8Array(dictBuf));
          return { ocrBuf, alphabet: parseOcrDictionaryText(dictText) };
        } catch (error) {
          return { error };
        }
      })();

      const [visionDownload, ocrDownload] = await Promise.all([
        visionDownloadTask,
        ocrDownloadTask,
      ]);

      if (visionDownload !== null) {
        if ('error' in visionDownload) {
          this.visionSession = null;
          this.visionProfile = null;
          this.visionTensorBuffer = null;
          requiredVisionError =
            visionDownload.error instanceof Error
              ? visionDownload.error.message
              : 'Failed to download ONNX vision model.';
          console.warn(
            '[Ripple99 Scanner] Failed to load ONNX Vision model:',
            visionDownload.error,
          );
        } else {
          try {
            const created = await this.createOptimizedSession(runtime, visionDownload.buffer);
            this.visionSession = created.session;
            this.activeProvider = created.provider;
            this.visionProfile = resolveVisionModelProfile(embedderModelId, modelsManifest);
            const tensorLen = 3 * this.visionProfile.inputSize * this.visionProfile.inputSize;
            this.visionTensorBuffer = new Float32Array(tensorLen);
          } catch (err) {
            this.visionSession = null;
            this.visionProfile = null;
            this.visionTensorBuffer = null;
            requiredVisionError =
              err instanceof Error ? err.message : 'Failed to initialize ONNX vision model.';
            console.warn('[Ripple99 Scanner] Failed to load ONNX Vision model:', err);
          }
        }
      }

      if (!requiredVisionError) {
        if ('error' in ocrDownload) {
          this.ocrSession = null;
          this.ocrAlphabet = [];
          console.warn('[Ripple99 Scanner] Optional ONNX OCR unavailable:', ocrDownload.error);
        } else {
          try {
            const created = await this.createOptimizedSession(runtime, ocrDownload.ocrBuf);
            this.ocrSession = created.session;
            this.ocrAlphabet = ocrDownload.alphabet;
            this.ocrSupportsBatch = true;
            if (this.activeProvider === 'none') {
              this.activeProvider = created.provider;
            }
          } catch (err) {
            this.ocrSession = null;
            this.ocrAlphabet = [];
            console.warn('[Ripple99 Scanner] Optional ONNX OCR unavailable:', err);
          }
        }
      }

      return { requiredVisionError };
    } catch (err) {
      // Gracefully operate in descriptor mode ONLY if index is a descriptor index;
      // never silently search a neural ONNX index with incompatible handcrafted descriptors!
      this.visionSession = null;
      this.ocrSession = null;
      this.visionProfile = null;
      this.visionTensorBuffer = null;
      this.activeProvider = 'none';
      if (needsOnnxVision) {
        const reason =
          err instanceof Error ? err.message : 'Failed to initialize ONNX Runtime.';
        console.warn('[Ripple99 Scanner] ONNX Runtime failed to initialize:', err);
        return { requiredVisionError: reason };
      }
      return {};
    }
  }

  private async embedNormalizedCard(card: RgbaImageData): Promise<Float32Array> {
    if (this.visionSession && this.runtime && this.indexes) {
      const inputName = this.visionSession.inputNames[0];
      if (inputName) {
        const profile =
          this.visionProfile ??
          resolveVisionModelProfile(this.indexes.manifest.embedderModelId);
        const tensorData = rgbaToVisionNchwFloat32(
          card,
          profile,
          this.visionTensorBuffer ?? undefined,
        );
        const inputTensor = new this.runtime.ort.Tensor('float32', tensorData, [
          1,
          3,
          profile.inputSize,
          profile.inputSize,
        ]);
        const outputs = await this.visionSession.run({ [inputName]: inputTensor });
        const selected = selectVisionOutputTensor(
          outputs,
          this.visionSession.outputNames,
          profile.preferredOutputName,
        );
        if (selected) {
          const pooled = extractVisionEmbeddingFromTensor(selected, profile.pooling);
          if (pooled) {
            const projected = projectEmbeddingDeterministic(
              pooled,
              this.indexes.artVectorsIndex.vectorDim,
            );
            return l2NormalizeInPlace(projected);
          }
        }
      }
    }

    return computeDualCardDescriptor(card);
  }

  private async runMobileOcrSingle(crop: RgbaImageData): Promise<OcrLineResult | null> {
    if (!this.ocrSession || !this.runtime || this.ocrAlphabet.length === 0) {
      return null;
    }
    const inputName = this.ocrSession.inputNames[0];
    const outputName = this.ocrSession.outputNames[0];
    if (!inputName || !outputName) return null;

    const { tensor, width, height } = rgbaToOcrNchwFloat32(crop, this.ocrProfile);
    const inputTensor = new this.runtime.ort.Tensor('float32', tensor, [1, 3, height, width]);
    const output = await this.ocrSession.run({ [inputName]: inputTensor });
    const outObj = output[outputName];
    if (!(outObj?.data instanceof Float32Array) || !outObj.dims || outObj.dims.length < 3) {
      return null;
    }
    const timeSteps = outObj.dims[1]!;
    const vocabSize = outObj.dims[2]!;
    const decoded = decodeCtcLogitsToText(outObj.data, timeSteps, vocabSize, this.ocrAlphabet, {
      useSpaceChar: this.ocrProfile.useSpaceChar,
    });
    return decoded.text ? decoded : null;
  }

  /**
   * Recognizes 1+ preprocessed single-line text crops. Uses a single batched ONNX inference
   * (`[B, 3, 48, W]`) when `crops.length > 1` for ~40% lower latency, with transparent
   * fallback to sequential execution if the loaded ONNX graph fixes `batch = 1`.
   */
  private async runMobileOcrBatch(
    crops: readonly RgbaImageData[],
  ): Promise<Array<OcrLineResult | null>> {
    if (!this.ocrSession || !this.runtime || this.ocrAlphabet.length === 0 || crops.length === 0) {
      return crops.map(() => null);
    }
    if (crops.length === 1) {
      return [await this.runMobileOcrSingle(crops[0]!)];
    }

    const inputName = this.ocrSession.inputNames[0];
    const outputName = this.ocrSession.outputNames[0];
    if (!inputName || !outputName) return crops.map(() => null);

    if (this.ocrSupportsBatch) {
      try {
        const packed = batchOcrCropsToNchwFloat32(crops, this.ocrProfile);
        const inputTensor = new this.runtime.ort.Tensor('float32', packed.tensor, [
          packed.batchSize,
          3,
          packed.height,
          packed.width,
        ]);
        const output = await this.ocrSession.run({ [inputName]: inputTensor });
        const outObj = output[outputName];
        if (
          outObj?.data instanceof Float32Array &&
          outObj.dims &&
          outObj.dims.length >= 3 &&
          outObj.dims[0] === packed.batchSize
        ) {
          const decoded = decodeBatchedCtcLogitsToTexts(
            outObj.data,
            packed.batchSize,
            outObj.dims[1]!,
            outObj.dims[2]!,
            this.ocrAlphabet,
            this.ocrProfile.useSpaceChar,
          );
          return decoded.map((d) => (d.text ? d : null));
        }
      } catch {
        // Model likely exported with static batch=1; disable batching permanently for this session
        this.ocrSupportsBatch = false;
      }
    }

    const results: Array<OcrLineResult | null> = [];
    for (const crop of crops) {
      results.push(await this.runMobileOcrSingle(crop));
    }
    return results;
  }

  /**
   * Smart Cascaded ONNX OCR:
   *   - Skips redundant OCR on live video when neural Vision already locked a unique printing
   *     with high score & wide margin (keeping live latency ~30-60 ms!).
   *   - Runs targeted Title Bar OCR whenever Vision is uncertain, glared, static, or descriptor-only.
   *   - Splits the 2-line M15+ bottom-left collector block into two single-line crops
   *     (`collectorTopLine` + `collectorBottomLine`) and runs them in ONE batched ONNX pass
   *     whenever the matched card/art has multiple printings.
   *   - Automatically runs bottom-center Copyright Line OCR for pre-2015 reprints when needed.
   */
  private async runSmartCascadedOcr(params: {
    warped: RgbaImageData;
    normalized: RgbaImageData;
    quality: FrameQualityMetrics;
    artworkSearch: ArtworkSearchResult;
    isStaticImage: boolean;
  }): Promise<{
    titleOcrText: string | null;
    titleOcrConfidence?: number;
    collectorOcrText: string | null;
    collectorOcrConfidence?: number;
    copyrightOcrText: string | null;
  }> {
    if (!this.ocrSession || !this.indexes || !this.tables) {
      return {
        titleOcrText: null,
        collectorOcrText: null,
        copyrightOcrText: null,
      };
    }

    const topHit = params.artworkSearch.hits[0];
    let candidatePrintings = topHit
      ? this.tables.printingsByArt.get(topHit.artIdx) ?? []
      : [];

    const hasNeuralVision = this.visionSession !== null;
    const visionHighConfidence =
      Boolean(topHit) &&
      hasNeuralVision &&
      !params.quality.hasHeavyGlare &&
      topHit!.score >= 0.88 &&
      params.artworkSearch.margin >= 0.1;

    // 1. Title Bar OCR: skip on live video ONLY when neural Vision is overwhelmingly confident
    let titleOcrText: string | null = null;
    let titleOcrConfidence: number | undefined;

    const shouldRunTitleOcr = params.isStaticImage || !visionHighConfidence;
    if (shouldRunTitleOcr) {
      const rawTitleCrop = extractCardRoiCrop(params.normalized, CARD_TEXT_ROIS.titleBar, {
        scale: 1.6,
      });
      const titleCrop = prepareOcrCropForRecognition(rawTitleCrop, {
        tightenBounds: true,
      });
      const titleRes = await this.runMobileOcrSingle(titleCrop);
      if (titleRes) {
        titleOcrText = titleRes.text;
        titleOcrConfidence = titleRes.confidence;

        // If Title OCR points strongly to a different Oracle card, check THAT card's printings
        // so we know whether Collector OCR is needed for exact set disambiguation!
        if (titleRes.confidence >= 0.55) {
          const titleMatches = matchTitleAgainstOracles(
            titleRes.text,
            this.indexes.printingsIndex,
            this.tables,
            1,
          );
          const bestTitle = titleMatches[0];
          if (bestTitle && bestTitle.score >= 0.84 && bestTitle.oracleIdx !== topHit?.oracleIdx) {
            candidatePrintings = this.tables.printingsByOracle.get(bestTitle.oracleIdx) ?? candidatePrintings;
          }
        }
      }
    }

    // 2. Split Dual-Line M15+ Collector OCR (ONLY when card/art has > 1 paper printing!)
    let collectorOcrText: string | null = null;
    let collectorOcrConfidence: number | undefined;
    let copyrightOcrText: string | null = null;

    const needsSetDisambiguation = candidatePrintings.length > 1;
    if (needsSetDisambiguation) {
      const hasModernPrinting = candidatePrintings.some(
        (pIdx) => this.indexes!.printingsIndex.frameEra[pIdx]! >= FRAME_ERA['2015'],
      );
      const hasPre2015Printing = candidatePrintings.some(
        (pIdx) => this.indexes!.printingsIndex.frameEra[pIdx]! < FRAME_ERA['2015'],
      );

      if (hasModernPrinting || !hasPre2015Printing) {
        // M15+ collector info has two stacked lines:
        //   Top line:    "0328 U" (or "249/274 R")
        //   Bottom line: "CMM • EN" (or "CMM ★ EN")
        // Splitting into two single-line crops + batching gives dramatically higher PP-OCR accuracy!
        const rawTop = extractCardRoiCrop(params.warped, CARD_TEXT_ROIS.collectorTopLine, {
          scale: 2,
        });
        const rawBot = extractCardRoiCrop(params.warped, CARD_TEXT_ROIS.collectorBottomLine, {
          scale: 2,
        });
        const topCrop = prepareOcrCropForRecognition(rawTop, {
          tightenBounds: true,
        });
        const botCrop = prepareOcrCropForRecognition(rawBot, {
          tightenBounds: true,
        });

        const [topRes, botRes] = await this.runMobileOcrBatch([topCrop, botCrop]);
        const parts: string[] = [];
        let confSum = 0;
        let confCnt = 0;
        if (topRes?.text) {
          parts.push(topRes.text);
          confSum += topRes.confidence;
          confCnt++;
        }
        if (botRes?.text) {
          parts.push(botRes.text);
          confSum += botRes.confidence;
          confCnt++;
        }
        if (parts.length > 0) {
          collectorOcrText = parts.join('\n');
          collectorOcrConfidence = confCnt > 0 ? confSum / confCnt : undefined;
        }
      }

      // 3. Pre-2015 Copyright Year OCR fallback (for Vintage/Core Set reprints like 4th vs 5th Ed)
      if (hasPre2015Printing) {
        const parsedModern = collectorOcrText
          ? parseCollectorLineTokens(collectorOcrText)
          : null;
        const modernMatches = parsedModern
          ? matchCollectorLineToCandidates(
              parsedModern,
              candidatePrintings,
              this.indexes.printingsIndex,
            )
          : [];
        const hasStrongModernMatch =
          modernMatches.length > 0 && modernMatches[0]!.score >= 0.82;

        if (!hasStrongModernMatch) {
          const rawCopy = extractCardRoiCrop(params.warped, CARD_TEXT_ROIS.copyrightLine, {
            scale: 1.8,
          });
          const copyCrop = prepareOcrCropForRecognition(rawCopy, {
            tightenBounds: true,
          });
          const copyRes = await this.runMobileOcrSingle(copyCrop);
          if (copyRes?.text) {
            copyrightOcrText = copyRes.text;
          }
        }
      }
    }

    return {
      titleOcrText,
      titleOcrConfidence,
      collectorOcrText,
      collectorOcrConfidence,
      copyrightOcrText,
    };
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
      this.visionProfile = null;
      this.visionTensorBuffer = null;
      this.activeProvider = 'none';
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
          const onnxInit = await this.tryInitializeOptionalOnnxModels(
            baseUrl,
            loaded.manifest.version,
          );
          if (onnxInit.requiredVisionError) {
            throw new Error(
              `Local AI vision model (${loaded.manifest.embedderModelId}) failed to load: ${onnxInit.requiredVisionError}`,
            );
          }
        }

        this.post({
          type: 'SCANNER_READY',
          manifest: loaded.manifest,
          fromCache: loaded.fromCache,
          loadTimeMs: loaded.loadTimeMs,
          onnxVisionEnabled: this.visionSession !== null,
          onnxOcrEnabled: this.ocrSession !== null,
          executionProvider: this.activeProvider,
          visionModelLabel: this.visionProfile?.label,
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

      // Neural vision models (MobileCLIP/DINOv2) perform best with gentle CLAHE (`0.15`) + neutral WB
      // + adaptive gamma (matching Scryfall's natural contrast distribution); classic descriptors use full CLAHE.
      const rectified = rectifyAndNormalizeCardFrame(frame, {
        guideRect: message.guideRect,
        lighting: this.visionSession ? { claheStrength: 0.15 } : undefined,
      });
      const tPre = performance.now();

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
      const tVis = performance.now();

      const artworkSearch = searchTopKArtworks(
        queryVector,
        this.indexes.artVectorsIndex,
        10,
      );
      const tSearch = performance.now();

      // Run smart cascaded ONNX mobile OCR (title + batched dual-line collector + pre-2015 copyright)
      const ocrSignals = await this.runSmartCascadedOcr({
        warped: rectified.warped,
        normalized: rectified.normalized,
        quality: rectified.quality,
        artworkSearch,
        isStaticImage: Boolean(message.isStaticImage),
      });
      const tOcr = performance.now();

      const singleResolution = resolveCardAndPrinting(
        {
          artworkSearch,
          warpedCard: rectified.warped,
          normalizedCard: rectified.normalized,
          queryVector,
          artVectorsIndex: this.indexes.artVectorsIndex,
          titleOcrText: ocrSignals.titleOcrText,
          titleOcrConfidence: ocrSignals.titleOcrConfidence,
          collectorOcrText: ocrSignals.collectorOcrText,
          collectorOcrConfidence: ocrSignals.collectorOcrConfidence,
          copyrightOcrText: ocrSignals.copyrightOcrText,
        },
        this.indexes.printingsIndex,
        this.indexes.setSymbolsIndex,
        this.tables,
      );
      const tEnd = performance.now();

      const latencyMs = tEnd - t0;
      const stageTimingMs: FrameStageTimingMs = {
        preprocess: tPre - t0,
        vision: tVis - tPre,
        search: tSearch - tVis,
        ocr: tOcr - tSearch,
        disambiguate: tEnd - tOcr,
      };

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
            stageTimingMs,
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
          stageTimingMs,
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
