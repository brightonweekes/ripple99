import type {
  ScannerArtVectorsIndex,
  ScannerManifest,
  ScannerPrintingsIndex,
  ScannerSetSymbolsIndex,
} from '../scanner/scannerBinaryCodec.js';

export type CardFinish = 'nonfoil' | 'foil' | 'etched';

export type ScannerAssetStage =
  | 'idle'
  | 'checking-manifest'
  | 'downloading-shards'
  | 'loading-models'
  | 'loading-cache'
  | 'ready'
  | 'error';

export interface ScannerAssetProgress {
  stage: ScannerAssetStage;
  progressPercent: number;
  message: string;
  loadedBytes?: number;
  totalBytes?: number;
  fromCache?: boolean;
  manifest?: ScannerManifest;
}

export interface PrintingPrices {
  usd: number | null;
  usdFoil: number | null;
  usdEtched: number | null;
  currency: 'USD';
  source: 'live' | 'cached';
  updatedAt: string;
}

export interface ScryfallPrintingInfo {
  scryfallId: string;
  oracleId: string;
  name: string;
  setCode: string;
  setName: string;
  collectorNumber: string;
  releasedAt: string;
  borderColor: string;
  frame: string;
  frameEffects: string[];
  finishes: CardFinish[];
  treatmentLabels: string[];
  imageNormal: string;
  imageSmall: string;
  artCrop?: string;
  backImageNormal?: string;
  backImageSmall?: string;
  commanderLegal: boolean;
  prices: PrintingPrices;
  scryfallUri?: string;
  tcgplayerUri?: string;
}

/** IndexedDB record for binary scanner shards (`scannerBlobs` table). */
export interface ScannerBlobRecord {
  id: string;
  version: string;
  sha256: string;
  savedAt: string;
  data: ArrayBuffer;
}

/** IndexedDB record for cached Scryfall live printings/prices (`printingsCache` table). */
export interface PrintingsCacheRecord {
  oracleId: string;
  fetchedAt: string;
  /** `true` when populated via full `unique=prints` search; `false` for single-printing upserts. */
  isComplete: boolean;
  printings: ScryfallPrintingInfo[];
}

/** IndexedDB record for persisted scanned cards (`scanHistory` table). */
export interface ScanHistoryRecord {
  id: string;
  scryfallId: string;
  oracleId: string;
  name: string;
  setCode: string;
  setName: string;
  collectorNumber: string;
  finish: CardFinish;
  priceUsd: number | null;
  quantity: number;
  treatmentLabels: string[];
  imageSmall: string;
  commanderLegal: boolean;
  scannedAt: string;
}

export interface LoadedScannerIndexes {
  manifest: ScannerManifest;
  printingsIndex: ScannerPrintingsIndex;
  artVectorsIndex: ScannerArtVectorsIndex;
  setSymbolsIndex: ScannerSetSymbolsIndex;
  fromCache: boolean;
  loadTimeMs: number;
}

/* -------------------------------------------------------------------------- */
/* Forward-compatible CV Geometry & Recognition Result Contracts (Phases 3-5) */
/* -------------------------------------------------------------------------- */

export interface Point2D {
  x: number;
  y: number;
}

export interface CardQuad {
  topLeft: Point2D;
  topRight: Point2D;
  bottomRight: Point2D;
  bottomLeft: Point2D;
  /** Confidence `[0, 1]` that the quad tightly fits physical card boundaries. */
  score: number;
  /** `true` when falling back to the inner viewfinder guide frame (e.g. dark borderless card). */
  isGuideFallback: boolean;
}

export interface FrameQualityMetrics {
  sharpness: number;
  glareRatio: number;
  meanLuminance: number;
  isBlurry: boolean;
  hasHeavyGlare: boolean;
  isTooDark: boolean;
  hint: 'ok' | 'hold-steady' | 'reduce-glare' | 'more-light';
}

export type ScanMatchMethod =
  | 'unique-printing'
  | 'collector-code-ocr'
  | 'set-symbol-match'
  | 'frame-border-tiebreak'
  | 'artwork-only-ambiguous';

export interface ScannedPrintingCandidate {
  printingIdx: number;
  scryfallId: string;
  oracleId: string;
  name: string;
  setCode: string;
  setName: string;
  collectorNumber: string;
  releaseYear: number;
  borderColor: string;
  frameEra: string;
  treatmentLabels: string[];
  finishes: CardFinish[];
  suggestedFinish: CardFinish;
  commanderLegal: boolean;
  cachedPriceUsd: number | null;
  cachedPriceFoil: number | null;
  cachedPriceEtched: number | null;
  score: number;
  artScore: number;
  setScore: number;
  matchMethod: ScanMatchMethod;
}

export interface ScannedPrintingResult {
  primary: ScannedPrintingCandidate;
  alternatives: ScannedPrintingCandidate[];
  confidence: number;
  /** `true` when auto-lock threshold (`>= 0.96` with clear margin) was satisfied. */
  autoLocked: boolean;
  /** `true` when Card + Art are locked but exact set needs 1-tap user confirmation. */
  needsSetDisambiguation: boolean;
  framesAgreed: number;
  latencyMs: number;
}
