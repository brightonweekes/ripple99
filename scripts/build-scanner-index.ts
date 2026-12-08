import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, createGunzip } from 'node:zlib';
import {
  DEFAULT_SET_SYMBOL_DIM,
  encodeArtVectorsBinary,
  encodePrintingsBinary,
  encodeSetSymbolsBinary,
  SCANNER_BINARY_SCHEMA_VERSION,
  type ScannerManifest,
} from '../src/scanner/scannerBinaryCodec.js';
import { SCANNER_ASSET_PATHS } from '../src/scanner/scannerConfig.js';
import type { ScryfallBulkDataResponse } from '../src/types/card.js';
import {
  ScannerCatalogBuilder,
  type BuiltScannerCatalog,
  type ScryfallPrintingRaw,
} from './lib/scanner-catalog.js';
import {
  buildArtworkVectorsIncremental,
  buildSetSymbolsIncremental,
  createDescriptorCardEmbedder,
  createOnnxCardEmbedder,
  type CardEmbedder,
} from './lib/scanner-embedder.js';
import { SCRYFALL_HEADERS } from './lib/scryfall-fetcher.js';

const SCRYFALL_DEFAULT_CARDS_META_URL = 'https://api.scryfall.com/bulk-data/default-cards';

export interface BuildScannerIndexOptions {
  offline?: boolean;
  forceRefresh?: boolean;
  outputDir?: string;
  cacheDir?: string;
  modelPath?: string;
  modelId?: string;
  concurrency?: number;
  batchSize?: number;
  threads?: number;
  limitPrintings?: number;
  skipEmbeddings?: boolean;
  /** Optional in-memory printing records override (primarily for tests/benchmarks). */
  cardsOverride?: readonly ScryfallPrintingRaw[];
  embedderOverride?: CardEmbedder;
  fetchImpl?: typeof fetch;
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function slugifyModelId(modelId: string): string {
  return modelId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
}

async function readCachedMeta(metaPath: string): Promise<ScryfallBulkDataResponse | null> {
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(await readFile(metaPath, 'utf8')) as ScryfallBulkDataResponse;
  } catch {
    return null;
  }
}

async function ensureDefaultCardsArchive(options: {
  cacheDir: string;
  offline?: boolean;
  forceRefresh?: boolean;
  fetchImpl: typeof fetch;
}): Promise<{ filePath: string; updatedAt: string; fromCache: boolean }> {
  const { cacheDir, fetchImpl } = options;
  await mkdir(cacheDir, { recursive: true });

  const dataPath = path.join(cacheDir, 'default-cards.jsonl.gz');
  const metaPath = path.join(cacheDir, 'default-cards-meta.json');
  const oracleFallbackPath = path.join(cacheDir, 'oracle-cards.jsonl.gz');

  if (options.offline) {
    if (existsSync(dataPath)) {
      const meta = await readCachedMeta(metaPath);
      const updatedAt = meta?.updated_at ?? (await stat(dataPath)).mtime.toISOString();
      return { filePath: dataPath, updatedAt, fromCache: true };
    }
    if (existsSync(oracleFallbackPath)) {
      const updatedAt = (await stat(oracleFallbackPath)).mtime.toISOString();
      return { filePath: oracleFallbackPath, updatedAt, fromCache: true };
    }
    throw new Error(
      `Offline mode requested, but neither ${dataPath} nor ${oracleFallbackPath} exists.`,
    );
  }

  const metaResp = await fetchImpl(SCRYFALL_DEFAULT_CARDS_META_URL, { headers: SCRYFALL_HEADERS });
  if (!metaResp.ok) {
    throw new Error(
      `Failed to fetch Scryfall default-cards metadata (${metaResp.status} ${metaResp.statusText})`,
    );
  }
  const remoteMeta = (await metaResp.json()) as ScryfallBulkDataResponse;
  const cachedMeta = await readCachedMeta(metaPath);

  if (
    !options.forceRefresh &&
    existsSync(dataPath) &&
    cachedMeta !== null &&
    cachedMeta.updated_at === remoteMeta.updated_at
  ) {
    return { filePath: dataPath, updatedAt: remoteMeta.updated_at, fromCache: true };
  }

  const downloadUri = remoteMeta.jsonl_download_uri ?? remoteMeta.download_uri;
  if (!downloadUri) {
    throw new Error('Scryfall default-cards response is missing download URI.');
  }

  const bulkResp = await fetchImpl(downloadUri, { headers: SCRYFALL_HEADERS });
  if (!bulkResp.ok || !bulkResp.body) {
    throw new Error(
      `Failed to download Scryfall default-cards (${bulkResp.status} ${bulkResp.statusText})`,
    );
  }

  const totalBytes = Number.parseInt(bulkResp.headers.get('content-length') ?? '0', 10) ||
    remoteMeta.compressed_size ||
    remoteMeta.size ||
    0;

  let downloaded = 0;
  let lastPct = -20;
  const progress = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      downloaded += chunk.length;
      if (totalBytes > 0) {
        const pct = Math.floor((downloaded / totalBytes) * 100);
        if (pct >= lastPct + 20 || pct === 100) {
          lastPct = pct;
          process.stdout.write(
            `   Downloading default-cards.jsonl.gz: ${formatMiB(downloaded)} / ${formatMiB(totalBytes)} (${pct}%)\n`,
          );
        }
      }
      cb(null, chunk);
    },
  });

  const tmpPath = `${dataPath}.tmp`;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const readable = Readable.fromWeb(bulkResp.body as any);
  const writer = createWriteStream(tmpPath);
  await pipeline(readable, progress, writer);
  await rename(tmpPath, dataPath);
  await writeFile(metaPath, JSON.stringify(remoteMeta, null, 2), 'utf8');

  return { filePath: dataPath, updatedAt: remoteMeta.updated_at, fromCache: false };
}

async function streamArchiveIntoCatalog(
  filePath: string,
  limitPrintings?: number,
): Promise<BuiltScannerCatalog> {
  const builder = new ScannerCatalogBuilder();
  const fileStream = createReadStream(filePath);
  const inputStream = filePath.endsWith('.gz') ? fileStream.pipe(createGunzip()) : fileStream;

  const rl = readline.createInterface({
    input: inputStream,
    crlfDelay: Infinity,
  });

  let kept = 0;
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    const ok = builder.ingest(JSON.parse(line) as ScryfallPrintingRaw);
    if (ok) {
      kept++;
      if (limitPrintings !== undefined && kept >= limitPrintings) {
        rl.close();
        fileStream.destroy();
        break;
      }
    }
  }

  return builder.finish();
}

/**
 * Builds the three compact binary scanner index shards (`scanner-printings.bin`,
 * `scanner-art-vectors.bin`, `scanner-set-symbols.bin`) plus `scanner-manifest.json`.
 */
export async function buildScannerIndex(
  options: BuildScannerIndexOptions = {},
): Promise<ScannerManifest> {
  const outputDir = options.outputDir ?? path.resolve(process.cwd(), 'public', 'scanner-data');
  const cacheDir = options.cacheDir ?? path.resolve(process.cwd(), '.cache');
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  await mkdir(outputDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  let catalog: BuiltScannerCatalog;
  let scryfallUpdatedAt: string;

  if (options.cardsOverride) {
    const builder = new ScannerCatalogBuilder();
    let kept = 0;
    for (const card of options.cardsOverride) {
      if (builder.ingest(card)) {
        kept++;
        if (options.limitPrintings !== undefined && kept >= options.limitPrintings) break;
      }
    }
    catalog = builder.finish();
    scryfallUpdatedAt = new Date().toISOString();
  } else {
    console.log('1. Resolving Scryfall default-cards paper printings archive...');
    const archive = await ensureDefaultCardsArchive({
      cacheDir,
      offline: options.offline,
      forceRefresh: options.forceRefresh,
      fetchImpl,
    });
    scryfallUpdatedAt = archive.updatedAt;
    console.log(
      `   Using ${path.basename(archive.filePath)} (${archive.fromCache ? 'cached' : 'downloaded'}).`,
    );

    console.log('2. Streaming physical paper printings & deduplicating artworks...');
    catalog = await streamArchiveIntoCatalog(archive.filePath, options.limitPrintings);
  }

  console.log(
    `   Indexed ${catalog.printingsIndex.collectorNumbers.length.toLocaleString()} paper printings across ${catalog.printingsIndex.oracles.length.toLocaleString()} cards (${catalog.stats.commanderLegalOracles.toLocaleString()} Commander-legal, ${catalog.stats.nonCommanderOracles.toLocaleString()} non-Commander), ${catalog.artworkJobs.length.toLocaleString()} unique artwork faces, and ${catalog.printingsIndex.sets.length.toLocaleString()} sets.`,
  );

  const embedder =
    options.embedderOverride ??
    (options.modelPath
      ? await createOnnxCardEmbedder({
          modelPath: options.modelPath,
          modelId: options.modelId,
          batchSize: options.batchSize,
          threads: options.threads,
        })
      : createDescriptorCardEmbedder());

  try {
    const backendNote = embedder.backendLabel ? ` via ${embedder.backendLabel}` : '';
    console.log(`3. Computing artwork vectors incrementally (${embedder.modelId}${backendNote})...`);
    const artCachePath = path.join(
      cacheDir,
      `scanner-art-cache-${slugifyModelId(embedder.modelId)}.bin`,
    );
    const embedStartMs = performance.now();
    const artResult = await buildArtworkVectorsIncremental({
      jobs: catalog.artworkJobs,
      embedder,
      cachePath: artCachePath,
      offline: options.offline || options.skipEmbeddings,
      concurrency: options.concurrency,
      batchSize: options.batchSize,
      fetchImpl,
      onProgress: (done, total, hits, embedded) => {
        const pct = total > 0 ? Math.round((done / total) * 100) : 100;
        const elapsedSec = Math.max(0.001, (performance.now() - embedStartMs) / 1000);
        const rate = embedded > 0 ? embedded / elapsedSec : 0;
        const remaining = Math.max(0, total - done);
        const etaSec = rate > 0 ? Math.round(remaining / rate) : 0;
        const etaLabel =
          rate > 0 && remaining > 0
            ? `, ${rate.toFixed(1)} cards/s, ETA ${Math.floor(etaSec / 60)}m${String(etaSec % 60).padStart(2, '0')}s`
            : rate > 0
              ? `, ${rate.toFixed(1)} cards/s`
              : '';
        process.stdout.write(
          `   Artwork vectors: ${done.toLocaleString()} / ${total.toLocaleString()} (${pct}%) [cached: ${hits.toLocaleString()}, new: ${embedded.toLocaleString()}${etaLabel}]\n`,
        );
      },
    });
    console.log(
      `   Artwork vectors ready: ${artResult.cacheHits.toLocaleString()} cached, ${artResult.newlyEmbedded.toLocaleString()} newly embedded, ${artResult.missingCount.toLocaleString()} missing.`,
    );

    console.log('4. Computing color-invariant set symbol descriptors...');
    const setSymbolsResult = await buildSetSymbolsIncremental({
      targetSetCodes: catalog.printingsIndex.sets.map((s) => s.setCode),
      cachePath: path.join(cacheDir, 'scanner-set-symbols-cache.bin'),
      setsMetaCachePath: path.join(cacheDir, 'scanner-sets-meta.json'),
      offline: options.offline || options.skipEmbeddings,
      concurrency: options.concurrency,
      fetchImpl,
    });
    console.log(
      `   Set symbols ready: ${setSymbolsResult.index.setCodes.length.toLocaleString()} symbols (${setSymbolsResult.cacheHits.toLocaleString()} cached, ${setSymbolsResult.newlyBuilt.toLocaleString()} newly built).`,
    );

    console.log('5. Encoding compact binary shards & manifest...');
    const printingsBytes = encodePrintingsBinary(catalog.printingsIndex);
    const artVectorsBytes = encodeArtVectorsBinary(artResult.index);
    const setSymbolsBytes = encodeSetSymbolsBinary(setSymbolsResult.index);

    const printingsSha = sha256Hex(printingsBytes);
    const artVectorsSha = sha256Hex(artVectorsBytes);
    const setSymbolsSha = sha256Hex(setSymbolsBytes);
    const version = createHash('sha256')
      .update(`${printingsSha}:${artVectorsSha}:${setSymbolsSha}`)
      .digest('hex')
      .slice(0, 16);

    const manifestPath = path.join(outputDir, SCANNER_ASSET_PATHS.manifest);
    let generatedAt = new Date().toISOString();
    if (existsSync(manifestPath)) {
      try {
        const existing = JSON.parse(await readFile(manifestPath, 'utf8')) as Partial<ScannerManifest>;
        if (existing.version === version && existing.generatedAt) {
          generatedAt = existing.generatedAt;
          scryfallUpdatedAt = existing.scryfallUpdatedAt ?? scryfallUpdatedAt;
        }
      } catch {
        // Ignore unreadable manifest
      }
    }

    const manifest: ScannerManifest = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      version,
      generatedAt,
      scryfallUpdatedAt,
      embedderModelId: embedder.modelId,
      vectorDim: embedder.vectorDim,
      setSymbolDim: DEFAULT_SET_SYMBOL_DIM,
      counts: {
        oracles: catalog.printingsIndex.oracles.length,
        printings: catalog.printingsIndex.collectorNumbers.length,
        artworks: artResult.index.oracleIdx.length,
        setSymbols: setSymbolsResult.index.setCodes.length,
      },
      files: {
        printings: {
          path: SCANNER_ASSET_PATHS.printings,
          sha256: printingsSha,
          bytes: printingsBytes.byteLength,
        },
        artVectors: {
          path: SCANNER_ASSET_PATHS.artVectors,
          sha256: artVectorsSha,
          bytes: artVectorsBytes.byteLength,
        },
        setSymbols: {
          path: SCANNER_ASSET_PATHS.setSymbols,
          sha256: setSymbolsSha,
          bytes: setSymbolsBytes.byteLength,
        },
      },
    };

    await writeFile(path.join(outputDir, SCANNER_ASSET_PATHS.printings), printingsBytes);
    await writeFile(path.join(outputDir, SCANNER_ASSET_PATHS.artVectors), artVectorsBytes);
    await writeFile(path.join(outputDir, SCANNER_ASSET_PATHS.setSymbols), setSymbolsBytes);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const printingsBr = brotliCompressSync(printingsBytes).byteLength;
    const artBr = brotliCompressSync(artVectorsBytes).byteLength;
    const symBr = brotliCompressSync(setSymbolsBytes).byteLength;

    console.log('\n=== Scanner Index Build Summary ===');
    console.log(`Version Hash:    ${manifest.version}`);
    console.log(`Embedder Model:  ${manifest.embedderModelId} (${manifest.vectorDim}-dim int8)`);
    console.log(`Printings Shard: ${formatMiB(printingsBytes.byteLength)} raw (${formatMiB(printingsBr)} Brotli)`);
    console.log(`Art Vectors:     ${formatMiB(artVectorsBytes.byteLength)} raw (${formatMiB(artBr)} Brotli)`);
    console.log(`Set Symbols:     ${(setSymbolsBytes.byteLength / 1024).toFixed(1)} KiB raw (${(symBr / 1024).toFixed(1)} KiB Brotli)`);
    console.log(`Output Dir:      ${outputDir}`);

    return manifest;
  } finally {
    await embedder.dispose?.();
  }
}

function parseCliArgs(argv: readonly string[]): BuildScannerIndexOptions {
  const opts: BuildScannerIndexOptions = {};
  for (const arg of argv) {
    if (arg === '--offline') opts.offline = true;
    else if (arg === '--force-refresh') opts.forceRefresh = true;
    else if (arg === '--skip-embeddings') opts.skipEmbeddings = true;
    else if (arg.startsWith('--output=')) opts.outputDir = path.resolve(arg.slice('--output='.length));
    else if (arg.startsWith('--model=')) opts.modelPath = path.resolve(arg.slice('--model='.length));
    else if (arg.startsWith('--onnx-model=')) opts.modelPath = path.resolve(arg.slice('--onnx-model='.length));
    else if (arg.startsWith('--model-id=')) opts.modelId = arg.slice('--model-id='.length);
    else if (arg.startsWith('--limit=')) {
      const n = Number.parseInt(arg.slice('--limit='.length), 10);
      if (Number.isFinite(n) && n > 0) opts.limitPrintings = n;
    } else if (arg.startsWith('--concurrency=')) {
      const n = Number.parseInt(arg.slice('--concurrency='.length), 10);
      if (Number.isFinite(n) && n > 0) opts.concurrency = n;
    } else if (arg.startsWith('--batch-size=')) {
      const n = Number.parseInt(arg.slice('--batch-size='.length), 10);
      if (Number.isFinite(n) && n > 0) opts.batchSize = n;
    } else if (arg.startsWith('--threads=')) {
      const n = Number.parseInt(arg.slice('--threads='.length), 10);
      if (Number.isFinite(n) && n > 0) opts.threads = n;
    }
  }
  return opts;
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  buildScannerIndex(parseCliArgs(process.argv.slice(2))).catch((err: unknown) => {
    console.error('Scanner index build failed:', err);
    process.exitCode = 1;
  });
}
