/**
 * Strictly lazy dynamic loader for `onnxruntime-web`.
 *
 * Mirrors `src/cloud/lazyFirebaseProvider.ts`: keeps the entire ONNX Runtime
 * WebAssembly/WebGPU package completely out of Ripple99's initial bundle until
 * the user explicitly activates the Card Scanner.
 */

import type * as OnnxRuntimeWeb from 'onnxruntime-web';
import {
  detectScannerCapabilities,
  resolveScannerAssetUrl,
  SCANNER_ASSET_PATHS,
} from './scannerConfig.js';

export type OnnxRuntimeModule = typeof OnnxRuntimeWeb;
export type ScannerExecutionProvider = 'webgpu' | 'wasm';

export interface LoadedScannerRuntime {
  ort: OnnxRuntimeModule;
  executionProviders: readonly ScannerExecutionProvider[];
  wasmPaths: string;
}

export interface LoadOnnxRuntimeOptions {
  /** Base URL for scanner assets (used to resolve hosted ORT WASM binaries if present). */
  assetBaseUrl?: string;
  /** Override exact WASM directory URL passed to `ort.env.wasm.wasmPaths`. */
  wasmPaths?: string;
  /** Force WASM-only execution (useful for deterministic benchmarks or GPU driver fallback). */
  preferWasmOnly?: boolean;
  /** Explicit thread count override (defaults to 1 when crossOriginIsolated is false). */
  numThreads?: number;
  /** Dependency-injection hook for isolated unit testing. */
  importer?: () => Promise<OnnxRuntimeModule>;
}

let cachedRuntime: LoadedScannerRuntime | null = null;
let loadingPromise: Promise<LoadedScannerRuntime> | null = null;

function defaultImportOnnxRuntime(useWebGpuEntry: boolean): Promise<OnnxRuntimeModule> {
  if (useWebGpuEntry) {
    return import('onnxruntime-web');
  }
  // WASM-only entry loads `ort-wasm-simd-threaded.wasm` (~14.8 MB) instead of the
  // `.jsep.wasm` binary (~29.5 MB), cutting first-load download in half on non-WebGPU mobile devices.
  return import('onnxruntime-web/wasm') as Promise<OnnxRuntimeModule>;
}

/**
 * Selects the ordered execution provider fallback list for ONNX Runtime Web.
 * Uses WebGPU when available (fastest ~15-30ms inference) with WASM SIMD fallback.
 */
export function selectExecutionProviders(options: {
  hasWebGpu: boolean;
  preferWasmOnly?: boolean;
}): readonly ScannerExecutionProvider[] {
  if (options.preferWasmOnly || !options.hasWebGpu) {
    return ['wasm'];
  }
  return ['webgpu', 'wasm'];
}

/**
 * Resolves a safe default thread count for ORT WASM.
 * Multi-threaded WASM requires SharedArrayBuffer (`crossOriginIsolated === true`);
 * Cloudflare Pages without COOP/COEP headers runs cleanly in single-threaded WASM SIMD.
 */
export function resolveWasmThreadCount(requestedThreads?: number): number {
  const isCrossOriginIsolated =
    typeof globalThis.crossOriginIsolated === 'boolean' && globalThis.crossOriginIsolated;

  if (typeof requestedThreads === 'number' && Number.isFinite(requestedThreads)) {
    const clamped = Math.max(1, Math.min(4, Math.floor(requestedThreads)));
    return isCrossOriginIsolated ? clamped : 1;
  }

  if (!isCrossOriginIsolated) {
    return 1;
  }

  const cores =
    typeof globalThis.navigator !== 'undefined' &&
    typeof globalThis.navigator.hardwareConcurrency === 'number'
      ? globalThis.navigator.hardwareConcurrency
      : 2;
  return Math.max(1, Math.min(4, Math.floor(cores / 2) || 1));
}

/**
 * Dynamically imports and configures `onnxruntime-web` on first scanner activation.
 * Deduplicates concurrent calls and clears failed promises so retries work cleanly.
 */
export async function loadOnnxRuntime(
  options: LoadOnnxRuntimeOptions = {},
): Promise<LoadedScannerRuntime> {
  if (cachedRuntime) {
    return cachedRuntime;
  }
  if (loadingPromise) {
    return loadingPromise;
  }

  const capabilities = detectScannerCapabilities();
  const executionProviders = selectExecutionProviders({
    hasWebGpu: capabilities.hasWebGpu,
    preferWasmOnly: options.preferWasmOnly,
  });
  const useWebGpuEntry = executionProviders[0] === 'webgpu';
  const importer = options.importer ?? (() => defaultImportOnnxRuntime(useWebGpuEntry));
  const wasmPaths =
    options.wasmPaths ??
    resolveScannerAssetUrl(SCANNER_ASSET_PATHS.wasmDir, {
      baseUrl: options.assetBaseUrl,
    });
  const numThreads = resolveWasmThreadCount(options.numThreads);

  loadingPromise = importer()
    .then((ort) => {
      if (ort.env) {
        ort.env.logLevel = 'error';
      }
      if (ort.env?.wasm) {
        ort.env.wasm.wasmPaths = wasmPaths;
        ort.env.wasm.numThreads = numThreads;
        ort.env.wasm.simd = capabilities.hasWasmSimd;
      }

      const runtime: LoadedScannerRuntime = {
        ort,
        executionProviders,
        wasmPaths,
      };
      cachedRuntime = runtime;
      return runtime;
    })
    .catch((err) => {
      loadingPromise = null;
      throw err;
    });

  return loadingPromise;
}

/**
 * Returns `true` if `onnxruntime-web` has already been dynamically loaded in this session.
 */
export function isOnnxRuntimeLoaded(): boolean {
  return cachedRuntime !== null;
}

/**
 * Resets cached lazy runtime state (for isolated unit testing only).
 */
export function resetLazyScannerRuntimeForTesting(): void {
  cachedRuntime = null;
  loadingPromise = null;
}
