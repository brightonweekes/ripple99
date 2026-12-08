import { cardDb, type MtgCardDatabase } from '../db/cardDb.js';
import type {
  LoadedScannerIndexes,
  ScannerAssetProgress,
  ScannerBlobRecord,
} from '../types/scanner.js';
import {
  decodeArtVectorsBinary,
  decodePrintingsBinary,
  decodeSetSymbolsBinary,
  isValidScannerManifest,
  type ScannerManifest,
  type ScannerManifestFileEntry,
} from './scannerBinaryCodec.js';
import {
  getScannerAssetBaseUrl,
  resolveScannerAssetUrl,
  SCANNER_ASSET_PATHS,
} from './scannerConfig.js';

export const SCANNER_MODELS_CACHE_NAME = 'ripple99-scanner-models-v1';
export const DEFAULT_SCANNER_MANIFEST_TIMEOUT_MS = 2500;

export const SCANNER_BLOB_KEYS = {
  manifest: 'scanner:manifest',
  printings: 'scanner:printings',
  artVectors: 'scanner:artVectors',
  setSymbols: 'scanner:setSymbols',
} as const;

export interface SyncScannerAssetsOptions {
  db?: MtgCardDatabase;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  forceRefresh?: boolean;
  manifestTimeoutMs?: number;
  verifySha256?: boolean;
  onProgress?: (progress: ScannerAssetProgress) => void;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

async function computeSha256Hex(buffer: ArrayBuffer): Promise<string | null> {
  if (typeof globalThis.crypto === 'undefined' || !globalThis.crypto.subtle) {
    return null;
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

async function readResponseArrayBufferWithProgress(
  response: Response,
  onChunk?: (deltaBytes: number) => void,
): Promise<ArrayBuffer> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const ab = await response.arrayBuffer();
    onChunk?.(ab.byteLength);
    return ab;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      chunks.push(value);
      total += value.byteLength;
      onChunk?.(value.byteLength);
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer;
}

function decodeCachedManifest(record: ScannerBlobRecord | undefined): ScannerManifest | null {
  if (!record?.data) return null;
  try {
    const parsed: unknown = JSON.parse(textDecoder.decode(new Uint8Array(record.data)));
    return isValidScannerManifest(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Clears all cached scanner binary shards from IndexedDB. */
export async function clearScannerAssetCache(db: MtgCardDatabase = cardDb): Promise<void> {
  await db.scannerBlobs.bulkDelete([
    SCANNER_BLOB_KEYS.manifest,
    SCANNER_BLOB_KEYS.printings,
    SCANNER_BLOB_KEYS.artVectors,
    SCANNER_BLOB_KEYS.setSymbols,
  ]);
}

/**
 * Lazily downloads, verifies (SHA-256), caches in IndexedDB, and decodes the three
 * compact binary scanner shards (`printings`, `artVectors`, `setSymbols`).
 *
 * - Only downloads shards whose `sha256` changed since the last visit (per-shard diffing).
 * - Falls back cleanly to cached shards when offline or when manifest check times out.
 * - Never executes until the user explicitly activates the Card Scanner.
 */
export async function syncScannerAssets(
  options: SyncScannerAssetsOptions = {},
): Promise<LoadedScannerIndexes> {
  const db = options.db ?? cardDb;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const baseUrl = options.baseUrl ?? getScannerAssetBaseUrl();
  const verifySha256 = options.verifySha256 ?? true;
  const onProgress = options.onProgress;
  const startTime = performance.now();

  onProgress?.({
    stage: 'checking-manifest',
    progressPercent: 5,
    message: 'Checking scanner index version...',
  });

  const [cachedManifestRec, cachedPrintings, cachedArt, cachedSymbols] = options.forceRefresh
    ? [undefined, undefined, undefined, undefined]
    : await Promise.all([
        db.scannerBlobs.get(SCANNER_BLOB_KEYS.manifest),
        db.scannerBlobs.get(SCANNER_BLOB_KEYS.printings),
        db.scannerBlobs.get(SCANNER_BLOB_KEYS.artVectors),
        db.scannerBlobs.get(SCANNER_BLOB_KEYS.setSymbols),
      ]);

  const cachedManifest = decodeCachedManifest(cachedManifestRec);
  const hasCompleteCache = Boolean(
    !options.forceRefresh &&
      cachedManifest &&
      cachedPrintings?.data &&
      cachedArt?.data &&
      cachedSymbols?.data,
  );

  const isExplicitOffline =
    !options.forceRefresh &&
    options.fetchImpl === undefined &&
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.onLine === false;

  const fetchManifest = async (): Promise<ScannerManifest> => {
    const manifestUrl = resolveScannerAssetUrl(SCANNER_ASSET_PATHS.manifest, { baseUrl });
    const resp = await fetchImpl(manifestUrl, { cache: 'no-cache' });
    if (!resp.ok) {
      throw new Error(
        `Card scanner data could not be reached (${resp.status}). Please try again later.`,
      );
    }
    const contentType = resp.headers?.get?.('content-type')?.toLowerCase() ?? '';
    const bodyText = await resp.text();
    const trimmed = bodyText.trimStart();
    if (contentType.includes('text/html') || trimmed.startsWith('<')) {
      throw new Error(
        'Card scanner data is not available on this server yet. Please check back soon or try again later.',
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(bodyText);
    } catch {
      throw new Error('Card scanner data appears incomplete or invalid. Please tap Retry.');
    }
    if (!isValidScannerManifest(raw)) {
      throw new Error('Card scanner data is in an unrecognized format. Please tap Retry.');
    }
    return raw;
  };

  let remoteManifest: ScannerManifest | null = null;
  let manifestError: unknown = null;

  if (!isExplicitOffline || !hasCompleteCache) {
    try {
      const req = fetchManifest();
      if (hasCompleteCache) {
        const timeoutMs = Math.max(
          0,
          options.manifestTimeoutMs ?? DEFAULT_SCANNER_MANIFEST_TIMEOUT_MS,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          remoteManifest = await Promise.race([
            req,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Scanner manifest timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else {
        remoteManifest = await req;
      }
    } catch (err) {
      manifestError = err;
    }
  }

  // Offline / timeout fallback if complete cache exists
  if (!remoteManifest) {
    if (hasCompleteCache && cachedManifest && cachedPrintings && cachedArt && cachedSymbols) {
      onProgress?.({
        stage: 'loading-cache',
        progressPercent: 88,
        message: 'Loaded scanner index from offline cache.',
        fromCache: true,
        manifest: cachedManifest,
      });
      const result: LoadedScannerIndexes = {
        manifest: cachedManifest,
        printingsIndex: decodePrintingsBinary(cachedPrintings.data),
        artVectorsIndex: decodeArtVectorsBinary(cachedArt.data),
        setSymbolsIndex: decodeSetSymbolsBinary(cachedSymbols.data),
        fromCache: true,
        loadTimeMs: Math.max(1, Math.round(performance.now() - startTime)),
      };
      onProgress?.({
        stage: 'ready',
        progressPercent: 100,
        message: `Scanner ready (${result.manifest.counts.printings.toLocaleString()} printings cached).`,
        fromCache: true,
        manifest: cachedManifest,
      });
      return result;
    }

    throw manifestError instanceof Error
      ? manifestError
      : new Error('Unable to download scanner manifest and no offline scanner cache exists.');
  }

  // Determine which individual shards need downloading (per-shard SHA-256 diffing)
  type ShardDescriptor = {
    key: string;
    label: string;
    meta: ScannerManifestFileEntry;
    cached: ScannerBlobRecord | undefined;
  };

  const shards: ShardDescriptor[] = [
    {
      key: SCANNER_BLOB_KEYS.printings,
      label: 'printings',
      meta: remoteManifest.files.printings,
      cached: cachedPrintings,
    },
    {
      key: SCANNER_BLOB_KEYS.artVectors,
      label: 'artVectors',
      meta: remoteManifest.files.artVectors,
      cached: cachedArt,
    },
    {
      key: SCANNER_BLOB_KEYS.setSymbols,
      label: 'setSymbols',
      meta: remoteManifest.files.setSymbols,
      cached: cachedSymbols,
    },
  ];

  const shardsToDownload = shards.filter(
    (s) => options.forceRefresh || !s.cached?.data || s.cached.sha256 !== s.meta.sha256,
  );

  // Full cache hit across all 3 shards
  if (shardsToDownload.length === 0 && cachedPrintings && cachedArt && cachedSymbols) {
    onProgress?.({
      stage: 'loading-cache',
      progressPercent: 85,
      message: 'Loading cached scanner index...',
      fromCache: true,
      manifest: remoteManifest,
    });

    const result: LoadedScannerIndexes = {
      manifest: remoteManifest,
      printingsIndex: decodePrintingsBinary(cachedPrintings.data),
      artVectorsIndex: decodeArtVectorsBinary(cachedArt.data),
      setSymbolsIndex: decodeSetSymbolsBinary(cachedSymbols.data),
      fromCache: true,
      loadTimeMs: Math.max(1, Math.round(performance.now() - startTime)),
    };

    onProgress?.({
      stage: 'ready',
      progressPercent: 100,
      message: `Scanner ready (${remoteManifest.counts.printings.toLocaleString()} printings).`,
      fromCache: true,
      manifest: remoteManifest,
    });
    return result;
  }

  const totalDownloadBytes = shardsToDownload.reduce((sum, s) => sum + Math.max(0, s.meta.bytes), 0);
  let loadedBytes = 0;

  onProgress?.({
    stage: 'downloading-shards',
    progressPercent: 12,
    message: `Downloading scanner index (${(totalDownloadBytes / (1024 * 1024)).toFixed(1)} MB)...`,
    loadedBytes: 0,
    totalBytes: totalDownloadBytes,
    fromCache: false,
    manifest: remoteManifest,
  });

  const resolvedBuffers = new Map<string, ArrayBuffer>();
  const nowIso = new Date().toISOString();
  const recordsToPersist: ScannerBlobRecord[] = [];

  for (const shard of shards) {
    const needsFetch = shardsToDownload.includes(shard);
    if (!needsFetch && shard.cached?.data) {
      resolvedBuffers.set(shard.key, shard.cached.data);
      continue;
    }

    const url = resolveScannerAssetUrl(shard.meta.path, {
      baseUrl,
      version: shard.meta.sha256.slice(0, 12),
    });
    const resp = await fetchImpl(url);
    if (!resp.ok) {
      throw new Error(
        `Failed to download scanner shard "${shard.meta.path}" (${resp.status} ${resp.statusText})`,
      );
    }

    const buffer = await readResponseArrayBufferWithProgress(resp, (delta) => {
      loadedBytes += delta;
      if (totalDownloadBytes > 0) {
        const pct = Math.min(88, 12 + Math.round((loadedBytes / totalDownloadBytes) * 74));
        onProgress?.({
          stage: 'downloading-shards',
          progressPercent: pct,
          message: `Downloading scanner index (${(loadedBytes / (1024 * 1024)).toFixed(1)} / ${(totalDownloadBytes / (1024 * 1024)).toFixed(1)} MB)...`,
          loadedBytes,
          totalBytes: totalDownloadBytes,
          fromCache: false,
          manifest: remoteManifest,
        });
      }
    });

    if (verifySha256 && shard.meta.sha256) {
      const actualSha = await computeSha256Hex(buffer);
      if (actualSha !== null && actualSha !== shard.meta.sha256.toLowerCase()) {
        throw new Error(
          `Integrity check failed for "${shard.meta.path}": expected SHA-256 ${shard.meta.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)}.`,
        );
      }
    }

    resolvedBuffers.set(shard.key, buffer);
    recordsToPersist.push({
      id: shard.key,
      version: remoteManifest.version,
      sha256: shard.meta.sha256,
      savedAt: nowIso,
      data: buffer,
    });
  }

  // Decode before writing to IndexedDB so malformed shards never pollute persistent cache
  const printingsIndex = decodePrintingsBinary(resolvedBuffers.get(SCANNER_BLOB_KEYS.printings)!);
  const artVectorsIndex = decodeArtVectorsBinary(resolvedBuffers.get(SCANNER_BLOB_KEYS.artVectors)!);
  const setSymbolsIndex = decodeSetSymbolsBinary(resolvedBuffers.get(SCANNER_BLOB_KEYS.setSymbols)!);

  recordsToPersist.push({
    id: SCANNER_BLOB_KEYS.manifest,
    version: remoteManifest.version,
    sha256: remoteManifest.version,
    savedAt: nowIso,
    data: toArrayBuffer(textEncoder.encode(JSON.stringify(remoteManifest))),
  });

  await db.scannerBlobs.bulkPut(recordsToPersist);

  const loadTimeMs = Math.max(1, Math.round(performance.now() - startTime));
  onProgress?.({
    stage: 'ready',
    progressPercent: 100,
    message: `Scanner ready (${remoteManifest.counts.printings.toLocaleString()} printings cached).`,
    loadedBytes: totalDownloadBytes,
    totalBytes: totalDownloadBytes,
    fromCache: false,
    manifest: remoteManifest,
  });

  return {
    manifest: remoteManifest,
    printingsIndex,
    artVectorsIndex,
    setSymbolsIndex,
    fromCache: false,
    loadTimeMs,
  };
}

/**
 * Fetches an ONNX model or OCR dictionary asset and persists it in browser `CacheStorage`
 * (`ripple99-scanner-models-v1`) so subsequent scanner sessions load offline with zero network cost.
 */
export async function fetchAndCacheScannerModel(
  relativePath: string,
  options: {
    baseUrl?: string;
    version?: string;
    fetchImpl?: typeof fetch;
    cacheName?: string;
  } = {},
): Promise<{ buffer: ArrayBuffer; fromCache: boolean }> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const url = resolveScannerAssetUrl(relativePath, {
    baseUrl: options.baseUrl ?? getScannerAssetBaseUrl(),
    version: options.version,
  });
  const cacheName = options.cacheName ?? SCANNER_MODELS_CACHE_NAME;

  const hasCacheApi =
    typeof globalThis.caches !== 'undefined' && typeof globalThis.caches.open === 'function';

  if (hasCacheApi) {
    try {
      const cache = await globalThis.caches.open(cacheName);
      const cached = await cache.match(url);
      if (cached && cached.ok) {
        return { buffer: await cached.arrayBuffer(), fromCache: true };
      }
      const resp = await fetchImpl(url);
      if (!resp.ok) {
        throw new Error(`Failed to fetch scanner model "${relativePath}" (${resp.status})`);
      }
      await cache.put(url, resp.clone());
      return { buffer: await resp.arrayBuffer(), fromCache: false };
    } catch (err) {
      // Fall through to direct fetch only if CacheStorage itself threw (e.g., private browsing quota)
      if (err instanceof Error && err.message.startsWith('Failed to fetch scanner model')) {
        throw err;
      }
    }
  }

  const resp = await fetchImpl(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch scanner model "${relativePath}" (${resp.status})`);
  }
  return { buffer: await resp.arrayBuffer(), fromCache: false };
}
