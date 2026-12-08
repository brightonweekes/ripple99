import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  refreshCollectionPricesFromScryfall,
  type RefreshCollectionPricesResult,
} from '../collections/pricingService.js';
import { cardDb, type MtgCardDatabase } from '../db/cardDb.js';
import {
  batchUpsertCollectionItems,
  buildCollectionItemFromCompactCard,
  buildCollectionItemFromPrinting,
  computeAllOwnedSummary,
  createCollection,
  deleteCollectionPermanently,
  ensureDefaultCollection,
  getCollectionOracleIdIndex,
  listCollectionItems,
  listCollections,
  moveOrCopyCollectionItems,
  setCollectionItemQuantity,
  softDeleteCollection,
  updateCollectionItem,
  updateCollectionMetadata,
  upsertCollectionItem,
  type CreateCollectionInput,
  type UpdateCollectionItemPatch,
  type UpdateCollectionMetadataPatch,
  type UpsertCollectionItemInput,
} from '../db/collectionDb.js';
import type { CompactCard } from '../types/card.js';
import {
  ALL_OWNED_COLLECTION_ID,
  type CollectionItemRecord,
  type CollectionRecord,
  type CollectionSummaryStats,
} from '../types/collection.js';
import type { CardFinish, ScryfallPrintingInfo } from '../types/scanner.js';

export interface UseCollectionsOptions {
  activeUid?: string | null;
  activeHandle?: string;
  db?: MtgCardDatabase;
  onCollectionMutated?: () => void;
  onCollectionIndexChanged?: (
    oracleIdsByCollection: Record<string, string[]>,
    allOwnedOracleIds: string[],
  ) => void;
}

export interface UseCollectionsReturn {
  collections: CollectionRecord[];
  activeCollectionId: string;
  activeCollection: CollectionRecord | null;
  activeItems: CollectionItemRecord[];
  allOwnedSummary: CollectionSummaryStats;
  ownedCountsByOracleId: Record<string, number>;
  isLoading: boolean;
  isRefreshingPrices: boolean;
  priceRefreshProgress: { completed: number; total: number } | null;
  priceRefreshError: string | null;
  selectCollection: (id: string) => void;
  createNewCollection: (input: CreateCollectionInput) => Promise<CollectionRecord>;
  updateCollection: (
    collectionId: string,
    patch: UpdateCollectionMetadataPatch,
  ) => Promise<CollectionRecord | null>;
  deleteCollection: (collectionId: string) => Promise<void>;
  addPrintingToCollection: (
    collectionId: string,
    printing: ScryfallPrintingInfo,
    finish: CardFinish,
    quantityDelta?: number,
    note?: string,
  ) => Promise<void>;
  addCompactCardToCollection: (
    collectionId: string,
    card: CompactCard,
    finish?: CardFinish,
    quantityDelta?: number,
    note?: string,
  ) => Promise<void>;
  batchAddItemsToCollection: (
    collectionId: string,
    inputs: readonly UpsertCollectionItemInput[],
  ) => Promise<number>;
  setItemQuantity: (collectionId: string, itemKey: string, quantity: number) => Promise<void>;
  editItem: (
    collectionId: string,
    itemKey: string,
    patch: UpdateCollectionItemPatch,
  ) => Promise<void>;
  moveOrCopyItems: (
    sourceCollectionId: string,
    targetCollectionId: string,
    itemKeys: readonly string[],
    mode: 'move' | 'copy',
  ) => Promise<number>;
  refreshPrices: (collectionId?: string, forceAll?: boolean) => Promise<RefreshCollectionPricesResult>;
  reloadCollectionsFromDb: () => Promise<void>;
}

export function useCollections(options: UseCollectionsOptions = {}): UseCollectionsReturn {
  const db = options.db ?? cardDb;
  const activeUid = options.activeUid ?? null;
  const activeHandle = options.activeHandle;

  const [collections, setCollections] = useState<CollectionRecord[]>([]);
  const [activeCollectionId, setActiveCollectionId] = useState<string>(ALL_OWNED_COLLECTION_ID);
  const [activeItems, setActiveItems] = useState<CollectionItemRecord[]>([]);
  const [ownedCountsByOracleId, setOwnedCountsByOracleId] = useState<Record<string, number>>({});
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshingPrices, setIsRefreshingPrices] = useState<boolean>(false);
  const [priceRefreshProgress, setPriceRefreshProgress] = useState<{
    completed: number;
    total: number;
  } | null>(null);
  const [priceRefreshError, setPriceRefreshError] = useState<string | null>(null);

  const onMutatedRef = useRef(options.onCollectionMutated);
  onMutatedRef.current = options.onCollectionMutated;
  const onIndexChangedRef = useRef(options.onCollectionIndexChanged);
  onIndexChangedRef.current = options.onCollectionIndexChanged;
  const activeColIdRef = useRef(activeCollectionId);
  activeColIdRef.current = activeCollectionId;
  const refreshAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      refreshAbortRef.current?.abort();
    };
  }, []);

  const syncOracleIndex = useCallback(async () => {
    try {
      const idx = await getCollectionOracleIdIndex({ activeUid }, db);
      if (!mountedRef.current) return;
      setOwnedCountsByOracleId(idx.ownedCountsByOracleId);
      onIndexChangedRef.current?.(idx.oracleIdsByCollection, idx.allOwnedOracleIds);
    } catch {
      // Ignore IndexedDB unavailability in restricted environments
    }
  }, [activeUid, db]);

  const reloadCollectionsFromDb = useCallback(async () => {
    try {
      let cols = await listCollections(db, { includeDeleted: false, activeUid });
      if (cols.length === 0) {
        await ensureDefaultCollection({ ownerUid: activeUid, ownerHandle: activeHandle }, db);
        cols = await listCollections(db, { includeDeleted: false, activeUid });
      }
      if (!mountedRef.current) return;
      setCollections(cols);

      let targetId = activeColIdRef.current;
      if (
        targetId !== ALL_OWNED_COLLECTION_ID &&
        !cols.some((c) => c.id === targetId)
      ) {
        targetId = ALL_OWNED_COLLECTION_ID;
        setActiveCollectionId(targetId);
      }

      const items = await listCollectionItems(targetId, { activeUid }, db);
      if (!mountedRef.current) return;
      setActiveItems(items);
      await syncOracleIndex();
    } catch {
      // Ignore IndexedDB unavailability
    } finally {
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [activeHandle, activeUid, db, syncOracleIndex]);

  useEffect(() => {
    void reloadCollectionsFromDb();
  }, [reloadCollectionsFromDb]);

  const selectCollection = useCallback(
    (id: string) => {
      setActiveCollectionId(id);
      activeColIdRef.current = id;
      void listCollectionItems(id, { activeUid }, db)
        .then((items) => {
          if (mountedRef.current && activeColIdRef.current === id) {
            setActiveItems(items);
          }
        })
        .catch(() => {});
    },
    [activeUid, db],
  );

  const createNewCollection = useCallback(
    async (input: CreateCollectionInput): Promise<CollectionRecord> => {
      const created = await createCollection(
        {
          ...input,
          ownerUid: input.ownerUid !== undefined ? input.ownerUid : activeUid,
          ownerHandle: input.ownerHandle !== undefined ? input.ownerHandle : activeHandle,
        },
        db,
      );
      setActiveCollectionId(created.id);
      activeColIdRef.current = created.id;
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
      return created;
    },
    [activeHandle, activeUid, db, reloadCollectionsFromDb],
  );

  const updateCollection = useCallback(
    async (
      collectionId: string,
      patch: UpdateCollectionMetadataPatch,
    ): Promise<CollectionRecord | null> => {
      const updated = await updateCollectionMetadata(collectionId, patch, db);
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
      return updated;
    },
    [db, reloadCollectionsFromDb],
  );

  const deleteCollection = useCallback(
    async (collectionId: string): Promise<void> => {
      const target = collections.find((c) => c.id === collectionId);
      if (target && (target.ownerUid || (target.revision ?? 0) > 0)) {
        await softDeleteCollection(collectionId, db);
      } else {
        await deleteCollectionPermanently(collectionId, db);
      }
      if (activeColIdRef.current === collectionId) {
        setActiveCollectionId(ALL_OWNED_COLLECTION_ID);
        activeColIdRef.current = ALL_OWNED_COLLECTION_ID;
      }
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
    },
    [collections, db, reloadCollectionsFromDb],
  );

  const addPrintingToCollection = useCallback(
    async (
      collectionId: string,
      printing: ScryfallPrintingInfo,
      finish: CardFinish,
      quantityDelta = 1,
      note?: string,
    ): Promise<void> => {
      let targetId = collectionId;
      if (!targetId || targetId === ALL_OWNED_COLLECTION_ID) {
        const def = await ensureDefaultCollection(
          { ownerUid: activeUid, ownerHandle: activeHandle },
          db,
        );
        targetId = def.id;
      }
      await upsertCollectionItem(
        targetId,
        buildCollectionItemFromPrinting(printing, finish, quantityDelta, note),
        db,
      );
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
    },
    [activeHandle, activeUid, db, reloadCollectionsFromDb],
  );

  const addCompactCardToCollection = useCallback(
    async (
      collectionId: string,
      card: CompactCard,
      finish: CardFinish = 'nonfoil',
      quantityDelta = 1,
      note?: string,
    ): Promise<void> => {
      let targetId = collectionId;
      if (!targetId || targetId === ALL_OWNED_COLLECTION_ID) {
        const def = await ensureDefaultCollection(
          { ownerUid: activeUid, ownerHandle: activeHandle },
          db,
        );
        targetId = def.id;
      }
      await upsertCollectionItem(
        targetId,
        buildCollectionItemFromCompactCard(card, finish, quantityDelta, note),
        db,
      );
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
    },
    [activeHandle, activeUid, db, reloadCollectionsFromDb],
  );

  const batchAddItemsToCollection = useCallback(
    async (
      collectionId: string,
      inputs: readonly UpsertCollectionItemInput[],
    ): Promise<number> => {
      let targetId = collectionId;
      if (!targetId || targetId === ALL_OWNED_COLLECTION_ID) {
        const def = await ensureDefaultCollection(
          { ownerUid: activeUid, ownerHandle: activeHandle },
          db,
        );
        targetId = def.id;
      }
      const res = await batchUpsertCollectionItems(targetId, inputs, db);
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
      return res?.upsertedItems.length ?? 0;
    },
    [activeHandle, activeUid, db, reloadCollectionsFromDb],
  );

  const setItemQuantity = useCallback(
    async (collectionId: string, itemKey: string, quantity: number): Promise<void> => {
      await setCollectionItemQuantity(collectionId, itemKey, quantity, db);
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
    },
    [db, reloadCollectionsFromDb],
  );

  const editItem = useCallback(
    async (
      collectionId: string,
      itemKey: string,
      patch: UpdateCollectionItemPatch,
    ): Promise<void> => {
      await updateCollectionItem(collectionId, itemKey, patch, db);
      await reloadCollectionsFromDb();
      onMutatedRef.current?.();
    },
    [db, reloadCollectionsFromDb],
  );

  const moveOrCopyItems = useCallback(
    async (
      sourceCollectionId: string,
      targetCollectionId: string,
      itemKeys: readonly string[],
      mode: 'move' | 'copy',
    ): Promise<number> => {
      const res = await moveOrCopyCollectionItems(
        sourceCollectionId,
        targetCollectionId,
        itemKeys,
        mode,
        db,
      );
      if (res.movedCount > 0) {
        await reloadCollectionsFromDb();
        onMutatedRef.current?.();
      }
      return res.movedCount;
    },
    [db, reloadCollectionsFromDb],
  );

  const refreshPrices = useCallback(
    async (
      collectionId?: string,
      forceAll = false,
    ): Promise<RefreshCollectionPricesResult> => {
      refreshAbortRef.current?.abort();
      const abort = new AbortController();
      refreshAbortRef.current = abort;

      const targetIds =
        collectionId && collectionId !== ALL_OWNED_COLLECTION_ID
          ? [collectionId]
          : collections.map((c) => c.id);

      setIsRefreshingPrices(true);
      setPriceRefreshError(null);
      setPriceRefreshProgress(null);

      try {
        const res = await refreshCollectionPricesFromScryfall(targetIds, {
          db,
          forceAll,
          signal: abort.signal,
          onProgress: (p) => {
            if (mountedRef.current) {
              setPriceRefreshProgress({ completed: p.completed, total: p.total });
            }
          },
        });
        if (mountedRef.current) {
          if (res.error) {
            setPriceRefreshError(res.error);
          }
          await reloadCollectionsFromDb();
        }
        return res;
      } finally {
        if (mountedRef.current) {
          setIsRefreshingPrices(false);
          setPriceRefreshProgress(null);
        }
      }
    },
    [collections, db, reloadCollectionsFromDb],
  );

  const allOwnedSummary = useMemo(() => computeAllOwnedSummary(collections), [collections]);
  const activeCollection = useMemo(
    () =>
      activeCollectionId === ALL_OWNED_COLLECTION_ID
        ? null
        : (collections.find((c) => c.id === activeCollectionId) ?? null),
    [activeCollectionId, collections],
  );

  return {
    collections,
    activeCollectionId,
    activeCollection,
    activeItems,
    allOwnedSummary,
    ownedCountsByOracleId,
    isLoading,
    isRefreshingPrices,
    priceRefreshProgress,
    priceRefreshError,
    selectCollection,
    createNewCollection,
    updateCollection,
    deleteCollection,
    addPrintingToCollection,
    addCompactCardToCollection,
    batchAddItemsToCollection,
    setItemQuantity,
    editItem,
    moveOrCopyItems,
    refreshPrices,
    reloadCollectionsFromDb,
  };
}
