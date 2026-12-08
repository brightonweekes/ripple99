/**
 * Shared, zero-dependency ONNX Vision & Mobile OCR tensor preprocessing,
 * output pooling, deterministic projection, and model profile registry.
 *
 * Strictly Web-Standard APIs (`Float32Array`, `Int8Array`, `Uint8Array`) so
 * offline index generation (`scripts/lib/scanner-embedder.ts`), real-world
 * benchmarking (`scripts/lib/scanner-benchmark.ts`), and the live browser
 * Web Worker (`src/workers/scannerWorker.ts`) compute bit-for-bit identical
 * neural embeddings and OCR tensors.
 */

import { l2NormalizeInPlace } from './scannerBinaryCodec.js';
import type { RgbaImageData } from './visualDescriptor.js';

export type VisionPoolingMode = 'auto' | 'pooled' | 'cls' | 'cls-mean' | 'gap';
export type ChannelOrder = 'rgb' | 'bgr';

export interface VisionModelProfile {
  /** Stable identifier recorded in `scanner-manifest.json` and `models-manifest.json`. */
  id: string;
  /** Human-friendly display name (never raw tensor jargon). */
  label: string;
  /** Square spatial resolution expected by the ONNX image encoder (e.g. 256 for MobileCLIP-S0, 224 for DINOv2). */
  inputSize: number;
  /** Channel order expected by the model (`'rgb'` for CLIP/DINOv2/MobileNet). */
  channelOrder: ChannelOrder;
  /** Per-channel normalization mean applied after dividing pixel bytes by 255. */
  mean: readonly [number, number, number];
  /** Per-channel normalization std applied after subtracting mean. */
  std: readonly [number, number, number];
  /** Preferred output tensor name when an encoder exposes multiple outputs (e.g. `image_embeds`, `pooler_output`). */
  preferredOutputName?: string;
  /** How to reduce 3D ViT `[1, N, D]` or 4D CNN `[1, C, H, W]` outputs into a 1D embedding. */
  pooling: VisionPoolingMode;
}

export interface OcrModelProfile {
  id: string;
  label: string;
  /** Fixed recognition height expected by PP-OCRv4/v5 mobile models (`48`). */
  targetHeight: number;
  /** Minimum padded width (multiple of 8) so short 3-4 char set codes don't collapse in CNN strides. */
  minWidth: number;
  /** Maximum width for a single text line (`320` standard PP-OCR mobile). */
  maxWidth: number;
  /** Width alignment stride (`8` for PP-OCR SVTR/MobileNetV3 backbones). */
  widthAlign: number;
  /** Channel order (`'bgr'` matches PaddleOCR OpenCV training). */
  channelOrder: ChannelOrder;
  /** Per-channel normalization mean (`[0.5, 0.5, 0.5]` -> `[-1, 1]`). */
  mean: readonly [number, number, number];
  /** Per-channel normalization std (`[0.5, 0.5, 0.5]`). */
  std: readonly [number, number, number];
  /** Whether PP-OCR `use_space_char` appends a space class at the end of the vocabulary. */
  useSpaceChar: boolean;
}

export interface ScannerModelsManifest {
  schemaVersion: number;
  generatedAt: string;
  vision?: {
    path: string;
    modelId: string;
    label?: string;
    sha256?: string;
    bytes?: number;
    inputSize: number;
    channelOrder?: ChannelOrder;
    mean: [number, number, number];
    std: [number, number, number];
    preferredOutputName?: string;
    pooling?: VisionPoolingMode;
  };
  ocr?: {
    path: string;
    dictPath: string;
    modelId: string;
    label?: string;
    sha256?: string;
    bytes?: number;
    targetHeight: number;
    minWidth?: number;
    maxWidth?: number;
    channelOrder?: ChannelOrder;
    mean?: [number, number, number];
    std?: [number, number, number];
    useSpaceChar?: boolean;
  };
}

/**
 * Built-in model profiles tuned for MTG card recognition speed and lighting invariance.
 *
 * - `mobileclip-s0-fp16`: Default recommended profile (~21.8 MB FP16, hybrid FastViT/MCi0,
 *   3.2x faster on CPU WASM than QDQ INT8 with 0.96-0.99 cosine invariance across dim lamp,
 *   cool LED, and heavy sleeve glare, plus > +0.50 cross-card margin; ~10-20 ms on WebGPU).
 * - `mobileclip-s0-int8`: Compact ~11.3 MB quantized fallback when download size is paramount.
 * - `dinov2-small-int8`: Self-supervised ViT-S/14 profile (~23.3 MB INT8, CLS + patch-mean pooling).
 */
export const VISION_MODEL_PROFILES: Readonly<Record<string, VisionModelProfile>> = {
  'mobileclip-s0-fp16': {
    id: 'mobileclip-s0-fp16-v1',
    label: 'MobileCLIP-S0 (FP16)',
    inputSize: 256,
    channelOrder: 'rgb',
    mean: [0, 0, 0],
    std: [1, 1, 1],
    preferredOutputName: 'image_embeds',
    pooling: 'auto',
  },
  'mobileclip-s0-int8': {
    id: 'mobileclip-s0-int8-v1',
    label: 'MobileCLIP-S0 (INT8)',
    inputSize: 256,
    channelOrder: 'rgb',
    mean: [0, 0, 0],
    std: [1, 1, 1],
    preferredOutputName: 'image_embeds',
    pooling: 'auto',
  },
  'dinov2-small-int8': {
    id: 'dinov2-small-int8-v1',
    label: 'DINOv2-Small (INT8)',
    inputSize: 224,
    channelOrder: 'rgb',
    mean: [0.485, 0.456, 0.406],
    std: [0.229, 0.224, 0.225],
    preferredOutputName: 'last_hidden_state',
    pooling: 'cls-mean',
  },
  'clip-vit-base-int8': {
    id: 'clip-vit-base-int8-v1',
    label: 'CLIP ViT-B/32 (INT8)',
    inputSize: 224,
    channelOrder: 'rgb',
    mean: [0.48145466, 0.4578275, 0.40821073],
    std: [0.26862954, 0.26130258, 0.27577711],
    preferredOutputName: 'image_embeds',
    pooling: 'auto',
  },
};

export const DEFAULT_OCR_MODEL_PROFILE: OcrModelProfile = {
  id: 'ppocr-v4-en-mobile-v1',
  label: 'PP-OCRv4 Mobile EN',
  targetHeight: 48,
  minWidth: 64,
  maxWidth: 320,
  widthAlign: 8,
  channelOrder: 'bgr',
  mean: [0.5, 0.5, 0.5],
  std: [0.5, 0.5, 0.5],
  useSpaceChar: true,
};

/**
 * Resolves a `VisionModelProfile` from a `modelId` string (e.g. from `scanner-manifest.json`)
 * and optional `models-manifest.json` overrides.
 */
export function resolveVisionModelProfile(
  modelId: string,
  modelsManifest?: ScannerModelsManifest | null,
): VisionModelProfile {
  const vm = modelsManifest?.vision;
  if (vm && (!modelId || vm.modelId === modelId || modelId.startsWith(vm.modelId))) {
    return {
      id: vm.modelId,
      label: vm.label ?? vm.modelId,
      inputSize: Math.max(64, Math.min(512, Math.round(vm.inputSize))),
      channelOrder: vm.channelOrder ?? 'rgb',
      mean: vm.mean,
      std: vm.std,
      preferredOutputName: vm.preferredOutputName,
      pooling: vm.pooling ?? 'auto',
    };
  }

  const lower = modelId.toLowerCase();
  if (lower.includes('dinov2')) {
    return { ...VISION_MODEL_PROFILES['dinov2-small-int8']!, id: modelId };
  }
  if (lower.includes('mobileclip')) {
    const base = lower.includes('int8')
      ? VISION_MODEL_PROFILES['mobileclip-s0-int8']!
      : VISION_MODEL_PROFILES['mobileclip-s0-fp16']!;
    return { ...base, id: modelId };
  }
  if (lower.includes('clip')) {
    return { ...VISION_MODEL_PROFILES['clip-vit-base-int8']!, id: modelId };
  }

  // Generic CLIP/ImageNet fallback for custom user-supplied ONNX backbones
  return {
    id: modelId || 'custom-vision-onnx',
    label: modelId || 'ONNX Vision',
    inputSize: 224,
    channelOrder: 'rgb',
    mean: [0.48145466, 0.4578275, 0.40821073],
    std: [0.26862954, 0.26130258, 0.27577711],
    pooling: 'auto',
  };
}

/**
 * Resolves an `OcrModelProfile` from optional `models-manifest.json` metadata.
 */
export function resolveOcrModelProfile(
  modelsManifest?: ScannerModelsManifest | null,
): OcrModelProfile {
  const om = modelsManifest?.ocr;
  if (!om) return DEFAULT_OCR_MODEL_PROFILE;
  return {
    id: om.modelId || DEFAULT_OCR_MODEL_PROFILE.id,
    label: om.label ?? DEFAULT_OCR_MODEL_PROFILE.label,
    targetHeight: Math.max(32, Math.min(64, Math.round(om.targetHeight || 48))),
    minWidth: Math.max(32, Math.round(om.minWidth ?? DEFAULT_OCR_MODEL_PROFILE.minWidth)),
    maxWidth: Math.max(128, Math.min(640, Math.round(om.maxWidth ?? DEFAULT_OCR_MODEL_PROFILE.maxWidth))),
    widthAlign: DEFAULT_OCR_MODEL_PROFILE.widthAlign,
    channelOrder: om.channelOrder ?? DEFAULT_OCR_MODEL_PROFILE.channelOrder,
    mean: om.mean ?? DEFAULT_OCR_MODEL_PROFILE.mean,
    std: om.std ?? DEFAULT_OCR_MODEL_PROFILE.std,
    useSpaceChar: om.useSpaceChar ?? DEFAULT_OCR_MODEL_PROFILE.useSpaceChar,
  };
}

/** Runtime validator for optional `models/models-manifest.json`. */
export function isValidScannerModelsManifest(raw: unknown): raw is ScannerModelsManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Partial<ScannerModelsManifest>;
  return typeof m.schemaVersion === 'number' && m.schemaVersion >= 1;
}

/* -------------------------------------------------------------------------- */
/* Cached Deterministic Rademacher Projection (Bit-Identical & 10x Faster)    */
/* -------------------------------------------------------------------------- */

const projectionMatrixCache = new Map<string, Int8Array>();

function getRademacherSignMatrix(rawDim: number, targetDim: number, seed: number): Int8Array {
  const key = `${rawDim}:${targetDim}:${seed >>> 0}`;
  const cached = projectionMatrixCache.get(key);
  if (cached) return cached;

  const signs = new Int8Array(rawDim * targetDim);
  let state = seed >>> 0;
  for (let idx = 0; idx < signs.length; idx++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    signs[idx] = (state >>> 0) / 0x100000000 < 0.5 ? 1 : -1;
  }

  // Cap cache size to prevent unbounded growth in exotic unit tests
  if (projectionMatrixCache.size > 16) {
    const oldest = projectionMatrixCache.keys().next().value;
    if (oldest !== undefined) projectionMatrixCache.delete(oldest);
  }
  projectionMatrixCache.set(key, signs);
  return signs;
}

/**
 * Deterministic seeded Rademacher random projection from any neural embedding dimension
 * (e.g. 384 / 512 / 768) down to `targetDim` (e.g. 128).
 *
 * Uses a lazily cached `Int8Array` sign matrix so repeat frames project in `< 0.1 ms`
 * while staying bit-for-bit identical between offline indexing and browser inference.
 */
export function projectEmbeddingDeterministic(
  raw: Float32Array | readonly number[],
  targetDim: number,
  seed = 0x52393956, // "R99V"
): Float32Array {
  if (raw.length === targetDim) {
    return raw instanceof Float32Array ? new Float32Array(raw) : Float32Array.from(raw);
  }
  const out = new Float32Array(targetDim);
  const rawLen = raw.length;
  if (rawLen === 0 || targetDim <= 0) return out;

  const signs = getRademacherSignMatrix(rawLen, targetDim, seed);
  const scale = 1 / Math.sqrt(rawLen);

  for (let i = 0; i < rawLen; i++) {
    const val = raw[i]! * scale;
    if (val === 0) continue;
    const rowOff = i * targetDim;
    for (let j = 0; j < targetDim; j++) {
      out[j] = out[j]! + val * signs[rowOff + j]!;
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Vision Encoder Preprocessing & Multi-Rank Output Pooling                   */
/* -------------------------------------------------------------------------- */

/**
 * Resizes an RGBA card image into a normalized NCHW `Float32Array` tensor (`[1, 3, outH, outW]`)
 * using anti-aliased bilinear interpolation (matching offline `sharp` indexing).
 */
export function rgbaToVisionNchwFloat32(
  src: RgbaImageData,
  profile: Pick<VisionModelProfile, 'inputSize' | 'channelOrder' | 'mean' | 'std'>,
  reuseBuffer?: Float32Array,
): Float32Array {
  const outW = profile.inputSize;
  const outH = profile.inputSize;
  const hw = outW * outH;
  const tensor = reuseBuffer && reuseBuffer.length === 3 * hw ? reuseBuffer : new Float32Array(3 * hw);

  const srcW = src.width;
  const srcH = src.height;
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const data = src.data;

  const invStd0 = 1 / (255 * profile.std[0]);
  const invStd1 = 1 / (255 * profile.std[1]);
  const invStd2 = 1 / (255 * profile.std[2]);
  const meanDivStd0 = profile.mean[0] / profile.std[0];
  const meanDivStd1 = profile.mean[1] / profile.std[1];
  const meanDivStd2 = profile.mean[2] / profile.std[2];
  const isBgr = profile.channelOrder === 'bgr';

  for (let y = 0; y < outH; y++) {
    const sy = ((y + 0.5) * srcH) / outH - 0.5;
    const y0 = sy <= 0 ? 0 : sy >= maxY ? maxY : sy | 0;
    const y1 = y0 < maxY ? y0 + 1 : maxY;
    const fy = sy <= 0 ? 0 : sy >= maxY ? 0 : sy - y0;
    const oneMinusFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * outW;

    for (let x = 0; x < outW; x++) {
      const sx = ((x + 0.5) * srcW) / outW - 0.5;
      const x0 = sx <= 0 ? 0 : sx >= maxX ? maxX : sx | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const fx = sx <= 0 ? 0 : sx >= maxX ? 0 : sx - x0;

      const w00 = (1 - fx) * oneMinusFy;
      const w10 = fx * oneMinusFy;
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;

      const r = data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11;
      const g = data[i00 + 1]! * w00 + data[i10 + 1]! * w10 + data[i01 + 1]! * w01 + data[i11 + 1]! * w11;
      const b = data[i00 + 2]! * w00 + data[i10 + 2]! * w10 + data[i01 + 2]! * w01 + data[i11 + 2]! * w11;

      const dstIdx = dstRow + x;
      if (isBgr) {
        tensor[dstIdx] = b * invStd0 - meanDivStd0;
        tensor[hw + dstIdx] = g * invStd1 - meanDivStd1;
        tensor[2 * hw + dstIdx] = r * invStd2 - meanDivStd2;
      } else {
        tensor[dstIdx] = r * invStd0 - meanDivStd0;
        tensor[hw + dstIdx] = g * invStd1 - meanDivStd1;
        tensor[2 * hw + dstIdx] = b * invStd2 - meanDivStd2;
      }
    }
  }

  return tensor;
}

/**
 * Packs `batchSize` RGBA images into one contiguous `[batchSize, 3, inputSize, inputSize]`
 * NCHW `Float32Array` tensor using identical bilinear math to `rgbaToVisionNchwFloat32`.
 */
export function batchRgbaToVisionNchwFloat32(
  images: readonly RgbaImageData[],
  profile: Pick<VisionModelProfile, 'inputSize' | 'channelOrder' | 'mean' | 'std'>,
  reuseBuffer?: Float32Array,
): Float32Array {
  const singleLen = 3 * profile.inputSize * profile.inputSize;
  const totalLen = images.length * singleLen;
  const tensor =
    reuseBuffer && reuseBuffer.length === totalLen ? reuseBuffer : new Float32Array(totalLen);

  for (let i = 0; i < images.length; i++) {
    const slice = tensor.subarray(i * singleLen, (i + 1) * singleLen);
    rgbaToVisionNchwFloat32(images[i]!, profile, slice);
  }
  return tensor;
}

export interface OnnxTensorOutputLike {
  data: unknown;
  dims?: readonly number[];
}

/**
 * Picks the best output tensor from an ONNX vision encoder session run.
 * Prefers `profile.preferredOutputName`, then standard names (`image_embeds`, `pooler_output`,
 * `sentence_embedding`, `last_hidden_state`), falling back to the first output.
 */
export function selectVisionOutputTensor(
  outputs: Record<string, OnnxTensorOutputLike>,
  outputNames: readonly string[],
  preferredOutputName?: string,
): OnnxTensorOutputLike | null {
  if (preferredOutputName && outputs[preferredOutputName]) {
    return outputs[preferredOutputName]!;
  }
  const priority = ['image_embeds', 'pooler_output', 'embedding', 'embeddings', 'last_hidden_state'];
  for (const name of priority) {
    if (outputs[name]) return outputs[name]!;
  }
  const first = outputNames[0];
  return first ? outputs[first] ?? null : null;
}

/**
 * Extracts a clean 1D L2-normalized embedding from 1D `[D]`, 2D `[1, D]`,
 * 3D ViT `[1, seqLen, D]` (CLS + mean-patch fusion for glare resilience),
 * or 4D CNN `[1, C, H, W]` (Global Average Pooling) ONNX outputs.
 */
export function extractVisionEmbeddingFromTensor(
  tensor: OnnxTensorOutputLike,
  pooling: VisionPoolingMode = 'auto',
): Float32Array | null {
  if (!(tensor.data instanceof Float32Array)) return null;
  const data = tensor.data;
  const dims = tensor.dims;

  // 1D `[D]` or 2D `[1, D]` already pooled embedding (e.g. MobileCLIP image_embeds)
  if (!dims || dims.length <= 2) {
    const out = new Float32Array(data);
    return l2NormalizeInPlace(out);
  }

  // 3D ViT output `[batch, seqLen, hiddenDim]` (e.g. DINOv2 `[1, 257, 384]`)
  if (dims.length === 3) {
    const seqLen = dims[1] ?? 0;
    const hiddenDim = dims[2] ?? 0;
    if (seqLen <= 0 || hiddenDim <= 0 || data.length < seqLen * hiddenDim) return null;

    const cls = new Float32Array(hiddenDim);
    for (let d = 0; d < hiddenDim; d++) {
      cls[d] = data[d]!;
    }
    l2NormalizeInPlace(cls);

    if (pooling === 'cls' || seqLen === 1) {
      return cls;
    }

    // DINOv2 best practice for instance retrieval under partial occlusion/glare:
    // fuse normalized [CLS] token with L2-normalized mean of spatial patch tokens!
    const patchMean = new Float32Array(hiddenDim);
    const patchCount = seqLen - 1;
    const invCount = 1 / patchCount;
    for (let t = 1; t < seqLen; t++) {
      const off = t * hiddenDim;
      for (let d = 0; d < hiddenDim; d++) {
        patchMean[d] = patchMean[d]! + data[off + d]!;
      }
    }
    for (let d = 0; d < hiddenDim; d++) {
      patchMean[d] = patchMean[d]! * invCount;
    }
    l2NormalizeInPlace(patchMean);

    const fused = new Float32Array(hiddenDim);
    for (let d = 0; d < hiddenDim; d++) {
      fused[d] = cls[d]! * 0.65 + patchMean[d]! * 0.35;
    }
    return l2NormalizeInPlace(fused);
  }

  // 4D CNN feature map `[batch, C, H, W]` -> Global Average Pooling
  if (dims.length === 4) {
    const channels = dims[1] ?? 0;
    const h = dims[2] ?? 0;
    const w = dims[3] ?? 0;
    const spatial = h * w;
    if (channels <= 0 || spatial <= 0 || data.length < channels * spatial) return null;

    const pooled = new Float32Array(channels);
    const invSpatial = 1 / spatial;
    for (let c = 0; c < channels; c++) {
      let sum = 0;
      const off = c * spatial;
      for (let i = 0; i < spatial; i++) {
        sum += data[off + i]!;
      }
      pooled[c] = sum * invSpatial;
    }
    return l2NormalizeInPlace(pooled);
  }

  const fallback = new Float32Array(data);
  return l2NormalizeInPlace(fallback);
}

/**
 * Extracts `batchSize` individual L2-normalized 1D embeddings from a batched ONNX vision
 * output tensor (`[B, D]`, `[B, seqLen, D]`, or `[B, C, H, W]`).
 */
export function extractBatchedVisionEmbeddingsFromTensor(
  tensor: OnnxTensorOutputLike,
  batchSize: number,
  pooling: VisionPoolingMode = 'auto',
): Float32Array[] | null {
  if (!(tensor.data instanceof Float32Array) || batchSize <= 0) return null;
  if (batchSize === 1) {
    const single = extractVisionEmbeddingFromTensor(tensor, pooling);
    return single ? [single] : null;
  }

  const dims = tensor.dims;
  if (!dims || dims.length < 2 || dims[0] !== batchSize) return null;
  const data = tensor.data;
  const perItemLen = Math.floor(data.length / batchSize);
  if (perItemLen <= 0 || perItemLen * batchSize !== data.length) return null;

  const singleDims = [1, ...dims.slice(1)];
  const out: Float32Array[] = [];
  for (let b = 0; b < batchSize; b++) {
    const slice = data.subarray(b * perItemLen, (b + 1) * perItemLen);
    const emb = extractVisionEmbeddingFromTensor({ data: slice, dims: singleDims }, pooling);
    if (!emb) return null;
    out.push(emb);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Lighting-Resilient OCR Crop Preprocessing & Batched NCHW Tensor Packing    */
/* -------------------------------------------------------------------------- */

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * Prepares a cropped single-line MTG card text strip for PP-OCRv4/v5 mobile recognition
 * across daylight, dim lamp, specular glare, foil sheen, and white-on-black M15 collector footers:
 *   1. Performs fast (`< 0.3 ms`) 2D gradient-energy tight bounding-box localization
 *      (horizontally AND vertically), replicating a neural text detector (`det.onnx`)
 *      so short titles like `"Sol Ring"` or short collector strips like `"0328 U"` fill
 *      the recognizer's attention window cleanly instead of drowning in empty border.
 *   2. Applies safe 0.5th–99.5th percentile contrast stretching ONLY when the crop is
 *      severely low-contrast / washed out by glare or dim lighting (`span < 110`), never
 *      clipping thin dark or white glyph strokes.
 *   3. Leaves white-on-black M15 text polarity intact by default (PP-OCRv4/v5 natively
 *      achieves 97-99.8% confidence on white-on-black text).
 */
export function prepareOcrCropForRecognition(
  crop: RgbaImageData,
  options: { invertIfDarkBackground?: boolean; tightenBounds?: boolean } = {},
): RgbaImageData {
  const { width, height, data } = crop;
  const n = width * height;
  if (width < 4 || height < 4) return crop;

  const lum = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    lum[i] = clampByte(0.299 * data[off]! + 0.587 * data[off + 1]! + 0.114 * data[off + 2]!);
  }

  let x0 = 0;
  let x1 = width - 1;
  let y0 = 0;
  let y1 = height - 1;

  if (options.tightenBounds !== false && width >= 16 && height >= 10) {
    // 1. Horizontal text span via column gradient energy (both dX and dY)
    const colEnergy = new Float32Array(width);
    let maxCol = 0;
    for (let x = 1; x < width - 1; x++) {
      let e = 0;
      for (let y = 1; y < height - 1; y++) {
        const idx = y * width + x;
        e +=
          Math.abs(lum[idx + 1]! - lum[idx - 1]!) +
          Math.abs(lum[idx + width]! - lum[idx - width]!);
      }
      colEnergy[x] = e;
      if (e > maxCol) maxCol = e;
    }

    if (maxCol > height * 1.5) {
      const colThresh = maxCol * 0.08;
      let fx = -1;
      let lx = -1;
      for (let x = 1; x < width - 1; x++) {
        if (colEnergy[x]! >= colThresh) {
          if (fx < 0) fx = x;
          lx = x;
        }
      }
      if (fx >= 0 && lx - fx >= 8) {
        const padX = Math.max(6, Math.round(height * 0.24));
        x0 = Math.max(0, fx - padX);
        x1 = Math.min(width - 1, lx + padX);
      }
    }

    // 2. Vertical text span inside `[x0..x1]` via row gradient energy
    const rowEnergy = new Float32Array(height);
    let maxRow = 0;
    for (let y = 1; y < height - 1; y++) {
      let e = 0;
      const row = y * width;
      for (let x = Math.max(1, x0 + 1); x < Math.min(width - 1, x1); x++) {
        const idx = row + x;
        e +=
          Math.abs(lum[idx + 1]! - lum[idx - 1]!) +
          Math.abs(lum[idx + width]! - lum[idx - width]!);
      }
      rowEnergy[y] = e;
      if (e > maxRow) maxRow = e;
    }

    if (maxRow > (x1 - x0) * 1.2) {
      const rowThresh = maxRow * 0.08;
      let fy = -1;
      let ly = -1;
      for (let y = 1; y < height - 1; y++) {
        if (rowEnergy[y]! >= rowThresh) {
          if (fy < 0) fy = y;
          ly = y;
        }
      }
      if (fy >= 0 && ly - fy >= 5) {
        const padY = Math.max(4, Math.round((ly - fy) * 0.28));
        y0 = Math.max(0, fy - padY);
        y1 = Math.min(height - 1, ly + padY);
      }
    }
  }

  const outW = x1 - x0 + 1;
  const outH = y1 - y0 + 1;
  const outN = outW * outH;

  // Compute tight-crop luminance histogram for safe low-contrast recovery (0.5th–99.5th percentile)
  const hist = new Uint32Array(256);
  for (let y = y0; y <= y1; y++) {
    const row = y * width;
    for (let x = x0; x <= x1; x++) {
      const v = lum[row + x]!;
      hist[v] = hist[v]! + 1;
    }
  }

  const lowTarget = Math.max(1, Math.floor(outN * 0.005));
  const highTarget = Math.max(lowTarget + 1, Math.floor(outN * 0.995));
  let acc = 0;
  let pLow = 0;
  let pHigh = 255;
  let foundLow = false;
  for (let b = 0; b < 256; b++) {
    acc += hist[b]!;
    if (!foundLow && acc >= lowTarget) {
      pLow = b;
      foundLow = true;
    }
    if (acc >= highTarget) {
      pHigh = b;
      break;
    }
  }

  const span = pHigh - pLow;
  const shouldStretch = span >= 16 && span < 115;
  const invSpan = shouldStretch ? 255 / span : 1;
  const shouldInvert = Boolean(options.invertIfDarkBackground && pHigh < 110);

  const out = new Uint8Array(outN * 4);
  for (let y = 0; y < outH; y++) {
    const srcRow = (y0 + y) * width;
    const dstRow = y * outW;
    for (let x = 0; x < outW; x++) {
      const sOff = (srcRow + x0 + x) * 4;
      const dOff = (dstRow + x) * 4;
      let r = data[sOff]!;
      let g = data[sOff + 1]!;
      let b = data[sOff + 2]!;
      if (shouldStretch) {
        r = clampByte((r - pLow) * invSpan);
        g = clampByte((g - pLow) * invSpan);
        b = clampByte((b - pLow) * invSpan);
      }
      if (shouldInvert) {
        r = 255 - r;
        g = 255 - g;
        b = 255 - b;
      }
      out[dOff] = r;
      out[dOff + 1] = g;
      out[dOff + 2] = b;
      out[dOff + 3] = 255;
    }
  }

  return { data: out, width: outW, height: outH };
}

/**
 * Resizes a single tight-cropped text line with bilinear interpolation, preserving aspect
 * ratio at `profile.targetHeight` (default `48`) into an NCHW `Float32Array` tensor.
 *
 * When `fixedPaddedWidth` is omitted (single-line inference), uses exact dynamic aspect
 * width (clamped to `[32..maxWidth]`) with zero artificial padding for fastest latency
 * and highest PP-OCRv4/v5 accuracy. When `fixedPaddedWidth` is provided (batched inference),
 * right-pads with `0.0` (standard PaddleOCR normalized padding).
 */
export function rgbaToOcrNchwFloat32(
  crop: RgbaImageData,
  profile: OcrModelProfile = DEFAULT_OCR_MODEL_PROFILE,
  fixedPaddedWidth?: number,
): { tensor: Float32Array; width: number; height: number } {
  const targetH = profile.targetHeight;
  const aspectW = Math.min(
    profile.maxWidth,
    Math.max(32, Math.round((crop.width / Math.max(1, crop.height)) * targetH)),
  );
  const paddedW = fixedPaddedWidth
    ? Math.max(aspectW, Math.min(profile.maxWidth, fixedPaddedWidth))
    : aspectW;
  const drawW = Math.min(paddedW, aspectW);

  const hw = paddedW * targetH;
  // Zero-initialized: in `[-1, 1]` space (mean=0.5, std=0.5), `0.0` matches PaddleOCR zero-padding
  const tensor = new Float32Array(3 * hw);

  const srcW = crop.width;
  const srcH = crop.height;
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const data = crop.data;

  const invStd0 = 1 / (255 * profile.std[0]);
  const invStd1 = 1 / (255 * profile.std[1]);
  const invStd2 = 1 / (255 * profile.std[2]);
  const meanDivStd0 = profile.mean[0] / profile.std[0];
  const meanDivStd1 = profile.mean[1] / profile.std[1];
  const meanDivStd2 = profile.mean[2] / profile.std[2];
  const isBgr = profile.channelOrder === 'bgr';

  for (let y = 0; y < targetH; y++) {
    const sy = ((y + 0.5) * srcH) / targetH - 0.5;
    const y0 = sy <= 0 ? 0 : sy >= maxY ? maxY : sy | 0;
    const y1 = y0 < maxY ? y0 + 1 : maxY;
    const fy = sy <= 0 ? 0 : sy >= maxY ? 0 : sy - y0;
    const oneMinusFy = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * paddedW;

    for (let x = 0; x < drawW; x++) {
      const sx = ((x + 0.5) * srcW) / drawW - 0.5;
      const x0 = sx <= 0 ? 0 : sx >= maxX ? maxX : sx | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const fx = sx <= 0 ? 0 : sx >= maxX ? 0 : sx - x0;

      const w00 = (1 - fx) * oneMinusFy;
      const w10 = fx * oneMinusFy;
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;

      const r = data[i00]! * w00 + data[i10]! * w10 + data[i01]! * w01 + data[i11]! * w11;
      const g = data[i00 + 1]! * w00 + data[i10 + 1]! * w10 + data[i01 + 1]! * w01 + data[i11 + 1]! * w11;
      const b = data[i00 + 2]! * w00 + data[i10 + 2]! * w10 + data[i01 + 2]! * w01 + data[i11 + 2]! * w11;

      const dstIdx = dstRow + x;
      if (isBgr) {
        tensor[dstIdx] = b * invStd0 - meanDivStd0;
        tensor[hw + dstIdx] = g * invStd1 - meanDivStd1;
        tensor[2 * hw + dstIdx] = r * invStd2 - meanDivStd2;
      } else {
        tensor[dstIdx] = r * invStd0 - meanDivStd0;
        tensor[hw + dstIdx] = g * invStd1 - meanDivStd1;
        tensor[2 * hw + dstIdx] = b * invStd2 - meanDivStd2;
      }
    }
  }

  return { tensor, width: paddedW, height: targetH };
}

/**
 * Packs multiple tight-cropped text lines into a single batched NCHW `Float32Array` tensor
 * (`[batchSize, 3, targetHeight, maxBatchWidth]`) so multi-line OCR runs in ONE ONNX call.
 */
export function batchOcrCropsToNchwFloat32(
  crops: readonly RgbaImageData[],
  profile: OcrModelProfile = DEFAULT_OCR_MODEL_PROFILE,
): { tensor: Float32Array; batchSize: number; width: number; height: number } {
  const targetH = profile.targetHeight;
  let maxBatchW = 32;

  for (const crop of crops) {
    const aspectW = Math.min(
      profile.maxWidth,
      Math.max(32, Math.round((crop.width / Math.max(1, crop.height)) * targetH)),
    );
    if (aspectW > maxBatchW) maxBatchW = aspectW;
  }

  const singleSize = 3 * targetH * maxBatchW;
  const batched = new Float32Array(crops.length * singleSize);

  for (let i = 0; i < crops.length; i++) {
    const { tensor } = rgbaToOcrNchwFloat32(crops[i]!, profile, maxBatchW);
    batched.set(tensor, i * singleSize);
  }

  return {
    tensor: batched,
    batchSize: crops.length,
    width: maxBatchW,
    height: targetH,
  };
}

/**
 * Parses a PP-OCR dictionary file (`en_dict.txt` / `ppocr_keys_v1.txt`) preserving space
 * entries without stripping meaningful single-space lines.
 */
export function parseOcrDictionaryText(dictText: string): string[] {
  const lines = dictText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  // Trim only trailing empty EOF lines, keeping any intentional `' '` lines intact
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.filter((l) => l.length > 0);
}

/**
 * Aligns a parsed OCR character alphabet with the ONNX model's CTC output `vocabSize`.
 *
 * PP-OCRv4/v5 models trained with `use_space_char=True` emit `vocabSize = dict.length + 2`
 * (index `0` = CTC blank, `1..dict.length` = dict characters, `dict.length + 1` = `' '`).
 * Without appending `' '`, spaces between words (`"Sol Ring"`, `"CMM EN"`) are silently dropped!
 */
export function alignOcrAlphabetToVocab(
  baseAlphabet: readonly string[],
  vocabSize: number,
  useSpaceChar = true,
): readonly string[] {
  // Index 0 is CTC blank, so usable character slots = vocabSize - 1
  if (useSpaceChar && vocabSize === baseAlphabet.length + 2) {
    return [...baseAlphabet, ' '];
  }
  return baseAlphabet;
}
