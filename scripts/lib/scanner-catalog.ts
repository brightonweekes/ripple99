import readline from 'node:readline';
import {
  encodeBorderColor,
  encodeFrameEra,
  encodeSetType,
  ORACLE_FLAG,
  PRINTING_FLAG,
  SCANNER_BINARY_SCHEMA_VERSION,
  usdToPriceCents,
  writeUuidBytes,
  type ScannerOracleEntry,
  type ScannerPrintingsIndex,
  type ScannerSetEntry,
} from '../../src/scanner/scannerBinaryCodec.js';
import type { ScryfallImageUris, ScryfallRawCard, ScryfallRawCardFace } from '../../src/types/card.js';
import { EXCLUDED_LAYOUTS, parseUsdValue } from './card-normalizer.js';

export interface ScryfallPrintingCardFace extends ScryfallRawCardFace {
  illustration_id?: string;
}

export interface ScryfallPrintingRaw extends ScryfallRawCard {
  set_name?: string;
  collector_number?: string;
  illustration_id?: string;
  frame?: string;
  frame_effects?: string[];
  finishes?: string[];
  promo_types?: string[];
  full_art?: boolean;
  textless?: boolean;
  lang?: string;
  card_faces?: ScryfallPrintingCardFace[];
}

export interface ScannerArtworkJob {
  artIdx: number;
  dedupeKey: string;
  oracleIdx: number;
  representativePrintingIdx: number;
  faceIndex: number;
  imageUrl: string;
}

export interface BuiltScannerCatalog {
  printingsIndex: ScannerPrintingsIndex;
  artworkJobs: ScannerArtworkJob[];
  stats: {
    scannedRecords: number;
    skippedRecords: number;
    commanderLegalOracles: number;
    nonCommanderOracles: number;
    multiFaceArtworks: number;
  };
}

/** Treatment bits that visually change card artwork/framing and warrant distinct art vectors. */
const VISUAL_TREATMENT_MASK =
  PRINTING_FLAG.SHOWCASE |
  PRINTING_FLAG.BORDERLESS |
  PRINTING_FLAG.EXTENDED_ART |
  PRINTING_FLAG.RETRO |
  PRINTING_FLAG.FULL_ART |
  PRINTING_FLAG.TEXTLESS |
  PRINTING_FLAG.THE_LIST;

const THE_LIST_SETS = new Set(['plst', 'mb1', 'mb2']);

/**
 * Checks whether a Scryfall `default-cards` entry is a physical paper MTG card printing
 * that the scanner should recognize (includes both Commander-legal and non-Commander cards).
 */
export function isScannerEligiblePaperPrinting(raw: ScryfallPrintingRaw): boolean {
  if (!raw.id || !raw.name || !raw.set || !raw.collector_number) return false;
  if (raw.digital === true) return false;
  if (!raw.games?.includes('paper')) return false;
  if (raw.oversized === true) return false;
  if (raw.set_type === 'memorabilia' || raw.set_type === 'token') return false;
  if (EXCLUDED_LAYOUTS.has(raw.layout)) return false;
  if (raw.image_status === 'missing' || raw.image_status === 'placeholder') return false;
  // Require at least one valid image URL (front top-level or front face)
  const frontImage =
    raw.image_uris?.normal ??
    raw.image_uris?.large ??
    raw.card_faces?.[0]?.image_uris?.normal ??
    raw.card_faces?.[0]?.image_uris?.large;
  if (!frontImage) return false;
  return true;
}

/** Extracts the 4-digit release year from a Scryfall `YYYY-MM-DD` date string. */
export function parseReleaseYear(releasedAt?: string | null): number {
  if (!releasedAt) return 0;
  const year = Number.parseInt(releasedAt.slice(0, 4), 10);
  return Number.isFinite(year) && year >= 1993 && year <= 2200 ? year : 0;
}

/** Computes the 16-bit treatment/finish bitmask for a Scryfall printing. */
export function computePrintingTreatmentFlags(raw: ScryfallPrintingRaw): number {
  let flags = 0;

  const finishes = raw.finishes ?? [];
  if (finishes.length === 0) {
    flags |= PRINTING_FLAG.HAS_NONFOIL;
  } else {
    if (finishes.includes('nonfoil')) flags |= PRINTING_FLAG.HAS_NONFOIL;
    if (finishes.includes('foil')) flags |= PRINTING_FLAG.HAS_FOIL;
    if (finishes.includes('etched')) flags |= PRINTING_FLAG.HAS_ETCHED;
  }

  const effects = new Set((raw.frame_effects ?? []).map((e) => e.toLowerCase()));
  const promoTypes = new Set((raw.promo_types ?? []).map((p) => p.toLowerCase()));
  const setLower = (raw.set ?? '').toLowerCase();

  if (effects.has('showcase')) flags |= PRINTING_FLAG.SHOWCASE;
  if (effects.has('extendedart')) flags |= PRINTING_FLAG.EXTENDED_ART;
  if (raw.border_color === 'borderless') flags |= PRINTING_FLAG.BORDERLESS;
  if (
    raw.frame === '1993' ||
    raw.frame === '1997' ||
    effects.has('old') ||
    effects.has('retro')
  ) {
    flags |= PRINTING_FLAG.RETRO;
  }
  if (raw.full_art === true) flags |= PRINTING_FLAG.FULL_ART;
  if (raw.textless === true) flags |= PRINTING_FLAG.TEXTLESS;
  if (THE_LIST_SETS.has(setLower) || promoTypes.has('thelist')) {
    flags |= PRINTING_FLAG.THE_LIST;
  }
  if (raw.promo === true) flags |= PRINTING_FLAG.PROMO;
  if (promoTypes.has('serialized')) flags |= PRINTING_FLAG.SERIALIZED;

  return flags;
}

function selectImageUrl(uris?: ScryfallImageUris): string | null {
  return uris?.normal ?? uris?.large ?? uris?.small ?? null;
}

/**
 * Builds the canonical deduplication key for a visually distinct card face artwork + frame style.
 * Identical-art reprints with identical borders/frames share 1 art vector (and are disambiguated
 * via collector code / set symbol in Phase 4); alternate arts and treatments get distinct vectors.
 */
export function buildArtworkDedupeKey(params: {
  oracleId: string;
  illustrationId?: string;
  scryfallId: string;
  faceIndex: number;
  borderCode: number;
  frameEra: number;
  treatmentFlags: number;
}): string {
  const artAnchor = params.illustrationId?.trim() || `card:${params.scryfallId}`;
  const visualBits = params.treatmentFlags & VISUAL_TREATMENT_MASK;
  return `${params.oracleId}|${artAnchor}|f:${params.faceIndex}|b:${params.borderCode}|e:${params.frameEra}|t:${visualBits}`;
}

interface RawPrintingRow {
  scryfallId: string;
  oracleIdx: number;
  artIdx: number;
  setIdx: number;
  releaseYear: number;
  borderCode: number;
  frameEra: number;
  treatmentFlags: number;
  priceUsdCents: number;
  priceFoilCents: number;
  priceEtchedCents: number;
  collectorNumber: string;
}

/**
 * Stateful builder that ingests physical paper Scryfall printings one record at a time
 * (streaming-friendly with bounded memory) and emits compact Structure-of-Arrays tables.
 */
export class ScannerCatalogBuilder {
  private readonly sets: ScannerSetEntry[] = [];
  private readonly setCodeToIdx = new Map<string, number>();

  private readonly oracles: ScannerOracleEntry[] = [];
  private readonly oracleIdToIdx = new Map<string, number>();

  private readonly artworkJobs: ScannerArtworkJob[] = [];
  private readonly artKeyToIdx = new Map<string, number>();

  private readonly rows: RawPrintingRow[] = [];

  private scannedRecords = 0;
  private skippedRecords = 0;
  private multiFaceArtworks = 0;

  private getOrCreateSet(raw: ScryfallPrintingRaw, releaseYear: number): number {
    const code = (raw.set ?? '').toLowerCase().trim();
    const existing = this.setCodeToIdx.get(code);
    if (existing !== undefined) {
      const entry = this.sets[existing]!;
      if (releaseYear > 0 && (entry.releaseYear === 0 || releaseYear < entry.releaseYear)) {
        entry.releaseYear = releaseYear;
      }
      return existing;
    }
    const idx = this.sets.length;
    this.setCodeToIdx.set(code, idx);
    this.sets.push({
      setCode: code,
      setName: raw.set_name?.trim() || code.toUpperCase(),
      releaseYear,
      setTypeCode: encodeSetType(raw.set_type),
    });
    return idx;
  }

  private getOrCreateOracle(raw: ScryfallPrintingRaw, isMultiFace: boolean): {
    oracleIdx: number;
    oracleId: string;
  } {
    const oracleId = (raw.oracle_id ?? raw.id).toLowerCase();
    const isCommanderLegal = raw.legalities?.commander === 'legal';
    const existing = this.oracleIdToIdx.get(oracleId);
    if (existing !== undefined) {
      const entry = this.oracles[existing]!;
      if (isCommanderLegal) entry.flags |= ORACLE_FLAG.COMMANDER_LEGAL;
      if (isMultiFace) entry.flags |= ORACLE_FLAG.MULTI_FACE;
      return { oracleIdx: existing, oracleId };
    }
    const idx = this.oracles.length;
    let flags = 0;
    if (isCommanderLegal) flags |= ORACLE_FLAG.COMMANDER_LEGAL;
    if (isMultiFace) flags |= ORACLE_FLAG.MULTI_FACE;
    this.oracleIdToIdx.set(oracleId, idx);
    this.oracles.push({
      oracleId,
      name: raw.name,
      flags,
    });
    return { oracleIdx: idx, oracleId };
  }

  private registerArtwork(params: {
    oracleId: string;
    oracleIdx: number;
    printingIdx: number;
    illustrationId?: string;
    scryfallId: string;
    faceIndex: number;
    borderCode: number;
    frameEra: number;
    treatmentFlags: number;
    imageUrl: string;
  }): number {
    const dedupeKey = buildArtworkDedupeKey({
      oracleId: params.oracleId,
      illustrationId: params.illustrationId,
      scryfallId: params.scryfallId,
      faceIndex: params.faceIndex,
      borderCode: params.borderCode,
      frameEra: params.frameEra,
      treatmentFlags: params.treatmentFlags,
    });

    const existing = this.artKeyToIdx.get(dedupeKey);
    if (existing !== undefined) {
      return existing;
    }

    const artIdx = this.artworkJobs.length;
    this.artKeyToIdx.set(dedupeKey, artIdx);
    this.artworkJobs.push({
      artIdx,
      dedupeKey,
      oracleIdx: params.oracleIdx,
      representativePrintingIdx: params.printingIdx,
      faceIndex: params.faceIndex,
      imageUrl: params.imageUrl,
    });
    if (params.faceIndex > 0) {
      this.multiFaceArtworks++;
    }
    return artIdx;
  }

  ingest(raw: ScryfallPrintingRaw): boolean {
    this.scannedRecords++;
    if (!isScannerEligiblePaperPrinting(raw)) {
      this.skippedRecords++;
      return false;
    }

    const releaseYear = parseReleaseYear(raw.released_at);
    const borderCode = encodeBorderColor(raw.border_color);
    const frameEra = encodeFrameEra(raw.frame);
    const treatmentFlags = computePrintingTreatmentFlags(raw);

    const faces = raw.card_faces;
    const hasDistinctFaceImages = Boolean(
      Array.isArray(faces) &&
        faces.length >= 2 &&
        selectImageUrl(faces[0]?.image_uris) &&
        selectImageUrl(faces[1]?.image_uris),
    );

    const frontImageUrl = hasDistinctFaceImages
      ? selectImageUrl(faces![0]!.image_uris)!
      : (selectImageUrl(raw.image_uris) ?? selectImageUrl(faces?.[0]?.image_uris))!;

    const setIdx = this.getOrCreateSet(raw, releaseYear);
    const { oracleIdx, oracleId } = this.getOrCreateOracle(raw, hasDistinctFaceImages);
    const printingIdx = this.rows.length;

    const frontArtIdx = this.registerArtwork({
      oracleId,
      oracleIdx,
      printingIdx,
      illustrationId: raw.illustration_id ?? faces?.[0]?.illustration_id,
      scryfallId: raw.id,
      faceIndex: 0,
      borderCode,
      frameEra,
      treatmentFlags,
      imageUrl: frontImageUrl,
    });

    // Register back face artwork for MDFCs / Transform cards so scanning either side works!
    if (hasDistinctFaceImages && faces) {
      const backImageUrl = selectImageUrl(faces[1]?.image_uris);
      if (backImageUrl) {
        this.registerArtwork({
          oracleId,
          oracleIdx,
          printingIdx,
          illustrationId: faces[1]?.illustration_id ?? `${raw.id}:back`,
          scryfallId: raw.id,
          faceIndex: 1,
          borderCode,
          frameEra,
          treatmentFlags,
          imageUrl: backImageUrl,
        });
      }
    }

    this.rows.push({
      scryfallId: raw.id.toLowerCase(),
      oracleIdx,
      artIdx: frontArtIdx,
      setIdx,
      releaseYear,
      borderCode,
      frameEra,
      treatmentFlags,
      priceUsdCents: usdToPriceCents(parseUsdValue(raw.prices?.usd)),
      priceFoilCents: usdToPriceCents(parseUsdValue(raw.prices?.usd_foil)),
      priceEtchedCents: usdToPriceCents(parseUsdValue(raw.prices?.usd_etched)),
      collectorNumber: raw.collector_number!.trim(),
    });

    return true;
  }

  finish(): BuiltScannerCatalog {
    const n = this.rows.length;
    const scryfallIdBytes = new Uint8Array(n * 16);
    const oracleIdx = new Uint32Array(n);
    const artIdx = new Uint32Array(n);
    const setIdx = new Uint16Array(n);
    const releaseYear = new Uint16Array(n);
    const borderCode = new Uint8Array(n);
    const frameEra = new Uint8Array(n);
    const treatmentFlags = new Uint16Array(n);
    const priceUsdCents = new Uint32Array(n);
    const priceFoilCents = new Uint32Array(n);
    const priceEtchedCents = new Uint32Array(n);
    const collectorNumbers: string[] = new Array(n);

    for (let i = 0; i < n; i++) {
      const row = this.rows[i]!;
      writeUuidBytes(row.scryfallId, scryfallIdBytes, i * 16);
      oracleIdx[i] = row.oracleIdx;
      artIdx[i] = row.artIdx;
      setIdx[i] = row.setIdx;
      releaseYear[i] = row.releaseYear;
      borderCode[i] = row.borderCode;
      frameEra[i] = row.frameEra;
      treatmentFlags[i] = row.treatmentFlags;
      priceUsdCents[i] = row.priceUsdCents;
      priceFoilCents[i] = row.priceFoilCents;
      priceEtchedCents[i] = row.priceEtchedCents;
      collectorNumbers[i] = row.collectorNumber;
    }

    let commanderLegalOracles = 0;
    for (const o of this.oracles) {
      if (o.flags & ORACLE_FLAG.COMMANDER_LEGAL) commanderLegalOracles++;
    }

    return {
      printingsIndex: {
        schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
        sets: this.sets,
        oracles: this.oracles,
        scryfallIdBytes,
        oracleIdx,
        artIdx,
        setIdx,
        releaseYear,
        borderCode,
        frameEra,
        treatmentFlags,
        priceUsdCents,
        priceFoilCents,
        priceEtchedCents,
        collectorNumbers,
        artworkCount: this.artworkJobs.length,
      },
      artworkJobs: this.artworkJobs,
      stats: {
        scannedRecords: this.scannedRecords,
        skippedRecords: this.skippedRecords,
        commanderLegalOracles,
        nonCommanderOracles: this.oracles.length - commanderLegalOracles,
        multiFaceArtworks: this.multiFaceArtworks,
      },
    };
  }
}

/** Builds a `BuiltScannerCatalog` from an in-memory array of Scryfall printings. */
export function buildScannerCatalogFromCards(
  cards: readonly ScryfallPrintingRaw[],
): BuiltScannerCatalog {
  const builder = new ScannerCatalogBuilder();
  for (const card of cards) {
    builder.ingest(card);
  }
  return builder.finish();
}

/** Streams a JSONL stream (`default-cards`) directly into a `BuiltScannerCatalog`. */
export async function buildScannerCatalogFromJsonlStream(
  stream: NodeJS.ReadableStream,
): Promise<BuiltScannerCatalog> {
  const builder = new ScannerCatalogBuilder();
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    builder.ingest(JSON.parse(line) as ScryfallPrintingRaw);
  }

  return builder.finish();
}
