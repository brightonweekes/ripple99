import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isAppShellUrl } from '../pwa/registerSw.js';
import {
  isOnnxRuntimeLoaded,
  loadOnnxRuntime,
  resetLazyScannerRuntimeForTesting,
  resolveWasmThreadCount,
  selectExecutionProviders,
  type OnnxRuntimeModule,
} from '../scanner/lazyScannerRuntime.js';
import {
  CANONICAL_WARP_HEIGHT,
  CANONICAL_WARP_WIDTH,
  DEFAULT_SCANNER_ASSET_BASE_URL,
  detectScannerCapabilities,
  getScannerAssetBaseUrl,
  MTG_CARD_ASPECT_RATIO,
  normalizeScannerAssetBaseUrl,
  resolveScannerAssetUrl,
  SCANNER_ASSET_PATHS,
} from '../scanner/scannerConfig.js';

describe('Phase 0 — Card Scanner Security Headers, Config & Lazy Runtime', () => {
  afterEach(() => {
    resetLazyScannerRuntimeForTesting();
    vi.restoreAllMocks();
  });

  it('configures public/_headers for same-origin camera, WASM CSP, and R2 scanner assets', () => {
    const headersPath = path.resolve(process.cwd(), 'public', '_headers');
    expect(existsSync(headersPath)).toBe(true);
    const headersText = readFileSync(headersPath, 'utf8');

    // Camera permitted for same-origin only; microphone/geolocation/payment/usb remain disabled
    expect(headersText).toContain('Permissions-Policy:');
    expect(headersText).toContain('camera=(self)');
    expect(headersText).toContain('microphone=()');
    expect(headersText).toContain('geolocation=()');

    // CSP enables WASM compilation safely without unsafe-eval and allows R2 + Scryfall + blob fetches
    expect(headersText).toContain("'wasm-unsafe-eval'");
    expect(headersText).not.toContain("'unsafe-eval'");
    expect(headersText).toContain("worker-src 'self' blob:");
    expect(headersText).toContain("media-src 'self' blob:");
    expect(headersText).toContain('https://*.r2.dev');
    expect(headersText).toContain('https://api.scryfall.com');

    // Existing hardening and cache headers remain intact
    expect(headersText).toContain('X-Frame-Options: DENY');
    expect(headersText).toContain('X-Content-Type-Options: nosniff');
    expect(headersText).toContain('/scanner-data/scanner-manifest.json');
    expect(headersText).toContain('/scanner-data/*');
  });

  it('bypasses /scanner-data/ in both Service Worker and registerSw app-shell filter', () => {
    const swPath = path.resolve(process.cwd(), 'public', 'sw.js');
    const swText = readFileSync(swPath, 'utf8');
    expect(swText).toContain("'/scanner-data/'");

    const origin = 'https://ripple99.pages.dev';
    expect(isAppShellUrl('/scanner-data/scanner-manifest.json', origin)).toBeNull();
    expect(isAppShellUrl('/scanner-data/scanner-art-vectors.bin', origin)).toBeNull();
  });

  it('normalizes and validates scanner asset base URLs safely', () => {
    expect(normalizeScannerAssetBaseUrl(undefined)).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);
    expect(normalizeScannerAssetBaseUrl('')).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);
    expect(normalizeScannerAssetBaseUrl('   ')).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);
    expect(normalizeScannerAssetBaseUrl('/')).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);
    expect(normalizeScannerAssetBaseUrl('///')).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);
    expect(normalizeScannerAssetBaseUrl('/scanner-data///')).toBe('/scanner-data');
    expect(normalizeScannerAssetBaseUrl('http://localhost:8787/scanner/')).toBe(
      'http://localhost:8787/scanner',
    );
    expect(normalizeScannerAssetBaseUrl('https://pub-abc123.r2.dev/')).toBe(
      'https://pub-abc123.r2.dev',
    );
    expect(normalizeScannerAssetBaseUrl('https://cdn.example.com/scanner/')).toBe(
      'https://cdn.example.com/scanner',
    );

    // Reject protocol-relative, malformed, and unsafe schemes
    expect(normalizeScannerAssetBaseUrl('//evil.example/scanner')).toBe(
      DEFAULT_SCANNER_ASSET_BASE_URL,
    );
    expect(normalizeScannerAssetBaseUrl('javascript:alert(1)')).toBe(
      DEFAULT_SCANNER_ASSET_BASE_URL,
    );
    expect(normalizeScannerAssetBaseUrl('ftp://files.example/scanner')).toBe(
      DEFAULT_SCANNER_ASSET_BASE_URL,
    );
    expect(normalizeScannerAssetBaseUrl('data:text/html,hi')).toBe(
      DEFAULT_SCANNER_ASSET_BASE_URL,
    );
    expect(normalizeScannerAssetBaseUrl('not a valid url')).toBe(DEFAULT_SCANNER_ASSET_BASE_URL);

    expect(
      getScannerAssetBaseUrl({ VITE_SCANNER_ASSET_BASE_URL: 'https://pub-test.r2.dev/' }),
    ).toBe('https://pub-test.r2.dev');
  });

  it('resolves versioned scanner asset URLs cleanly and preserves MTG canonical geometry', () => {
    expect(
      resolveScannerAssetUrl(SCANNER_ASSET_PATHS.manifest, { baseUrl: '/scanner-data' }),
    ).toBe('/scanner-data/scanner-manifest.json');
    expect(
      resolveScannerAssetUrl('///scanner-manifest.json', { baseUrl: '/scanner-data', version: '   ' }),
    ).toBe('/scanner-data/scanner-manifest.json');
    expect(
      resolveScannerAssetUrl('asset.bin?foo=1', { baseUrl: '/scanner-data', version: 'v 2' }),
    ).toBe('/scanner-data/asset.bin?foo=1&v=v%202');

    expect(
      resolveScannerAssetUrl(SCANNER_ASSET_PATHS.artVectors, {
        baseUrl: 'https://pub-xyz.r2.dev/',
        version: 'a1b2c3d4',
      }),
    ).toBe('https://pub-xyz.r2.dev/scanner-art-vectors.bin?v=a1b2c3d4');

    expect(CANONICAL_WARP_WIDTH / CANONICAL_WARP_HEIGHT).toBeCloseTo(MTG_CARD_ASPECT_RATIO, 2);
  });

  it('detects browser scanner capabilities safely across desktop, mobile, and non-secure contexts', () => {
    const mobileHttps = detectScannerCapabilities({
      navigator: {
        mediaDevices: { getUserMedia: vi.fn() },
        gpu: {},
      },
      isSecureContext: true,
      Worker: vi.fn(),
      OffscreenCanvas: vi.fn(),
      WebAssembly: { validate: () => true },
      FileReader: vi.fn(),
    });
    expect(mobileHttps).toEqual({
      hasCameraApi: true,
      isSecureContext: true,
      canUseLiveCamera: true,
      canUsePhotoUpload: true,
      hasWorker: true,
      hasOffscreenCanvas: true,
      hasWebGpu: true,
      hasWasm: true,
      hasWasmSimd: true,
    });

    const insecureDesktopNoCam = detectScannerCapabilities({
      navigator: {},
      isSecureContext: false,
      Worker: vi.fn(),
      WebAssembly: { validate: () => false },
      FileReader: vi.fn(),
    });
    expect(insecureDesktopNoCam.hasCameraApi).toBe(false);
    expect(insecureDesktopNoCam.canUseLiveCamera).toBe(false);
    expect(insecureDesktopNoCam.canUsePhotoUpload).toBe(true);
    expect(insecureDesktopNoCam.hasWebGpu).toBe(false);
    expect(insecureDesktopNoCam.hasWasmSimd).toBe(false);

    // Camera API present but non-secure context -> canUseLiveCamera must be false; throwing WebAssembly.validate handled
    const insecureWithCam = detectScannerCapabilities({
      navigator: { mediaDevices: { getUserMedia: vi.fn() } },
      isSecureContext: false,
      WebAssembly: {
        validate: () => {
          throw new Error('unsupported');
        },
      },
    });
    expect(insecureWithCam.hasCameraApi).toBe(true);
    expect(insecureWithCam.canUseLiveCamera).toBe(false);
    expect(insecureWithCam.hasWasmSimd).toBe(false);
  });

  it('lazily loads and configures onnxruntime-web on demand, deduplicating concurrent calls and allowing retry after failure', async () => {
    expect(isOnnxRuntimeLoaded()).toBe(false);
    expect(selectExecutionProviders({ hasWebGpu: true })).toEqual(['webgpu', 'wasm']);
    expect(selectExecutionProviders({ hasWebGpu: true, preferWasmOnly: true })).toEqual(['wasm']);
    expect(selectExecutionProviders({ hasWebGpu: false })).toEqual(['wasm']);
    expect(resolveWasmThreadCount(4)).toBe(1);
    vi.stubGlobal('crossOriginIsolated', true);
    try {
      expect(resolveWasmThreadCount(8)).toBe(4);
      expect(resolveWasmThreadCount(0)).toBe(1);
      expect(resolveWasmThreadCount()).toBeGreaterThanOrEqual(1);
    } finally {
      vi.unstubAllGlobals();
    }

    // First call fails -> promise resets cleanly so next call can recover
    const failingImporter = vi.fn(async () => {
      throw new Error('simulated network blip');
    });
    await expect(
      loadOnnxRuntime({ importer: failingImporter as unknown as () => Promise<OnnxRuntimeModule> }),
    ).rejects.toThrow('simulated network blip');
    expect(isOnnxRuntimeLoaded()).toBe(false);

    // Concurrent calls share a single dynamic import invocation
    const fakeOrt = {
      env: {
        wasm: {
          wasmPaths: '',
          numThreads: 0,
        },
      },
    } as unknown as OnnxRuntimeModule;

    let resolveImport!: (mod: OnnxRuntimeModule) => void;
    const delayedImporter = vi.fn(
      () =>
        new Promise<OnnxRuntimeModule>((resolve) => {
          resolveImport = resolve;
        }),
    );

    const p1 = loadOnnxRuntime({
      assetBaseUrl: 'https://pub-test.r2.dev',
      preferWasmOnly: true,
      importer: delayedImporter,
    });
    const p2 = loadOnnxRuntime({
      assetBaseUrl: 'https://pub-test.r2.dev',
      preferWasmOnly: true,
      importer: delayedImporter,
    });

    resolveImport(fakeOrt);
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(delayedImporter).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
    expect(isOnnxRuntimeLoaded()).toBe(true);
    expect(r1.executionProviders).toEqual(['wasm']);
    expect(r1.wasmPaths).toBe('https://pub-test.r2.dev/wasm/');
    expect(fakeOrt.env.wasm.wasmPaths).toBe('https://pub-test.r2.dev/wasm/');
    expect(fakeOrt.env.wasm.numThreads).toBe(1);

    // Subsequent sequential call hits cached runtime with 0 extra importer calls
    const r3 = await loadOnnxRuntime({ importer: delayedImporter });
    expect(r3).toBe(r1);
    expect(delayedImporter).toHaveBeenCalledTimes(1);
  });
});
