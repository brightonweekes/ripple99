import { useCallback, useEffect, useRef, useState } from 'react';
import {
  clearScanHistory,
  listScanHistory,
  recordScannedPrinting,
  updateScanHistoryQuantity,
} from '../db/scannerDb.js';
import { computeGuideRect } from '../scanner/cardGeometry.js';
import {
  buildScryfallImageUrlFromId,
  getDefaultFinishForPrinting,
  scryfallPrintingsClient,
  selectPriceForFinish,
} from '../scanner/printingsService.js';
import type { ScannerManifest } from '../scanner/scannerBinaryCodec.js';
import { canAddCardToDeck } from '../search/commanderRules.js';
import type { CompactCard } from '../types/card.js';
import type {
  CardFinish,
  CardQuad,
  FrameQualityMetrics,
  ScanHistoryRecord,
  ScannedPrintingCandidate,
  ScannedPrintingResult,
  ScannerAssetProgress,
  ScryfallPrintingInfo,
} from '../types/scanner.js';
import type {
  ScannerWorkerRequest,
  ScannerWorkerResponse,
} from '../workers/scannerWorker.js';
import {
  captureVideoFrameToRgba,
  decodeImageBlobToRgba,
} from './useCardScanner.js';

export type ScanCaptureMode = 'auto' | 'single';

export interface DeckCompatibilityStatus {
  commanderLegal: boolean;
  canAddToDeck: boolean;
  status: 'legal' | 'banned' | 'off-color' | 'already-in-deck' | 'not-in-catalog';
  label: string;
  reason?: string;
}

export interface DebugCropPreview {
  dataUrl: string;
  width: number;
  height: number;
}

export const INITIAL_SCANNER_ASSET_PROGRESS: ScannerAssetProgress = {
  stage: 'idle',
  progressPercent: 0,
  message: 'Preparing card scanner...',
};

/**
 * Formats a USD price for consistent display across result panels and the session tray.
 */
export function formatUsdPrice(price: number | null | undefined): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '—';
  return `$${price.toFixed(2)}`;
}

/**
 * Formats a `CardFinish` value into a short human-readable label.
 */
export function formatFinishLabel(finish: CardFinish): string {
  if (finish === 'foil') return 'Foil';
  if (finish === 'etched') return 'Etched';
  return 'Non-Foil';
}

/**
 * Builds an instant, zero-latency `ScryfallPrintingInfo` directly from a worker-matched
 * `ScannedPrintingCandidate` so the UI renders art & cached prices immediately before
 * live Scryfall pricing finishes loading.
 */
export function candidateToFallbackPrintingInfo(
  candidate: ScannedPrintingCandidate,
  updatedAtIso = new Date().toISOString(),
): ScryfallPrintingInfo {
  const finishes: CardFinish[] =
    candidate.finishes.length > 0 ? [...candidate.finishes] : ['nonfoil'];
  return {
    scryfallId: candidate.scryfallId,
    oracleId: candidate.oracleId,
    name: candidate.name,
    setCode: candidate.setCode,
    setName: candidate.setName,
    collectorNumber: candidate.collectorNumber,
    releasedAt: candidate.releaseYear > 0 ? String(candidate.releaseYear) : '',
    borderColor: candidate.borderColor,
    frame: candidate.frameEra,
    frameEffects: [],
    finishes,
    treatmentLabels: [...candidate.treatmentLabels],
    imageNormal: buildScryfallImageUrlFromId(candidate.scryfallId, 'normal', 'front'),
    imageSmall: buildScryfallImageUrlFromId(candidate.scryfallId, 'small', 'front'),
    commanderLegal: candidate.commanderLegal,
    prices: {
      usd: candidate.cachedPriceUsd,
      usdFoil: candidate.cachedPriceFoil,
      usdEtched: candidate.cachedPriceEtched,
      currency: 'USD',
      source: 'cached',
      updatedAt: updatedAtIso,
    },
  };
}

/**
 * Picks the best finish when switching printings, preserving the user's preferred finish
 * when available on the target printing.
 */
export function resolveFinishForPrinting(
  printing: Pick<ScryfallPrintingInfo, 'finishes' | 'prices'>,
  preferred?: CardFinish,
): CardFinish {
  if (preferred && printing.finishes.includes(preferred)) {
    return preferred;
  }
  return getDefaultFinishForPrinting(printing);
}

/**
 * Evaluates Commander legality and active-deck compatibility for a scanned printing.
 */
export function evaluateCommanderDeckCompatibility(
  resolvedCard: CompactCard | null,
  printing: Pick<ScryfallPrintingInfo, 'commanderLegal'>,
  commanders: readonly CompactCard[],
  currentQtyInDeck: number,
  enforceColorIdentity: boolean,
): DeckCompatibilityStatus {
  if (!printing.commanderLegal) {
    return {
      commanderLegal: false,
      canAddToDeck: false,
      status: 'banned',
      label: 'Not Commander Legal',
      reason: 'This card is banned or not legal in Commander, but you can still save it to your scan tray.',
    };
  }

  if (!resolvedCard) {
    return {
      commanderLegal: true,
      canAddToDeck: false,
      status: 'not-in-catalog',
      label: 'Commander Legal',
      reason: 'Waiting for local Commander catalog sync to add this card to your deck.',
    };
  }

  const check = canAddCardToDeck(
    resolvedCard,
    currentQtyInDeck,
    commanders,
    enforceColorIdentity,
  );
  if (!check.allowed) {
    const isOffColor = check.reason?.toLowerCase().includes('color identity');
    return {
      commanderLegal: true,
      canAddToDeck: false,
      status: isOffColor ? 'off-color' : 'already-in-deck',
      label: isOffColor ? 'Off-Color Identity' : check.reason ?? 'Cannot Add',
      reason: check.reason,
    };
  }

  return {
    commanderLegal: true,
    canAddToDeck: true,
    status: 'legal',
    label: 'Commander Legal',
  };
}

/**
 * Formats scanned printings into Moxfield/Archidekt-compatible deck/binder text with set & collector tags.
 */
export function formatScanHistoryAsText(records: readonly ScanHistoryRecord[]): string {
  return records
    .map((r) => {
      const finishTag = r.finish === 'foil' ? ' *F*' : r.finish === 'etched' ? ' *E*' : '';
      return `${r.quantity} ${r.name} (${r.setCode.toUpperCase()}) ${r.collectorNumber}${finishTag}`;
    })
    .join('\n');
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Formats scanned printings into an RFC-4180 CSV spreadsheet with printing-specific USD values.
 */
export function formatScanHistoryAsCsv(records: readonly ScanHistoryRecord[]): string {
  const header = [
    'Quantity',
    'Name',
    'Set Code',
    'Set Name',
    'Collector Number',
    'Finish',
    'Unit Price USD',
    'Line Total USD',
    'Treatments',
    'Commander Legal',
    'Scryfall ID',
    'Scanned At',
  ].join(',');

  const lines = records.map((r) => {
    const unit = typeof r.priceUsd === 'number' && Number.isFinite(r.priceUsd) ? r.priceUsd : null;
    const total = unit !== null ? unit * r.quantity : null;
    return [
      String(r.quantity),
      escapeCsvCell(r.name),
      escapeCsvCell(r.setCode.toUpperCase()),
      escapeCsvCell(r.setName),
      escapeCsvCell(r.collectorNumber),
      escapeCsvCell(formatFinishLabel(r.finish)),
      unit !== null ? unit.toFixed(2) : '',
      total !== null ? total.toFixed(2) : '',
      escapeCsvCell(r.treatmentLabels.join('; ')),
      r.commanderLegal ? 'Yes' : 'No',
      escapeCsvCell(r.scryfallId),
      escapeCsvCell(r.scannedAt),
    ].join(',');
  });

  return [header, ...lines].join('\n');
}

/**
 * Maps live frame quality & worker lock status into a crisp user-facing coaching message.
 */
export function getScannerCoachingState(args: {
  isWorkerReady: boolean;
  workerError?: string | null;
  cameraState: string;
  activeResult: ScannedPrintingResult | null;
  lastQuality: FrameQualityMetrics | null;
  isProcessingStatic: boolean;
}): {
  tone: 'neutral' | 'amber' | 'emerald' | 'rose';
  message: string;
} {
  if (args.isProcessingStatic) {
    return { tone: 'amber', message: 'Analyzing uploaded photo...' };
  }
  if (!args.isWorkerReady) {
    if (args.workerError) {
      return { tone: 'rose', message: 'Scanner data unavailable — tap Retry' };
    }
    return { tone: 'neutral', message: 'Loading offline card index...' };
  }
  if (args.activeResult) {
    if (args.activeResult.needsSetDisambiguation) {
      return { tone: 'amber', message: 'Card matched — confirm exact set' };
    }
    return { tone: 'emerald', message: 'Matched!' };
  }
  if (args.cameraState !== 'active') {
    return { tone: 'neutral', message: 'Enable camera or upload a card photo' };
  }
  if (!args.lastQuality) {
    return { tone: 'neutral', message: 'Align card inside frame' };
  }
  if (args.lastQuality.hint === 'more-light') {
    return { tone: 'amber', message: 'More light needed' };
  }
  if (args.lastQuality.hint === 'reduce-glare') {
    return { tone: 'amber', message: 'Tilt slightly to reduce glare' };
  }
  if (args.lastQuality.hint === 'hold-steady') {
    return { tone: 'amber', message: 'Hold steady to sharpen' };
  }
  return { tone: 'neutral', message: 'Align card in frame' };
}

/**
 * Plays a gentle two-tone confirmation chime + light vibration when a card locks.
 */
export function playScannerFeedbackCue(enabled: boolean): void {
  if (!enabled || typeof window === 'undefined') return;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(35);
    }
  } catch {
    // Ignore unsupported vibration errors
  }

  try {
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    gain.connect(ctx.destination);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, now); // D5
    osc.frequency.setValueAtTime(880, now + 0.065); // A5
    osc.connect(gain);
    osc.start(now);
    osc.stop(now + 0.17);
    osc.onended = () => {
      void ctx.close().catch(() => {});
    };
  } catch {
    // Ignore autoplay or Web Audio restrictions
  }
}

function rgbaBufferToDataUrl(
  buffer: ArrayBuffer,
  width: number,
  height: number,
): string | null {
  if (typeof document === 'undefined' || width <= 0 || height <= 0) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const clamped = new Uint8ClampedArray(buffer);
    const imgData = new ImageData(clamped, width, height);
    ctx.putImageData(imgData, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

export interface UseCardScannerSessionOptions {
  soundEnabled: boolean;
  captureMode: ScanCaptureMode;
  includeDebugCrop: boolean;
}

export interface UseCardScannerSessionReturn {
  assetProgress: ScannerAssetProgress;
  isWorkerReady: boolean;
  workerError: string | null;
  manifest: ScannerManifest | null;
  onnxVisionEnabled: boolean;
  onnxOcrEnabled: boolean;
  lastQuality: FrameQualityMetrics | null;
  lastQuad: CardQuad | null;
  lastFrameSize: { width: number; height: number } | null;
  lastLatencyMs: number | null;
  debugCrop: DebugCropPreview | null;
  activeResult: ScannedPrintingResult | null;
  selectedPrinting: ScryfallPrintingInfo | null;
  selectedFinish: CardFinish;
  isHydratingLivePrice: boolean;
  allPrintings: ScryfallPrintingInfo[];
  isLoadingAllPrintings: boolean;
  allPrintingsError: string | null;
  isProcessingStatic: boolean;
  scanHistory: ScanHistoryRecord[];
  retryInit: (forceRefresh?: boolean) => void;
  scanVideoFrame: (video: HTMLVideoElement, scratchCanvas: HTMLCanvasElement, forceSingleShot?: boolean) => boolean;
  scanImageFile: (file: Blob) => Promise<void>;
  selectCandidatePrinting: (candidate: ScannedPrintingCandidate) => void;
  selectFullPrinting: (printing: ScryfallPrintingInfo) => void;
  setSelectedFinish: (finish: CardFinish) => void;
  loadAllPrintings: () => Promise<void>;
  resetScan: () => void;
  saveCurrentToSession: (options?: { alsoSaveToCollection?: boolean }) => Promise<ScanHistoryRecord | null>;
  updateHistoryQuantity: (id: string, nextQty: number) => Promise<void>;
  clearHistory: () => Promise<void>;
}

/**
 * Orchestrates the Phase 4 Scanner Web Worker, Phase 2 live Scryfall pricing cache,
 * multi-printing switcher, and Dexie `scanHistory` persistence for `CardScannerModal`.
 */
export function useCardScannerSession(
  options: UseCardScannerSessionOptions,
): UseCardScannerSessionReturn {
  const [assetProgress, setAssetProgress] = useState<ScannerAssetProgress>(
    INITIAL_SCANNER_ASSET_PROGRESS,
  );
  const [isWorkerReady, setIsWorkerReady] = useState(false);
  const [workerError, setWorkerError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<ScannerManifest | null>(null);
  const [onnxVisionEnabled, setOnnxVisionEnabled] = useState(false);
  const [onnxOcrEnabled, setOnnxOcrEnabled] = useState(false);

  const [lastQuality, setLastQuality] = useState<FrameQualityMetrics | null>(null);
  const [lastQuad, setLastQuad] = useState<CardQuad | null>(null);
  const [lastFrameSize, setLastFrameSize] = useState<{ width: number; height: number } | null>(null);
  const [lastLatencyMs, setLastLatencyMs] = useState<number | null>(null);
  const [debugCrop, setDebugCrop] = useState<DebugCropPreview | null>(null);

  const [activeResult, setActiveResult] = useState<ScannedPrintingResult | null>(null);
  const [selectedPrinting, setSelectedPrinting] = useState<ScryfallPrintingInfo | null>(null);
  const [selectedFinish, setSelectedFinish] = useState<CardFinish>('nonfoil');
  const [isHydratingLivePrice, setIsHydratingLivePrice] = useState(false);

  const [allPrintings, setAllPrintings] = useState<ScryfallPrintingInfo[]>([]);
  const [isLoadingAllPrintings, setIsLoadingAllPrintings] = useState(false);
  const [allPrintingsError, setAllPrintingsError] = useState<string | null>(null);
  const [isProcessingStatic, setIsProcessingStatic] = useState(false);

  const [scanHistory, setScanHistory] = useState<ScanHistoryRecord[]>([]);

  const workerRef = useRef<Worker | null>(null);
  const requestIdRef = useRef(0);
  const frameInFlightRef = useRef(false);
  const pendingSingleShotIdRef = useRef<number | null>(null);
  const activeResultRef = useRef<ScannedPrintingResult | null>(null);
  activeResultRef.current = activeResult;
  const soundEnabledRef = useRef(options.soundEnabled);
  soundEnabledRef.current = options.soundEnabled;
  const captureModeRef = useRef(options.captureMode);
  captureModeRef.current = options.captureMode;
  const includeDebugCropRef = useRef(options.includeDebugCrop);
  includeDebugCropRef.current = options.includeDebugCrop;
  const hydrationTokenRef = useRef(0);

  const hydrateLivePrinting = useCallback(
    (fallback: ScryfallPrintingInfo, preferredFinish?: CardFinish) => {
      const token = ++hydrationTokenRef.current;
      setSelectedPrinting(fallback);
      setSelectedFinish(resolveFinishForPrinting(fallback, preferredFinish));
      setIsHydratingLivePrice(true);

      void scryfallPrintingsClient
        .getPrintingDetails({
          scryfallId: fallback.scryfallId,
          oracleId: fallback.oracleId,
          setCode: fallback.setCode,
          collectorNumber: fallback.collectorNumber,
        })
        .then((live) => {
          if (hydrationTokenRef.current !== token) return;
          if (live) {
            setSelectedPrinting(live);
            setSelectedFinish((prev) => resolveFinishForPrinting(live, prev));
          }
        })
        .catch(() => {
          // Offline or rate-limited: keep cached fallback prices seamlessly
        })
        .finally(() => {
          if (hydrationTokenRef.current === token) {
            setIsHydratingLivePrice(false);
          }
        });
    },
    [],
  );

  // Load persisted scan history on mount
  useEffect(() => {
    let active = true;
    void listScanHistory()
      .then((rows) => {
        if (active) setScanHistory(rows);
      })
      .catch(() => {
        // Non-fatal in private browsing or restricted IndexedDB environments
      });
    return () => {
      active = false;
    };
  }, []);

  const initWorkerAssets = useCallback((forceRefresh = false) => {
    const worker = workerRef.current;
    if (!worker) return;
    setWorkerError(null);
    setIsWorkerReady(false);
    setAssetProgress({
      stage: 'checking-manifest',
      progressPercent: 4,
      message: 'Checking scanner index...',
    });
    const req: ScannerWorkerRequest = {
      type: 'INIT_SCANNER',
      forceRefresh,
      enableOnnxModels: true,
    };
    worker.postMessage(req);
  }, []);

  // Spawn dedicated scanner Web Worker lazily on mount and terminate cleanly on unmount
  useEffect(() => {
    if (typeof Worker === 'undefined') {
      setWorkerError('Web Workers are unavailable in this browser.');
      return;
    }

    const worker = new Worker(new URL('../workers/scannerWorker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<ScannerWorkerResponse>) => {
      const msg = event.data;
      if (!msg) return;

      if (msg.type === 'SCANNER_STATUS') {
        setAssetProgress(msg.payload);
        if (msg.payload.stage === 'error') {
          setWorkerError(msg.payload.message);
        }
        return;
      }

      if (msg.type === 'SCANNER_READY') {
        setManifest(msg.manifest);
        setOnnxVisionEnabled(msg.onnxVisionEnabled);
        setOnnxOcrEnabled(msg.onnxOcrEnabled);
        setIsWorkerReady(true);
        setWorkerError(null);
        setAssetProgress({
          stage: 'ready',
          progressPercent: 100,
          message: msg.fromCache
            ? `Scanner ready (${msg.manifest.counts.printings.toLocaleString()} printings cached)`
            : `Scanner ready (${msg.manifest.counts.printings.toLocaleString()} printings)`,
          fromCache: msg.fromCache,
          manifest: msg.manifest,
        });
        return;
      }

      if (msg.type === 'SCANNER_ERROR') {
        frameInFlightRef.current = false;
        setIsProcessingStatic(false);
        setWorkerError(msg.message);
        return;
      }

      if (msg.type === 'SCANNER_FRAME_RESULT') {
        frameInFlightRef.current = false;
        const wasForcedShot = pendingSingleShotIdRef.current === msg.requestId;
        if (wasForcedShot) {
          pendingSingleShotIdRef.current = null;
          setIsProcessingStatic(false);
        }

        setLastQuality(msg.quality);
        setLastQuad(msg.quad);
        setLastLatencyMs(msg.latencyMs);

        if (msg.debugNormalizedRgba && msg.debugWidth && msg.debugHeight) {
          const url = rgbaBufferToDataUrl(
            msg.debugNormalizedRgba,
            msg.debugWidth,
            msg.debugHeight,
          );
          if (url) {
            setDebugCrop({
              dataUrl: url,
              width: msg.debugWidth,
              height: msg.debugHeight,
            });
          }
        }

        if (!msg.result) return;

        const shouldLock =
          msg.result.autoLocked ||
          msg.result.needsSetDisambiguation ||
          wasForcedShot ||
          captureModeRef.current === 'single';

        if (shouldLock && (!activeResultRef.current || wasForcedShot)) {
          setActiveResult(msg.result);
          setAllPrintings([]);
          setAllPrintingsError(null);
          const fallback = candidateToFallbackPrintingInfo(msg.result.primary);
          hydrateLivePrinting(fallback, msg.result.primary.suggestedFinish);
          playScannerFeedbackCue(soundEnabledRef.current);
        }
      }
    };

    worker.onerror = (err) => {
      frameInFlightRef.current = false;
      setIsProcessingStatic(false);
      setWorkerError(err.message || 'Card scanner worker crashed.');
    };

    initWorkerAssets(false);

    return () => {
      try {
        worker.postMessage({ type: 'DISPOSE_SCANNER' } satisfies ScannerWorkerRequest);
      } catch {
        // Ignore teardown errors
      }
      worker.terminate();
      workerRef.current = null;
      frameInFlightRef.current = false;
    };
  }, [hydrateLivePrinting, initWorkerAssets]);

  const scanVideoFrame = useCallback(
    (
      video: HTMLVideoElement,
      scratchCanvas: HTMLCanvasElement,
      forceSingleShot = false,
    ): boolean => {
      const worker = workerRef.current;
      if (!worker || !isWorkerReady) return false;
      if (frameInFlightRef.current && !forceSingleShot) return false;
      if (activeResultRef.current && !forceSingleShot) return false;

      const frame = captureVideoFrameToRgba(video, scratchCanvas, 960);
      if (!frame) return false;

      const guideRect = computeGuideRect(frame.width, frame.height);
      setLastFrameSize({ width: frame.width, height: frame.height });

      const copy = new Uint8Array(frame.data.byteLength);
      copy.set(frame.data);
      const buffer = copy.buffer;
      const requestId = ++requestIdRef.current;
      frameInFlightRef.current = true;
      if (forceSingleShot) {
        pendingSingleShotIdRef.current = requestId;
      }

      const req: ScannerWorkerRequest = {
        type: 'SCAN_FRAME',
        requestId,
        width: frame.width,
        height: frame.height,
        rgbaBuffer: buffer,
        guideRect,
        isStaticImage: forceSingleShot,
        includeDebugCrop: includeDebugCropRef.current,
      };
      worker.postMessage(req, [buffer]);
      return true;
    },
    [isWorkerReady],
  );

  const scanImageFile = useCallback(
    async (file: Blob): Promise<void> => {
      const worker = workerRef.current;
      if (!worker || !isWorkerReady) {
        setWorkerError('Scanner index is still loading. Please try again in a moment.');
        return;
      }

      setIsProcessingStatic(true);
      setWorkerError(null);
      try {
        const frame = await decodeImageBlobToRgba(file, 1280);
        setLastFrameSize({ width: frame.width, height: frame.height });
        const copy = new Uint8Array(frame.data.byteLength);
        copy.set(frame.data);
        const buffer = copy.buffer;
        const requestId = ++requestIdRef.current;
        pendingSingleShotIdRef.current = requestId;
        frameInFlightRef.current = true;

        const req: ScannerWorkerRequest = {
          type: 'SCAN_FRAME',
          requestId,
          width: frame.width,
          height: frame.height,
          rgbaBuffer: buffer,
          guideRect: { x: 0, y: 0, width: frame.width, height: frame.height },
          isStaticImage: true,
          includeDebugCrop: includeDebugCropRef.current,
        };
        worker.postMessage(req, [buffer]);
      } catch (err) {
        setIsProcessingStatic(false);
        setWorkerError(
          err instanceof Error ? err.message : 'Unable to decode uploaded card photo.',
        );
      }
    },
    [isWorkerReady],
  );

  const selectCandidatePrinting = useCallback(
    (candidate: ScannedPrintingCandidate) => {
      const fallback = candidateToFallbackPrintingInfo(candidate);
      hydrateLivePrinting(fallback, candidate.suggestedFinish);
    },
    [hydrateLivePrinting],
  );

  const selectFullPrinting = useCallback((printing: ScryfallPrintingInfo) => {
    hydrationTokenRef.current++;
    setIsHydratingLivePrice(false);
    setSelectedPrinting(printing);
    setSelectedFinish((prev) => resolveFinishForPrinting(printing, prev));
  }, []);

  const loadAllPrintings = useCallback(async () => {
    const oracleId = selectedPrinting?.oracleId ?? activeResult?.primary.oracleId;
    if (!oracleId) return;
    setIsLoadingAllPrintings(true);
    setAllPrintingsError(null);
    try {
      const list = await scryfallPrintingsClient.getAllPrintingsForOracle(oracleId);
      setAllPrintings(list);
      if (list.length === 0) {
        setAllPrintingsError('No additional paper printings found on Scryfall.');
      }
    } catch (err) {
      setAllPrintingsError(
        err instanceof Error ? err.message : 'Could not load all printings from Scryfall.',
      );
    } finally {
      setIsLoadingAllPrintings(false);
    }
  }, [activeResult?.primary.oracleId, selectedPrinting?.oracleId]);

  const resetScan = useCallback(() => {
    hydrationTokenRef.current++;
    setActiveResult(null);
    setSelectedPrinting(null);
    setAllPrintings([]);
    setAllPrintingsError(null);
    setIsHydratingLivePrice(false);
    setLastQuad(null);
    try {
      workerRef.current?.postMessage({ type: 'RESET_CONSENSUS' } satisfies ScannerWorkerRequest);
    } catch {
      // Ignore if worker already closed
    }
  }, []);

  const saveCurrentToSession = useCallback(
    async (opts?: { alsoSaveToCollection?: boolean }): Promise<ScanHistoryRecord | null> => {
      if (!selectedPrinting) return null;
      const saved = await recordScannedPrinting(selectedPrinting, selectedFinish, {
        alsoSaveToCollection: opts?.alsoSaveToCollection ?? true,
      });
      const updated = await listScanHistory();
      setScanHistory(updated);
      return saved;
    },
    [selectedFinish, selectedPrinting],
  );

  const updateHistoryQuantity = useCallback(async (id: string, nextQty: number) => {
    await updateScanHistoryQuantity(id, nextQty);
    const updated = await listScanHistory();
    setScanHistory(updated);
  }, []);

  const clearHistory = useCallback(async () => {
    await clearScanHistory();
    setScanHistory([]);
  }, []);

  return {
    assetProgress,
    isWorkerReady,
    workerError,
    manifest,
    onnxVisionEnabled,
    onnxOcrEnabled,
    lastQuality,
    lastQuad,
    lastFrameSize,
    lastLatencyMs,
    debugCrop,
    activeResult,
    selectedPrinting,
    selectedFinish,
    isHydratingLivePrice,
    allPrintings,
    isLoadingAllPrintings,
    allPrintingsError,
    isProcessingStatic,
    scanHistory,
    retryInit: initWorkerAssets,
    scanVideoFrame,
    scanImageFile,
    selectCandidatePrinting,
    selectFullPrinting,
    setSelectedFinish,
    loadAllPrintings,
    resetScan,
    saveCurrentToSession,
    updateHistoryQuantity,
    clearHistory,
  };
}

export { selectPriceForFinish };
