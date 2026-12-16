import {
  ArrowRightLeft,
  BookMarked,
  Check,
  ChevronLeft,
  ChevronRight,
  Crown,
  Filter,
  FolderPlus,
  Layers,
  Link2,
  Loader2,
  Minus,
  Pencil,
  Plus,
  RefreshCw,
  ScanLine,
  Search,
  Settings2,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type {
  CreateCollectionInput,
  UpdateCollectionItemPatch,
  UpdateCollectionMetadataPatch,
  UpsertCollectionItemInput,
} from '../db/collectionDb.js';
import {
  buildScryfallImageUrlFromId,
  scryfallPrintingsClient,
  selectPriceForFinish,
} from '../scanner/printingsService.js';
import type { CompactCard } from '../types/card.js';
import type { CloudUser, DeckVisibility } from '../types/cloud.js';
import {
  ALL_OWNED_COLLECTION_ID,
  COLLECTION_KIND_META,
  VALID_COLLECTION_KINDS,
  type CloudCollectionRecord,
  type CollectionItemRecord,
  type CollectionKind,
  type CollectionRecord,
  type CollectionSummaryStats,
} from '../types/collection.js';
import type { CardFinish, ScryfallPrintingInfo } from '../types/scanner.js';
import { DEFAULT_SEARCH_FILTER, type SearchFilter, type SearchResponsePayload } from '../types/search.js';
import {
  CollectionImportExportModal,
  type CollectionModalTab,
} from './CollectionImportExportModal.js';

export type CollectionSortOption =
  | 'value-desc'
  | 'value-asc'
  | 'name-asc'
  | 'recent'
  | 'qty-desc';

const ITEMS_PER_PAGE = 48;

function formatUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `$${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatFinishShort(finish: CardFinish): string {
  if (finish === 'foil') return 'Foil';
  if (finish === 'etched') return 'Etched';
  return 'Nonfoil';
}

export interface SharedCollectionPreview {
  collection: CloudCollectionRecord;
  items: CollectionItemRecord[];
}

export interface CollectionsWorkspaceProps {
  collections: readonly CollectionRecord[];
  activeCollectionId: string;
  activeCollection: CollectionRecord | null;
  activeItems: readonly CollectionItemRecord[];
  allOwnedSummary: CollectionSummaryStats;
  isLoading: boolean;
  isRefreshingPrices: boolean;
  priceRefreshProgress: { completed: number; total: number } | null;
  priceRefreshError: string | null;
  cloudUser?: CloudUser | null;
  isCloudConfigured?: boolean;
  isCloudSyncing?: boolean;
  sharedPreview?: SharedCollectionPreview | null;
  sharedPreviewLoading?: boolean;
  sharedPreviewError?: string | null;
  onDismissSharedPreview?: () => void;
  onCopySharedCollection?: (preview: SharedCollectionPreview) => Promise<void>;
  onSelectCollection: (id: string) => void;
  onCreateCollection: (input: CreateCollectionInput) => Promise<CollectionRecord>;
  onUpdateCollection: (
    collectionId: string,
    patch: UpdateCollectionMetadataPatch,
  ) => Promise<CollectionRecord | null>;
  onDeleteCollection: (collectionId: string) => Promise<void>;
  onAddCompactCard: (
    collectionId: string,
    card: CompactCard,
    finish?: CardFinish,
    qtyDelta?: number,
  ) => Promise<void>;
  onBatchImportItems: (
    collectionId: string,
    items: readonly UpsertCollectionItemInput[],
  ) => Promise<number>;
  onSetItemQuantity: (collectionId: string, itemKey: string, qty: number) => Promise<void>;
  onEditItem: (
    collectionId: string,
    itemKey: string,
    patch: UpdateCollectionItemPatch,
  ) => Promise<void>;
  onMoveOrCopyItem: (
    sourceId: string,
    targetId: string,
    itemKeys: readonly string[],
    mode: 'move' | 'copy',
  ) => Promise<number>;
  onRefreshPrices: (collectionId?: string, forceAll?: boolean) => Promise<unknown>;
  onOpenScannerForCollection: (collectionId: string) => void;
  onOpenCommandersAnalyzer: (collectionId: string) => void;
  onFilterCatalogByCollection: (collectionId: string) => void;
  runOneOffSearch: (filter: SearchFilter) => Promise<SearchResponsePayload>;
  resolveCardsByNames: (names: string[]) => Promise<Record<string, CompactCard>>;
  resolveCardsByIds: (ids: string[]) => Promise<Record<string, CompactCard>>;
  onInspectCard?: (card: CompactCard) => void;
  onSyncNow?: () => Promise<void>;
  onOpenAuth?: () => void;
}

export function CollectionsWorkspace({
  collections,
  activeCollectionId,
  activeCollection,
  activeItems,
  allOwnedSummary,
  isLoading,
  isRefreshingPrices,
  priceRefreshProgress,
  priceRefreshError,
  cloudUser = null,
  isCloudConfigured = true,
  isCloudSyncing = false,
  sharedPreview = null,
  sharedPreviewLoading = false,
  sharedPreviewError = null,
  onDismissSharedPreview,
  onCopySharedCollection,
  onSelectCollection,
  onCreateCollection,
  onUpdateCollection,
  onDeleteCollection,
  onAddCompactCard,
  onBatchImportItems,
  onSetItemQuantity,
  onEditItem,
  onMoveOrCopyItem,
  onRefreshPrices,
  onOpenScannerForCollection,
  onOpenCommandersAnalyzer,
  onFilterCatalogByCollection,
  runOneOffSearch,
  resolveCardsByNames,
  resolveCardsByIds,
  onInspectCard,
  onSyncNow,
  onOpenAuth,
}: CollectionsWorkspaceProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<CollectionKind>('collection');
  const [newCountsAsOwned, setNewCountsAsOwned] = useState(true);
  const [newDesc, setNewDesc] = useState('');

  const [showSettings, setShowSettings] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editKind, setEditKind] = useState<CollectionKind>('collection');
  const [editCountsOwned, setEditCountsOwned] = useState(true);

  const [modalTab, setModalTab] = useState<CollectionModalTab | null>(null);
  const [itemSearch, setItemSearch] = useState('');
  const [finishFilter, setFinishFilter] = useState<'all' | CardFinish>('all');
  const [sortBy, setSortBy] = useState<CollectionSortOption>('value-desc');
  const [page, setPage] = useState(1);

  // Quick Add Card autocomplete state
  const [quickAddQuery, setQuickAddQuery] = useState('');
  const [quickAddResults, setQuickAddResults] = useState<CompactCard[]>([]);
  const [quickAddOpen, setQuickAddOpen] = useState(false);

  // Printing switcher drawer state (per item row)
  const [printingDrawerKey, setPrintingDrawerKey] = useState<string | null>(null);
  const [printingOptions, setPrintingOptions] = useState<ScryfallPrintingInfo[]>([]);
  const [loadingPrintings, setLoadingPrintings] = useState(false);

  // Move/copy menu state
  const [moveMenuItemKey, setMoveMenuItemKey] = useState<string | null>(null);

  // Catalog image lookup for Oracle-level items
  const [catalogLookup, setCatalogLookup] = useState<Record<string, CompactCard>>({});

  const isAllOwnedView = activeCollectionId === ALL_OWNED_COLLECTION_ID;
  const displayedItems = sharedPreview ? sharedPreview.items : activeItems;

  useEffect(() => {
    setPage(1);
    setShowSettings(false);
    setPrintingDrawerKey(null);
    setMoveMenuItemKey(null);
  }, [activeCollectionId, sharedPreview?.collection.id]);

  // Resolve Oracle-level catalog cards for thumbnails & inspection
  useEffect(() => {
    const missingOracleIds = Array.from(
      new Set(
        displayedItems
          .filter((i) => !catalogLookup[i.oracleId])
          .map((i) => i.oracleId),
      ),
    ).slice(0, 200);
    if (missingOracleIds.length === 0) return;

    let cancelled = false;
    void resolveCardsByIds(missingOracleIds)
      .then((byId) => {
        if (cancelled) return;
        const additions: Record<string, CompactCard> = {};
        for (const [k, card] of Object.entries(byId)) {
          additions[k] = card;
          if (card.oracleId) additions[card.oracleId] = card;
        }
        if (Object.keys(additions).length > 0) {
          setCatalogLookup((prev) => ({ ...prev, ...additions }));
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [catalogLookup, displayedItems, resolveCardsByIds]);

  // Quick Add autocomplete search
  useEffect(() => {
    const q = quickAddQuery.trim();
    if (q.length < 2) {
      setQuickAddResults([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void runOneOffSearch({
        ...DEFAULT_SEARCH_FILTER,
        query: q,
        pageSize: 8,
        page: 1,
      })
        .then((res) => {
          if (!cancelled) {
            setQuickAddResults(res.matches.map((m) => m.card));
          }
        })
        .catch(() => {});
    }, 120);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [quickAddQuery, runOneOffSearch]);

  const collectionNameById = useMemo(() => {
    const map: Record<string, string> = {};
    for (const c of collections) map[c.id] = c.name;
    return map;
  }, [collections]);

  const filteredItems = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    const list = displayedItems.filter((item) => {
      if (finishFilter !== 'all' && item.finish !== finishFilter) return false;
      if (q) {
        const matchName = item.name.toLowerCase().includes(q);
        const matchSet = (item.setCode ?? '').toLowerCase().includes(q) || (item.setName ?? '').toLowerCase().includes(q);
        const matchNote = (item.note ?? '').toLowerCase().includes(q);
        if (!matchName && !matchSet && !matchNote) return false;
      }
      return true;
    });

    const getUnitPrice = (item: CollectionItemRecord): number => {
      if (typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)) {
        return item.lastPriceUsd;
      }
      const cat = catalogLookup[item.oracleId];
      return item.finish === 'nonfoil' && cat?.priceUsd ? cat.priceUsd : -1;
    };

    return list.sort((a, b) => {
      if (sortBy === 'value-desc') {
        const diff = getUnitPrice(b) * b.quantity - getUnitPrice(a) * a.quantity;
        return diff !== 0 ? diff : a.name.localeCompare(b.name);
      }
      if (sortBy === 'value-asc') {
        const va = getUnitPrice(a);
        const vb = getUnitPrice(b);
        const effA = va < 0 ? Number.MAX_SAFE_INTEGER : va * a.quantity;
        const effB = vb < 0 ? Number.MAX_SAFE_INTEGER : vb * b.quantity;
        return effA !== effB ? effA - effB : a.name.localeCompare(b.name);
      }
      if (sortBy === 'name-asc') {
        return a.name.localeCompare(b.name);
      }
      if (sortBy === 'qty-desc') {
        return b.quantity !== a.quantity ? b.quantity - a.quantity : a.name.localeCompare(b.name);
      }
      return b.addedAt.localeCompare(a.addedAt);
    });
  }, [catalogLookup, displayedItems, finishFilter, itemSearch, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredItems.length / ITEMS_PER_PAGE));
  const safePage = Math.min(page, totalPages);
  const pagedItems = useMemo(
    () => filteredItems.slice((safePage - 1) * ITEMS_PER_PAGE, safePage * ITEMS_PER_PAGE),
    [filteredItems, safePage],
  );

  const handleCreateSubmit = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    await onCreateCollection({
      name: trimmed,
      description: newDesc.trim() || undefined,
      kind: newKind,
      countsAsOwned: newCountsAsOwned,
    });
    setNewName('');
    setNewDesc('');
    setNewKind('collection');
    setNewCountsAsOwned(true);
    setShowCreateForm(false);
  };

  const openEditSettings = () => {
    if (!activeCollection) return;
    setEditName(activeCollection.name);
    setEditDesc(activeCollection.description ?? '');
    setEditKind(activeCollection.kind);
    setEditCountsOwned(activeCollection.countsAsOwned);
    setShowSettings((v) => !v);
  };

  const handleSaveSettings = async () => {
    if (!activeCollection) return;
    await onUpdateCollection(activeCollection.id, {
      name: editName.trim() || activeCollection.name,
      description: editDesc.trim(),
      kind: editKind,
      countsAsOwned: editCountsOwned,
    });
    setShowSettings(false);
  };

  const handleOpenPrintingDrawer = async (item: CollectionItemRecord) => {
    if (printingDrawerKey === item.id) {
      setPrintingDrawerKey(null);
      return;
    }
    setPrintingDrawerKey(item.id);
    setPrintingOptions([]);
    setLoadingPrintings(true);
    try {
      const printings = await scryfallPrintingsClient.getAllPrintingsForOracle(item.oracleId);
      setPrintingOptions(printings);
    } catch {
      setPrintingOptions([]);
    } finally {
      setLoadingPrintings(false);
    }
  };

  const activeSummary: CollectionSummaryStats = sharedPreview
    ? {
        totalCards: sharedPreview.collection.totalCards,
        uniqueItems: sharedPreview.collection.uniqueItems,
        estimatedUsd: sharedPreview.collection.estimatedUsd,
        unpricedCount: 0,
        lastPriceUpdatedAt: sharedPreview.collection.updatedAt,
      }
    : isAllOwnedView
      ? allOwnedSummary
      : activeCollection
        ? {
            totalCards: activeCollection.totalCards,
            uniqueItems: activeCollection.uniqueItems,
            estimatedUsd: activeCollection.estimatedUsd,
            unpricedCount: activeCollection.unpricedCount,
            lastPriceUpdatedAt: activeCollection.lastPriceUpdatedAt ?? null,
          }
        : allOwnedSummary;

  const defaultTargetId =
    activeCollection?.id ??
    collections.find((c) => c.isDefault)?.id ??
    collections[0]?.id ??
    ALL_OWNED_COLLECTION_ID;

  return (
    <div className="mx-auto flex w-full max-w-[2400px] flex-1 flex-col gap-4 px-4 py-4 lg:flex-row 2xl:px-6">
      {/* Left Sidebar: All Owned + User Collections */}
      <aside className="w-full shrink-0 space-y-3 lg:w-72">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-slate-400">
            <BookMarked className="h-3.5 w-3.5 text-amber-400" />
            Collections
          </h2>
          <button
            type="button"
            onClick={() => setShowCreateForm((v) => !v)}
            data-testid="new-collection-button"
            className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1 text-[11px] font-semibold text-amber-200 transition hover:bg-amber-500/25"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            New
          </button>
        </div>

        {/* Create New Collection Inline Form */}
        {showCreateForm && (
          <div className="space-y-2.5 rounded-xl border border-amber-500/35 bg-slate-900/95 p-3 text-xs shadow-lg">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Collection name (e.g. Trade Binder)"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
            />
            <div className="grid grid-cols-2 gap-1.5">
              {VALID_COLLECTION_KINDS.map((k) => {
                const meta = COLLECTION_KIND_META[k];
                const active = newKind === k;
                return (
                  <button
                    key={k}
                    type="button"
                    onClick={() => {
                      setNewKind(k);
                      setNewCountsAsOwned(meta.defaultCountsAsOwned);
                    }}
                    className={`rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                      active
                        ? 'border-amber-400 bg-amber-500/20 text-amber-100'
                        : 'border-slate-800 bg-slate-950 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {meta.label}
                  </button>
                );
              })}
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[11px] text-slate-300">
              <input
                type="checkbox"
                checked={newCountsAsOwned}
                onChange={(e) => setNewCountsAsOwned(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-amber-400"
              />
              Counts toward &ldquo;All Owned&rdquo; total &amp; value
            </label>
            <input
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Optional description..."
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-[11px] text-slate-200 placeholder-slate-500 outline-none focus:border-amber-400"
            />
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={!newName.trim()}
                onClick={() => void handleCreateSubmit()}
                className="flex-1 rounded-lg bg-amber-500 py-1.5 text-xs font-bold text-slate-950 hover:bg-amber-400 disabled:opacity-40"
              >
                Create Collection
              </button>
              <button
                type="button"
                onClick={() => setShowCreateForm(false)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-400 hover:text-white"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* "All Owned" Aggregate Rollup Card */}
        <button
          type="button"
          onClick={() => {
            onDismissSharedPreview?.();
            onSelectCollection(ALL_OWNED_COLLECTION_ID);
          }}
          data-testid="collection-all-owned-card"
          className={`w-full rounded-xl border p-3 text-left transition ${
            !sharedPreview && isAllOwnedView
              ? 'border-amber-400/70 bg-amber-500/12 shadow-sm'
              : 'border-slate-800 bg-slate-900/70 hover:border-slate-700'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-100">
              <Layers className="h-3.5 w-3.5 text-amber-400" />
              All Owned
            </span>
            <span className="font-mono text-xs font-bold text-emerald-300">
              {formatUsd(allOwnedSummary.estimatedUsd)}
            </span>
          </div>
          <p className="mt-1 font-mono text-[11px] text-slate-400">
            {allOwnedSummary.totalCards.toLocaleString()} cards · {allOwnedSummary.uniqueItems.toLocaleString()} entries
          </p>
        </button>

        {/* Individual Collection List */}
        <div className="space-y-1.5">
          {isLoading ? (
            <div className="flex items-center justify-center py-6 text-xs text-slate-500">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading collections...
            </div>
          ) : (
            collections.map((col) => {
              const isSelected = !sharedPreview && activeCollectionId === col.id;
              const meta = COLLECTION_KIND_META[col.kind];
              return (
                <button
                  key={col.id}
                  type="button"
                  onClick={() => {
                    onDismissSharedPreview?.();
                    onSelectCollection(col.id);
                  }}
                  className={`w-full rounded-xl border p-2.5 text-left transition ${
                    isSelected
                      ? 'border-amber-400/70 bg-amber-500/10'
                      : 'border-slate-800/90 bg-slate-900/50 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-bold text-slate-100">{col.name}</span>
                    <span className="shrink-0 font-mono text-xs font-semibold text-amber-200">
                      {formatUsd(col.estimatedUsd)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span
                      className={`rounded px-1.5 py-0.5 font-semibold ${
                        col.countsAsOwned
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-slate-800 text-slate-400'
                      }`}
                    >
                      {meta.shortLabel}
                    </span>
                    <span className="font-mono text-slate-400">
                      {col.totalCards.toLocaleString()} cards
                    </span>
                    {col.visibility !== 'private' && (
                      <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
                        {col.visibility}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Main Content Pane */}
      <section className="min-w-0 flex-1 space-y-4">
        {/* Shared Collection Banner (if viewing ?collection=<id> or Friend's collection) */}
        {sharedPreviewLoading && (
          <div className="flex items-center gap-2 rounded-xl border border-sky-500/40 bg-sky-950/30 p-3 text-xs text-sky-200">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading shared collection...
          </div>
        )}
        {sharedPreviewError && (
          <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-200">
            <span>{sharedPreviewError}</span>
            {onDismissSharedPreview && (
              <button type="button" onClick={onDismissSharedPreview} className="hover:text-white">
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
        {sharedPreview && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-500/45 bg-sky-950/35 px-4 py-3 text-xs">
            <div>
              <p className="font-bold text-sky-100">
                Viewing shared collection: {sharedPreview.collection.name}{' '}
                {sharedPreview.collection.ownerHandle && (
                  <span className="font-normal text-sky-300">
                    by @{sharedPreview.collection.ownerHandle}
                  </span>
                )}
              </p>
              <p className="text-[11px] text-sky-200/80">
                Read-only preview · {sharedPreview.items.length} unique entries ·{' '}
                {formatUsd(sharedPreview.collection.estimatedUsd)}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {onCopySharedCollection && (
                <button
                  type="button"
                  onClick={() => void onCopySharedCollection(sharedPreview)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3 py-1.5 font-bold text-slate-950 hover:bg-sky-400"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Copy to My Collections
                </button>
              )}
              {onDismissSharedPreview && (
                <button
                  type="button"
                  onClick={onDismissSharedPreview}
                  className="rounded-xl border border-slate-700 bg-slate-900 px-3 py-1.5 font-semibold text-slate-200 hover:text-white"
                >
                  Back to My Collections
                </button>
              )}
            </div>
          </div>
        )}

        {/* Collection Header & Value Card */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-bold text-slate-100">
                  {sharedPreview
                    ? sharedPreview.collection.name
                    : isAllOwnedView
                      ? 'All Owned Collections'
                      : (activeCollection?.name ?? 'My Collection')}
                </h1>
                {!sharedPreview && activeCollection && (
                  <span
                    className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${
                      activeCollection.countsAsOwned
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {activeCollection.countsAsOwned ? 'Counts as Owned' : 'Excluded from Owned'}
                  </span>
                )}
              </div>
              {!sharedPreview && activeCollection?.description && (
                <p className="mt-0.5 text-xs text-slate-400">{activeCollection.description}</p>
              )}
              {!sharedPreview && isAllOwnedView && (
                <p className="mt-0.5 text-xs text-slate-400">
                  Combined total across all collections marked as owned
                </p>
              )}
            </div>

            {/* USD Valuation Badge */}
            <div className="flex items-center gap-4 rounded-xl border border-slate-800 bg-slate-950/80 px-4 py-2.5">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                  Estimated Value (USD)
                </div>
                <div
                  data-testid="collection-total-usd"
                  className="font-mono text-xl font-bold text-emerald-300"
                >
                  {formatUsd(activeSummary.estimatedUsd)}
                </div>
                <div className="font-mono text-[10px] text-slate-400">
                  {activeSummary.totalCards.toLocaleString()} cards ·{' '}
                  {activeSummary.uniqueItems.toLocaleString()} entries
                  {activeSummary.unpricedCount > 0
                    ? ` · ${activeSummary.unpricedCount} unpriced`
                    : ''}
                </div>
              </div>
            </div>
          </div>

          {/* Primary Action Toolbar */}
          {!sharedPreview && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-3 text-xs">
              <button
                type="button"
                onClick={() => onOpenScannerForCollection(defaultTargetId)}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 font-bold text-slate-950 transition hover:bg-amber-400"
              >
                <ScanLine className="h-3.5 w-3.5" />
                Scan Cards
              </button>

              <button
                type="button"
                onClick={() => onOpenCommandersAnalyzer(activeCollectionId)}
                data-testid="open-commanders-analyzer-button"
                className="inline-flex items-center gap-1.5 rounded-xl border border-violet-500/45 bg-violet-500/15 px-3 py-1.5 font-semibold text-violet-200 transition hover:bg-violet-500/25"
              >
                <Crown className="h-3.5 w-3.5 text-violet-300" />
                Commanders I Can Build
              </button>

              <button
                type="button"
                onClick={() => onFilterCatalogByCollection(activeCollectionId)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200"
              >
                <Filter className="h-3.5 w-3.5 text-amber-400" />
                Browse in Catalog
              </button>

              <button
                type="button"
                disabled={isRefreshingPrices}
                onClick={() => void onRefreshPrices(activeCollectionId, true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-emerald-400/60 hover:text-emerald-200 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 text-emerald-400 ${isRefreshingPrices ? 'animate-spin' : ''}`} />
                {isRefreshingPrices && priceRefreshProgress
                  ? `Refreshing (${priceRefreshProgress.completed}/${priceRefreshProgress.total})...`
                  : isRefreshingPrices
                    ? 'Refreshing...'
                    : 'Refresh Prices'}
              </button>

              <button
                type="button"
                onClick={() => setModalTab('import')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-sky-400/60 hover:text-sky-200"
              >
                <Upload className="h-3.5 w-3.5 text-sky-400" />
                Import / Export
              </button>

              {activeCollection && (
                <>
                  <button
                    type="button"
                    onClick={() => setModalTab('share')}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 font-semibold text-slate-200 transition hover:border-sky-400/60 hover:text-sky-200"
                  >
                    <Link2 className="h-3.5 w-3.5 text-sky-400" />
                    Share
                  </button>

                  <button
                    type="button"
                    onClick={openEditSettings}
                    aria-label="Collection settings"
                    className="ml-auto inline-flex items-center gap-1 rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-semibold text-slate-300 hover:border-slate-500 hover:text-white"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    Edit
                  </button>
                </>
              )}
            </div>
          )}

          {priceRefreshError && (
            <p className="mt-2 text-xs text-rose-300">{priceRefreshError}</p>
          )}

          {/* Inline Edit Collection Settings Drawer */}
          {showSettings && activeCollection && !sharedPreview && (
            <div className="mt-3 space-y-3 rounded-xl border border-slate-700/80 bg-slate-950/90 p-3.5 text-xs">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Collection Name</span>
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-100 outline-none focus:border-amber-400"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-slate-400">Category</span>
                  <select
                    value={editKind}
                    onChange={(e) => setEditKind(e.target.value as CollectionKind)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-100 outline-none focus:border-amber-400"
                  >
                    {VALID_COLLECTION_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {COLLECTION_KIND_META[k].label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="block space-y-1">
                <span className="text-[11px] text-slate-400">Description</span>
                <input
                  type="text"
                  value={editDesc}
                  onChange={(e) => setEditDesc(e.target.value)}
                  placeholder="Optional note about this collection..."
                  className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-100 outline-none focus:border-amber-400"
                />
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={editCountsOwned}
                  onChange={(e) => setEditCountsOwned(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-amber-400"
                />
                Include in &ldquo;All Owned&rdquo; count, USD value, and deckbuilding ownership filters
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveSettings()}
                    className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 font-bold text-slate-950 hover:bg-amber-400"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Save Changes
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowSettings(false)}
                    className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-slate-300 hover:text-white"
                  >
                    Cancel
                  </button>
                </div>
                {collections.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowSettings(false);
                      void onDeleteCollection(activeCollection.id);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 font-semibold text-rose-200 hover:bg-rose-500/25"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete Collection
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Quick Add Card Bar (for active user collection) */}
        {!sharedPreview && (
          <div className="relative rounded-2xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[220px] flex-1">
                <Plus className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-amber-400" />
                <input
                  type="text"
                  value={quickAddQuery}
                  onFocus={() => setQuickAddOpen(true)}
                  onBlur={() => window.setTimeout(() => setQuickAddOpen(false), 180)}
                  onChange={(e) => {
                    setQuickAddQuery(e.target.value);
                    setQuickAddOpen(true);
                  }}
                  placeholder={`Quick add any card to ${activeCollection?.name ?? 'My Collection'}...`}
                  className="w-full rounded-xl border border-slate-700/80 bg-slate-950 py-1.5 pl-9 pr-8 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
                />
                {quickAddQuery && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuickAddQuery('');
                      setQuickAddResults([]);
                    }}
                    aria-label="Clear quick add search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {/* Filter & Sort Controls */}
              <div className="relative min-w-[160px] flex-1 sm:max-w-[220px]">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={itemSearch}
                  onChange={(e) => {
                    setItemSearch(e.target.value);
                    setPage(1);
                  }}
                  placeholder="Filter cards in view..."
                  className="w-full rounded-xl border border-slate-800 bg-slate-950 py-1.5 pl-8 pr-3 text-xs text-slate-200 placeholder-slate-500 outline-none focus:border-slate-600"
                />
              </div>

              <select
                aria-label="Filter by finish"
                value={finishFilter}
                onChange={(e) => {
                  setFinishFilter(e.target.value as 'all' | CardFinish);
                  setPage(1);
                }}
                className="rounded-xl border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
              >
                <option value="all">All Finishes</option>
                <option value="nonfoil">Nonfoil</option>
                <option value="foil">Foil</option>
                <option value="etched">Etched</option>
              </select>

              <select
                aria-label="Sort collection items"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as CollectionSortOption)}
                className="rounded-xl border border-slate-800 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
              >
                <option value="value-desc">Value: High → Low</option>
                <option value="value-asc">Value: Low → High</option>
                <option value="name-asc">Name: A → Z</option>
                <option value="recent">Recently Added</option>
                <option value="qty-desc">Quantity</option>
              </select>
            </div>

            {/* Quick Add Autocomplete Dropdown */}
            {quickAddOpen && quickAddResults.length > 0 && (
              <div className="absolute left-3 right-3 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-1.5 shadow-2xl">
                {quickAddResults.map((card) => (
                  <div
                    key={card.id}
                    className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-800/80"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      {card.imageSmall && (
                        <img
                          src={card.imageSmall}
                          alt=""
                          className="h-9 w-6.5 shrink-0 rounded object-cover"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-slate-100">
                          {card.name}
                        </div>
                        <div className="truncate text-[10px] text-slate-400">
                          {card.typeLine} · {formatUsd(card.priceUsd)}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          void onAddCompactCard(defaultTargetId, card, 'nonfoil', 1);
                          setQuickAddQuery('');
                          setQuickAddResults([]);
                        }}
                        className="rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-bold text-slate-950 hover:bg-amber-400"
                      >
                        + Add
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => {
                          e.preventDefault();
                          void onAddCompactCard(defaultTargetId, card, 'foil', 1);
                          setQuickAddQuery('');
                          setQuickAddResults([]);
                        }}
                        className="rounded-lg border border-violet-500/45 bg-violet-500/15 px-2 py-1 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/25"
                      >
                        + Foil
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Item List */}
        {pagedItems.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-slate-800 bg-slate-900/35 px-6 py-14 text-center">
            <BookMarked className="h-8 w-8 text-slate-600" />
            <div>
              <p className="text-sm font-semibold text-slate-200">
                {displayedItems.length === 0
                  ? 'This collection is empty'
                  : 'No cards match your filter'}
              </p>
              <p className="mt-1 max-w-sm text-xs text-slate-400">
                {displayedItems.length === 0
                  ? 'Scan physical Magic cards with your camera, import a ManaBox/Moxfield CSV, or use the quick-add box above.'
                  : 'Try clearing your search or finish filter.'}
              </p>
            </div>
            {displayedItems.length === 0 && !sharedPreview && (
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => onOpenScannerForCollection(defaultTargetId)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-amber-400"
                >
                  <ScanLine className="h-4 w-4" />
                  Scan Cards
                </button>
                <button
                  type="button"
                  onClick={() => setModalTab('import')}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:border-sky-400/60"
                >
                  <Upload className="h-4 w-4 text-sky-400" />
                  Import CSV / List
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-1 items-start gap-2 2xl:grid-cols-2 4xl:grid-cols-3">
            {pagedItems.map((item) => {
              const catCard = catalogLookup[item.oracleId];
              const thumbUrl = item.scryfallId
                ? buildScryfallImageUrlFromId(item.scryfallId, 'small', 'front')
                : (catCard?.imageSmall ?? '');
              const unitUsd =
                typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)
                  ? item.lastPriceUsd
                  : item.finish === 'nonfoil'
                    ? (catCard?.priceUsd ?? null)
                    : null;
              const lineTotalUsd = unitUsd !== null ? unitUsd * item.quantity : null;
              const otherCollections = collections.filter((c) => c.id !== item.collectionId);

              return (
                <div
                  key={item.id}
                  className="rounded-xl border border-slate-800/90 bg-slate-900/65 p-2.5 transition hover:border-slate-700"
                >
                  <div className="flex flex-wrap items-center gap-3">
                    {/* Thumbnail */}
                    <button
                      type="button"
                      disabled={!catCard || !onInspectCard}
                      onClick={() => catCard && onInspectCard?.(catCard)}
                      className="h-14 w-10 shrink-0 overflow-hidden rounded-md border border-slate-700/80 bg-slate-950"
                    >
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={item.name}
                          loading="lazy"
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-[9px] text-slate-500">
                          MTG
                        </div>
                      )}
                    </button>

                    {/* Identity */}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => catCard && onInspectCard?.(catCard)}
                          className="truncate text-left text-xs font-bold text-slate-100 hover:text-amber-200"
                        >
                          {item.name}
                        </button>
                        {item.setCode ? (
                          <span className="rounded border border-slate-700 bg-slate-950 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            {item.setCode.toUpperCase()}
                            {item.collectorNumber ? ` #${item.collectorNumber}` : ''}
                          </span>
                        ) : (
                          <span className="rounded border border-slate-800 bg-slate-950/70 px-1.5 py-0.5 text-[10px] text-slate-500">
                            Any Printing
                          </span>
                        )}
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            item.finish === 'foil'
                              ? 'bg-violet-500/20 text-violet-200'
                              : item.finish === 'etched'
                                ? 'bg-amber-500/20 text-amber-200'
                                : 'bg-slate-800 text-slate-300'
                          }`}
                        >
                          {formatFinishShort(item.finish)}
                        </span>
                        {!item.commanderLegal && (
                          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-300">
                            Not Commander Legal
                          </span>
                        )}
                        {isAllOwnedView && !sharedPreview && collectionNameById[item.collectionId] && (
                          <span className="rounded bg-slate-800/90 px-1.5 py-0.5 text-[10px] text-slate-400">
                            {collectionNameById[item.collectionId]}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                        {item.treatmentLabels?.slice(0, 2).map((label) => (
                          <span
                            key={label}
                            className="text-[10px] text-violet-300"
                          >
                            {label}
                          </span>
                        ))}
                        {item.note && <span className="italic text-slate-400">&ldquo;{item.note}&rdquo;</span>}
                        {!sharedPreview && (
                          <>
                            <button
                              type="button"
                              onClick={() => void handleOpenPrintingDrawer(item)}
                              className="inline-flex items-center gap-1 text-[10px] font-medium text-sky-300 hover:text-sky-200"
                            >
                              <Pencil className="h-2.5 w-2.5" />
                              {item.scryfallId ? 'Switch Printing' : 'Pick Exact Printing'}
                            </button>
                            {otherCollections.length > 0 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setMoveMenuItemKey((k) => (k === item.id ? null : item.id))
                                }
                                className="inline-flex items-center gap-1 text-[10px] font-medium text-slate-400 hover:text-amber-200"
                              >
                                <ArrowRightLeft className="h-2.5 w-2.5" />
                                Move / Copy
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Price & Qty Stepper */}
                    <div className="flex items-center gap-3">
                      <div className="text-right font-mono">
                        <div className="text-xs font-bold text-emerald-300">
                          {formatUsd(lineTotalUsd)}
                        </div>
                        {item.quantity > 1 && unitUsd !== null && (
                          <div className="text-[10px] text-slate-500">
                            {formatUsd(unitUsd)} ea
                          </div>
                        )}
                      </div>

                      {!sharedPreview ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Decrease quantity of ${item.name}`}
                            onClick={() =>
                              void onSetItemQuantity(
                                item.collectionId,
                                item.itemKey,
                                item.quantity - 1,
                              )
                            }
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500 hover:text-white"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <span className="w-7 text-center font-mono text-xs font-bold text-slate-100">
                            {item.quantity}
                          </span>
                          <button
                            type="button"
                            aria-label={`Increase quantity of ${item.name}`}
                            onClick={() =>
                              void onSetItemQuantity(
                                item.collectionId,
                                item.itemKey,
                                item.quantity + 1,
                              )
                            }
                            className="flex h-7 w-7 items-center justify-center rounded-lg border border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500 hover:text-white"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <span className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 font-mono text-xs font-bold text-slate-200">
                          ×{item.quantity}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Move / Copy Inline Menu */}
                  {moveMenuItemKey === item.id && !sharedPreview && otherCollections.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-2 text-[11px]">
                      <span className="text-slate-400">Send to:</span>
                      {otherCollections.map((target) => (
                        <div key={target.id} className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setMoveMenuItemKey(null);
                              void onMoveOrCopyItem(
                                item.collectionId,
                                target.id,
                                [item.itemKey],
                                'move',
                              );
                            }}
                            className="rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-200 hover:bg-amber-500/25"
                          >
                            Move → {target.name}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setMoveMenuItemKey(null);
                              void onMoveOrCopyItem(
                                item.collectionId,
                                target.id,
                                [item.itemKey],
                                'copy',
                              );
                            }}
                            className="rounded-md border border-slate-700 bg-slate-950 px-2 py-0.5 text-slate-300 hover:border-slate-500"
                          >
                            Copy
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Printing & Finish Switcher Drawer */}
                  {printingDrawerKey === item.id && !sharedPreview && (
                    <div className="mt-2 space-y-2 border-t border-slate-800/80 pt-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1">
                          <span className="text-[11px] text-slate-400">Finish:</span>
                          {(['nonfoil', 'foil', 'etched'] as const).map((fin) => (
                            <button
                              key={fin}
                              type="button"
                              onClick={() =>
                                void onEditItem(item.collectionId, item.itemKey, { finish: fin })
                              }
                              className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                                item.finish === fin
                                  ? 'border-amber-400 bg-amber-500/20 text-amber-100'
                                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500'
                              }`}
                            >
                              {formatFinishShort(fin)}
                            </button>
                          ))}
                        </div>
                        <button
                          type="button"
                          onClick={() => setPrintingDrawerKey(null)}
                          className="text-[11px] text-slate-400 hover:text-white"
                        >
                          Done
                        </button>
                      </div>

                      {loadingPrintings ? (
                        <div className="flex items-center gap-2 py-2 text-[11px] text-slate-400">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />
                          Loading paper printings...
                        </div>
                      ) : printingOptions.length > 0 ? (
                        <div className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/90 p-1.5">
                          {printingOptions.map((p) => {
                            const selected = p.scryfallId === item.scryfallId;
                            const chosenFinish = p.finishes.includes(item.finish)
                              ? item.finish
                              : (p.finishes[0] ?? 'nonfoil');
                            const pPrice = selectPriceForFinish(p.prices, chosenFinish);
                            return (
                              <button
                                key={p.scryfallId}
                                type="button"
                                onClick={() => {
                                  setPrintingDrawerKey(null);
                                  void onEditItem(item.collectionId, item.itemKey, {
                                    scryfallId: p.scryfallId,
                                    finish: chosenFinish,
                                    setCode: p.setCode,
                                    setName: p.setName,
                                    collectorNumber: p.collectorNumber,
                                    treatmentLabels: p.treatmentLabels,
                                    priceUsd: pPrice,
                                    priceUpdatedAt: p.prices.updatedAt,
                                  });
                                }}
                                className={`flex w-full items-center gap-2 rounded-lg border p-1.5 text-left transition ${
                                  selected
                                    ? 'border-amber-400 bg-amber-500/15'
                                    : 'border-slate-800 bg-slate-900/70 hover:border-slate-600'
                                }`}
                              >
                                <img
                                  src={p.imageSmall}
                                  alt=""
                                  loading="lazy"
                                  className="h-10 w-7 shrink-0 rounded object-cover"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[11px] font-semibold text-slate-100">
                                    {p.setName}{' '}
                                    <span className="font-mono text-slate-400">
                                      ({p.setCode.toUpperCase()}) #{p.collectorNumber}
                                    </span>
                                  </div>
                                  <div className="text-[10px] text-slate-400">
                                    {p.releasedAt.slice(0, 4)}
                                    {p.treatmentLabels.length > 0
                                      ? ` · ${p.treatmentLabels.join(', ')}`
                                      : ''}
                                  </div>
                                </div>
                                <span className="font-mono text-xs font-semibold text-emerald-300">
                                  {formatUsd(pPrice)}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="text-[11px] text-slate-500">
                          Connect online to load all paper printings for this card.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
            </div>

            {/* Pagination */}
            {totalPages > 1 && (
              <div className="flex items-center justify-between pt-2 text-xs text-slate-400">
                <span>
                  Page {safePage} of {totalPages} ({filteredItems.length.toLocaleString()} entries)
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-slate-200 disabled:opacity-40"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" />
                    Prev
                  </button>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 py-1 text-slate-200 disabled:opacity-40"
                  >
                    Next
                    <ChevronRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Import / Export / Share Modal */}
      <CollectionImportExportModal
        open={modalTab !== null}
        initialTab={modalTab ?? 'import'}
        collection={
          activeCollection ??
          collections.find((c) => c.isDefault) ??
          collections[0] ??
          null
        }
        items={displayedItems}
        cloudUser={cloudUser}
        isCloudConfigured={isCloudConfigured}
        isCloudSyncing={isCloudSyncing}
        resolveCardsByNames={resolveCardsByNames}
        onImportItems={onBatchImportItems}
        onChangeVisibility={async (colId, vis: DeckVisibility) => {
          await onUpdateCollection(colId, { visibility: vis });
        }}
        onSyncNow={onSyncNow}
        onOpenAuth={onOpenAuth}
        onClose={() => setModalTab(null)}
      />
    </div>
  );
}
