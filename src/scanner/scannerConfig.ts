/**
 * Lightweight, zero-dependency configuration and browser capability detection
 * for Ripple99's lazy-loaded MTG Card Scanner (Option A).
 *
 * Safe to import from the main app bundle — never imports `onnxruntime-web`
 * or any scanner ML / CV runtime code.
 */

export const DEFAULT_SCANNER_ASSET_BASE_URL = '/scanner-data';

/** Standard physical MTG card aspect ratio (63mm x 88mm ~= 0.7159). */
export const MTG_CARD_ASPECT_RATIO = 63 / 88;

/** Canonical perspective-rectified card resolution used by all CV & ML stages. */
export const CANONICAL_WARP_WIDTH = 360;
export const CANONICAL_WARP_HEIGHT = 504;

export const SCANNER_ASSET_PATHS = {
  manifest: 'scanner-manifest.json',
  printings: 'scanner-printings.bin',
  artVectors: 'scanner-art-vectors.bin',
  setSymbols: 'scanner-set-symbols.bin',
  modelsManifest: 'models/models-manifest.json',
  visionModel: 'models/vision-encoder-int8.onnx',
  ocrModel: 'models/ocr-rec-int8.onnx',
  ocrDict: 'models/ocr-dict.txt',
  wasmDir: 'wasm/',
} as const;

export type ScannerAssetKey = keyof typeof SCANNER_ASSET_PATHS;

export interface ScannerCapabilities {
  hasCameraApi: boolean;
  isSecureContext: boolean;
  canUseLiveCamera: boolean;
  canUsePhotoUpload: boolean;
  hasWorker: boolean;
  hasOffscreenCanvas: boolean;
  hasWebGpu: boolean;
  hasWasm: boolean;
  hasWasmSimd: boolean;
}

export interface ScannerCapabilityEnv {
  navigator?: {
    mediaDevices?: {
      getUserMedia?: unknown;
    };
    gpu?: unknown;
  };
  isSecureContext?: boolean;
  Worker?: unknown;
  OffscreenCanvas?: unknown;
  WebAssembly?: {
    validate?: (bytes: BufferSource) => boolean;
  };
  FileReader?: unknown;
}

/**
 * Minimal valid WebAssembly module containing a single v128.const SIMD instruction.
 * Passing this to `WebAssembly.validate()` detects browser WASM SIMD support in < 0.1ms.
 */
const WASM_SIMD_PROBE_BYTES = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // \0asm
  0x01, 0x00, 0x00, 0x00, // version 1
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b, // type: () -> v128
  0x03, 0x02, 0x01, 0x00, // function section
  0x0a, 0x16, 0x01, 0x14, 0x00, // code section
  0xfd, 0x0c, // v128.const
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x0b, // end
]);

/**
 * Normalizes and validates a scanner asset base URL.
 * Accepts either a root-relative path (`/scanner-data`) or an `http:` / `https:` URL.
 * Rejects protocol-relative URLs (`//...`) and unsafe schemes (`javascript:`, `data:`, etc.).
 */
export function normalizeScannerAssetBaseUrl(rawUrl?: string | null): string {
  if (typeof rawUrl !== 'string') {
    return DEFAULT_SCANNER_ASSET_BASE_URL;
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return DEFAULT_SCANNER_ASSET_BASE_URL;
  }

  // Root-relative path (reject protocol-relative `//evil.example`)
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return DEFAULT_SCANNER_ASSET_BASE_URL;
    }
    const stripped = trimmed.replace(/\/+$/, '');
    return stripped || DEFAULT_SCANNER_ASSET_BASE_URL;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_SCANNER_ASSET_BASE_URL;
    }
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${pathname}`;
  } catch {
    return DEFAULT_SCANNER_ASSET_BASE_URL;
  }
}

/**
 * Resolves the configured base URL for lazy-loaded scanner binary indexes & ONNX models.
 * Defaults to `/scanner-data` in local dev when `VITE_SCANNER_ASSET_BASE_URL` is unset.
 */
export function getScannerAssetBaseUrl(envOverride?: {
  VITE_SCANNER_ASSET_BASE_URL?: string;
}): string {
  const env =
    envOverride ??
    (typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env as { VITE_SCANNER_ASSET_BASE_URL?: string })
      : undefined);
  return normalizeScannerAssetBaseUrl(env?.VITE_SCANNER_ASSET_BASE_URL);
}

/**
 * Builds the full URL for a scanner binary shard or model file, optionally attaching
 * an immutable `?v=<hash>` cache-busting parameter.
 */
export function resolveScannerAssetUrl(
  relativePath: string,
  options: { baseUrl?: string; version?: string } = {},
): string {
  const base = normalizeScannerAssetBaseUrl(options.baseUrl ?? getScannerAssetBaseUrl());
  const cleanRel = relativePath.replace(/^\/+/, '');
  const combined = `${base}/${cleanRel}`;
  const cleanVersion = options.version?.trim();
  if (!cleanVersion) {
    return combined;
  }
  const separator = combined.includes('?') ? '&' : '?';
  return `${combined}${separator}v=${encodeURIComponent(cleanVersion)}`;
}

/**
 * Inspects current browser capabilities for the Card Scanner without requesting
 * permissions or loading any ML/CV dependencies.
 */
export function detectScannerCapabilities(
  env?: ScannerCapabilityEnv,
): ScannerCapabilities {
  const nav =
    env && 'navigator' in env
      ? env.navigator
      : typeof globalThis.navigator !== 'undefined'
        ? globalThis.navigator
        : undefined;

  const isSecureContext =
    env && 'isSecureContext' in env
      ? Boolean(env.isSecureContext)
      : typeof globalThis.isSecureContext === 'boolean'
        ? globalThis.isSecureContext
        : false;

  const hasCameraApi = Boolean(
    nav?.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function',
  );
  const canUseLiveCamera = hasCameraApi && isSecureContext;

  const hasWorker =
    env && 'Worker' in env
      ? typeof env.Worker === 'function'
      : typeof globalThis.Worker === 'function';

  const hasOffscreenCanvas =
    env && 'OffscreenCanvas' in env
      ? typeof env.OffscreenCanvas === 'function'
      : typeof globalThis.OffscreenCanvas === 'function';

  const hasWebGpu = Boolean(nav && 'gpu' in nav && nav.gpu);

  const wasmApi =
    env && 'WebAssembly' in env
      ? env.WebAssembly
      : typeof globalThis.WebAssembly !== 'undefined'
        ? globalThis.WebAssembly
        : undefined;

  const hasWasm = Boolean(wasmApi && typeof wasmApi.validate === 'function');
  let hasWasmSimd = false;
  if (hasWasm && wasmApi?.validate) {
    try {
      hasWasmSimd = wasmApi.validate(WASM_SIMD_PROBE_BYTES);
    } catch {
      hasWasmSimd = false;
    }
  }

  const canUsePhotoUpload =
    env && 'FileReader' in env
      ? typeof env.FileReader === 'function'
      : typeof globalThis.FileReader === 'function' || typeof globalThis.createImageBitmap === 'function';

  return {
    hasCameraApi,
    isSecureContext,
    canUseLiveCamera,
    canUsePhotoUpload,
    hasWorker,
    hasOffscreenCanvas,
    hasWebGpu,
    hasWasm,
    hasWasmSimd,
  };
}
