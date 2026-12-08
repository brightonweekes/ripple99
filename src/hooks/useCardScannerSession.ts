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
  ScannerFrameSkipReason,
  ScannerSetOption,
  ScannerWorkerRequest,
  ScannerWorkerResponse,
} from '../workers/scannerWorker.js';
import {
  canUseOffscreenBitmapCapture,
  captureVideoFrameToRgba,
  decodeImageBlobToRgba,
} from './useCardScanner.js';

export type ScanCaptureMode = 'rapid' | 'auto' | 'single';

export interface LiveFrameVisuals {
  frameWidth: number;
  frameHeight: number;
  quad: CardQuad;
  isLocked: boolean;
  needsDisambiguation: boolean;
  skipReason?: ScannerFrameSkipReason;
}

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
  captureMode?: ScanCaptureMode;
  lastSkipReason?: ScannerFrameSkipReason | null;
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
    if (args.captureMode === 'rapid') {
      if (args.activeResult.needsSetDisambiguation) {
        return { tone: 'amber', message: 'Saved — tap set badge to adjust, or slide next card' };
      }
      return { tone: 'emerald', message: 'Saved! Slide next card into frame' };
    }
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
  if (args.lastQuality.hint === 'hold-steady' || args.lastSkipReason === 'motion') {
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

function toTransferableArrayBuffer(data: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  if (
    data.buffer instanceof ArrayBuffer &&
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength
  ) {
    return data.buffer;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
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
  /** Imperative callback for 60 FPS canvas quad overlay updates (zero React re-renders per frame). */
  onLiveFrameVisuals?: (visuals: LiveFrameVisuals) => void;
  /** Completion callback invoked immediately when the worker finishes a frame for 0 ms pipelining. */
  onFrameComplete?: () => void;
  /** Optional callback fired when Rapid Scan auto-saves a newly locked printing. */
  onRapidAutoSave?: (printing: ScryfallPrintingInfo, finish: CardFinish) => void;
}

export interface UseCardScannerSessionReturn {
  assetProgress: ScannerAssetProgress;
  isWorkerReady: boolean;
  workerError: string | null;
  manifest: ScannerManifest | null;
  onnxVisionEnabled: boolean;
  onnxOcrEnabled: boolean;
  availableSets: ScannerSetOption[];
  lockedSetCode: string | null;
  setLockedSetCode: (setCode: string | null) => void;
  lastQuality: FrameQualityMetrics | null;
  lastSkipReason: ScannerFrameSkipReason | null;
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
  rearmRapidScan: () => void;
  saveCurrentToSession: (options?: { alsoSaveToCollection?: boolean }) => Promise<ScanHistoryRecord | null>;
  updateHistoryQuantity: (id: string, nextQty: number) => Promise<void>;
  clearHistory: () => Promise<void>;
}

/**
 * Orchestrates the Scanner Web Worker, live Scryfall pricing cache, Set Lock filtering,
 * Rapid continuous scanning, multi-printing switcher, and Dexie `scanHistory` persistence.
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
  const [availableSets, setAvailableSets] = useState<ScannerSetOption[]>([]);
  const [lockedSetCode, setLockedSetCodeState] = useState<string | null>(null);

  const [lastQuality, setLastQuality] = useState<FrameQualityMetrics | null>(null);
  const [lastSkipReason, setLastSkipReason] = useState<ScannerFrameSkipReason | null>(null);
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
  const onLiveFrameVisualsRef = useRef(options.onLiveFrameVisuals);
  onLiveFrameVisualsRef.current = options.onLiveFrameVisuals;
  const onFrameCompleteRef = useRef(options.onFrameComplete);
  onFrameCompleteRef.current = options.onFrameComplete;
  const onRapidAutoSaveRef = useRef(options.onRapidAutoSave);
  onRapidAutoSaveRef.current = options.onRapidAutoSave;
  const lastFrameSizeRef = useRef<{ width: number; height: number } | null>(null);
  const lastQualityHintRef = useRef<FrameQualityMetrics['hint'] | null>(null);
  const lastSkipReasonRef = useRef<ScannerFrameSkipReason | null>(null);
  const lastLatencyEmitMsRef = useRef(0);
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
        if (msg.availableSets) {
          setAvailableSets(msg.availableSets);
        }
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

        const fw = msg.frameWidth ?? lastFrameSizeRef.current?.width ?? 640;
        const fh = msg.frameHeight ?? lastFrameSizeRef.current?.height ?? 480;
        if (
          !lastFrameSizeRef.current ||
          lastFrameSizeRef.current.width !== fw ||
          lastFrameSizeRef.current.height !== fh
        ) {
          const nextSize = { width: fw, height: fh };
          lastFrameSizeRef.current = nextSize;
          setLastFrameSize(nextSize);
        }

        // Update canvas quad overlay imperatively at full frame rate (0 React re-renders!)
        const isLockedNow = Boolean(msg.result ?? activeResultRef.current);
        const needsDisambigNow = Boolean(
          (msg.result ?? activeResultRef.current)?.needsSetDisambiguation,
        );
        if (onLiveFrameVisualsRef.current) {
          onLiveFrameVisualsRef.current({
            frameWidth: fw,
            frameHeight: fh,
            quad: msg.quad,
            isLocked: isLockedNow,
            needsDisambiguation: needsDisambigNow,
            skipReason: msg.skipReason,
          });
        } else {
          setLastQuad(msg.quad);
        }

        // Only trigger React state updates when user-visible hints or throttled latency change
        if (lastQualityHintRef.current !== msg.quality.hint) {
          lastQualityHintRef.current = msg.quality.hint;
          setLastQuality(msg.quality);
        }
        const nextSkip = msg.skipReason ?? null;
        if (lastSkipReasonRef.current !== nextSkip) {
          lastSkipReasonRef.current = nextSkip;
          setLastSkipReason(nextSkip);
        }
        const nowPerf = performance.now();
        if (msg.result || nowPerf - lastLatencyEmitMsRef.current >= 400) {
          lastLatencyEmitMsRef.current = nowPerf;
          setLastLatencyMs(msg.latencyMs);
        }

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

        if (msg.result) {
          const mode = captureModeRef.current;
          const isRapid = mode === 'rapid';
          const shouldLock =
            msg.result.autoLocked ||
            msg.result.needsSetDisambiguation ||
            wasForcedShot ||
            mode === 'single';

          if (shouldLock && (isRapid || !activeResultRef.current || wasForcedShot)) {
            setActiveResult(msg.result);
            setAllPrintings([]);
            setAllPrintingsError(null);
            const fallback = candidateToFallbackPrintingInfo(msg.result.primary);
            const resolvedFinish = resolveFinishForPrinting(
              fallback,
              msg.result.primary.suggestedFinish,
            );
            hydrateLivePrinting(fallback, msg.result.primary.suggestedFinish);
            playScannerFeedbackCue(soundEnabledRef.current);

            // Rapid mode: auto-record straight to Scan Session Tray while keeping camera live!
            if (isRapid && !wasForcedShot) {
              onRapidAutoSaveRef.current?.(fallback, resolvedFinish);
              void recordScannedPrinting(fallback, resolvedFinish, {
                alsoSaveToCollection: true,
              })
                .then(() => listScanHistory())
                .then((rows) => setScanHistory(rows))
                .catch(() => {
                  // Non-fatal in private browsing / restricted IndexedDB
                });
            }
          }
        }

        // Notify completion-driven camera pump immediately (0 ms dead wait!)
        onFrameCompleteRef.current?.();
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
      if (captureModeRef.current !== 'rapid' && activeResultRef.current && !forceSingleShot) {
        return false;
      }

      const isRapid = captureModeRef.current === 'rapid';
      const requestId = ++requestIdRef.current;

      // Fast path: zero-copy GPU ImageBitmap transferred to Worker OffscreenCanvas (0 ms UI thread stall!)
      if (!forceSingleShot && canUseOffscreenBitmapCapture()) {
        if (video.videoWidth <= 0 || video.videoHeight <= 0) return false;
        frameInFlightRef.current = true;
        void createImageBitmap(video)
          .then((bitmap) => {
            const activeWorker = workerRef.current;
            if (!activeWorker) {
              bitmap.close();
              frameInFlightRef.current = false;
              return;
            }
            const req: ScannerWorkerRequest = {
              type: 'SCAN_FRAME',
              requestId,
              bitmap,
              maxLongEdge: 640,
              isStaticImage: false,
              includeDebugCrop: includeDebugCropRef.current,
              rapidMode: isRapid,
            };
            activeWorker.postMessage(req, [bitmap]);
          })
          .catch(() => {
            frameInFlightRef.current = false;
            // Fallback gracefully to direct Canvas 2D readback if createImageBitmap fails on this browser
            const activeWorker = workerRef.current;
            if (!activeWorker) return;
            const frame = captureVideoFrameToRgba(video, scratchCanvas, 640);
            if (!frame) return;
            const buffer = toTransferableArrayBuffer(frame.data);
            const guideRect = computeGuideRect(frame.width, frame.height);
            frameInFlightRef.current = true;
            const req: ScannerWorkerRequest = {
              type: 'SCAN_FRAME',
              requestId,
              width: frame.width,
              height: frame.height,
              rgbaBuffer: buffer,
              guideRect,
              isStaticImage: false,
              includeDebugCrop: includeDebugCropRef.current,
              rapidMode: isRapid,
            };
            activeWorker.postMessage(req, [buffer]);
          });
        return true;
      }

      const frame = captureVideoFrameToRgba(video, scratchCanvas, forceSingleShot ? 960 : 640);
      if (!frame) return false;

      const guideRect = computeGuideRect(frame.width, frame.height);
      if (
        !lastFrameSizeRef.current ||
        lastFrameSizeRef.current.width !== frame.width ||
        lastFrameSizeRef.current.height !== frame.height
      ) {
        const nextSize = { width: frame.width, height: frame.height };
        lastFrameSizeRef.current = nextSize;
        setLastFrameSize(nextSize);
      }

      // Zero-copy transfer of the fresh ImageData buffer directly to the worker
      const buffer = toTransferableArrayBuffer(frame.data);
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
        rapidMode: isRapid && !forceSingleShot,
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
        const nextSize = { width: frame.width, height: frame.height };
        lastFrameSizeRef.current = nextSize;
        setLastFrameSize(nextSize);
        const buffer = toTransferableArrayBuffer(frame.data);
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

  const setLockedSetCode = useCallback((nextCode: string | null) => {
    const cleaned = nextCode?.trim().toLowerCase() || null;
    setLockedSetCodeState(cleaned);
    try {
      workerRef.current?.postMessage({
        type: 'SET_LOCK_SET',
        setCode: cleaned,
      } satisfies ScannerWorkerRequest);
    } catch {
      // Ignore if worker already closed
    }
  }, []);

  const rearmRapidScan = useCallback(() => {
    try {
      workerRef.current?.postMessage({
        type: 'REARM_RAPID_SCAN',
      } satisfies ScannerWorkerRequest);
    } catch {
      // Ignore if worker already closed
    }
  }, []);

  const resetScan = useCallback(() => {
    hydrationTokenRef.current++;
    setActiveResult(null);
    setSelectedPrinting(null);
    setAllPrintings([]);
    setAllPrintingsError(null);
    setIsHydratingLivePrice(false);
    setLastQuad(null);
    lastSkipReasonRef.current = null;
    setLastSkipReason(null);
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
    availableSets,
    lockedSetCode,
    setLockedSetCode,
    lastQuality,
    lastSkipReason,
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
    rearmRapidScan,
    saveCurrentToSession,
    updateHistoryQuantity,
    clearHistory,
  };
}

export { selectPriceForFinish };
