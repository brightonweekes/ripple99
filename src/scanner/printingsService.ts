import { cardDb, type MtgCardDatabase } from '../db/cardDb.js';
import type {
  CardFinish,
  PrintingPrices,
  PrintingsCacheRecord,
  ScryfallPrintingInfo,
} from '../types/scanner.js';
import {
  decodeBorderColor,
  decodeFrameEra,
  decodeTreatmentLabels,
  ORACLE_FLAG,
  priceCentsToUsd,
  PRINTING_FLAG,
  readUuidBytes,
  type ScannerPrintingsIndex,
} from './scannerBinaryCodec.js';

export const DEFAULT_PRINTINGS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MIN_SCRYFALL_REQUEST_INTERVAL_MS = 100; // Scryfall polite guidance: 50-100ms
export const MAX_SCRYFALL_SEARCH_PAGES = 4;

interface ScryfallApiCardResponse {
  object?: string;
  id?: string;
  oracle_id?: string;
  name?: string;
  set?: string;
  set_name?: string;
  collector_number?: string;
  released_at?: string;
  border_color?: string;
  frame?: string;
  frame_effects?: string[];
  finishes?: string[];
  promo?: boolean;
  promo_types?: string[];
  full_art?: boolean;
  textless?: boolean;
  digital?: boolean;
  games?: string[];
  legalities?: Record<string, string>;
  scryfall_uri?: string;
  purchase_uris?: {
    tcgplayer?: string;
  };
  prices?: {
    usd?: string | null;
    usd_foil?: string | null;
    usd_etched?: string | null;
  };
  image_uris?: {
    small?: string;
    normal?: string;
    art_crop?: string;
  };
  card_faces?: Array<{
    image_uris?: {
      small?: string;
      normal?: string;
      art_crop?: string;
    };
  }>;
}

interface ScryfallApiSearchListResponse {
  object?: string;
  has_more?: boolean;
  next_page?: string;
  data?: ScryfallApiCardResponse[];
}

export interface PrintingsLookupOptions {
  db?: MtgCardDatabase;
  fetchImpl?: typeof fetch;
  ttlMs?: number;
  nowMs?: number;
  forceRefresh?: boolean;
  minIntervalMs?: number;
}

/** Derives Scryfall's standard CDN card image URL directly from a 36-char Scryfall UUID. */
export function buildScryfallImageUrlFromId(
  scryfallId: string,
  size: 'small' | 'normal' = 'normal',
  face: 'front' | 'back' = 'front',
): string {
  const clean = scryfallId.trim().toLowerCase();
  if (clean.length < 2) return '';
  return `https://cards.scryfall.io/${size}/${face}/${clean[0]}/${clean[1]}/${clean}.jpg`;
}

function parseApiUsd(value?: string | null): number | null {
  if (!value) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function normalizeFinishes(rawFinishes?: string[]): CardFinish[] {
  const result: CardFinish[] = [];
  if (Array.isArray(rawFinishes)) {
    if (rawFinishes.includes('nonfoil')) result.push('nonfoil');
    if (rawFinishes.includes('foil')) result.push('foil');
    if (rawFinishes.includes('etched')) result.push('etched');
  }
  return result.length > 0 ? result : ['nonfoil'];
}

function extractTreatmentLabelsFromApi(raw: ScryfallApiCardResponse): string[] {
  const labels: string[] = [];
  const effects = new Set((raw.frame_effects ?? []).map((e) => e.toLowerCase()));
  const promos = new Set((raw.promo_types ?? []).map((p) => p.toLowerCase()));
  const setLower = (raw.set ?? '').toLowerCase();

  if (raw.border_color === 'borderless') labels.push('Borderless');
  if (effects.has('showcase')) labels.push('Showcase');
  if (effects.has('extendedart')) labels.push('Extended Art');
  if (raw.frame === '1993' || raw.frame === '1997' || effects.has('old') || effects.has('retro')) {
    labels.push('Retro Frame');
  }
  if (raw.full_art === true) labels.push('Full Art');
  if (raw.textless === true) labels.push('Textless');
  if (setLower === 'plst' || setLower === 'mb1' || setLower === 'mb2' || promos.has('thelist')) {
    labels.push('The List');
  }
  if (promos.has('serialized')) labels.push('Serialized');
  if (raw.promo === true) labels.push('Promo');
  return labels;
}

/** Normalizes a raw Scryfall card JSON object into a `ScryfallPrintingInfo`. */
export function normalizeScryfallApiPrinting(
  raw: ScryfallApiCardResponse,
  updatedAtIso = new Date().toISOString(),
): ScryfallPrintingInfo | null {
  if (!raw.id || !raw.name || !raw.set || !raw.collector_number) return null;
  const scryfallId = raw.id.toLowerCase();
  const oracleId = (raw.oracle_id ?? raw.id).toLowerCase();
  const frontUris = raw.image_uris ?? raw.card_faces?.[0]?.image_uris;
  const backUris = raw.card_faces?.[1]?.image_uris;

  const imageNormal = frontUris?.normal ?? buildScryfallImageUrlFromId(scryfallId, 'normal', 'front');
  const imageSmall = frontUris?.small ?? buildScryfallImageUrlFromId(scryfallId, 'small', 'front');

  return {
    scryfallId,
    oracleId,
    name: raw.name,
    setCode: raw.set.toLowerCase(),
    setName: raw.set_name ?? raw.set.toUpperCase(),
    collectorNumber: raw.collector_number,
    releasedAt: raw.released_at ?? '',
    borderColor: raw.border_color ?? 'black',
    frame: raw.frame ?? '2015',
    frameEffects: raw.frame_effects ? [...raw.frame_effects] : [],
    finishes: normalizeFinishes(raw.finishes),
    treatmentLabels: extractTreatmentLabelsFromApi(raw),
    imageNormal,
    imageSmall,
    ...(frontUris?.art_crop ? { artCrop: frontUris.art_crop } : {}),
    ...(backUris?.normal ? { backImageNormal: backUris.normal } : {}),
    ...(backUris?.small ? { backImageSmall: backUris.small } : {}),
    commanderLegal: raw.legalities?.commander === 'legal',
    prices: {
      usd: parseApiUsd(raw.prices?.usd),
      usdFoil: parseApiUsd(raw.prices?.usd_foil),
      usdEtched: parseApiUsd(raw.prices?.usd_etched),
      currency: 'USD',
      source: 'live',
      updatedAt: updatedAtIso,
    },
    ...(raw.scryfall_uri ? { scryfallUri: raw.scryfall_uri } : {}),
    ...(raw.purchase_uris?.tcgplayer ? { tcgplayerUri: raw.purchase_uris.tcgplayer } : {}),
  };
}

/**
 * Instantly constructs a zero-latency cached `ScryfallPrintingInfo` directly from the
 * local `ScannerPrintingsIndex` binary shard (works completely offline and before live
 * Scryfall prices arrive).
 */
export function buildCachedPrintingInfoFromIndex(
  index: ScannerPrintingsIndex,
  printingIdx: number,
  updatedAtIso: string,
): ScryfallPrintingInfo {
  const scryfallId = readUuidBytes(index.scryfallIdBytes, printingIdx * 16);
  const oracle = index.oracles[index.oracleIdx[printingIdx]!]!;
  const set = index.sets[index.setIdx[printingIdx]!]!;
  const flags = index.treatmentFlags[printingIdx]!;
  const finishes: CardFinish[] = [];
  if (flags & PRINTING_FLAG.HAS_NONFOIL) finishes.push('nonfoil');
  if (flags & PRINTING_FLAG.HAS_FOIL) finishes.push('foil');
  if (flags & PRINTING_FLAG.HAS_ETCHED) finishes.push('etched');
  if (finishes.length === 0) finishes.push('nonfoil');

  const releaseYear = index.releaseYear[printingIdx]!;
  return {
    scryfallId,
    oracleId: oracle.oracleId,
    name: oracle.name,
    setCode: set.setCode,
    setName: set.setName,
    collectorNumber: index.collectorNumbers[printingIdx]!,
    releasedAt: releaseYear > 0 ? String(releaseYear) : '',
    borderColor: decodeBorderColor(index.borderCode[printingIdx]!),
    frame: decodeFrameEra(index.frameEra[printingIdx]!),
    frameEffects: [],
    finishes,
    treatmentLabels: decodeTreatmentLabels(flags),
    imageNormal: buildScryfallImageUrlFromId(scryfallId, 'normal', 'front'),
    imageSmall: buildScryfallImageUrlFromId(scryfallId, 'small', 'front'),
    commanderLegal: Boolean(oracle.flags & ORACLE_FLAG.COMMANDER_LEGAL),
    prices: {
      usd: priceCentsToUsd(index.priceUsdCents[printingIdx]!),
      usdFoil: priceCentsToUsd(index.priceFoilCents[printingIdx]!),
      usdEtched: priceCentsToUsd(index.priceEtchedCents[printingIdx]!),
      currency: 'USD',
      source: 'cached',
      updatedAt: updatedAtIso,
    },
  };
}

/** Picks the exact USD price for a selected finish (`nonfoil` | `foil` | `etched`). */
export function selectPriceForFinish(prices: PrintingPrices, finish: CardFinish): number | null {
  if (finish === 'foil') return prices.usdFoil;
  if (finish === 'etched') return prices.usdEtched;
  return prices.usd;
}

/** Picks the best default finish available on a printing (preferring non-foil when printed). */
export function getDefaultFinishForPrinting(printing: Pick<ScryfallPrintingInfo, 'finishes' | 'prices'>): CardFinish {
  if (printing.finishes.includes('nonfoil') && printing.prices.usd !== null) return 'nonfoil';
  if (printing.finishes.includes('nonfoil')) return 'nonfoil';
  if (printing.finishes.includes('foil')) return 'foil';
  if (printing.finishes.includes('etched')) return 'etched';
  return 'nonfoil';
}

function isCacheFresh(record: PrintingsCacheRecord | undefined, nowMs: number, ttlMs: number): boolean {
  if (!record?.fetchedAt) return false;
  const fetchedMs = Date.parse(record.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return false;
  return nowMs - fetchedMs < ttlMs;
}

/**
 * Polite serialized request queue enforcing a minimum delay between live Scryfall API calls
 * plus in-flight promise deduplication per cache key.
 */
export class ScryfallPrintingsClient {
  private lastRequestAtMs = 0;
  private queueTail: Promise<void> = Promise.resolve();
  private readonly inflightSingle = new Map<string, Promise<ScryfallPrintingInfo | null>>();
  private readonly inflightOracle = new Map<string, Promise<ScryfallPrintingInfo[]>>();

  private enqueueRequest<T>(
    minIntervalMs: number,
    task: () => Promise<T>,
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const elapsed = Date.now() - this.lastRequestAtMs;
      const waitMs = minIntervalMs - elapsed;
      if (this.lastRequestAtMs > 0 && waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      this.lastRequestAtMs = Date.now();
      return task();
    };

    const resultPromise = this.queueTail.then(run, run);
    this.queueTail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  /**
   * Fetches live details and prices for a single specific printing (`setCode` + `collectorNumber`
   * or `scryfallId`), checking the 24h IndexedDB `printingsCache` first.
   */
  async getPrintingDetails(
    target: {
      scryfallId?: string;
      oracleId?: string;
      setCode?: string;
      collectorNumber?: string;
    },
    options: PrintingsLookupOptions = {},
  ): Promise<ScryfallPrintingInfo | null> {
    const db = options.db ?? cardDb;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const ttlMs = options.ttlMs ?? DEFAULT_PRINTINGS_CACHE_TTL_MS;
    const nowMs = options.nowMs ?? Date.now();
    const minIntervalMs = options.minIntervalMs ?? MIN_SCRYFALL_REQUEST_INTERVAL_MS;

    const cleanScryfallId = target.scryfallId?.toLowerCase().trim();
    const cleanOracleId = target.oracleId?.toLowerCase().trim();
    const cleanSet = target.setCode?.toLowerCase().trim();
    const cleanCollector = target.collectorNumber?.trim();

    // 1. Check fresh IndexedDB cache by oracleId
    if (!options.forceRefresh && cleanOracleId) {
      const cached = await db.printingsCache.get(cleanOracleId);
      if (isCacheFresh(cached, nowMs, ttlMs) && cached) {
        const hit = cached.printings.find(
          (p) =>
            (cleanScryfallId && p.scryfallId === cleanScryfallId) ||
            (cleanSet &&
              cleanCollector &&
              p.setCode === cleanSet &&
              p.collectorNumber.toLowerCase() === cleanCollector.toLowerCase()),
        );
        if (hit) return hit;
      }
    }

    const dedupeKey = cleanScryfallId
      ? `id:${cleanScryfallId}`
      : cleanSet && cleanCollector
        ? `sc:${cleanSet}/${cleanCollector.toLowerCase()}`
        : '';
    if (!dedupeKey) return null;

    const existingInflight = this.inflightSingle.get(dedupeKey);
    if (existingInflight) return existingInflight;

    const work = this.enqueueRequest(minIntervalMs, async (): Promise<ScryfallPrintingInfo | null> => {
      const nowIso = new Date(nowMs).toISOString();
      let rawCard: ScryfallApiCardResponse | null = null;

      if (cleanSet && cleanCollector) {
        const url = `https://api.scryfall.com/cards/${encodeURIComponent(cleanSet)}/${encodeURIComponent(cleanCollector)}`;
        const resp = await fetchImpl(url, { headers: { Accept: 'application/json' } });
        if (resp.ok) {
          rawCard = (await resp.json()) as ScryfallApiCardResponse;
        }
      }

      if (!rawCard && cleanScryfallId) {
        const url = `https://api.scryfall.com/cards/${encodeURIComponent(cleanScryfallId)}`;
        const resp = await fetchImpl(url, { headers: { Accept: 'application/json' } });
        if (resp.ok) {
          rawCard = (await resp.json()) as ScryfallApiCardResponse;
        }
      }

      if (!rawCard) return null;
      const normalized = normalizeScryfallApiPrinting(rawCard, nowIso);
      if (!normalized) return null;

      // Upsert into printingsCache without overwriting a complete oracle list
      const existing = await db.printingsCache.get(normalized.oracleId);
      const merged = existing ? [...existing.printings] : [];
      const idx = merged.findIndex((p) => p.scryfallId === normalized.scryfallId);
      if (idx >= 0) merged[idx] = normalized;
      else merged.push(normalized);

      await db.printingsCache.put({
        oracleId: normalized.oracleId,
        fetchedAt: nowIso,
        isComplete: existing?.isComplete ?? false,
        printings: merged,
      });

      return normalized;
    }).finally(() => {
      this.inflightSingle.delete(dedupeKey);
    });

    this.inflightSingle.set(dedupeKey, work);
    return work;
  }

  /**
   * Fetches all physical paper printings & live prices for an `oracleId` (used by the
   * 1-tap printing switcher / disambiguator), cached in IndexedDB for 24 hours.
   */
  async getAllPrintingsForOracle(
    oracleId: string,
    options: PrintingsLookupOptions = {},
  ): Promise<ScryfallPrintingInfo[]> {
    const db = options.db ?? cardDb;
    const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const ttlMs = options.ttlMs ?? DEFAULT_PRINTINGS_CACHE_TTL_MS;
    const nowMs = options.nowMs ?? Date.now();
    const minIntervalMs = options.minIntervalMs ?? MIN_SCRYFALL_REQUEST_INTERVAL_MS;
    const cleanOracleId = oracleId.toLowerCase().trim();
    if (!cleanOracleId) return [];

    if (!options.forceRefresh) {
      const cached = await db.printingsCache.get(cleanOracleId);
      if (cached && cached.isComplete && isCacheFresh(cached, nowMs, ttlMs)) {
        return cached.printings;
      }
    }

    const existingInflight = this.inflightOracle.get(cleanOracleId);
    if (existingInflight) return existingInflight;

    const work = (async (): Promise<ScryfallPrintingInfo[]> => {
      const nowIso = new Date(nowMs).toISOString();
      const collected: ScryfallPrintingInfo[] = [];
      let nextUrl: string | null =
        `https://api.scryfall.com/cards/search?q=oracleid%3A${encodeURIComponent(cleanOracleId)}+game%3Apaper&unique=prints&order=released&dir=desc`;
      let page = 0;

      while (nextUrl && page < MAX_SCRYFALL_SEARCH_PAGES) {
        page++;
        const pageUrl: string = nextUrl;
        const pageData = await this.enqueueRequest<ScryfallApiSearchListResponse | null>(
          minIntervalMs,
          async (): Promise<ScryfallApiSearchListResponse | null> => {
            const resp = await fetchImpl(pageUrl, { headers: { Accept: 'application/json' } });
            if (resp.status === 404) return null;
            if (!resp.ok) {
              throw new Error(
                `Scryfall printings lookup failed (${resp.status} ${resp.statusText})`,
              );
            }
            return (await resp.json()) as ScryfallApiSearchListResponse;
          },
        );

        if (!pageData || !Array.isArray(pageData.data)) break;

        for (const raw of pageData.data) {
          if (raw.digital === true) continue;
          const norm = normalizeScryfallApiPrinting(raw, nowIso);
          if (norm) collected.push(norm);
        }

        nextUrl = pageData.has_more && pageData.next_page ? pageData.next_page : null;
      }

      if (collected.length > 0) {
        await db.printingsCache.put({
          oracleId: cleanOracleId,
          fetchedAt: nowIso,
          isComplete: true,
          printings: collected,
        });
      }

      return collected;
    })().finally(() => {
      this.inflightOracle.delete(cleanOracleId);
    });

    this.inflightOracle.set(cleanOracleId, work);
    return work;
  }

  /** Resets rate-limiter timing and in-flight maps (for isolated unit testing). */
  resetForTesting(): void {
    this.lastRequestAtMs = 0;
    this.queueTail = Promise.resolve();
    this.inflightSingle.clear();
    this.inflightOracle.clear();
  }
}

export const scryfallPrintingsClient = new ScryfallPrintingsClient();
