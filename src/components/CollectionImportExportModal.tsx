import {
  Check,
  Cloud,
  Copy,
  Download,
  FileUp,
  Link2,
  Loader2,
  RefreshCw,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { buildSharedCollectionUrl } from '../cloud/validation.js';
import {
  exportCollectionToCsv,
  exportCollectionToText,
  resolveCollectionImport,
} from '../collections/collectionImportExport.js';
import type { UpsertCollectionItemInput } from '../db/collectionDb.js';
import type { CompactCard } from '../types/card.js';
import type { CloudUser, DeckVisibility } from '../types/cloud.js';
import type { CollectionItemRecord, CollectionRecord } from '../types/collection.js';
import { SubmenuDialog } from './SubmenuDialog.js';

export type CollectionModalTab = 'import' | 'export' | 'share';

export interface CollectionImportExportModalProps {
  open: boolean;
  initialTab: CollectionModalTab;
  collection: CollectionRecord | null;
  items: readonly CollectionItemRecord[];
  cloudUser?: CloudUser | null;
  isCloudConfigured?: boolean;
  isCloudSyncing?: boolean;
  resolveCardsByNames: (names: string[]) => Promise<Record<string, CompactCard>>;
  onImportItems: (collectionId: string, items: readonly UpsertCollectionItemInput[]) => Promise<number>;
  onChangeVisibility?: (collectionId: string, visibility: DeckVisibility) => Promise<void>;
  onSyncNow?: () => Promise<void>;
  onOpenAuth?: () => void;
  onClose: () => void;
}

export function CollectionImportExportModal({
  open,
  initialTab,
  collection,
  items,
  cloudUser = null,
  isCloudConfigured = true,
  isCloudSyncing = false,
  resolveCardsByNames,
  onImportItems,
  onChangeVisibility,
  onSyncNow,
  onOpenAuth,
  onClose,
}: CollectionImportExportModalProps) {
  const [tab, setTab] = useState<CollectionModalTab>(initialTab);
  const [importText, setImportText] = useState('');
  const [isImporting, setIsImporting] = useState(false);
  const [importSummary, setImportSummary] = useState<{
    totalCards: number;
    printingMatched: number;
    source: string;
    missingNames: string[];
  } | null>(null);
  const [exportFormat, setExportFormat] = useState<'csv' | 'text'>('csv');
  const [copiedKey, setCopiedKey] = useState<'export' | 'share' | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setImportSummary(null);
      setCopiedKey(null);
    }
  }, [initialTab, open]);

  const exportedContent = useMemo(() => {
    if (!open) return '';
    return exportFormat === 'csv'
      ? exportCollectionToCsv(items)
      : exportCollectionToText(items, collection);
  }, [collection, exportFormat, items, open]);

  const shareUrl = useMemo(() => {
    if (!open || !collection || typeof window === 'undefined') return '';
    try {
      return buildSharedCollectionUrl(window.location.origin, window.location.pathname, collection.id);
    } catch {
      return '';
    }
  }, [collection, open]);

  if (!open) return null;

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setImportText(reader.result);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleImport = async () => {
    if (!collection || !importText.trim() || isImporting) return;
    setIsImporting(true);
    setImportSummary(null);
    try {
      const resolved = await resolveCollectionImport(importText, {
        resolveCardsByNames,
      });
      if (resolved.items.length > 0) {
        await onImportItems(collection.id, resolved.items);
      }
      setImportSummary({
        totalCards: resolved.totalCards,
        printingMatched: resolved.printingMatchedCount,
        source: resolved.detectedSource ?? resolved.format,
        missingNames: resolved.missingNames,
      });
    } finally {
      setIsImporting(false);
    }
  };

  const copyText = async (value: string, key: 'export' | 'share') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleDownloadExport = () => {
    const ext = exportFormat === 'csv' ? 'csv' : 'txt';
    const mime = exportFormat === 'csv' ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8';
    const blob = new Blob([exportedContent], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName =
      (collection?.name ?? 'ripple99-collection')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'collection';
    a.download = `${safeName}.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const activeVis: DeckVisibility = collection?.visibility ?? 'private';
  const isVerified = Boolean(cloudUser?.emailVerified);
  const isShareable = activeVis === 'link' || activeVis === 'public' || activeVis === 'friends';

  return (
    <SubmenuDialog
      open={open}
      onClose={onClose}
      size="md"
      heightMode="workspace"
      ariaLabel="Collection Import, Export & Sharing"
    >
      {/* Header */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-3 sm:px-6 sm:py-3.5 short:py-2.5">
        <div className="flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-950 p-1 text-xs">
          {(
            [
              { id: 'import', label: 'Import CSV / Text', icon: Upload },
              { id: 'export', label: 'Export', icon: Download },
              { id: 'share', label: 'Share & Visibility', icon: Link2 },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-semibold transition ${
                  tab === t.id
                    ? 'bg-amber-500/20 text-amber-200 ring-1 ring-amber-400/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close collection modal"
          className="rounded-lg border border-slate-700 bg-slate-950 p-1.5 text-slate-400 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div
        className={`min-h-0 flex-1 overscroll-contain p-4 text-xs sm:p-6 ${
          tab === 'import' || tab === 'export'
            ? 'flex flex-col overflow-y-auto md:overflow-hidden'
            : 'overflow-y-auto'
        }`}
      >
        {tab === 'import' && (
          <div className="flex min-h-0 flex-1 flex-col">
            {!collection ? (
              <p className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-amber-200">
                Select a specific collection first to import cards into it.
              </p>
            ) : (
              <div className="grid min-h-0 flex-1 gap-5 lg:grid-cols-[1fr_300px]">
                <div className="flex min-h-0 flex-col gap-2.5">
                  <div>
                    <h3 className="text-sm font-bold text-slate-100">
                      Import into &ldquo;{collection.name}&rdquo;
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      Supports ManaBox, Moxfield, Archidekt, Dragon Shield CSVs, or plain-text lists.
                    </p>
                  </div>

                  <textarea
                    value={importText}
                    onChange={(e) => setImportText(e.target.value)}
                    rows={10}
                    placeholder={`Paste CSV or plain text, e.g.:\n2 Sol Ring (CMM) 410 *F*\n1 Rhystic Study (WOT) 25\n4 Lightning Bolt`}
                    className="min-h-[260px] w-full flex-1 resize-none rounded-xl border border-slate-700 bg-slate-950 p-3.5 font-mono text-xs leading-relaxed text-slate-200 placeholder-slate-600 outline-none focus:border-amber-400"
                  />
                </div>

                <div className="flex flex-col gap-3">
                  <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4">
                    <h4 className="font-bold text-slate-100">Upload or Paste</h4>
                    <p className="text-[11px] leading-relaxed text-slate-400">
                      Load a `.csv` or `.txt` export file directly, or paste lines into the editor on the left. Set codes, collector numbers, and foil markers are matched automatically.
                    </p>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".csv,.txt,text/csv,text/plain"
                      onChange={handleFileChange}
                      className="hidden"
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 font-semibold text-slate-200 hover:border-amber-400/60 hover:text-amber-200"
                    >
                      <FileUp className="h-3.5 w-3.5 text-amber-400" />
                      Upload .csv / .txt
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={!importText.trim() || isImporting}
                    onClick={() => void handleImport()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-amber-500 px-4 py-2.5 font-bold text-slate-950 transition hover:bg-amber-400 disabled:opacity-50"
                  >
                    {isImporting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Resolving Cards &amp; Printings...
                      </>
                    ) : (
                      <>
                        <Upload className="h-4 w-4" />
                        Import Into {collection.name}
                      </>
                    )}
                  </button>

                  {importSummary && (
                    <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3.5 text-[11px]">
                      <p className="font-semibold text-emerald-200">
                        Imported {importSummary.totalCards.toLocaleString()} cards (format:{' '}
                        {importSummary.source}
                        {importSummary.printingMatched > 0
                          ? ` · ${importSummary.printingMatched} exact printings matched`
                          : ''}
                        ).
                      </p>
                      {importSummary.missingNames.length > 0 && (
                        <p className="mt-1.5 text-amber-300">
                          Unrecognized ({importSummary.missingNames.length}):{' '}
                          {importSummary.missingNames.slice(0, 10).join(', ')}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {tab === 'export' && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5">
                <button
                  type="button"
                  onClick={() => setExportFormat('csv')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    exportFormat === 'csv'
                      ? 'bg-amber-500/20 text-amber-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  CSV (ManaBox / Moxfield)
                </button>
                <button
                  type="button"
                  onClick={() => setExportFormat('text')}
                  className={`rounded-md px-2.5 py-1 font-semibold ${
                    exportFormat === 'text'
                      ? 'bg-amber-500/20 text-amber-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Plain Text
                </button>
              </div>
              <span className="font-mono text-[11px] text-slate-400">
                {items.length.toLocaleString()} entries
              </span>
            </div>

            <textarea
              readOnly
              rows={11}
              value={exportedContent}
              className={`min-h-[260px] w-full flex-1 resize-none rounded-xl border border-slate-800 bg-slate-950 p-3.5 font-mono text-xs leading-relaxed text-slate-300 outline-none ${
                exportFormat === 'csv' ? 'overflow-x-auto whitespace-pre' : ''
              }`}
            />

            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => void copyText(exportedContent, 'export')}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 font-semibold text-slate-200 hover:border-amber-400/50"
              >
                {copiedKey === 'export' ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-400" />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copy to Clipboard
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleDownloadExport}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2.5 font-bold text-slate-950 hover:bg-amber-400"
              >
                <Download className="h-3.5 w-3.5" />
                Download .{exportFormat === 'csv' ? 'csv' : 'txt'}
              </button>
            </div>
          </div>
        )}

        {tab === 'share' && (
          <div className="space-y-4">
            {!collection ? (
              <p className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-amber-200">
                Select a specific collection (such as a Trade Binder) to configure visibility and sharing.
              </p>
            ) : !cloudUser ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-5">
                <p className="max-w-lg text-xs leading-relaxed text-slate-300">
                  {isCloudConfigured
                    ? 'Sign in to sync your collections across devices and share trade binders or wishlists with friends or via short link.'
                    : 'Cloud accounts are not configured in this build. You can still export CSV or text above.'}
                </p>
                {onOpenAuth && isCloudConfigured && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenAuth();
                    }}
                    className="rounded-xl bg-amber-500 px-4 py-2 font-bold text-slate-950 hover:bg-amber-400"
                  >
                    Sign In
                  </button>
                )}
              </div>
            ) : !isVerified ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 p-5">
                <p className="text-amber-200">
                  Verify your email address before sharing collections online.
                </p>
                {onOpenAuth && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenAuth();
                    }}
                    className="rounded-xl bg-amber-500 px-4 py-2 font-bold text-slate-950 hover:bg-amber-400"
                  >
                    Verify Account
                  </button>
                )}
              </div>
            ) : (
              <div className="grid items-start gap-4 lg:grid-cols-2">
                <div className="space-y-3 rounded-xl border border-sky-500/35 bg-sky-950/20 p-5">
                  <div className="flex items-center gap-2">
                    <Cloud className="h-4 w-4 text-sky-400" />
                    <h3 className="text-sm font-bold text-sky-100">
                      Visibility for &ldquo;{collection.name}&rdquo;
                    </h3>
                  </div>

                  <p className="text-xs leading-relaxed text-slate-300">
                    Control who can view this collection or trade binder online. Private collections stay strictly on your account.
                  </p>

                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { id: 'private', label: 'Private (Only Me)' },
                        { id: 'friends', label: 'Friends Only' },
                        { id: 'link', label: 'Unlisted Link' },
                        { id: 'public', label: 'Public' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => void onChangeVisibility?.(collection.id, opt.id)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                          activeVis === opt.id
                            ? 'bg-sky-500 text-slate-950'
                            : 'border border-slate-700 bg-slate-900 text-slate-200 hover:border-sky-400/60'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-3 rounded-xl border border-slate-800 bg-slate-950/70 p-5">
                  <h3 className="text-sm font-bold text-slate-100">Share Link &amp; Sync</h3>
                  {isShareable && shareUrl ? (
                    <div className="space-y-2.5">
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          readOnly
                          value={shareUrl}
                          aria-label="Shared collection URL"
                          className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-[11px] text-slate-200 outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void copyText(shareUrl, 'share')}
                          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 font-semibold text-slate-950 hover:bg-sky-400"
                        >
                          {copiedKey === 'share' ? (
                            <>
                              <Check className="h-3.5 w-3.5" />
                              Copied
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" />
                              Copy Link
                            </>
                          )}
                        </button>
                      </div>

                      {collection.syncStatus !== 'synced' && onSyncNow && (
                        <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
                          <span>Changes are waiting to sync to cloud.</span>
                          <button
                            type="button"
                            disabled={isCloudSyncing}
                            onClick={() => void onSyncNow()}
                            className="inline-flex items-center gap-1 rounded-md bg-amber-500 px-2.5 py-1 font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                          >
                            <RefreshCw className={`h-3 w-3 ${isCloudSyncing ? 'animate-spin' : ''}`} />
                            {isCloudSyncing ? 'Syncing...' : 'Sync Now'}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs leading-relaxed text-slate-400">
                      Choose <strong className="text-slate-200">Friends Only</strong>,{' '}
                      <strong className="text-slate-200">Unlisted Link</strong>, or{' '}
                      <strong className="text-slate-200">Public</strong> to generate a shareable link.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </SubmenuDialog>
  );
}
