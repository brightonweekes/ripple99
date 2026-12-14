import {
  AlertTriangle,
  BookMarked,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Flashlight,
  FlashlightOff,
  ImagePlus,
  Layers,
  Loader2,
  Minus,
  Plus,
  RefreshCw,
  ScanLine,
  ShieldAlert,
  Sparkles,
  SwitchCamera,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import { ROLE_BY_ID } from '../config/searchConfig.js';
import { summarizeScanHistory } from '../db/scannerDb.js';
import {
  useCardScannerCamera,
  type CameraPermissionState,
} from '../hooks/useCardScanner.js';
import {
  evaluateCommanderDeckCompatibility,
  formatFinishLabel,
  formatScanHistoryAsCsv,
  formatScanHistoryAsText,
  formatUsdPrice,
  getScannerCoachingState,
  selectPriceForFinish,
  useCardScannerSession,
  type DeckCompatibilityStatus,
  type LiveFrameVisuals,
  type ScanCaptureMode,
} from '../hooks/useCardScannerSession.js';
import type { ResolvedCardsMap } from '../hooks/useCardSearch.js';
import { computeGuideRect } from '../scanner/cardGeometry.js';
import type { CompactCard } from '../types/card.js';
import type { CollectionRecord } from '../types/collection.js';
import type { DeckDraft } from '../types/deck.js';
import type {
  CardFinish,
  CardQuad,
  ScanHistoryRecord,
  ScannedPrintingCandidate,
  ScannedPrintingResult,
  ScryfallPrintingInfo,
} from '../types/scanner.js';

const MATCH_METHOD_LABELS: Readonly<Record<ScannedPrintingCandidate['matchMethod'], string>> = {
  'unique-printing': 'Unique Printing',
  'collector-code-ocr': 'Collector Code OCR',
  'set-symbol-match': 'Set Symbol Match',
  'frame-border-tiebreak': 'Frame & Border',
  'artwork-only-ambiguous': 'Art Match · Confirm Set',
};

const FINISH_ORDER: readonly CardFinish[] = ['nonfoil', 'foil', 'etched'];

/* -------------------------------------------------------------------------- */
/* Exported Presentational Subcomponents (reusable & cleanly unit-testable)   */
/* -------------------------------------------------------------------------- */

export interface ScannerPermissionCardProps {
  cameraState: CameraPermissionState;
  cameraSupported: boolean;
  errorMessage: string | null;
  isWorkerReady: boolean;
  onEnableCamera: () => void;
  onTriggerUpload: () => void;
}

export function ScannerPermissionCard({
  cameraState,
  cameraSupported,
  errorMessage,
  isWorkerReady,
  onEnableCamera,
  onTriggerUpload,
}: ScannerPermissionCardProps) {
  const isDenied = cameraState === 'denied';
  const isUnavailable = cameraState === 'unavailable' || !cameraSupported;
  const isRequesting = cameraState === 'requesting';
  const isError = cameraState === 'error';

  return (
    <div
      data-testid="scanner-permission-card"
      className="flex h-full min-h-[200px] flex-col items-center justify-center gap-3 overflow-y-auto p-4 text-center md:gap-4 md:p-6 xl:gap-5 xl:p-8 short:gap-2.5 short:p-3.5"
    >
      <div
        className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border md:h-14 md:w-14 xl:h-16 xl:w-16 ${
          isDenied || isError
            ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
            : isUnavailable
              ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
              : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
        }`}
      >
        {isRequesting ? (
          <Loader2 className="h-6 w-6 animate-spin md:h-7 md:w-7" />
        ) : isDenied || isError ? (
          <AlertTriangle className="h-6 w-6 md:h-7 md:w-7" />
        ) : isUnavailable ? (
          <ImagePlus className="h-6 w-6 md:h-7 md:w-7" />
        ) : (
          <Camera className="h-6 w-6 md:h-7 md:w-7" />
        )}
      </div>

      <div className="max-w-sm space-y-1.5 xl:max-w-md">
        <h3 className="text-base font-bold text-slate-100 xl:text-lg">
          {isRequesting
            ? 'Requesting Camera Permission...'
            : isDenied
              ? 'Camera Access Blocked'
              : isUnavailable
                ? 'Upload or Drop a Card Photo'
                : isError
                  ? 'Camera Unavailable'
                  : 'Scan Physical MTG Cards'}
        </h3>
        <p className="text-xs leading-relaxed text-slate-400 xl:text-sm">
          {isRequesting
            ? 'Tap Allow in your browser prompt to start the live viewfinder.'
            : isDenied
              ? errorMessage ||
                'Camera permission was denied. Re-enable camera access in your browser site settings, or upload a card photo below.'
              : isUnavailable
                ? errorMessage ||
                  'No live camera was detected on this device. Upload, drag-and-drop, or paste (Ctrl+V) a card photo to identify its exact set, art style, and USD value.'
                : isError
                  ? errorMessage || 'Unable to open your camera. Try again or upload a card photo.'
                  : 'Camera stays 100% on your device — no images are ever uploaded. Point at any Magic card to identify its exact art style, set, and live price.'}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2.5">
        {!isUnavailable && (
          <button
            type="button"
            disabled={isRequesting}
            onClick={onEnableCamera}
            className="inline-flex items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-60 xl:px-5 xl:py-2.5 xl:text-sm"
          >
            <Camera className="h-4 w-4" />
            {isDenied || isError ? 'Try Camera Again' : 'Enable Camera'}
          </button>
        )}

        <button
          type="button"
          disabled={!isWorkerReady}
          onClick={onTriggerUpload}
          className="inline-flex items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-100 transition hover:border-amber-400/60 hover:text-amber-200 disabled:cursor-not-allowed disabled:opacity-50 xl:px-5 xl:py-2.5 xl:text-sm"
        >
          <ImagePlus className="h-4 w-4 text-amber-400" />
          Upload Card Photo
        </button>
      </div>

      <p className="text-[11px] text-slate-500 xl:text-xs">
        Tip: You can also drag &amp; drop a photo anywhere here or press Ctrl+V to paste from clipboard.
      </p>
    </div>
  );
}

export interface ScannerResultPanelProps {
  result: ScannedPrintingResult | null;
  selectedPrinting: ScryfallPrintingInfo | null;
  selectedFinish: CardFinish;
  isHydratingLivePrice: boolean;
  resolvedCard: CompactCard | null;
  compatibility: DeckCompatibilityStatus | null;
  allPrintings: readonly ScryfallPrintingInfo[];
  isLoadingAllPrintings: boolean;
  allPrintingsError: string | null;
  showAllPrintings: boolean;
  activeDeckName: string;
  targetCollectionName?: string;
  onSelectFinish: (finish: CardFinish) => void;
  onSelectCandidate: (candidate: ScannedPrintingCandidate) => void;
  onSelectFullPrinting: (printing: ScryfallPrintingInfo) => void;
  onToggleAllPrintings: () => void;
  onAddToDeck: () => void;
  onSaveToSessionAndNext: () => void;
  onInspectCard?: () => void;
  onScanNext: () => void;
}

export function ScannerResultPanel({
  result,
  selectedPrinting,
  selectedFinish,
  isHydratingLivePrice,
  resolvedCard,
  compatibility,
  allPrintings,
  isLoadingAllPrintings,
  allPrintingsError,
  showAllPrintings,
  activeDeckName,
  targetCollectionName,
  onSelectFinish,
  onSelectCandidate,
  onSelectFullPrinting,
  onToggleAllPrintings,
  onAddToDeck,
  onSaveToSessionAndNext,
  onInspectCard,
  onScanNext,
}: ScannerResultPanelProps) {
  if (!result || !selectedPrinting) {
    return (
      <div
        data-testid="scanner-empty-result"
        className="flex h-full min-h-[180px] flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-800 bg-slate-900/40 p-5 text-center @lg:gap-4 @lg:p-8"
      >
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-slate-800 bg-slate-900 text-amber-400/80 @lg:h-14 @lg:w-14">
          <ScanLine className="h-6 w-6 @lg:h-7 @lg:w-7" />
        </div>
        <div className="max-w-xs space-y-1 @lg:max-w-sm @lg:space-y-1.5">
          <p className="text-sm font-semibold text-slate-200 @lg:text-base">Ready to Identify</p>
          <p className="text-xs leading-relaxed text-slate-400 @lg:text-sm">
            Center a card in the frame (or upload a photo). Exact art style, set, collector number,
            and live USD prices appear here automatically.
          </p>
        </div>
      </div>
    );
  }

  const activePrice = selectPriceForFinish(selectedPrinting.prices, selectedFinish);
  const disambiguationCandidates: ScannedPrintingCandidate[] = [
    result.primary,
    ...result.alternatives.filter((a) => a.scryfallId !== result.primary.scryfallId),
  ].slice(0, 4);
  const showQuickDisambiguator =
    result.needsSetDisambiguation && disambiguationCandidates.length > 1;

  const confidencePct = Math.round(Math.max(0, Math.min(1, result.confidence)) * 100);
  const methodLabel = MATCH_METHOD_LABELS[result.primary.matchMethod];
  const roleBadges = resolvedCard?.roles.slice(0, 3) ?? [];

  return (
    <div
      data-testid="scanner-result-panel"
      className="flex h-full min-h-0 flex-col overflow-hidden bg-slate-900/75 md:rounded-2xl md:border md:border-slate-800"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 @md:gap-3.5 @md:p-4 @lg:gap-4 @lg:p-5 short:gap-2.5 short:p-3">
        {/* Top Card Identity + Artwork Row */}
        <div className="flex gap-3 @md:gap-3.5 @lg:gap-4">
          <div className="relative w-24 shrink-0 overflow-hidden rounded-xl border border-slate-700/80 bg-slate-950 shadow-lg @sm:w-28 @md:w-32 @lg:w-36 @xl:w-44">
            {selectedPrinting.imageNormal ? (
              <img
                src={selectedPrinting.imageNormal}
                alt={`${selectedPrinting.name} (${selectedPrinting.setCode.toUpperCase()} #${selectedPrinting.collectorNumber})`}
                className="aspect-[63/88] w-full object-cover"
              />
            ) : (
              <div className="flex aspect-[63/88] w-full items-center justify-center text-[11px] text-slate-500">
                No preview
              </div>
            )}
            <span
              className={`absolute bottom-1.5 left-1.5 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-bold shadow ${
                result.needsSetDisambiguation
                  ? 'bg-amber-500/95 text-slate-950'
                  : 'bg-emerald-500/95 text-slate-950'
              }`}
            >
              {confidencePct}%
            </span>
          </div>

          <div className="min-w-0 flex-1 space-y-2">
            <div>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h3 className="text-sm font-bold leading-snug text-slate-100 @md:text-base @lg:text-lg">
                  {selectedPrinting.name}
                </h3>
                <span className="rounded-md border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[10px] font-semibold text-slate-300">
                  {methodLabel}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-slate-300 @lg:text-sm">
                <span className="font-semibold text-amber-200">{selectedPrinting.setName}</span>{' '}
                <span className="font-mono text-slate-400">
                  ({selectedPrinting.setCode.toUpperCase()}) #{selectedPrinting.collectorNumber}
                </span>
                {selectedPrinting.releasedAt && (
                  <span className="text-slate-500"> · {selectedPrinting.releasedAt.slice(0, 4)}</span>
                )}
              </p>
            </div>

          {/* Art Style / Treatment Badges */}
          {selectedPrinting.treatmentLabels.length > 0 && (
            <div className="flex flex-wrap gap-1.5" data-testid="scanner-treatment-badges">
              {selectedPrinting.treatmentLabels.map((label) => (
                <span
                  key={label}
                  className="inline-flex items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-200"
                >
                  <Sparkles className="h-2.5 w-2.5" />
                  {label}
                </span>
              ))}
            </div>
          )}

          {/* Commander Legality & Deck Compatibility Badges */}
          <div className="flex flex-wrap items-center gap-1.5">
            {compatibility?.status === 'banned' ? (
              <span
                data-testid="scanner-commander-illegal-badge"
                className="inline-flex items-center gap-1 rounded-md border border-rose-500/45 bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-200"
              >
                <ShieldAlert className="h-3 w-3 text-rose-400" />
                Not Commander Legal
              </span>
            ) : compatibility?.status === 'off-color' ? (
              <span
                data-testid="scanner-off-color-badge"
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/45 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-200"
              >
                <AlertTriangle className="h-3 w-3 text-amber-400" />
                Outside Commander Identity
              </span>
            ) : (
              <span
                data-testid="scanner-commander-legal-badge"
                className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-200"
              >
                <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                Commander Legal
              </span>
            )}

            {roleBadges.map((roleId) => {
              const roleMeta = ROLE_BY_ID[roleId];
              if (!roleMeta) return null;
              return (
                <span
                  key={roleId}
                  className="rounded-md border border-slate-700 bg-slate-950 px-1.5 py-0.5 text-[10px] font-medium text-slate-300"
                >
                  {roleMeta.label}
                </span>
              );
            })}
          </div>

          {compatibility?.reason && !compatibility.canAddToDeck && (
            <p className="text-[11px] leading-snug text-rose-300/90">{compatibility.reason}</p>
          )}
        </div>
      </div>

      {/* Printing-Specific Live Valuation & Finish Pills */}
      <div className="rounded-xl border border-slate-800 bg-slate-950/85 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Printing Value
              </span>
              {isHydratingLivePrice ? (
                <span className="inline-flex items-center gap-1 text-[10px] text-amber-300">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  Updating...
                </span>
              ) : (
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    selectedPrinting.prices.source === 'live'
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {selectedPrinting.prices.source === 'live' ? 'Live Scryfall' : 'Cached'}
                </span>
              )}
            </div>
            <div
              data-testid="scanner-active-price"
              className="mt-0.5 font-mono text-xl font-bold text-amber-300 @md:text-2xl @lg:text-3xl"
            >
              {formatUsdPrice(activePrice)}
            </div>
          </div>

          {/* 1-Tap Finish Toggle */}
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Card finish">
            {FINISH_ORDER.map((finish) => {
              const available = selectedPrinting.finishes.includes(finish);
              const finishPrice = selectPriceForFinish(selectedPrinting.prices, finish);
              const isSelected = selectedFinish === finish;
              return (
                <button
                  key={finish}
                  type="button"
                  disabled={!available}
                  aria-pressed={isSelected}
                  data-testid={`finish-pill-${finish}`}
                  onClick={() => onSelectFinish(finish)}
                  className={`flex min-h-[40px] flex-col items-center justify-center rounded-lg border px-2.5 py-1 text-center transition md:min-h-0 ${
                    isSelected
                      ? 'border-amber-400 bg-amber-500/20 text-amber-100'
                      : available
                        ? 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-white'
                        : 'cursor-not-allowed border-slate-800/70 bg-slate-950/60 text-slate-600'
                  }`}
                >
                  <span className="text-[11px] font-semibold">{formatFinishLabel(finish)}</span>
                  <span className="font-mono text-[10px] opacity-85">
                    {available ? formatUsdPrice(finishPrice) : 'N/A'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {(selectedPrinting.scryfallUri || selectedPrinting.tcgplayerUri) && (
          <div className="mt-2 flex flex-wrap items-center gap-3 border-t border-slate-800/80 pt-2 text-[11px]">
            {selectedPrinting.scryfallUri && (
              <a
                href={selectedPrinting.scryfallUri}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-slate-400 hover:text-amber-300"
              >
                Scryfall <ExternalLink className="h-3 w-3" />
              </a>
            )}
            {selectedPrinting.tcgplayerUri && (
              <a
                href={selectedPrinting.tcgplayerUri}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-slate-400 hover:text-amber-300"
              >
                TCGplayer <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        )}
      </div>

      {/* 1-Tap Set Disambiguator Strip (shown automatically when ambiguous) */}
      {showQuickDisambiguator && (
        <div
          data-testid="scanner-disambiguator-strip"
          className="space-y-2 rounded-xl border border-amber-500/45 bg-amber-500/10 p-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-amber-200">
              Confirm Exact Set (1-Tap)
            </span>
            <span className="text-[10px] text-amber-300/80">
              Same artwork printed in multiple sets
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {disambiguationCandidates.map((cand) => {
              const isCurrent = cand.scryfallId === selectedPrinting.scryfallId;
              const previewPrice =
                cand.cachedPriceUsd ?? cand.cachedPriceFoil ?? cand.cachedPriceEtched;
              return (
                <button
                  key={cand.scryfallId}
                  type="button"
                  onClick={() => onSelectCandidate(cand)}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs transition ${
                    isCurrent
                      ? 'border-amber-400 bg-amber-500/20 text-amber-100'
                      : 'border-slate-700/80 bg-slate-950/80 text-slate-200 hover:border-amber-400/50'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1 font-mono text-[11px] font-bold">
                      <span>{cand.setCode.toUpperCase()}</span>
                      <span className="text-slate-400">#{cand.collectorNumber}</span>
                    </div>
                    <div className="truncate text-[10px] text-slate-400">{cand.setName}</div>
                  </div>
                  <span className="shrink-0 font-mono text-[11px] font-semibold text-amber-300">
                    {formatUsdPrice(previewPrice)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Always-Available "Switch Printing" Drawer */}
      <div>
        <button
          type="button"
          onClick={onToggleAllPrintings}
          className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-300 transition hover:text-sky-200"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoadingAllPrintings ? 'animate-spin' : ''}`} />
          {showAllPrintings ? 'Hide all printings' : 'Wrong set or art? Switch printing'}
        </button>

        {showAllPrintings && (
          <div
            data-testid="scanner-all-printings-list"
            className="mt-2 max-h-44 space-y-1.5 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/90 p-2 @lg:max-h-60"
          >
            {isLoadingAllPrintings ? (
              <div className="flex items-center justify-center gap-2 py-4 text-xs text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-amber-400" />
                Loading all paper printings from Scryfall...
              </div>
            ) : allPrintingsError ? (
              <p className="py-2 text-center text-xs text-rose-300">{allPrintingsError}</p>
            ) : allPrintings.length === 0 ? (
              <p className="py-2 text-center text-xs text-slate-400">No printings loaded.</p>
            ) : (
              allPrintings.map((printing) => {
                const isSelected = printing.scryfallId === selectedPrinting.scryfallId;
                const displayPrice =
                  printing.prices.usd ?? printing.prices.usdFoil ?? printing.prices.usdEtched;
                return (
                  <button
                    key={printing.scryfallId}
                    type="button"
                    onClick={() => onSelectFullPrinting(printing)}
                    className={`flex w-full items-center gap-2.5 rounded-lg border p-1.5 text-left transition ${
                      isSelected
                        ? 'border-amber-400 bg-amber-500/15'
                        : 'border-slate-800 bg-slate-900/70 hover:border-slate-600'
                    }`}
                  >
                    <img
                      src={printing.imageSmall}
                      alt=""
                      loading="lazy"
                      className="h-11 w-8 shrink-0 rounded object-cover"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                        <span className="truncate">{printing.setName}</span>
                        <span className="shrink-0 font-mono text-[10px] text-slate-400">
                          {printing.setCode.toUpperCase()} #{printing.collectorNumber}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1 text-[10px] text-slate-400">
                        <span>{printing.releasedAt.slice(0, 4)}</span>
                        {printing.treatmentLabels.slice(0, 2).map((t) => (
                          <span
                            key={t}
                            className="rounded bg-violet-500/15 px-1 py-0.2 text-violet-200"
                          >
                            {t}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono text-xs font-semibold text-amber-300">
                      {formatUsdPrice(displayPrice)}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
      </div>

      {/* 1-Tap Action Buttons (Pinned at Bottom of Result Panel) */}
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-800 bg-slate-900/95 p-3 @md:px-4 @md:py-3 @lg:px-5 @lg:py-3.5 short:p-2.5">
        <button
          type="button"
          disabled={!compatibility?.canAddToDeck}
          onClick={onAddToDeck}
          title={
            compatibility?.canAddToDeck
              ? `Add to "${activeDeckName}"`
              : compatibility?.reason ?? 'Cannot add to active deck'
          }
          className="inline-flex min-h-[40px] min-w-[116px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-3 py-2 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500 md:min-h-0 @lg:py-2.5 @lg:text-sm"
        >
          <Plus className="h-4 w-4 shrink-0" />
          <span className="truncate">Add to Deck</span>
        </button>

        <button
          type="button"
          onClick={onSaveToSessionAndNext}
          className="inline-flex min-h-[40px] min-w-[140px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-emerald-500/50 bg-emerald-500/15 px-3 py-2 text-xs font-bold text-emerald-200 transition hover:bg-emerald-500/25 md:min-h-0 @lg:py-2.5 @lg:text-sm"
        >
          <Check className="h-4 w-4 shrink-0" />
          <span className="truncate">
            {targetCollectionName ? `Add to ${targetCollectionName} & Next` : 'Save & Scan Next'}
          </span>
        </button>

        {onInspectCard && resolvedCard && (
          <button
            type="button"
            onClick={onInspectCard}
            title="Inspect synergies, rulings, and budget swaps"
            className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-200 transition hover:border-sky-400/60 hover:text-sky-200 md:min-h-0 @lg:py-2.5 @lg:text-sm"
          >
            <Eye className="h-3.5 w-3.5" />
            Inspect
          </button>
        )}

        <button
          type="button"
          onClick={onScanNext}
          className="inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-300 transition hover:border-slate-500 hover:text-white md:min-h-0 @lg:py-2.5 @lg:text-sm"
        >
          Skip
        </button>
      </div>
    </div>
  );
}

export type MobileResultSheetMode = 'compact' | 'expanded';

/**
 * Picks the initial mobile result presentation when a card matches:
 * - Rapid live camera mode keeps the viewfinder open with a compact bottom dock.
 * - Auto, single-shot, or photo-upload scans open the full result sheet immediately.
 */
export function getInitialMobileResultSheetMode(
  captureMode: ScanCaptureMode,
  cameraActive: boolean,
): MobileResultSheetMode {
  return cameraActive && captureMode === 'rapid' ? 'compact' : 'expanded';
}

export interface ScannerMobileCompactResultBarProps {
  result: ScannedPrintingResult;
  selectedPrinting: ScryfallPrintingInfo;
  selectedFinish: CardFinish;
  compatibility: DeckCompatibilityStatus | null;
  onExpand: () => void;
  onAddToDeck: () => void;
  onDismiss: () => void;
}

export function ScannerMobileCompactResultBar({
  result,
  selectedPrinting,
  selectedFinish,
  compatibility,
  onExpand,
  onAddToDeck,
  onDismiss,
}: ScannerMobileCompactResultBarProps) {
  const activePrice = selectPriceForFinish(selectedPrinting.prices, selectedFinish);
  const confidencePct = Math.round(Math.max(0, Math.min(1, result.confidence)) * 100);

  return (
    <div
      data-testid="scanner-mobile-compact-result"
      className="flex shrink-0 items-center gap-2.5 border-t border-slate-800 bg-slate-900/95 px-3 py-2 shadow-lg md:hidden"
    >
      <button
        type="button"
        onClick={onExpand}
        className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        <div className="relative h-14 w-10 shrink-0 overflow-hidden rounded-lg border border-slate-700/80 bg-slate-950">
          {selectedPrinting.imageSmall || selectedPrinting.imageNormal ? (
            <img
              src={selectedPrinting.imageSmall || selectedPrinting.imageNormal}
              alt={selectedPrinting.name}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[9px] text-slate-500">
              MTG
            </div>
          )}
          <span
            className={`absolute bottom-0.5 left-0.5 rounded px-1 font-mono text-[9px] font-bold ${
              result.needsSetDisambiguation
                ? 'bg-amber-500/95 text-slate-950'
                : 'bg-emerald-500/95 text-slate-950'
            }`}
          >
            {confidencePct}%
          </span>
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-bold text-slate-100">
              {selectedPrinting.name}
            </span>
            {result.needsSetDisambiguation && (
              <span
                data-testid="scanner-mobile-confirm-set-chip"
                className="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-200 ring-1 ring-amber-400/40"
              >
                Confirm Set
              </span>
            )}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
            <span className="font-mono font-semibold text-slate-300">
              {selectedPrinting.setCode.toUpperCase()} #{selectedPrinting.collectorNumber}
            </span>
            <span className="rounded bg-slate-800 px-1 text-[10px] text-slate-300">
              {formatFinishLabel(selectedFinish)}
            </span>
            <span className="font-mono text-xs font-bold text-amber-300">
              {formatUsdPrice(activePrice)}
            </span>
          </div>
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={!compatibility?.canAddToDeck}
          onClick={onAddToDeck}
          aria-label={`Add ${selectedPrinting.name} to deck`}
          className="inline-flex h-9 items-center gap-1 rounded-xl bg-amber-500 px-2.5 text-xs font-bold text-slate-950 transition hover:bg-amber-400 disabled:cursor-not-allowed disabled:bg-slate-800 disabled:text-slate-500"
        >
          <Plus className="h-3.5 w-3.5" />
          Deck
        </button>

        <button
          type="button"
          onClick={onExpand}
          aria-label="Expand scan details"
          className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-700 bg-slate-950 text-slate-200 hover:border-amber-400/60 hover:text-amber-200"
        >
          <ChevronUp className="h-4 w-4" />
        </button>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss current scan result"
          className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-600 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export interface ScannerSessionTrayProps {
  records: readonly ScanHistoryRecord[];
  expanded: boolean;
  copiedFeedback: boolean;
  isBulkAdding: boolean;
  onToggleExpanded: () => void;
  onUpdateQuantity: (id: string, nextQty: number) => void;
  onAddAllLegalToDeck: () => void;
  onCopyText: () => void;
  onDownloadCsv: () => void;
  onClearSession: () => void;
}

export function ScannerSessionTray({
  records,
  expanded,
  copiedFeedback,
  isBulkAdding,
  onToggleExpanded,
  onUpdateQuantity,
  onAddAllLegalToDeck,
  onCopyText,
  onDownloadCsv,
  onClearSession,
}: ScannerSessionTrayProps) {
  const summary = useMemo(() => summarizeScanHistory(records), [records]);
  const legalCount = useMemo(
    () => records.filter((r) => r.commanderLegal).length,
    [records],
  );

  return (
    <>
      {expanded && (
        <div
          aria-hidden="true"
          onClick={onToggleExpanded}
          className="absolute inset-0 z-20 bg-slate-950/65 backdrop-blur-[1px] md:hidden"
        />
      )}
      <section
        data-testid="scanner-session-tray"
        className={`shrink-0 border-t border-slate-800 bg-slate-950/95 max-md:pb-[env(safe-area-inset-bottom)] ${
          expanded
            ? 'max-md:absolute max-md:inset-x-0 max-md:bottom-0 max-md:z-30 max-md:flex max-md:max-h-[78dvh] max-md:flex-col max-md:rounded-t-2xl max-md:border-t max-md:border-slate-700 max-md:shadow-2xl'
            : ''
        }`}
      >
        {expanded && (
          <div className="flex justify-center pt-2 md:hidden" aria-hidden="true">
            <div className="h-1 w-10 rounded-full bg-slate-700" />
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 md:px-4 md:py-2.5 xl:px-5 short:py-1.5">
          <button
            type="button"
            onClick={onToggleExpanded}
            aria-expanded={expanded}
            className="inline-flex min-h-[32px] items-center gap-1.5 text-left text-xs font-semibold text-slate-200 hover:text-amber-200 sm:gap-2"
          >
            <Layers className="h-4 w-4 shrink-0 text-amber-400" />
            <span className="hidden sm:inline">Scan Session Tray</span>
            <span className="sm:hidden">Session Tray</span>
            <span className="rounded-md bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] text-slate-200">
              {summary.totalCards} {summary.totalCards === 1 ? 'card' : 'cards'}
            </span>
            <span
              data-testid="scanner-session-total"
              className="rounded-md bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-300"
            >
              Est. {formatUsdPrice(summary.totalUsd)}
            </span>
            {expanded ? (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronUp className="h-4 w-4 text-slate-400" />
            )}
          </button>

          {records.length > 0 && (
            <div
              className={`flex-wrap items-center gap-1.5 ${
                expanded ? 'flex' : 'hidden sm:flex'
              }`}
            >
              <button
                type="button"
                disabled={legalCount === 0 || isBulkAdding}
                onClick={onAddAllLegalToDeck}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500/30 disabled:cursor-not-allowed disabled:opacity-50 md:min-h-0"
              >
                {isBulkAdding ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Plus className="h-3 w-3" />
                )}
                Add Legal ({legalCount})
              </button>

              <button
                type="button"
                onClick={onCopyText}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-semibold text-slate-200 transition hover:border-slate-500 md:min-h-0"
              >
                {copiedFeedback ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3 text-slate-400" />
                )}
                {copiedFeedback ? 'Copied' : 'Copy Text'}
              </button>

              <button
                type="button"
                onClick={onDownloadCsv}
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-semibold text-slate-200 transition hover:border-slate-500 md:min-h-0"
              >
                <Download className="h-3 w-3 text-slate-400" />
                CSV
              </button>

              <button
                type="button"
                onClick={onClearSession}
                title="Clear scan session tray"
                className="inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2 py-1 text-[11px] font-semibold text-slate-400 transition hover:border-rose-500/40 hover:text-rose-300 md:min-h-0"
              >
                <Trash2 className="h-3 w-3" />
                Clear
              </button>
            </div>
          )}
        </div>

        {expanded && (
          <div className="min-h-0 overflow-y-auto border-t border-slate-800/80 px-3 py-2 max-md:flex-1 md:max-h-[min(28dvh,14rem)] md:px-4 md:py-2.5 xl:max-h-[min(30dvh,16rem)] xl:px-5 md:short:max-h-[min(26dvh,9.5rem)]">
          {records.length === 0 ? (
            <p className="py-3 text-center text-xs text-slate-500">
              Saved scans appear here with exact set, finish, and running USD total.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
              {records.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2.5 rounded-xl border border-slate-800 bg-slate-900/75 p-2"
                >
                  {item.imageSmall ? (
                    <img
                      src={item.imageSmall}
                      alt=""
                      loading="lazy"
                      className="h-11 w-8 shrink-0 rounded object-cover"
                    />
                  ) : (
                    <div className="h-11 w-8 shrink-0 rounded bg-slate-800" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-semibold text-slate-100">
                        {item.name}
                      </span>
                      {!item.commanderLegal && (
                        <span
                          title="Not legal in Commander"
                          className="shrink-0 rounded bg-rose-500/20 px-1 text-[9px] font-bold text-rose-300"
                        >
                          Banned
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-slate-400">
                      <span className="font-mono">
                        {item.setCode.toUpperCase()} #{item.collectorNumber}
                      </span>
                      <span className="rounded bg-slate-800 px-1 py-0.2 text-slate-300">
                        {formatFinishLabel(item.finish)}
                      </span>
                      <span className="font-mono font-semibold text-amber-300">
                        {formatUsdPrice(item.priceUsd)}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Decrease ${item.name}`}
                      onClick={() => onUpdateQuantity(item.id, item.quantity - 1)}
                      className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500 md:h-6 md:w-6"
                    >
                      <Minus className="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                    <span className="w-5 text-center font-mono text-xs font-bold text-slate-100">
                      {item.quantity}
                    </span>
                    <button
                      type="button"
                      aria-label={`Increase ${item.name}`}
                      onClick={() => onUpdateQuantity(item.id, item.quantity + 1)}
                      className="flex h-8 w-8 items-center justify-center rounded-md border border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500 md:h-6 md:w-6"
                    >
                      <Plus className="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      </section>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Imperative 60 FPS Canvas Viewfinder Quad Overlay (Zero React Re-Renders)   */
/* -------------------------------------------------------------------------- */

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

export type ViewfinderFitMode = 'cover' | 'contain';

/**
 * Chooses `<video>` and overlay canvas fit mode so the upright 63:88 card guide
 * is never clipped vertically or horizontally (on short laptops, portrait phones,
 * or mismatched camera orientations) while filling containers edge-to-edge
 * whenever the guide fits comfortably inside the viewport.
 */
export function computeViewfinderFitMode(
  containerWidth: number,
  containerHeight: number,
  frameWidth: number,
  frameHeight: number,
): ViewfinderFitMode {
  if (containerWidth <= 0 || containerHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) {
    return 'cover';
  }
  const guide = computeGuideRect(frameWidth, frameHeight);
  const coverScale = Math.max(containerWidth / frameWidth, containerHeight / frameHeight);
  const renderedGuideW = guide.width * coverScale;
  const renderedGuideH = guide.height * coverScale;
  const fitsComfortably =
    renderedGuideH <= containerHeight * 0.86 && renderedGuideW <= containerWidth * 0.92;
  return fitsComfortably ? 'cover' : 'contain';
}

function drawViewfinderOverlayCanvas(
  canvas: HTMLCanvasElement,
  visuals: {
    frameWidth: number;
    frameHeight: number;
    quad: CardQuad | null;
    isLocked: boolean;
    needsDisambiguation: boolean;
  },
): ViewfinderFitMode {
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width || canvas.clientWidth || 640));
  const cssH = Math.max(1, Math.round(rect.height || canvas.clientHeight || 480));
  const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
  const targetW = Math.round(cssW * dpr);
  const targetH = Math.round(cssH * dpr);

  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  // Match `<video>` object-cover / object-contain coordinate mapping identically
  const fw = Math.max(1, visuals.frameWidth);
  const fh = Math.max(1, visuals.frameHeight);
  const fitMode = computeViewfinderFitMode(cssW, cssH, fw, fh);

  const ctx = canvas.getContext('2d');
  if (!ctx) return fitMode;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const scale =
    fitMode === 'contain'
      ? Math.min(cssW / fw, cssH / fh)
      : Math.max(cssW / fw, cssH / fh);
  const offsetX = (cssW - fw * scale) * 0.5;
  const offsetY = (cssH - fh * scale) * 0.5;
  const mapX = (x: number) => x * scale + offsetX;
  const mapY = (y: number) => y * scale + offsetY;

  const guide = computeGuideRect(fw, fh);
  const gx = mapX(guide.x);
  const gy = mapY(guide.y);
  const gw = guide.width * scale;
  const gh = guide.height * scale;
  const gr = Math.max(8, gw * 0.045);

  // Dimmed vignette outside 63:88 card guide using single compound evenodd path
  ctx.fillStyle = 'rgba(2, 6, 23, 0.45)';
  ctx.beginPath();
  ctx.rect(0, 0, cssW, cssH);
  const radius = Math.min(gr, gw * 0.5, gh * 0.5);
  ctx.moveTo(gx + radius, gy);
  ctx.lineTo(gx + gw - radius, gy);
  ctx.quadraticCurveTo(gx + gw, gy, gx + gw, gy + radius);
  ctx.lineTo(gx + gw, gy + gh - radius);
  ctx.quadraticCurveTo(gx + gw, gy + gh, gx + gw - radius, gy + gh);
  ctx.lineTo(gx + radius, gy + gh);
  ctx.quadraticCurveTo(gx, gy + gh, gx, gy + gh - radius);
  ctx.lineTo(gx, gy + radius);
  ctx.quadraticCurveTo(gx, gy, gx + radius, gy);
  ctx.closePath();
  ctx.fill('evenodd');

  const strokeColor = visuals.isLocked
    ? visuals.needsDisambiguation
      ? '#fbbf24'
      : '#34d399'
    : 'rgba(251, 191, 36, 0.82)';

  // Rounded 63:88 card alignment frame
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = Math.max(2, cssW * 0.004);
  ctx.setLineDash(visuals.isLocked ? [] : [10, 6]);
  drawRoundedRectPath(ctx, gx, gy, gw, gh, gr);
  ctx.stroke();
  ctx.setLineDash([]);

  // Live smoothed 4-corner card border polygon
  const q = visuals.quad;
  if (q && !q.isGuideFallback) {
    ctx.beginPath();
    ctx.moveTo(mapX(q.topLeft.x), mapY(q.topLeft.y));
    ctx.lineTo(mapX(q.topRight.x), mapY(q.topRight.y));
    ctx.lineTo(mapX(q.bottomRight.x), mapY(q.bottomRight.y));
    ctx.lineTo(mapX(q.bottomLeft.x), mapY(q.bottomLeft.y));
    ctx.closePath();
    ctx.fillStyle = visuals.isLocked
      ? 'rgba(16, 185, 129, 0.14)'
      : 'rgba(251, 191, 36, 0.09)';
    ctx.fill();
    ctx.strokeStyle = visuals.isLocked ? '#34d399' : '#fbbf24';
    ctx.lineWidth = Math.max(2.5, cssW * 0.005);
    ctx.stroke();
  }

  ctx.restore();
  return fitMode;
}

/* -------------------------------------------------------------------------- */
/* Main Lazy-Loaded CardScannerModal                                          */
/* -------------------------------------------------------------------------- */

export interface CardScannerModalProps {
  open: boolean;
  activeDeck: DeckDraft;
  collections?: readonly CollectionRecord[];
  targetCollectionId?: string | null;
  onSelectTargetCollection?: (collectionId: string) => void;
  onCreateQuickCollection?: (name: string) => Promise<CollectionRecord>;
  onAddPrintingToCollection?: (
    collectionId: string,
    printing: ScryfallPrintingInfo,
    finish: CardFinish,
    quantityDelta?: number,
  ) => Promise<void>;
  getCardQuantity: (cardId: string) => number;
  resolveCards: (req: { ids?: string[]; names?: string[] }) => Promise<ResolvedCardsMap>;
  suppressEscapeClose?: boolean;
  onAddCard: (card: CompactCard) => void;
  onInspectCard?: (card: CompactCard) => void;
  onNotify?: (message: string, isError?: boolean) => void;
  onClose: () => void;
}

export function CardScannerModal({
  open,
  activeDeck,
  collections = [],
  targetCollectionId = null,
  onSelectTargetCollection,
  onCreateQuickCollection,
  onAddPrintingToCollection,
  getCardQuantity,
  resolveCards,
  suppressEscapeClose = false,
  onAddCard,
  onInspectCard,
  onNotify,
  onClose,
}: CardScannerModalProps) {
  const [captureMode, setCaptureMode] = useState<ScanCaptureMode>('rapid');
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [showAllPrintings, setShowAllPrintings] = useState(false);
  const [trayExpanded, setTrayExpanded] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [isBulkAdding, setIsBulkAdding] = useState(false);
  const [resolvedCard, setResolvedCard] = useState<CompactCard | null>(null);
  const [localTargetColId, setLocalTargetColId] = useState<string>('');
  const [quickColName, setQuickColName] = useState('');
  const [showQuickNewCol, setShowQuickNewCol] = useState(false);
  const [viewfinderFitMode, setViewfinderFitMode] = useState<ViewfinderFitMode>('cover');
  const [mobileResultSheetMode, setMobileResultSheetMode] =
    useState<MobileResultSheetMode>('compact');

  const effectiveTargetColId =
    targetCollectionId ||
    localTargetColId ||
    collections.find((c) => c.isDefault)?.id ||
    collections[0]?.id ||
    '';
  const activeTargetCol = collections.find((c) => c.id === effectiveTargetColId) ?? null;

  const viewfinderContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const schedulePumpRef = useRef<(() => void) | null>(null);
  const lastVideoMediaTimeRef = useRef<number>(-1);
  const latestVisualsRef = useRef<{
    frameWidth: number;
    frameHeight: number;
    quad: CardQuad | null;
    isLocked: boolean;
    needsDisambiguation: boolean;
  } | null>(null);

  const camera = useCardScannerCamera();

  const renderViewfinderOverlay = useCallback(
    (visuals: {
      frameWidth: number;
      frameHeight: number;
      quad: CardQuad | null;
      isLocked: boolean;
      needsDisambiguation: boolean;
    }) => {
      latestVisualsRef.current = visuals;
      const canvas = overlayCanvasRef.current;
      if (!canvas) return;
      const nextFit = drawViewfinderOverlayCanvas(canvas, visuals);
      setViewfinderFitMode((prev) => (prev === nextFit ? prev : nextFit));
    },
    [],
  );

  const handleLiveFrameVisuals = useCallback(
    (visuals: LiveFrameVisuals) => {
      renderViewfinderOverlay(visuals);
    },
    [renderViewfinderOverlay],
  );

  const handleWorkerFrameComplete = useCallback(() => {
    schedulePumpRef.current?.();
  }, []);

  const handleRapidAutoSave = useCallback(
    (printing: ScryfallPrintingInfo, finish: CardFinish) => {
      if (onAddPrintingToCollection && effectiveTargetColId) {
        void onAddPrintingToCollection(effectiveTargetColId, printing, finish, 1);
      }
    },
    [effectiveTargetColId, onAddPrintingToCollection],
  );

  const session = useCardScannerSession({
    soundEnabled,
    captureMode,
    onLiveFrameVisuals: handleLiveFrameVisuals,
    onFrameComplete: handleWorkerFrameComplete,
    onRapidAutoSave: handleRapidAutoSave,
  });

  const scanVideoFrameRef = useRef(session.scanVideoFrame);
  scanVideoFrameRef.current = session.scanVideoFrame;
  const scanImageFileRef = useRef(session.scanImageFile);
  scanImageFileRef.current = session.scanImageFile;
  const stopCameraRef = useRef(camera.stopCamera);
  stopCameraRef.current = camera.stopCamera;

  // Attach MediaStream to <video> element whenever stream changes & paint initial guide box
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (camera.stream) {
      video.srcObject = camera.stream;
      void video.play().catch(() => {
        // Autoplay policy handled because video is muted + playsInline
      });
      renderViewfinderOverlay({
        frameWidth: camera.resolution?.width ?? 640,
        frameHeight: camera.resolution?.height ?? 480,
        quad: null,
        isLocked: false,
        needsDisambiguation: false,
      });
    } else {
      video.srcObject = null;
      latestVisualsRef.current = null;
    }
  }, [camera.resolution?.height, camera.resolution?.width, camera.stream, renderViewfinderOverlay]);

  // Keep overlay canvas & video object-fit synchronized whenever the modal or viewport resizes
  useEffect(() => {
    if (!open || camera.state !== 'active') return;
    const container = viewfinderContainerRef.current;
    if (!container) return;

    const syncOverlayToContainer = () => {
      const visuals = latestVisualsRef.current ?? {
        frameWidth: camera.resolution?.width ?? 640,
        frameHeight: camera.resolution?.height ?? 480,
        quad: null,
        isLocked: false,
        needsDisambiguation: false,
      };
      renderViewfinderOverlay(visuals);
    };

    syncOverlayToContainer();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => {
        syncOverlayToContainer();
      });
      observer.observe(container);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', syncOverlayToContainer);
    return () => window.removeEventListener('resize', syncOverlayToContainer);
  }, [
    camera.resolution?.height,
    camera.resolution?.width,
    camera.state,
    open,
    renderViewfinderOverlay,
  ]);

  // Stop camera cleanly if modal closes
  useEffect(() => {
    if (!open) {
      stopCameraRef.current();
    }
  }, [open]);

  // Set default mobile result sheet mode whenever a new scan result arrives
  const activeResultPrimaryId = session.activeResult?.primary.scryfallId ?? null;
  useEffect(() => {
    if (!session.activeResult) {
      setMobileResultSheetMode('compact');
      return;
    }
    const nextMode = getInitialMobileResultSheetMode(captureMode, camera.state === 'active');
    setMobileResultSheetMode(nextMode);
    if (nextMode === 'expanded') {
      setTrayExpanded(false);
    }
  }, [activeResultPrimaryId, camera.state, captureMode, session.activeResult]);

  // Escape key closes modal (unless CardDetailModal is stacked above)
  useEffect(() => {
    if (!open || suppressEscapeClose) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, open, suppressEscapeClose]);

  // Paste image from clipboard anywhere while modal is open
  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void scanImageFileRef.current(blob);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open]);

  // Hardware-synced, completion-driven live frame pump (requestVideoFrameCallback + 0 ms idle wait!)
  const isLiveScanningActive =
    open &&
    camera.state === 'active' &&
    session.isWorkerReady &&
    (captureMode === 'rapid' || (captureMode === 'auto' && !session.activeResult));

  useEffect(() => {
    if (!isLiveScanningActive) {
      schedulePumpRef.current = null;
      return;
    }

    if (!scratchCanvasRef.current && typeof document !== 'undefined') {
      scratchCanvasRef.current = document.createElement('canvas');
    }

    let cancelled = false;
    let rafHandle: number | null = null;
    let rvfcHandle: number | null = null;
    let scheduled = false;

    const cancelPending = () => {
      scheduled = false;
      if (rafHandle !== null) {
        window.cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      const video = videoRef.current;
      if (rvfcHandle !== null && video && typeof video.cancelVideoFrameCallback === 'function') {
        video.cancelVideoFrameCallback(rvfcHandle);
        rvfcHandle = null;
      }
    };

    const dispatchOnce = (mediaTime?: number) => {
      if (cancelled) return;
      const video = videoRef.current;
      const canvas = scratchCanvasRef.current;
      if (!video || !canvas || video.readyState < 2 || video.videoWidth <= 0) {
        scheduleNext();
        return;
      }
      if (mediaTime !== undefined && mediaTime === lastVideoMediaTimeRef.current) {
        scheduleNext();
        return;
      }
      const sent = scanVideoFrameRef.current(video, canvas, false);
      if (sent) {
        if (mediaTime !== undefined) {
          lastVideoMediaTimeRef.current = mediaTime;
        }
      } else {
        // Worker still busy or paused; wait for next frame or completion callback
        scheduleNext();
      }
    };

    const scheduleNext = () => {
      if (cancelled || scheduled) return;
      scheduled = true;
      const video = videoRef.current;
      if (video && typeof video.requestVideoFrameCallback === 'function') {
        rvfcHandle = video.requestVideoFrameCallback((_now, meta) => {
          rvfcHandle = null;
          scheduled = false;
          dispatchOnce(meta.mediaTime);
        });
      } else {
        rafHandle = window.requestAnimationFrame(() => {
          rafHandle = null;
          scheduled = false;
          const v = videoRef.current;
          dispatchOnce(v ? v.currentTime : undefined);
        });
      }
    };

    schedulePumpRef.current = scheduleNext;
    scheduleNext();

    return () => {
      cancelled = true;
      schedulePumpRef.current = null;
      cancelPending();
    };
  }, [isLiveScanningActive]);

  // Resolve matched card in Ripple99's Commander catalog for legality, roles & Deck integration
  useEffect(() => {
    const printing = session.selectedPrinting;
    if (!printing) {
      setResolvedCard(null);
      return;
    }

    let cancelled = false;
    void resolveCards({ names: [printing.name] })
      .then((res) => {
        if (cancelled) return;
        const hit =
          res.byName[printing.name.toLowerCase()] ??
          Object.values(res.byName)[0] ??
          null;
        setResolvedCard(hit);
      })
      .catch(() => {
        if (!cancelled) setResolvedCard(null);
      });

    return () => {
      cancelled = true;
    };
  }, [resolveCards, session.selectedPrinting]);

  const compatibility = useMemo(() => {
    if (!session.selectedPrinting) return null;
    const qty = resolvedCard ? getCardQuantity(resolvedCard.id) : 0;
    return evaluateCommanderDeckCompatibility(
      resolvedCard,
      session.selectedPrinting,
      activeDeck.commanders,
      qty,
      activeDeck.lockSearchToCommanderIdentity,
    );
  }, [
    activeDeck.commanders,
    activeDeck.lockSearchToCommanderIdentity,
    getCardQuantity,
    resolvedCard,
    session.selectedPrinting,
  ]);

  const coaching = useMemo(
    () =>
      getScannerCoachingState({
        isWorkerReady: session.isWorkerReady,
        workerError: session.workerError,
        cameraState: camera.state,
        activeResult: session.activeResult,
        lastQuality: session.lastQuality,
        isProcessingStatic: session.isProcessingStatic,
        captureMode,
        lastSkipReason: session.lastSkipReason,
      }),
    [
      camera.state,
      captureMode,
      session.activeResult,
      session.isProcessingStatic,
      session.isWorkerReady,
      session.lastQuality,
      session.lastSkipReason,
      session.workerError,
    ],
  );

  const handleFileChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) {
        void session.scanImageFile(file);
      }
    },
    [session],
  );

  const handleDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setIsDragOver(false);
      const file = e.dataTransfer?.files?.[0];
      if (file && file.type.startsWith('image/')) {
        void session.scanImageFile(file);
      }
    },
    [session],
  );

  const handleSingleShotCapture = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!scratchCanvasRef.current && typeof document !== 'undefined') {
      scratchCanvasRef.current = document.createElement('canvas');
    }
    if (scratchCanvasRef.current) {
      session.scanVideoFrame(video, scratchCanvasRef.current, true);
    }
  }, [session]);

  const handleAddCurrentToDeck = useCallback(() => {
    if (!resolvedCard || !compatibility?.canAddToDeck) return;
    onAddCard(resolvedCard);
    void session.saveCurrentToSession({ alsoSaveToCollection: true });
    if (session.selectedPrinting && onAddPrintingToCollection && effectiveTargetColId) {
      void onAddPrintingToCollection(
        effectiveTargetColId,
        session.selectedPrinting,
        session.selectedFinish,
        1,
      );
    }
    onNotify?.(
      `Added ${resolvedCard.name} to "${activeDeck.name}"${
        activeTargetCol ? ` & "${activeTargetCol.name}"` : ''
      }.`,
    );
  }, [
    activeDeck.name,
    activeTargetCol,
    compatibility?.canAddToDeck,
    effectiveTargetColId,
    onAddCard,
    onAddPrintingToCollection,
    onNotify,
    resolvedCard,
    session,
  ]);

  const handleSaveAndNext = useCallback(async () => {
    const printing = session.selectedPrinting;
    const finish = session.selectedFinish;
    const saved = await session.saveCurrentToSession({ alsoSaveToCollection: true });
    if (printing && onAddPrintingToCollection && effectiveTargetColId) {
      await onAddPrintingToCollection(effectiveTargetColId, printing, finish, 1);
    }
    if (saved) {
      onNotify?.(
        activeTargetCol
          ? `Added ${saved.name} (${saved.setCode.toUpperCase()} #${saved.collectorNumber}) to "${activeTargetCol.name}".`
          : `Saved ${saved.name} (${saved.setCode.toUpperCase()} #${saved.collectorNumber}) to scan tray.`,
      );
    }
    setShowAllPrintings(false);
    session.resetScan();
  }, [
    activeTargetCol,
    effectiveTargetColId,
    onAddPrintingToCollection,
    onNotify,
    session,
  ]);

  const handleToggleAllPrintings = useCallback(() => {
    setShowAllPrintings((prev) => {
      const next = !prev;
      if (next && session.allPrintings.length === 0 && !session.isLoadingAllPrintings) {
        void session.loadAllPrintings();
      }
      return next;
    });
  }, [session]);

  const handleAddAllLegalToDeck = useCallback(async () => {
    const legalRows = session.scanHistory.filter((r) => r.commanderLegal);
    if (legalRows.length === 0) return;

    setIsBulkAdding(true);
    try {
      const names = Array.from(new Set(legalRows.map((r) => r.name)));
      const resolved = await resolveCards({ names });
      let added = 0;
      let skipped = 0;
      for (const row of legalRows) {
        const card = resolved.byName[row.name.toLowerCase()];
        if (!card) {
          skipped++;
          continue;
        }
        const check = evaluateCommanderDeckCompatibility(
          card,
          { commanderLegal: true },
          activeDeck.commanders,
          getCardQuantity(card.id),
          activeDeck.lockSearchToCommanderIdentity,
        );
        if (!check.canAddToDeck) {
          skipped++;
          continue;
        }
        onAddCard(card);
        added++;
      }
      if (added > 0) {
        onNotify?.(
          `Added ${added} scanned ${added === 1 ? 'card' : 'cards'} to "${activeDeck.name}"${
            skipped > 0 ? ` (${skipped} skipped by Commander rules)` : ''
          }.`,
        );
      } else {
        onNotify?.('No eligible cards could be added to the active deck.', true);
      }
    } finally {
      setIsBulkAdding(false);
    }
  }, [
    activeDeck.commanders,
    activeDeck.lockSearchToCommanderIdentity,
    activeDeck.name,
    getCardQuantity,
    onAddCard,
    onNotify,
    resolveCards,
    session.scanHistory,
  ]);

  const handleCopySessionText = useCallback(async () => {
    const text = formatScanHistoryAsText(session.scanHistory);
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedText(true);
      window.setTimeout(() => setCopiedText(false), 1800);
      onNotify?.('Copied scanned cards with set & finish tags.');
    } catch {
      onNotify?.('Clipboard access unavailable in this browser.', true);
    }
  }, [onNotify, session.scanHistory]);

  const handleDownloadCsv = useCallback(() => {
    const csv = formatScanHistoryAsCsv(session.scanHistory);
    if (!csv) return;
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = `ripple99-scanned-cards-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      onNotify?.('Downloaded scanned cards CSV.');
    } finally {
      URL.revokeObjectURL(url);
    }
  }, [onNotify, session.scanHistory]);

  if (!open) return null;

  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

  const isManifestMissingError =
    isLocalHost &&
    Boolean(session.workerError) &&
    (session.workerError?.includes('404') ||
      session.workerError?.toLowerCase().includes('not available') ||
      session.workerError?.toLowerCase().includes('manifest'));

  const hasMobileResult = Boolean(session.activeResult && session.selectedPrinting);
  const isMobileResultExpanded = hasMobileResult && mobileResultSheetMode === 'expanded';
  const isCameraActive = camera.state === 'active';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="MTG Card Scanner"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragOver(true);
      }}
      onDragLeave={() => setIsDragOver(false)}
      onDrop={handleDrop}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-0 backdrop-blur-sm md:p-4 lg:p-5 xl:p-6 md:short:p-1.5 compact-h:p-0"
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileChange}
        className="hidden"
      />

      <div
        data-testid="card-scanner-dialog"
        className={`relative flex h-[100dvh] max-h-[100dvh] w-full flex-col overflow-hidden bg-slate-950 shadow-2xl transition max-md:pt-[env(safe-area-inset-top)] md:h-[min(94dvh,1120px)] md:max-h-[96dvh] md:max-w-[1840px] md:rounded-2xl md:border lg:h-[min(92dvh,1120px)] md:short:h-[96dvh] compact-h:h-[100dvh] compact-h:max-h-[100dvh] compact-h:rounded-none compact-h:border-0 ${
          isDragOver ? 'md:border-amber-400 md:ring-2 md:ring-amber-400/40' : 'md:border-slate-800'
        }`}
      >
        {/* Top Modal Header Bar (single-row on mobile, expanded controls on md+) */}
        <header className="flex shrink-0 items-center justify-between gap-1.5 border-b border-slate-800 bg-slate-900/80 px-2.5 py-2 md:gap-2 md:px-4 md:py-2.5 xl:px-5 short:py-1.5">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 md:flex-wrap">
            <div className="mr-0.5 hidden h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400 ring-1 ring-amber-500/35 md:flex">
              <ScanLine className="h-4 w-4" />
            </div>
            <span className="mr-1.5 hidden text-sm font-bold tracking-tight text-slate-100 lg:inline">
              Card Scanner
            </span>

            {isCameraActive && camera.torchSupported && (
              <button
                type="button"
                onClick={() => void camera.toggleTorch()}
                title={camera.torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
                className={`hidden h-8 items-center gap-1 rounded-lg border px-2 text-xs font-semibold transition md:inline-flex ${
                  camera.torchEnabled
                    ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                }`}
              >
                {camera.torchEnabled ? (
                  <Flashlight className="h-3.5 w-3.5" />
                ) : (
                  <FlashlightOff className="h-3.5 w-3.5" />
                )}
                <span>Light</span>
              </button>
            )}

            {isCameraActive && camera.devices.length >= 2 && (
              <button
                type="button"
                onClick={() => void camera.switchCamera()}
                title="Switch camera lens"
                className="hidden h-8 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs font-semibold text-slate-300 hover:border-slate-500 hover:text-white md:inline-flex"
              >
                <SwitchCamera className="h-3.5 w-3.5" />
                <span>Switch</span>
              </button>
            )}

            {/* Optional Set Lock Filter (restricts search to 1 set for < 0.2 ms matching) */}
            {session.isWorkerReady && session.availableSets.length > 0 && (
              <select
                aria-label="Lock scanner to a specific set"
                data-testid="scanner-set-lock-select"
                value={session.lockedSetCode ?? ''}
                onChange={(e) => session.setLockedSetCode(e.target.value || null)}
                title="Lock to one set when scanning bulk from a single expansion"
                className={`h-8 min-w-0 max-w-[110px] shrink truncate rounded-lg border px-2 text-xs font-semibold outline-none transition min-[400px]:max-w-[140px] sm:max-w-[175px] xl:max-w-[220px] ${
                  session.lockedSetCode
                    ? 'border-amber-400/60 bg-amber-500/15 text-amber-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
                }`}
              >
                <option value="">All Sets</option>
                {session.availableSets.map((s) => (
                  <option key={s.setCode} value={s.setCode.toLowerCase()}>
                    {s.setCode.toUpperCase()} · {s.setName}
                  </option>
                ))}
              </select>
            )}

            {/* Rapid / Auto / Single-Shot Capture Mode Toggle */}
            <button
              type="button"
              data-testid="scanner-capture-mode-toggle"
              onClick={() =>
                setCaptureMode((m) =>
                  m === 'rapid' ? 'auto' : m === 'auto' ? 'single' : 'rapid',
                )
              }
              title={
                captureMode === 'rapid'
                  ? 'Rapid Scan: continuous hands-free scanning (tap to switch to Auto)'
                  : captureMode === 'auto'
                    ? 'Auto-Scan: locks and pauses on each card (tap to switch to Single-Shot)'
                    : 'Single-Shot: manual capture button (tap to switch to Rapid)'
              }
              className={`inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border px-2 text-xs font-semibold transition sm:px-2.5 ${
                captureMode === 'rapid'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                  : captureMode === 'auto'
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                    : 'border-slate-700 bg-slate-900 text-slate-300'
              }`}
            >
              {captureMode === 'rapid' && <Zap className="h-3.5 w-3.5 text-emerald-300" />}
              {captureMode === 'rapid'
                ? 'Rapid'
                : captureMode === 'auto'
                  ? 'Auto'
                  : 'Single'}
            </button>

            <button
              type="button"
              onClick={() => setSoundEnabled((s) => !s)}
              aria-label={soundEnabled ? 'Mute scan sound' : 'Enable scan sound'}
              title={soundEnabled ? 'Sound & haptics on' : 'Sound & haptics muted'}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500 hover:text-white"
            >
              {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            </button>

            <button
              type="button"
              disabled={!session.isWorkerReady}
              onClick={() => fileInputRef.current?.click()}
              aria-label="Upload card photo"
              title="Upload card photo from device"
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs font-semibold text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200 disabled:opacity-50 sm:px-2.5"
            >
              <ImagePlus className="h-3.5 w-3.5 text-amber-400" />
              <span className="hidden sm:inline">Upload</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close card scanner"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-700 bg-slate-900 text-slate-300 hover:border-rose-400/50 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        {/* Target Collection Bar (compact single-row on mobile) */}
        {collections.length > 0 && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/50 px-2.5 py-1.5 text-xs md:flex-wrap md:px-4 md:py-2 xl:px-5 short:py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 md:flex-initial md:flex-wrap md:gap-2">
              {(!showQuickNewCol || !onCreateQuickCollection) && (
                <>
                  <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold text-slate-300">
                    <BookMarked className="h-3.5 w-3.5 text-amber-400" />
                    <span className="hidden sm:inline">Save scanned cards to:</span>
                  </span>
                  <select
                    aria-label="Target collection for scanned cards"
                    data-testid="scanner-target-collection-select"
                    value={effectiveTargetColId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setLocalTargetColId(id);
                      onSelectTargetCollection?.(id);
                    }}
                    className="min-w-0 flex-1 truncate rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs font-semibold text-amber-200 outline-none focus:border-amber-400 sm:max-w-[260px] sm:flex-initial sm:px-2.5 lg:max-w-[320px]"
                  >
                    {collections.map((col) => (
                      <option key={col.id} value={col.id}>
                        {col.name} ({col.totalCards})
                      </option>
                    ))}
                  </select>

                  {onCreateQuickCollection && (
                    <button
                      type="button"
                      onClick={() => setShowQuickNewCol(true)}
                      aria-label="New Collection"
                      title="Create new collection"
                      className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2 text-[11px] font-semibold text-slate-300 hover:border-amber-400/50 hover:text-amber-200"
                    >
                      <Plus className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                      <span className="hidden sm:inline">New Collection</span>
                    </button>
                  )}
                </>
              )}

              {showQuickNewCol && onCreateQuickCollection && (
                <div className="flex min-w-0 flex-1 items-center gap-1 sm:flex-initial">
                  <input
                    type="text"
                    value={quickColName}
                    onChange={(e) => setQuickColName(e.target.value)}
                    placeholder="Collection name..."
                    className="min-w-0 flex-1 rounded-lg border border-amber-500/45 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none sm:w-40 sm:flex-initial"
                  />
                  <button
                    type="button"
                    disabled={!quickColName.trim()}
                    onClick={() => {
                      const trimmed = quickColName.trim();
                      if (!trimmed) return;
                      void onCreateQuickCollection(trimmed).then((created) => {
                        setLocalTargetColId(created.id);
                        onSelectTargetCollection?.(created.id);
                        setQuickColName('');
                        setShowQuickNewCol(false);
                      });
                    }}
                    className="shrink-0 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 disabled:opacity-40"
                  >
                    Create
                  </button>
                  <button
                    type="button"
                    aria-label="Cancel new collection"
                    onClick={() => {
                      setShowQuickNewCol(false);
                      setQuickColName('');
                    }}
                    className="shrink-0 rounded-lg border border-slate-700 px-1.5 py-1 text-[11px] text-slate-400 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>

            {activeTargetCol && !showQuickNewCol && (
              <span className="shrink-0 font-mono text-[11px] text-emerald-300">
                ${activeTargetCol.estimatedUsd.toFixed(2)}
                <span className="hidden sm:inline"> USD · {activeTargetCol.totalCards} cards</span>
              </span>
            )}
          </div>
        )}

        {/* One-Time Offline Index Sync Progress / Error Banner */}
        {!session.isWorkerReady && (
          <div className="shrink-0 border-b border-slate-800 bg-slate-900/60 px-3 py-2 md:px-4 md:py-2.5 xl:px-5 short:py-1.5">
            {session.workerError ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-start gap-2 text-rose-200">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <div className="space-y-1">
                    <p className="font-semibold">{session.workerError}</p>
                    {isManifestMissingError && (
                      <p className="text-[11px] text-slate-300">
                        Running locally? Build a local dev index with{' '}
                        <code className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-amber-300">
                          npm run build:scanner -- --limit=50
                        </code>{' '}
                        then click Retry.
                      </p>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => session.retryInit(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 px-3 py-1 font-semibold text-rose-100 ring-1 ring-rose-400/40 hover:bg-rose-500/30"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </button>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-200">
                    {session.assetProgress.message}
                  </span>
                  <span className="font-mono text-[11px] text-amber-300">
                    {session.assetProgress.progressPercent}%
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-amber-400 transition-all duration-200"
                    style={{ width: `${session.assetProgress.progressPercent}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Main Scanner Body: Full-height viewfinder + bottom sheet on mobile; 2-column grid on md+ */}
        <div
          data-testid="scanner-workspace-grid"
          className="relative flex min-h-0 flex-1 flex-col overflow-hidden md:grid md:grid-cols-[minmax(0,1.05fr)_minmax(320px,0.95fr)] md:gap-4 md:p-4 lg:grid-cols-[minmax(0,1.15fr)_minmax(380px,0.85fr)] xl:grid-cols-[minmax(0,1.25fr)_minmax(440px,560px)] xl:gap-5 xl:p-5 2xl:grid-cols-[minmax(0,1.3fr)_minmax(480px,620px)] md:short:gap-2.5 md:short:p-2.5"
        >
          {/* Left Column (Full-Bleed Viewfinder on Mobile) */}
          <div className="flex min-h-0 flex-1 flex-col">
            <div
              ref={viewfinderContainerRef}
              data-testid="scanner-viewfinder-frame"
              className="relative h-full min-h-0 w-full flex-1 overflow-hidden bg-slate-950 md:rounded-2xl md:border md:border-slate-800"
            >
              {isCameraActive ? (
                <>
                  <video
                    ref={videoRef}
                    playsInline
                    muted
                    autoPlay
                    className={`h-full w-full ${
                      viewfinderFitMode === 'contain' ? 'object-contain' : 'object-cover'
                    }`}
                  />
                  <canvas
                    ref={overlayCanvasRef}
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 h-full w-full"
                  />

                  {/* Top Live Coaching Pill */}
                  <div className="pointer-events-none absolute inset-x-0 top-2.5 flex justify-center px-14 md:px-3 xl:top-3.5 short:top-2">
                    <span
                      className={`max-w-full truncate rounded-full border px-3 py-1 text-xs font-semibold shadow-lg backdrop-blur xl:px-3.5 xl:py-1.5 xl:text-sm ${
                        coaching.tone === 'emerald'
                          ? 'border-emerald-400/60 bg-emerald-950/85 text-emerald-200'
                          : coaching.tone === 'amber'
                            ? 'border-amber-400/60 bg-amber-950/85 text-amber-200'
                            : coaching.tone === 'rose'
                              ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
                              : 'border-slate-700/80 bg-slate-950/80 text-slate-200'
                      }`}
                    >
                      {coaching.message}
                    </span>
                  </div>

                  {/* Mobile Floating Camera Lens & Flashlight Controls */}
                  {(camera.torchSupported || camera.devices.length >= 2) && (
                    <div className="absolute right-2.5 top-2.5 flex flex-col gap-2 md:hidden">
                      {camera.torchSupported && (
                        <button
                          type="button"
                          onClick={() => void camera.toggleTorch()}
                          aria-label={camera.torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
                          className={`flex h-10 w-10 items-center justify-center rounded-full border shadow-lg backdrop-blur transition ${
                            camera.torchEnabled
                              ? 'border-amber-400 bg-amber-500/25 text-amber-200'
                              : 'border-slate-700/80 bg-slate-950/75 text-slate-200'
                          }`}
                        >
                          {camera.torchEnabled ? (
                            <Flashlight className="h-4 w-4" />
                          ) : (
                            <FlashlightOff className="h-4 w-4" />
                          )}
                        </button>
                      )}
                      {camera.devices.length >= 2 && (
                        <button
                          type="button"
                          onClick={() => void camera.switchCamera()}
                          aria-label="Switch camera lens"
                          className="flex h-10 w-10 items-center justify-center rounded-full border border-slate-700/80 bg-slate-950/75 text-slate-200 shadow-lg backdrop-blur transition hover:border-slate-500"
                        >
                          <SwitchCamera className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  )}

                  {/* Bottom Viewfinder Controls */}
                  <div className="absolute inset-x-0 bottom-3 flex items-center justify-center gap-2 px-3 xl:bottom-3.5 short:bottom-2">
                    {captureMode === 'single' && !session.activeResult && (
                      <button
                        type="button"
                        disabled={!session.isWorkerReady}
                        onClick={handleSingleShotCapture}
                        className="inline-flex min-h-[42px] items-center gap-2 rounded-full bg-amber-500 px-5 py-2 text-xs font-bold text-slate-950 shadow-lg transition hover:bg-amber-400 disabled:opacity-50 md:min-h-0 md:px-4"
                      >
                        <Camera className="h-4 w-4" />
                        Capture Card
                      </button>
                    )}

                    {session.activeResult && captureMode === 'rapid' && (
                      <button
                        type="button"
                        data-testid="scanner-rapid-rescan-button"
                        onClick={() => {
                          session.rearmRapidScan();
                        }}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-emerald-400/50 bg-slate-950/90 px-4 py-1.5 text-xs font-semibold text-emerald-200 shadow-lg hover:border-emerald-300 hover:bg-emerald-950/80 md:min-h-0"
                      >
                        <Plus className="h-3.5 w-3.5 text-emerald-300" />
                        Scan Same Card Again
                      </button>
                    )}

                    {session.activeResult && captureMode !== 'rapid' && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowAllPrintings(false);
                          session.resetScan();
                        }}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-slate-700 bg-slate-950/90 px-4 py-1.5 text-xs font-semibold text-slate-100 shadow-lg hover:border-amber-400 md:min-h-0"
                      >
                        <RefreshCw className="h-3.5 w-3.5 text-amber-400" />
                        Scan Another Card
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <ScannerPermissionCard
                  cameraState={camera.state}
                  cameraSupported={camera.capabilities.canUseLiveCamera}
                  errorMessage={camera.errorMessage}
                  isWorkerReady={session.isWorkerReady}
                  onEnableCamera={() => void camera.startCamera()}
                  onTriggerUpload={() => fileInputRef.current?.click()}
                />
              )}

              {session.isProcessingStatic && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-950/75 backdrop-blur-xs">
                  <Loader2 className="h-7 w-7 animate-spin text-amber-400" />
                  <span className="text-xs font-semibold text-slate-200">
                    Analyzing card artwork &amp; set...
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Mobile Compact Docked Result Bar (Rapid live mode default) */}
          {session.activeResult && session.selectedPrinting && !isMobileResultExpanded && (
            <ScannerMobileCompactResultBar
              result={session.activeResult}
              selectedPrinting={session.selectedPrinting}
              selectedFinish={session.selectedFinish}
              compatibility={compatibility}
              onExpand={() => {
                setTrayExpanded(false);
                setMobileResultSheetMode('expanded');
              }}
              onAddToDeck={handleAddCurrentToDeck}
              onDismiss={() => {
                setShowAllPrintings(false);
                session.resetScan();
              }}
            />
          )}

          {/* Mobile Backdrop Scrim behind Expanded Result Sheet */}
          {isMobileResultExpanded && isCameraActive && (
            <div
              aria-hidden="true"
              onClick={() => setMobileResultSheetMode('compact')}
              className="absolute inset-0 z-10 bg-slate-950/60 backdrop-blur-[1px] md:hidden"
            />
          )}

          {/* Right Column (Desktop Side Panel + Mobile Expandable Bottom Sheet) */}
          <div
            data-testid="scanner-result-container"
            className={`@container min-h-0 flex-col md:static md:z-auto md:flex md:h-full md:max-h-none md:rounded-none md:border-0 md:bg-transparent md:shadow-none ${
              isMobileResultExpanded
                ? isCameraActive
                  ? 'absolute inset-x-0 bottom-0 z-20 flex max-h-[86%] overflow-hidden rounded-t-2xl border-t border-slate-700 bg-slate-950 shadow-2xl'
                  : 'absolute inset-0 z-20 flex overflow-hidden bg-slate-950'
                : 'hidden md:flex'
            }`}
          >
            {/* Mobile Sheet Header Bar (Collapse back to camera or return to upload) */}
            {isMobileResultExpanded && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/95 px-3 py-2 md:hidden">
                <div className="flex items-center gap-2">
                  <div className="h-1 w-7 rounded-full bg-slate-700" aria-hidden="true" />
                  <span className="text-xs font-bold text-slate-200">Scan Result</span>
                </div>
                {isCameraActive ? (
                  <button
                    type="button"
                    onClick={() => setMobileResultSheetMode('compact')}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:border-amber-400/50"
                  >
                    <ChevronDown className="h-3.5 w-3.5 text-amber-400" />
                    Camera
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setShowAllPrintings(false);
                      session.resetScan();
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:border-amber-400/50"
                  >
                    <RefreshCw className="h-3.5 w-3.5 text-amber-400" />
                    Scan Another
                  </button>
                )}
              </div>
            )}

            <ScannerResultPanel
              result={session.activeResult}
              selectedPrinting={session.selectedPrinting}
              selectedFinish={session.selectedFinish}
              isHydratingLivePrice={session.isHydratingLivePrice}
              resolvedCard={resolvedCard}
              compatibility={compatibility}
              allPrintings={session.allPrintings}
              isLoadingAllPrintings={session.isLoadingAllPrintings}
              allPrintingsError={session.allPrintingsError}
              showAllPrintings={showAllPrintings}
              activeDeckName={activeDeck.name}
              targetCollectionName={activeTargetCol?.name}
              onSelectFinish={session.setSelectedFinish}
              onSelectCandidate={(cand) => {
                setShowAllPrintings(false);
                session.selectCandidatePrinting(cand);
              }}
              onSelectFullPrinting={(printing) => {
                setShowAllPrintings(false);
                session.selectFullPrinting(printing);
              }}
              onToggleAllPrintings={handleToggleAllPrintings}
              onAddToDeck={handleAddCurrentToDeck}
              onSaveToSessionAndNext={() => void handleSaveAndNext()}
              onInspectCard={
                onInspectCard && resolvedCard
                  ? () => onInspectCard(resolvedCard)
                  : undefined
              }
              onScanNext={() => {
                setShowAllPrintings(false);
                session.resetScan();
              }}
            />
          </div>
        </div>

        {/* Collapsible Rapid-Fire Session Tray */}
        <ScannerSessionTray
          records={session.scanHistory}
          expanded={trayExpanded}
          copiedFeedback={copiedText}
          isBulkAdding={isBulkAdding}
          onToggleExpanded={() =>
            setTrayExpanded((prev) => {
              const next = !prev;
              if (next) setMobileResultSheetMode('compact');
              return next;
            })
          }
          onUpdateQuantity={(id, nextQty) => void session.updateHistoryQuantity(id, nextQty)}
          onAddAllLegalToDeck={() => void handleAddAllLegalToDeck()}
          onCopyText={() => void handleCopySessionText()}
          onDownloadCsv={handleDownloadCsv}
          onClearSession={() => void session.clearHistory()}
        />
      </div>
    </div>
  );
}

export default CardScannerModal;
