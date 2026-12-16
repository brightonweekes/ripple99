import { AlertTriangle, CheckCircle2, RefreshCw, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildSharedDeckUrl,
  humanizeCloudError,
  parseCloudUrlIntents,
  parseSharedCollectionIdFromSearch,
} from './cloud/validation.js';
import { unpackSharedCollectionChunks } from './cloud/collectionSync.js';
import { AccountModal } from './components/AccountModal.js';
import { ActiveFilterBar } from './components/ActiveFilterBar.js';
import { AuthModal } from './components/AuthModal.js';
import { BudgetSwapsModal } from './components/BudgetSwapsModal.js';
import { CardDetailModal } from './components/CardDetailModal.js';
import { CardGrid } from './components/CardGrid.js';
import {
  CollectionsWorkspace,
  type SharedCollectionPreview,
} from './components/CollectionsWorkspace.js';
import { CommandersICanBuildModal } from './components/CommandersICanBuildModal.js';
import { DeckManagerModal, type DeckManagerTab } from './components/DeckManagerModal.js';
import { DeckWorkspace } from './components/DeckWorkspace.js';
import { FilterSidebar } from './components/FilterSidebar.js';
import { FriendsModal } from './components/FriendsModal.js';
import { HeaderBar } from './components/HeaderBar.js';
import { HomeLandingView } from './components/HomeLandingView.js';
import { LegalFooter } from './components/LegalFooter.js';
import { QuickDeckDrawer } from './components/QuickDeckDrawer.js';
import { RippleChainBar } from './components/RippleChainBar.js';
import { SharedDeckBanner } from './components/SharedDeckBanner.js';
import { SyncConflictModal } from './components/SyncConflictModal.js';
import { TableQrModal } from './components/TableQrModal.js';
import { generateDeckId } from './db/deckDb.js';
import {
  ALL_BASIC_LAND_NAMES,
  BASIC_LAND_NAME_TO_COLOR,
  type BasicLandCardMap,
} from './deck/basicLandPlanner.js';
import { computeDeckAnalytics } from './deck/deckAnalytics.js';
import { decodeDeckFromUrlParam } from './deck/urlCodec.js';
import { useCardSearch } from './hooks/useCardSearch.js';
import { useCloudAuth } from './hooks/useCloudAuth.js';
import {
  hydrateCloudDeckToClonedDraft,
  useCloudSync,
} from './hooks/useCloudSync.js';
import { useCollections } from './hooks/useCollections.js';
import { useDeckDraft, type DeckActionNotice } from './hooks/useDeckDraft.js';
import { useFriends } from './hooks/useFriends.js';
import { collectDeckExcludedCardIds } from './search/budgetSwapEngine.js';
import {
  getChooseCommanderFilter,
  getCompatiblePartnerFilter,
} from './search/commanderRules.js';
import {
  hasAppLaunchIntent,
  parseAppLaunchIntent,
} from './search/deepLinkIntent.js';
import {
  buildMergedRippleProfile,
  computeDeckChainBalance,
  extractRippleProfile,
  resolveCanonicalThemeInput,
} from './search/rippleEngine.js';
import type { CompactCard, FunctionalRole, ManaColor } from './types/card.js';
import type { CloudDeckRecord } from './types/cloud.js';
import type { DeckCardEntry, DeckDraft, ViewMode, WorkspaceTab } from './types/deck.js';
import {
  formatFeaturedDeckSource,
  type FeaturedDeckRecord,
} from './types/featuredDeck.js';
import type { RippleMode, ScoredCardMatch } from './types/search.js';

const CardScannerModal = lazy(() => import('./components/CardScannerModal.js'));

function stripUrlQueryParams(...keys: string[]): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  let changed = false;
  for (const key of keys) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    const search = url.searchParams.toString();
    window.history.replaceState(
      null,
      '',
      `${url.pathname}${search ? `?${search}` : ''}${url.hash}`,
    );
  }
}

export function hasAuthReturnIntent(search: string): boolean {
  if (!search || typeof search !== 'string') return false;
  try {
    const params = new URLSearchParams(search);
    return params.get('authReturn') === '1';
  } catch {
    return false;
  }
}

export function shouldRenderLegalFooter(_activeTab: WorkspaceTab): boolean {
  return true;
}

export function hasCloudUrlIntent(search: string): boolean {
  if (!search || typeof search !== 'string') return false;
  try {
    const intents = parseCloudUrlIntents(search);
    if (intents.sharedDeckId || intents.addFriendHandle || parseSharedCollectionIdFromSearch(search)) {
      return true;
    }
    const params = new URLSearchParams(search);
    if (params.has('authReturn') && params.get('authReturn') !== '0') {
      return true;
    }
    const mode = params.get('mode');
    if (
      mode === 'verifyEmail' ||
      mode === 'resetPassword' ||
      Boolean(params.get('oobCode')?.trim())
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function App() {
  const {
    syncStatus,
    availableSubtypes,
    availableKeywords,
    filter,
    searchResult,
    isSearching,
    isLoadingMore,
    updateFilter,
    loadMore,
    resetFilters,
    forceResync,
    resolveCards,
    runOneOffSearch,
    findBudgetSwaps,
    setCollectionIndex,
    analyzeBuildCommanders,
  } = useCardSearch();

  const [hasCloudUrlIntentOnMount] = useState(() =>
    typeof window !== 'undefined' ? hasCloudUrlIntent(window.location.search) : false,
  );
  const cloudAuth = useCloudAuth({ autoConnect: hasCloudUrlIntentOnMount });
  const friends = useFriends(cloudAuth.user, cloudAuth.profile);

  const scheduleCloudPushRef = useRef<() => void>(() => {});
  const handleDeckMutated = useCallback(() => {
    scheduleCloudPushRef.current();
  }, []);

  const {
    deck,
    savedDecks,
    totalCardCount,
    sideboardCardCount,
    totalDeckPriceUsd,
    combinedColorIdentity,
    lastNotice,
    clearNotice,
    setCommander,
    addPartnerCommander,
    removeCommander,
    setLockSearchToCommanderIdentity,
    addCard,
    removeOneCard,
    deleteCard,
    addCardToSideboard,
    removeOneSideboardCard,
    deleteSideboardCard,
    moveCardToSideboard,
    moveCardToMainboard,
    swapCard,
    setBasicLandCounts,
    moveIllegalCardsToSideboard,
    renameDeck,
    setDeckDescription,
    setDeckVisibility,
    setRoleTarget,
    resetRoleTargets,
    clearDeck,
    getCardQuantity,
    isCommander,
    createNewDeck,
    switchDeck,
    duplicateCurrentDeck,
    deleteSavedDeck,
    loadDeckDraft,
    refreshSavedDecks,
    reloadActiveDeckFromDb,
  } = useDeckDraft({ onDeckMutated: handleDeckMutated });

  const refreshSavedDecksRef = useRef(refreshSavedDecks);
  refreshSavedDecksRef.current = refreshSavedDecks;
  const reloadActiveDeckRef = useRef(reloadActiveDeckFromDb);
  reloadActiveDeckRef.current = reloadActiveDeckFromDb;
  const lockIdentityRef = useRef(deck.lockSearchToCommanderIdentity);
  lockIdentityRef.current = deck.lockSearchToCommanderIdentity;

  const collectionsState = useCollections({
    activeUid: cloudAuth.user?.uid ?? null,
    activeHandle: cloudAuth.profile?.handle,
    onCollectionMutated: handleDeckMutated,
    onCollectionIndexChanged: setCollectionIndex,
  });
  const reloadCollectionsRef = useRef(collectionsState.reloadCollectionsFromDb);
  reloadCollectionsRef.current = collectionsState.reloadCollectionsFromDb;

  const cloudSync = useCloudSync({
    user: cloudAuth.user,
    profile: cloudAuth.profile,
    resolveCards,
    savedDecks,
    onSignOut: cloudAuth.signOut,
    onExternalDecksUpdated: async (meta) => {
      await Promise.all([
        refreshSavedDecksRef.current(),
        reloadCollectionsRef.current(),
      ]);
      const nextIdentity = await reloadActiveDeckRef.current((ids) =>
        resolveCards({ ids }).then((res) => res.byId),
      );
      if (nextIdentity === null || meta.reason === 'push') return;

      if (meta.clearedCloudCopies) {
        updateFilter({
          colorIdentity: nextIdentity.length > 0 ? nextIdentity : null,
        });
      } else if (lockIdentityRef.current && nextIdentity.length > 0) {
        updateFilter({ colorIdentity: nextIdentity });
      }
    },
  });
  scheduleCloudPushRef.current = cloudSync.scheduleCloudPush;

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('home');
  const [basicLandCards, setBasicLandCards] = useState<BasicLandCardMap>({});
  const [viewMode, setViewMode] = useState<ViewMode>('standard');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [deckDrawerOpen, setDeckDrawerOpen] = useState(false);
  const [deckManagerTab, setDeckManagerTab] = useState<DeckManagerTab | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [scannerTargetCollectionId, setScannerTargetCollectionId] = useState<string | null>(null);
  const [commandersAnalyzerState, setCommandersAnalyzerState] = useState<{
    open: boolean;
    collectionId: string;
  }>({ open: false, collectionId: '__all_owned__' });
  const [sharedCollectionPreview, setSharedCollectionPreview] =
    useState<SharedCollectionPreview | null>(null);
  const [sharedCollectionLoading, setSharedCollectionLoading] = useState(false);
  const [sharedCollectionError, setSharedCollectionError] = useState<string | null>(null);
  const [budgetSwapModalState, setBudgetSwapModalState] = useState<{
    open: boolean;
    targetCardId: string | null;
  }>({ open: false, targetCardId: null });
  const [tableQrOpen, setTableQrOpen] = useState(false);
  const [inspectedMatch, setInspectedMatch] = useState<ScoredCardMatch | null>(null);

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [friendsModalOpen, setFriendsModalOpen] = useState(false);
  const [pendingFriendHandle, setPendingFriendHandle] = useState<string | null>(null);

  const [sharedDeck, setSharedDeck] = useState<CloudDeckRecord | null>(null);
  const [sharedDeckCommanders, setSharedDeckCommanders] = useState<CompactCard[]>([]);
  const [sharedDeckLoading, setSharedDeckLoading] = useState(false);
  const [sharedDeckError, setSharedDeckError] = useState<string | null>(null);

  const [commanderNamesById, setCommanderNamesById] = useState<Record<string, string>>({});
  const [cloudNotice, setCloudNotice] = useState<DeckActionNotice | null>(null);
  const [rippleSeedCards, setRippleSeedCards] = useState<CompactCard[]>([]);
  const [hideDeckCardsInRipple, setHideDeckCardsInRipple] = useState(false);

  const handledShareUrlRef = useRef(false);
  const handledCloudUrlRef = useRef(false);
  const handledLaunchUrlRef = useRef(false);
  const initialAuthReturnRef = useRef<boolean>(
    typeof window !== 'undefined' && hasAuthReturnIntent(window.location.search),
  );
  const handledAuthReturnRef = useRef(false);
  const promptedAuthForFriendRef = useRef(false);
  const openedFriendsForPendingRef = useRef(false);

  const analytics = useMemo(() => computeDeckAnalytics(deck), [deck]);

  const deckMainboardCards = useMemo(
    () => Object.values(deck.mainboard).map((entry) => entry.card),
    [deck.mainboard],
  );
  const deckAllCardIds = useMemo(
    () => [
      ...deck.commanders.map((c) => c.id),
      ...Object.keys(deck.mainboard),
    ],
    [deck.commanders, deck.mainboard],
  );
  const deckExcludedIds = useMemo(() => collectDeckExcludedCardIds(deck), [deck]);

  const activeRippleSeeds = useMemo(() => {
    const ids = filter.rippleSeedIds ?? [];
    if (ids.length === 0) return [];
    const byId = new Map<string, CompactCard>();
    for (const c of deck.commanders) byId.set(c.id, c);
    for (const c of rippleSeedCards) byId.set(c.id, c);
    return ids.map((id) => byId.get(id)).filter((c): c is CompactCard => Boolean(c));
  }, [deck.commanders, filter.rippleSeedIds, rippleSeedCards]);

  const activeRippleProfile = useMemo(
    () => buildMergedRippleProfile(activeRippleSeeds, filter.themes, filter.themeQuery),
    [activeRippleSeeds, filter.themes, filter.themeQuery],
  );

  const deckChainBalance = useMemo(
    () =>
      activeRippleProfile
        ? computeDeckChainBalance(activeRippleProfile, deckMainboardCards)
        : null,
    [activeRippleProfile, deckMainboardCards],
  );

  useEffect(() => {
    if (!hideDeckCardsInRipple) return;
    if (!activeRippleProfile) return;
    updateFilter({ excludeCardIds: deckAllCardIds });
  }, [activeRippleProfile, deckAllCardIds, hideDeckCardsInRipple, updateFilter]);

  const cloudShareActive =
    Boolean(cloudAuth.user?.emailVerified) &&
    (deck.visibility === 'link' || deck.visibility === 'public');

  const cloudShareUrl = useMemo(() => {
    if (typeof window === 'undefined') return null;
    try {
      return buildSharedDeckUrl(window.location.origin, window.location.pathname, deck.id);
    } catch {
      return null;
    }
  }, [deck.id]);

  // If a saved deck already has a locked Commander on initial load, mirror its color identity into search
  useEffect(() => {
    if (deck.lockSearchToCommanderIdentity && deck.commanders.length > 0) {
      updateFilter({ colorIdentity: combinedColorIdentity });
    }
    // Intentional mount-only hydration sync
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dismissSharedDeckBanner = useCallback(() => {
    setSharedDeck(null);
    setSharedDeckCommanders([]);
    setSharedDeckLoading(false);
    setSharedDeckError(null);
  }, []);

  const openSharedDeckById = useCallback(
    async (deckId: string) => {
      setSharedDeck(null);
      setSharedDeckCommanders([]);
      setSharedDeckError(null);
      setSharedDeckLoading(true);
      try {
        const fetched = await friends.loadSharedDeck(deckId);
        if (!fetched) {
          setSharedDeckError(
            cloudAuth.isConfigured
              ? 'This shared deck could not be found, or its owner has made it private.'
              : 'Cloud sharing is not configured in this build.',
          );
          return;
        }
        setSharedDeck(fetched);
      } catch (err) {
        setSharedDeckError(humanizeCloudError(err).message);
      } finally {
        setSharedDeckLoading(false);
      }
    },
    [cloudAuth.isConfigured, friends],
  );

  const openSharedCollectionById = useCallback(
    async (collectionId: string) => {
      setActiveTab('collections');
      setSharedCollectionPreview(null);
      setSharedCollectionError(null);
      setSharedCollectionLoading(true);
      try {
        const fetched = await friends.loadSharedCollection(collectionId);
        if (!fetched) {
          setSharedCollectionError(
            cloudAuth.isConfigured
              ? 'This shared collection could not be found, or its owner has made it private.'
              : 'Cloud sharing is not configured in this build.',
          );
          return;
        }
        const unpackedItems = unpackSharedCollectionChunks(fetched.collection, fetched.chunks);
        setSharedCollectionPreview({
          collection: fetched.collection,
          items: unpackedItems,
        });
      } catch (err) {
        setSharedCollectionError(humanizeCloudError(err).message);
      } finally {
        setSharedCollectionLoading(false);
      }
    },
    [cloudAuth.isConfigured, friends],
  );

  const handleCopySharedCollection = useCallback(
    async (preview: SharedCollectionPreview) => {
      const created = await collectionsState.createNewCollection({
        name: `${preview.collection.name} (Copy)`,
        description: preview.collection.description,
        kind: preview.collection.kind,
        countsAsOwned: false,
      });
      await collectionsState.batchAddItemsToCollection(
        created.id,
        preview.items.map((item) => ({
          oracleId: item.oracleId,
          scryfallId: item.scryfallId,
          finish: item.finish,
          quantityDelta: item.quantity,
          setCode: item.setCode,
          setName: item.setName,
          collectorNumber: item.collectorNumber,
          treatmentLabels: item.treatmentLabels,
          name: item.name,
          commanderLegal: item.commanderLegal,
          priceUsd: item.lastPriceUsd,
          note: item.note,
        })),
      );
      setSharedCollectionPreview(null);
      setCloudNotice({
        message: `Copied "${preview.collection.name}" (${preview.items.length} entries) to your collections.`,
      });
    },
    [collectionsState],
  );

  const cloneCloudDeckRecord = useCallback(
    async (sourceDeck: CloudDeckRecord) => {
      try {
        const cloned = await hydrateCloudDeckToClonedDraft(sourceDeck, resolveCards);
        const nextIdentity = loadDeckDraft(
          cloned,
          `Cloned "${cloned.name}" into your Studio.`,
        );
        updateFilter({
          colorIdentity:
            cloned.commanders.length > 0 && cloned.lockSearchToCommanderIdentity
              ? nextIdentity
              : null,
        });
        setActiveTab('deck');
        dismissSharedDeckBanner();
      } catch (err) {
        setCloudNotice({
          message: humanizeCloudError(err).message,
          isError: true,
        });
      }
    },
    [dismissSharedDeckBanner, loadDeckDraft, resolveCards, updateFilter],
  );

  // Hydrate `?d=...` shared deck URL once the Web Worker catalog is ready
  useEffect(() => {
    if (syncStatus.stage !== 'ready' || handledShareUrlRef.current) return;
    handledShareUrlRef.current = true;
    if (typeof window === 'undefined') return;

    const params = new URLSearchParams(window.location.search);
    const encoded = params.get('d');
    if (!encoded) return;

    const decoded = decodeDeckFromUrlParam(encoded);
    if (!decoded) return;

    void (async () => {
      const allIds = Array.from(
        new Set([
          ...decoded.commanderIds,
          ...decoded.mainboard.map(([id]) => id),
          ...decoded.sideboard.map(([id]) => id),
        ]),
      );
      const { byId } = await resolveCards({ ids: allIds });

      const commanders: CompactCard[] = [];
      for (const id of decoded.commanderIds) {
        const card = byId[id];
        if (card) commanders.push(card);
      }

      const mainboard: Record<string, DeckCardEntry> = {};
      for (const [id, qty] of decoded.mainboard) {
        const card = byId[id];
        if (card && qty > 0) mainboard[id] = { card, quantity: qty };
      }

      const sideboard: Record<string, DeckCardEntry> = {};
      for (const [id, qty] of decoded.sideboard) {
        const card = byId[id];
        if (card && qty > 0) sideboard[id] = { card, quantity: qty };
      }

      const now = new Date().toISOString();
      const sharedDraft: DeckDraft = {
        id: generateDeckId(),
        name: decoded.name || 'Shared Commander Deck',
        commanders,
        mainboard,
        sideboard,
        lockSearchToCommanderIdentity: true,
        visibility: 'private',
        revision: 0,
        syncStatus: 'local',
        createdAt: now,
        updatedAt: now,
      };

      const nextIdentity = loadDeckDraft(
        sharedDraft,
        `Loaded shared deck "${sharedDraft.name}".`,
      );
      updateFilter({
        colorIdentity: commanders.length > 0 ? nextIdentity : null,
      });
      setActiveTab('deck');
      stripUrlQueryParams('d');
    })();
  }, [syncStatus.stage, resolveCards, loadDeckDraft, updateFilter]);

  // Parse cloud query intents (`?deck=<id>` and `?addFriend=<handle>`) cleanly on mount
  useEffect(() => {
    if (handledCloudUrlRef.current || typeof window === 'undefined') return;
    handledCloudUrlRef.current = true;

    const { sharedDeckId, addFriendHandle } = parseCloudUrlIntents(window.location.search);
    const sharedCollectionId = parseSharedCollectionIdFromSearch(window.location.search);
    if (sharedDeckId) {
      stripUrlQueryParams('deck');
      void openSharedDeckById(sharedDeckId);
    }
    if (sharedCollectionId) {
      stripUrlQueryParams('collection');
      void openSharedCollectionById(sharedCollectionId);
    }
    if (addFriendHandle) {
      stripUrlQueryParams('addFriend');
      setPendingFriendHandle(addFriendHandle);
    }
  }, [openSharedCollectionById, openSharedDeckById]);

  // Hydrate SEO launch deep links (`?commander=`, `?theme=`, `?budget=`, `?tool=`) once catalog is ready
  useEffect(() => {
    if (syncStatus.stage !== 'ready' || handledLaunchUrlRef.current) return;
    handledLaunchUrlRef.current = true;
    if (typeof window === 'undefined') return;

    const rawParams = new URLSearchParams(window.location.search);
    if (rawParams.has('d') || rawParams.has('deck')) return;

    const intent = parseAppLaunchIntent(window.location.search);
    if (!hasAppLaunchIntent(intent)) return;

    stripUrlQueryParams('commander', 'mode', 'theme', 'budget', 'tool');

    if (intent.commanderQuery) {
      const targetQuery = intent.commanderQuery;
      void (async () => {
        const resolved = await resolveCards({
          ids: [targetQuery],
          names: [targetQuery],
        });
        const card =
          resolved.byId[targetQuery] ??
          resolved.byName[targetQuery.toLowerCase()];
        if (!card || !card.isCommanderEligible) return;

        const nextIdentity = setCommander(card);
        if (nextIdentity === null) return;
        const seedProfile = extractRippleProfile([card]);
        setRippleSeedCards([card]);
        updateFilter(
          {
            rippleSeedIds: [card.id],
            rippleMode: intent.rippleMode ?? 'all',
            rippleHookKey: null,
            themeQuery: '',
            themes: seedProfile.defaultThemes,
            roles: [],
            commanderOnly: false,
            partnerType: null,
            maxPriceUsd: intent.maxPriceUsd,
            sortBy: 'synergy',
            colorIdentity: deck.lockSearchToCommanderIdentity
              ? nextIdentity
              : filter.colorIdentity,
          },
          { immediate: true },
        );
        setActiveTab('search');
      })();
      return;
    }

    if (intent.themeInput) {
      const canonical = resolveCanonicalThemeInput(intent.themeInput);
      if (canonical) {
        updateFilter(
          {
            rippleSeedIds: [],
            rippleHookKey: null,
            themeQuery: '',
            themes: [canonical],
            maxPriceUsd: intent.maxPriceUsd,
            commanderOnly: false,
            partnerType: null,
            sortBy: 'synergy',
          },
          { immediate: true },
        );
        setRippleSeedCards([]);
        setActiveTab('search');
        return;
      }
    }

    if (intent.tool === 'budget-swaps') {
      setActiveTab('deck');
      if (Object.keys(deck.mainboard).length > 0) {
        setBudgetSwapModalState({ open: true, targetCardId: null });
      }
      return;
    }

    if (intent.tool === 'partner') {
      updateFilter(
        {
          rippleSeedIds: [],
          themes: [],
          themeQuery: '',
          commanderOnly: true,
          partnerType: 'partner',
          sortBy: 'edhrec',
          colorIdentity: null,
        },
        { immediate: true },
      );
      setActiveTab('search');
      return;
    }

    if (intent.tool === 'ripple') {
      if (deck.commanders.length > 0) {
        const seedProfile = extractRippleProfile(deck.commanders);
        setRippleSeedCards(deck.commanders);
        updateFilter(
          {
            rippleSeedIds: deck.commanders.map((c) => c.id),
            rippleMode: intent.rippleMode ?? 'all',
            themes: seedProfile.defaultThemes,
            sortBy: 'synergy',
            commanderOnly: false,
            colorIdentity: deck.lockSearchToCommanderIdentity
              ? combinedColorIdentity
              : filter.colorIdentity,
          },
          { immediate: true },
        );
      } else {
        updateFilter(
          getChooseCommanderFilter({ sortBy: 'edhrec', pageSize: filter.pageSize }),
          { immediate: true },
        );
      }
      setActiveTab('search');
    }
  }, [
    combinedColorIdentity,
    deck.commanders,
    deck.lockSearchToCommanderIdentity,
    deck.mainboard,
    filter.colorIdentity,
    filter.pageSize,
    resolveCards,
    setCommander,
    syncStatus.stage,
    updateFilter,
  ]);

  // Guide `?addFriend=<handle>` through Auth (if needed) into FriendsModal prefilled
  useEffect(() => {
    if (!pendingFriendHandle || cloudAuth.authLoading) return;

    if (!cloudAuth.user || !cloudAuth.user.emailVerified) {
      if (!promptedAuthForFriendRef.current) {
        promptedAuthForFriendRef.current = true;
        cloudAuth.clearError();
        setAuthModalOpen(true);
      }
      return;
    }

    if (cloudAuth.profile && !openedFriendsForPendingRef.current) {
      openedFriendsForPendingRef.current = true;
      setAuthModalOpen(false);
      friends.clearError();
      setFriendsModalOpen(true);
    }
  }, [
    cloudAuth,
    friends,
    pendingFriendHandle,
  ]);

  // Auto-close AuthModal once signed in and email-verified (when not redirected above)
  useEffect(() => {
    if (authModalOpen && cloudAuth.user?.emailVerified && !pendingFriendHandle) {
      setAuthModalOpen(false);
    }
  }, [authModalOpen, cloudAuth.user?.emailVerified, pendingFriendHandle]);

  // Refresh verification status if returning via email continueUrl (?authReturn=1)
  useEffect(() => {
    if (handledAuthReturnRef.current || !initialAuthReturnRef.current) return;
    if (cloudAuth.authLoading) return;
    handledAuthReturnRef.current = true;
    stripUrlQueryParams('authReturn');
    if (cloudAuth.user) {
      void cloudAuth.refreshVerificationStatus().catch(() => {
        // Error surfaced via cloudAuth.error
      });
    }
  }, [cloudAuth]);

  // Resolve the 5 standard colored basic land cards lazily once the catalog is ready
  // and the user visits the Deck workspace.
  useEffect(() => {
    if (syncStatus.stage !== 'ready' || activeTab !== 'deck') return;
    if (Object.keys(basicLandCards).length >= ALL_BASIC_LAND_NAMES.length) return;

    let cancelled = false;
    void resolveCards({ names: [...ALL_BASIC_LAND_NAMES] }).then(({ byName }) => {
      if (cancelled) return;
      const next: BasicLandCardMap = {};
      for (const [nameKey, color] of Object.entries(BASIC_LAND_NAME_TO_COLOR)) {
        const card = byName[nameKey];
        if (card) {
          next[color] = card;
        }
      }
      if (Object.keys(next).length > 0) {
        setBasicLandCards(next);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [activeTab, basicLandCards, resolveCards, syncStatus.stage]);

  // Resolve commander cards for SharedDeckBanner preview once catalog is ready
  useEffect(() => {
    if (!sharedDeck || syncStatus.stage !== 'ready') return;
    if (sharedDeck.commanderOracleIds.length === 0) {
      setSharedDeckCommanders([]);
      return;
    }

    let cancelled = false;
    void resolveCards({ ids: sharedDeck.commanderOracleIds })
      .then(({ byId }) => {
        if (cancelled) return;
        const resolvedCmds: CompactCard[] = [];
        for (const oid of sharedDeck.commanderOracleIds) {
          const card = byId[oid];
          if (card) resolvedCmds.push(card);
        }
        setSharedDeckCommanders(resolvedCmds);
      })
      .catch(() => {
        if (!cancelled) setSharedDeckCommanders([]);
      });

    return () => {
      cancelled = true;
    };
  }, [sharedDeck, syncStatus.stage, resolveCards]);

  // Resolve friend deck commander names for FriendsModal summaries
  const friendCommanderIds = useMemo(() => {
    const ids = new Set<string>();
    for (const deckList of Object.values(friends.friendDecksByUid)) {
      for (const summary of deckList) {
        for (const cid of summary.commanderOracleIds) {
          if (cid) ids.add(cid);
        }
      }
    }
    return Array.from(ids);
  }, [friends.friendDecksByUid]);

  useEffect(() => {
    if (syncStatus.stage !== 'ready' || friendCommanderIds.length === 0) return;

    let cancelled = false;
    void resolveCards({ ids: friendCommanderIds })
      .then(({ byId }) => {
        if (cancelled) return;
        const nextMap: Record<string, string> = {};
        for (const id of friendCommanderIds) {
          const card = byId[id];
          if (card) nextMap[id] = card.name;
        }
        setCommanderNamesById(nextMap);
      })
      .catch(() => {
        // Non-fatal preview enrichment failure
      });

    return () => {
      cancelled = true;
    };
  }, [friendCommanderIds, syncStatus.stage, resolveCards]);

  // Auto-dismiss toast notifications
  useEffect(() => {
    if (!lastNotice) return;
    const timer = window.setTimeout(() => clearNotice(), 3400);
    return () => window.clearTimeout(timer);
  }, [lastNotice, clearNotice]);

  useEffect(() => {
    if (!cloudNotice) return;
    const timer = window.setTimeout(() => setCloudNotice(null), 3800);
    return () => window.clearTimeout(timer);
  }, [cloudNotice]);

  const syncFilterIdentity = useCallback(
    (nextIdentity: ManaColor[] | null, hasCommanders: boolean) => {
      if (!deck.lockSearchToCommanderIdentity) return;
      updateFilter({
        colorIdentity: hasCommanders ? nextIdentity : null,
      });
    },
    [deck.lockSearchToCommanderIdentity, updateFilter],
  );

  const handleSetCommander = useCallback(
    (card: CompactCard) => {
      const nextIdentity = setCommander(card);
      if (nextIdentity === null) return;

      const seedProfile = extractRippleProfile([card]);
      setRippleSeedCards([card]);
      updateFilter({
        colorIdentity: deck.lockSearchToCommanderIdentity ? nextIdentity : filter.colorIdentity,
        commanderOnly: false,
        partnerType: null,
        rippleSeedIds: [card.id],
        rippleMode: 'all',
        rippleHookKey: null,
        themes: seedProfile.defaultThemes,
        themeQuery: '',
        sortBy: 'synergy',
      });
    },
    [
      deck.lockSearchToCommanderIdentity,
      filter.colorIdentity,
      setCommander,
      updateFilter,
    ],
  );

  const handleAddPartner = useCallback(
    (card: CompactCard) => {
      const nextIdentity = addPartnerCommander(card);
      if (nextIdentity === null) return;

      const nextSeeds = [...deck.commanders.filter((c) => c.id !== card.id), card];
      const seedProfile = extractRippleProfile(nextSeeds);
      setRippleSeedCards(nextSeeds);
      updateFilter({
        colorIdentity: deck.lockSearchToCommanderIdentity ? nextIdentity : filter.colorIdentity,
        commanderOnly: false,
        partnerType: null,
        query: '',
        rippleSeedIds: nextSeeds.map((c) => c.id),
        rippleMode: 'all',
        rippleHookKey: null,
        themes: seedProfile.defaultThemes,
        themeQuery: '',
        sortBy: 'synergy',
      });
    },
    [
      addPartnerCommander,
      deck.commanders,
      deck.lockSearchToCommanderIdentity,
      filter.colorIdentity,
      updateFilter,
    ],
  );

  const handleRemoveCommander = useCallback(
    (cardId: string) => {
      const remaining = deck.commanders.filter((c) => c.id !== cardId);
      const nextIdentity = removeCommander(cardId);
      syncFilterIdentity(nextIdentity, remaining.length > 0);
      if ((filter.rippleSeedIds ?? []).length > 0) {
        setRippleSeedCards(remaining);
        if (remaining.length === 0) {
          setHideDeckCardsInRipple(false);
          updateFilter({
            rippleSeedIds: [],
            rippleHookKey: null,
            themes: [],
            rippleMode: 'all',
            excludeCardIds: [],
            sortBy: 'edhrec',
          });
        } else {
          const nextProfile = extractRippleProfile(remaining);
          updateFilter({
            rippleSeedIds: remaining.map((c) => c.id),
            rippleHookKey: null,
            themes: nextProfile.defaultThemes,
          });
        }
      }
    },
    [deck.commanders, filter.rippleSeedIds, removeCommander, syncFilterIdentity, updateFilter],
  );

  const handleClearCommanders = useCallback(() => {
    for (const cmd of deck.commanders) {
      removeCommander(cmd.id);
    }
    syncFilterIdentity(null, false);
    if ((filter.rippleSeedIds ?? []).length > 0) {
      setRippleSeedCards([]);
      setHideDeckCardsInRipple(false);
      updateFilter({
        rippleSeedIds: [],
        themes: [],
        themeQuery: '',
        rippleMode: 'all',
        rippleHookKey: null,
        excludeCardIds: [],
        sortBy: 'edhrec',
      });
    }
  }, [deck.commanders, filter.rippleSeedIds, removeCommander, syncFilterIdentity, updateFilter]);

  const handleToggleIdentityLock = useCallback(
    (locked: boolean) => {
      setLockSearchToCommanderIdentity(locked);
      if (locked && deck.commanders.length > 0) {
        updateFilter({ colorIdentity: combinedColorIdentity });
      } else if (!locked) {
        updateFilter({ colorIdentity: null });
      }
    },
    [
      combinedColorIdentity,
      deck.commanders.length,
      setLockSearchToCommanderIdentity,
      updateFilter,
    ],
  );

  const handleClearDeck = useCallback(() => {
    clearDeck();
    syncFilterIdentity(null, false);
    setRippleSeedCards([]);
    setHideDeckCardsInRipple(false);
    updateFilter({
      rippleSeedIds: [],
      themes: [],
      themeQuery: '',
      rippleMode: 'all',
      rippleHookKey: null,
      excludeCardIds: [],
      sortBy: 'edhrec',
    });
  }, [clearDeck, syncFilterIdentity, updateFilter]);

  const handleMatchCommanderSynergy = useCallback(() => {
    if (deck.commanders.length === 0) return;
    const seedProfile = extractRippleProfile(deck.commanders);
    setRippleSeedCards(deck.commanders);
    updateFilter({
      rippleSeedIds: deck.commanders.map((c) => c.id),
      rippleMode: 'all',
      rippleHookKey: null,
      themeQuery: '',
      sortBy: 'synergy',
      themes: seedProfile.defaultThemes,
      roles: [],
      commanderOnly: false,
      partnerType: null,
      colorIdentity: deck.lockSearchToCommanderIdentity
        ? combinedColorIdentity
        : filter.colorIdentity,
    });
    setActiveTab('search');
  }, [
    combinedColorIdentity,
    deck.commanders,
    deck.lockSearchToCommanderIdentity,
    filter.colorIdentity,
    updateFilter,
  ]);

  const handleFindPartner = useCallback(() => {
    const primary = deck.commanders[0];
    if (!primary) return;
    const patch = getCompatiblePartnerFilter(primary);
    if (!patch) return;

    updateFilter({
      ...patch,
      rippleSeedIds: [],
      themes: [],
      rippleHookKey: null,
      colorIdentity: null,
    });
    setActiveTab('search');
  }, [deck.commanders, updateFilter]);

  const handleChooseCommander = useCallback(() => {
    updateFilter(
      getChooseCommanderFilter({
        sortBy: filter.sortBy,
        sortDirection: filter.sortDirection,
        pageSize: filter.pageSize,
      }),
      { immediate: true },
    );
    setActiveTab('search');
    window.scrollTo?.({ top: 0, behavior: 'smooth' });
  }, [filter.pageSize, filter.sortBy, filter.sortDirection, updateFilter]);

  const handleFindSimilar = useCallback(
    (card: CompactCard) => {
      const seedProfile = extractRippleProfile([card]);
      setRippleSeedCards([card]);
      updateFilter({
        rippleSeedIds: [card.id],
        rippleMode: 'all',
        rippleHookKey: null,
        themeQuery: '',
        sortBy: 'synergy',
        themes: seedProfile.defaultThemes,
        roles: [],
        commanderOnly: false,
        partnerType: null,
      });
      setActiveTab('search');
    },
    [updateFilter],
  );

  const handleQuickFilterRole = useCallback(
    (role: FunctionalRole | 'lands') => {
      updateFilter({
        roles: role === 'lands' ? [] : [role],
        cardTypes: role === 'lands' ? ['Land'] : [],
        commanderOnly: false,
        partnerType: null,
        colorIdentity:
          deck.lockSearchToCommanderIdentity && deck.commanders.length > 0
            ? combinedColorIdentity
            : filter.colorIdentity,
      });
      setActiveTab('search');
    },
    [
      combinedColorIdentity,
      deck.commanders.length,
      deck.lockSearchToCommanderIdentity,
      filter.colorIdentity,
      updateFilter,
    ],
  );

  const handleStartNewDeckFromHome = useCallback(() => {
    void createNewDeck().then(() => {
      syncFilterIdentity(null, false);
      setActiveTab('deck');
      window.scrollTo?.({ top: 0, behavior: 'smooth' });
    });
  }, [createNewDeck, syncFilterIdentity]);

  const handleResumeDeckFromHome = useCallback(
    (deckId: string) => {
      if (deckId === deck.id) {
        setActiveTab('deck');
        window.scrollTo?.({ top: 0, behavior: 'smooth' });
        return;
      }
      void switchDeck(deckId, async (ids) => {
        const res = await resolveCards({ ids });
        return res.byId;
      }).then((nextIdentity) => {
        if (nextIdentity !== null && deck.lockSearchToCommanderIdentity) {
          updateFilter({ colorIdentity: nextIdentity.length > 0 ? nextIdentity : null });
        }
        setActiveTab('deck');
        window.scrollTo?.({ top: 0, behavior: 'smooth' });
      });
    },
    [deck.id, deck.lockSearchToCommanderIdentity, resolveCards, switchDeck, updateFilter],
  );

  const handleImportFeaturedDeck = useCallback(
    (
      featured: FeaturedDeckRecord,
      commanders: CompactCard[],
      mainboard: Record<string, DeckCardEntry>,
    ) => {
      const now = new Date().toISOString();
      const attribution = formatFeaturedDeckSource(featured);
      const sourceNote = featured.sourceUrl
        ? `Imported from ${attribution} (${featured.sourceUrl}).`
        : `Imported from ${attribution}.`;
      const description = featured.summary
        ? `${featured.summary}\n\n${sourceNote}`
        : sourceNote;

      const draft: DeckDraft = {
        id: generateDeckId(),
        name: featured.name,
        description,
        commanders,
        mainboard,
        sideboard: {},
        lockSearchToCommanderIdentity: true,
        synergyThemes: featured.themes.slice(0, 8),
        visibility: 'private',
        revision: 0,
        syncStatus: 'local',
        createdAt: now,
        updatedAt: now,
      };
      const nextIdentity = loadDeckDraft(
        draft,
        `Imported "${featured.name}" into your Studio.`,
      );
      updateFilter({
        colorIdentity: draft.commanders.length > 0 ? nextIdentity : null,
      });
      setActiveTab('deck');
      window.scrollTo?.({ top: 0, behavior: 'smooth' });
    },
    [loadDeckDraft, updateFilter],
  );

  const handleRippleModeChange = useCallback(
    (nextMode: RippleMode) => {
      updateFilter({ rippleMode: nextMode, page: 1 });
    },
    [updateFilter],
  );

  const handleRippleHookChange = useCallback(
    (nextHookKey: string | null) => {
      updateFilter({ rippleHookKey: nextHookKey, page: 1 });
    },
    [updateFilter],
  );

  const handleToggleHideDeckCardsInRipple = useCallback(
    (hide: boolean) => {
      setHideDeckCardsInRipple(hide);
      updateFilter({
        excludeCardIds: hide ? deckAllCardIds : [],
        page: 1,
      });
    },
    [deckAllCardIds, updateFilter],
  );

  const handleRemoveRippleTheme = useCallback(
    (themeId: string) => {
      const nextThemes = filter.themes.filter((t) => t !== themeId);
      if (nextThemes.length === 0 && !filter.themeQuery.trim()) {
        setRippleSeedCards([]);
        setHideDeckCardsInRipple(false);
        updateFilter({
          themes: [],
          rippleSeedIds: [],
          rippleMode: 'all',
          rippleHookKey: null,
          excludeCardIds: [],
          sortBy: 'edhrec',
        });
      } else {
        updateFilter({ themes: nextThemes, rippleHookKey: null });
      }
    },
    [filter.themeQuery, filter.themes, updateFilter],
  );

  const handleClearRipple = useCallback(() => {
    setRippleSeedCards([]);
    setHideDeckCardsInRipple(false);
    updateFilter({
      rippleSeedIds: [],
      themes: [],
      themeQuery: '',
      rippleMode: 'all',
      rippleHookKey: null,
      excludeCardIds: [],
      sortBy: 'edhrec',
    });
  }, [updateFilter]);

  const handleFilterByRole = useCallback(
    (role: FunctionalRole) => {
      if (!filter.roles.includes(role)) {
        updateFilter({ roles: [...filter.roles, role] });
      }
      setActiveTab('search');
    },
    [filter.roles, updateFilter],
  );

  const handleFilterByTheme = useCallback(
    (themeId: string) => {
      if (!filter.themes.includes(themeId)) {
        updateFilter({
          themes: [...filter.themes, themeId],
          sortBy: filter.sortBy === 'edhrec' ? 'synergy' : filter.sortBy,
        });
      }
      setActiveTab('search');
    },
    [filter.sortBy, filter.themes, updateFilter],
  );

  const handleInspectRawCard = useCallback(
    (card: CompactCard) => {
      const liveMatch = searchResult?.matches.find((m) => m.card.id === card.id);
      setInspectedMatch(liveMatch ?? { card, synergyScore: 0, matchedReasons: [] });
    },
    [searchResult],
  );

  const handlePageChange = useCallback(
    (nextPage: number) => {
      window.scrollTo?.(0, 0);
      updateFilter({ page: nextPage });
    },
    [updateFilter],
  );

  const handleResetFilters = useCallback(() => {
    setRippleSeedCards([]);
    setHideDeckCardsInRipple(false);
    resetFilters();
    if (deck.lockSearchToCommanderIdentity && deck.commanders.length > 0) {
      updateFilter({ colorIdentity: combinedColorIdentity });
    }
  }, [
    combinedColorIdentity,
    deck.commanders.length,
    deck.lockSearchToCommanderIdentity,
    resetFilters,
    updateFilter,
  ]);

  const handleSwitchDeck = useCallback(
    async (deckId: string) => {
      const nextIdentity = await switchDeck(deckId, async (ids) => {
        const res = await resolveCards({ ids });
        return res.byId;
      });
      if (nextIdentity !== null && deck.lockSearchToCommanderIdentity) {
        updateFilter({ colorIdentity: nextIdentity.length > 0 ? nextIdentity : null });
      }
    },
    [deck.lockSearchToCommanderIdentity, resolveCards, switchDeck, updateFilter],
  );

  const handleCreateNewDeck = useCallback(
    async (name?: string) => {
      await createNewDeck(name);
      syncFilterIdentity(null, false);
    },
    [createNewDeck, syncFilterIdentity],
  );

  const handleImportDeckDraft = useCallback(
    (draft: DeckDraft, noticeMessage?: string) => {
      const nextIdentity = loadDeckDraft(draft, noticeMessage);
      updateFilter({
        colorIdentity: draft.commanders.length > 0 ? nextIdentity : null,
      });
      setActiveTab('deck');
    },
    [loadDeckDraft, updateFilter],
  );

  const handleOpenCloudAuthOrAccount = useCallback(() => {
    cloudAuth.activateCloud();
    if (!cloudAuth.user || !cloudAuth.user.emailVerified) {
      cloudAuth.clearError();
      setAuthModalOpen(true);
      return;
    }
    if (cloudSync.conflicts.length > 0) {
      cloudSync.openConflictModal();
      return;
    }
    cloudAuth.clearError();
    cloudSync.clearSyncError();
    setAccountModalOpen(true);
  }, [cloudAuth, cloudSync]);

  const handleOpenFriendsModal = useCallback(() => {
    cloudAuth.activateCloud();
    friends.clearError();
    setFriendsModalOpen(true);
  }, [cloudAuth, friends]);

  const handleExportAccountData = useCallback(async () => {
    let url: string | null = null;
    try {
      const bundle = await cloudSync.exportAllData();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const handleSlug = cloudAuth.profile?.handle || 'commander-vault';
      a.download = `ripple99-backup-${handleSlug}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setCloudNotice({ message: 'Downloaded cloud & local JSON backup.' });
    } catch (err) {
      setCloudNotice({
        message: humanizeCloudError(err).message,
        isError: true,
      });
    } finally {
      if (url) {
        URL.revokeObjectURL(url);
      }
    }
  }, [cloudAuth.profile?.handle, cloudSync]);

  const handleSignOutAccount = useCallback(
    async (clearLocalCloudCopies: boolean) => {
      await cloudSync.signOutWithCleanup(clearLocalCloudCopies);
      setAccountModalOpen(false);
      setCloudNotice({
        message: clearLocalCloudCopies
          ? 'Signed out and cleared cloud decks from this device.'
          : 'Signed out. Local copies remain available offline.',
      });
    },
    [cloudSync],
  );

  const handleDeleteAccount = useCallback(
    async (reauthPassword?: string) => {
      const uid = cloudAuth.user?.uid;
      await cloudAuth.deleteAccount(reauthPassword);
      if (uid) {
        await cloudSync.cleanupAfterAccountDeletion(uid);
      }
      setAccountModalOpen(false);
      setCloudNotice({ message: 'Deleted cloud account and cleared cloud sync data.' });
    },
    [cloudAuth, cloudSync],
  );

  const handleCloneFriendDeckById = useCallback(
    async (deckId: string) => {
      try {
        const fetched = await friends.loadSharedDeck(deckId);
        if (!fetched) {
          setCloudNotice({
            message: 'Shared deck could not be loaded.',
            isError: true,
          });
          return;
        }
        setFriendsModalOpen(false);
        await cloneCloudDeckRecord(fetched);
      } catch (err) {
        setCloudNotice({
          message: humanizeCloudError(err).message,
          isError: true,
        });
      }
    },
    [cloneCloudDeckRecord, friends],
  );

  const activeNotice = cloudNotice ?? lastNotice;
  const isReady = syncStatus.stage === 'ready';

  return (
    <div className="flex min-h-screen flex-col bg-slate-950 text-slate-100">
      <div className="flex-1">
        <HeaderBar
          query={filter.query}
          onQueryChange={(query) => updateFilter({ query })}
          activeTab={activeTab}
          onTabChange={setActiveTab}
          commanders={deck.commanders}
          totalDeckCards={totalCardCount}
          syncStatus={syncStatus}
          cloudUser={cloudAuth.user}
          cloudProfile={cloudAuth.profile}
          cloudSyncStatus={cloudSync.overallSyncStatus}
          isCloudSyncing={cloudSync.isSyncing}
          conflictCount={cloudSync.conflicts.length}
          incomingFriendRequestsCount={friends.incomingRequests.length}
          onOpenDeckDrawer={() => setDeckDrawerOpen(true)}
          onOpenDeckManager={() => setDeckManagerTab('decks')}
          onOpenScanner={() => setScannerOpen(true)}
          onOpenFriends={handleOpenFriendsModal}
          onOpenCloudAuthOrAccount={handleOpenCloudAuthOrAccount}
          onMatchCommanderSynergy={handleMatchCommanderSynergy}
          onFindPartner={handleFindPartner}
          onClearCommanders={handleClearCommanders}
        />

      {/* IndexedDB Sync Progress / Error Banner */}
      {!isReady && (
        <div className="relative z-20 border-b border-slate-800/80 bg-slate-900 px-4 py-2 2xl:px-6">
          <div className="mx-auto flex max-w-[2400px] flex-wrap items-center gap-3 text-xs">
            {syncStatus.stage === 'error' ? (
              <>
                <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
                <span className="flex-1 text-rose-200">
                  Catalog sync error: {syncStatus.error ?? syncStatus.message}
                </span>
                <button
                  type="button"
                  onClick={forceResync}
                  className="inline-flex items-center gap-1 rounded-lg bg-rose-500/20 px-2.5 py-1 font-semibold text-rose-100 ring-1 ring-rose-400/40 hover:bg-rose-500/30"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry Sync
                </button>
              </>
            ) : (
              <>
                <div className="h-2 min-w-[160px] flex-1 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-amber-400 transition-all duration-200"
                    style={{ width: `${syncStatus.progressPercent}%` }}
                  />
                </div>
                <span className="shrink-0 font-mono text-slate-300">
                  {syncStatus.progressPercent}% · {syncStatus.message}
                </span>
              </>
            )}
          </div>
        </div>
      )}

      {/* Workspace Switch: Home Discovery vs Catalog Search vs Full Deck Studio */}
      {activeTab === 'home' ? (
        <HomeLandingView
          deck={deck}
          savedDecks={savedDecks}
          syncReady={isReady}
          suppressModalEscape={Boolean(inspectedMatch)}
          resolveCards={resolveCards}
          onStartNewDeck={handleStartNewDeckFromHome}
          onOpenImportModal={() => setDeckManagerTab('import-export')}
          onBrowseCatalog={() => setActiveTab('search')}
          onResumeDeck={handleResumeDeckFromHome}
          onOpenAllDecks={() => setDeckManagerTab('decks')}
          onImportFeaturedDeck={handleImportFeaturedDeck}
          onInspectCard={handleInspectRawCard}
        />
      ) : activeTab === 'search' ? (
        <div className="mx-auto flex max-w-[2400px] items-start gap-5 px-4 pb-4 pt-0 2xl:px-6">
          <FilterSidebar
            filter={filter}
            availableSubtypes={availableSubtypes}
            availableKeywords={availableKeywords}
            commanders={deck.commanders}
            collections={collectionsState.collections}
            mobileOpen={mobileFiltersOpen}
            onCloseMobile={() => setMobileFiltersOpen(false)}
            onUpdateFilter={updateFilter}
            onResetFilters={handleResetFilters}
            onFindPartner={handleFindPartner}
          />

          <main className="min-w-0 flex-1 space-y-3 lg:pt-4">
            {activeRippleProfile && (
              <div className="pt-3 lg:pt-0">
                <RippleChainBar
                  profile={activeRippleProfile}
                  mode={filter.rippleMode ?? 'all'}
                  activeThemes={filter.themes}
                  activeHookKey={filter.rippleHookKey ?? null}
                  hideDeckCards={hideDeckCardsInRipple}
                  deckCardCount={deckMainboardCards.length}
                  deckBalance={deckChainBalance}
                  onSelectMode={handleRippleModeChange}
                  onSelectHook={handleRippleHookChange}
                  onRemoveTheme={handleRemoveRippleTheme}
                  onToggleHideDeckCards={handleToggleHideDeckCardsInRipple}
                  onClearRipple={handleClearRipple}
                />
              </div>
            )}

            <ActiveFilterBar
              filter={filter}
              collections={collectionsState.collections}
              searchResult={searchResult}
              isSearching={isSearching}
              viewMode={viewMode}
              onViewModeChange={setViewMode}
              onUpdateFilter={updateFilter}
              onResetFilters={handleResetFilters}
              onOpenMobileFilters={() => setMobileFiltersOpen(true)}
            />

            <CardGrid
              searchResult={searchResult}
              viewMode={viewMode}
              commanders={deck.commanders}
              enforceColorIdentity={deck.lockSearchToCommanderIdentity}
              isLoadingMore={isLoadingMore}
              getCardQuantity={getCardQuantity}
              isCommander={isCommander}
              onPageChange={handlePageChange}
              onLoadMore={loadMore}
              onInspectCard={setInspectedMatch}
              onAddCard={addCard}
              onRemoveOneCard={removeOneCard}
              onSetCommander={handleSetCommander}
              onAddPartner={handleAddPartner}
            />
          </main>
        </div>
      ) : activeTab === 'collections' ? (
        <CollectionsWorkspace
          collections={collectionsState.collections}
          activeCollectionId={collectionsState.activeCollectionId}
          activeCollection={collectionsState.activeCollection}
          activeItems={collectionsState.activeItems}
          allOwnedSummary={collectionsState.allOwnedSummary}
          isLoading={collectionsState.isLoading}
          isRefreshingPrices={collectionsState.isRefreshingPrices}
          priceRefreshProgress={collectionsState.priceRefreshProgress}
          priceRefreshError={collectionsState.priceRefreshError}
          cloudUser={cloudAuth.user}
          isCloudConfigured={cloudAuth.isConfigured}
          isCloudSyncing={cloudSync.isSyncing}
          sharedPreview={sharedCollectionPreview}
          sharedPreviewLoading={sharedCollectionLoading}
          sharedPreviewError={sharedCollectionError}
          onDismissSharedPreview={() => {
            setSharedCollectionPreview(null);
            setSharedCollectionError(null);
          }}
          onCopySharedCollection={handleCopySharedCollection}
          onSelectCollection={collectionsState.selectCollection}
          onCreateCollection={collectionsState.createNewCollection}
          onUpdateCollection={collectionsState.updateCollection}
          onDeleteCollection={collectionsState.deleteCollection}
          onAddCompactCard={collectionsState.addCompactCardToCollection}
          onBatchImportItems={collectionsState.batchAddItemsToCollection}
          onSetItemQuantity={collectionsState.setItemQuantity}
          onEditItem={collectionsState.editItem}
          onMoveOrCopyItem={collectionsState.moveOrCopyItems}
          onRefreshPrices={collectionsState.refreshPrices}
          onOpenScannerForCollection={(colId) => {
            setScannerTargetCollectionId(colId);
            setScannerOpen(true);
          }}
          onOpenCommandersAnalyzer={(colId) => {
            setCommandersAnalyzerState({ open: true, collectionId: colId });
          }}
          onFilterCatalogByCollection={(colId) => {
            updateFilter(
              {
                collectionFilterMode: 'in',
                collectionIds: [colId],
              },
              { immediate: true },
            );
            setActiveTab('search');
          }}
          runOneOffSearch={runOneOffSearch}
          resolveCardsByNames={(names) => resolveCards({ names }).then((r) => r.byName)}
          resolveCardsByIds={(ids) => resolveCards({ ids }).then((r) => r.byId)}
          onInspectCard={handleInspectRawCard}
          onSyncNow={async () => {
            await cloudSync.syncNow();
          }}
          onOpenAuth={() => {
            cloudAuth.activateCloud();
            cloudAuth.clearError();
            setAuthModalOpen(true);
          }}
        />
      ) : (
        <DeckWorkspace
          deck={deck}
          analytics={analytics}
          totalDeckPriceUsd={totalDeckPriceUsd}
          combinedColorIdentity={combinedColorIdentity}
          basicLandCards={basicLandCards}
          onApplyBasicLands={(counts) => setBasicLandCounts(counts, basicLandCards)}
          onRenameDeck={renameDeck}
          onChangeVisibility={setDeckVisibility}
          onChangeDescription={setDeckDescription}
          onRemoveCommander={handleRemoveCommander}
          onToggleIdentityLock={handleToggleIdentityLock}
          onMatchSynergy={handleMatchCommanderSynergy}
          onFindPartner={handleFindPartner}
          onAddCard={addCard}
          onRemoveOneCard={removeOneCard}
          onDeleteCard={deleteCard}
          onMoveToSideboard={moveCardToSideboard}
          onMoveToMainboard={moveCardToMainboard}
          onAddToSideboard={addCardToSideboard}
          onRemoveOneSideboard={removeOneSideboardCard}
          onDeleteSideboard={deleteSideboardCard}
          onMoveIllegalToSideboard={() =>
            moveIllegalCardsToSideboard(analytics.illegalColorCardIds)
          }
          onQuickFilterRole={handleQuickFilterRole}
          onSetRoleTarget={setRoleTarget}
          onResetRoleTargets={resetRoleTargets}
          onOpenDeckManager={(t) => setDeckManagerTab(t)}
          onOpenBudgetSwaps={(targetCardId) =>
            setBudgetSwapModalState({ open: true, targetCardId: targetCardId ?? null })
          }
          onChooseCommander={handleChooseCommander}
          onInspectCard={handleInspectRawCard}
        />
      )}

      {/* Slide-Over Quick Deck Draft Drawer */}
      <QuickDeckDrawer
        open={deckDrawerOpen}
        deck={deck}
        totalCardCount={totalCardCount}
        sideboardCardCount={sideboardCardCount}
        totalDeckPriceUsd={totalDeckPriceUsd}
        combinedColorIdentity={combinedColorIdentity}
        onClose={() => setDeckDrawerOpen(false)}
        onRenameDeck={renameDeck}
        onRemoveCommander={handleRemoveCommander}
        onAddCard={addCard}
        onRemoveOneCard={removeOneCard}
        onDeleteCard={deleteCard}
        onMoveToSideboard={moveCardToSideboard}
        onMoveToMainboard={moveCardToMainboard}
        onDeleteSideboard={deleteSideboardCard}
        onClearDeck={handleClearDeck}
        onToggleIdentityLock={handleToggleIdentityLock}
        onMatchSynergy={handleMatchCommanderSynergy}
        onOpenFullWorkspace={() => setActiveTab('deck')}
        onOpenDeckManager={() => setDeckManagerTab('decks')}
        onOpenBudgetSwaps={() =>
          setBudgetSwapModalState({ open: true, targetCardId: null })
        }
        onInspectCard={handleInspectRawCard}
      />

      {/* Multi-Deck Manager / Import & Export / URL Share Modal */}
      <DeckManagerModal
        open={deckManagerTab !== null}
        initialTab={deckManagerTab ?? 'decks'}
        activeDeck={deck}
        savedDecks={savedDecks}
        cloudUser={cloudAuth.user}
        isCloudConfigured={cloudAuth.isConfigured}
        isCloudSyncing={cloudSync.isSyncing}
        resolveCards={resolveCards}
        onClose={() => setDeckManagerTab(null)}
        onCreateNewDeck={handleCreateNewDeck}
        onSwitchDeck={handleSwitchDeck}
        onDuplicateCurrentDeck={duplicateCurrentDeck}
        onDeleteDeck={deleteSavedDeck}
        onImportDeckDraft={handleImportDeckDraft}
        onChangeVisibility={setDeckVisibility}
        onSyncNow={async () => {
          await cloudSync.syncNow();
        }}
        onOpenAuth={() => {
          cloudAuth.activateCloud();
          cloudAuth.clearError();
          setAuthModalOpen(true);
        }}
        onOpenTableQr={cloudShareActive ? () => setTableQrOpen(true) : undefined}
      />

      {/* Full-Deck & Per-Card Budget Swap Finder */}
      <BudgetSwapsModal
        open={budgetSwapModalState.open}
        draft={deck}
        totalDeckPriceUsd={totalDeckPriceUsd}
        initialTargetCardId={budgetSwapModalState.targetCardId}
        suppressEscapeClose={Boolean(inspectedMatch)}
        findBudgetSwaps={findBudgetSwaps}
        onSwapCard={swapCard}
        onInspectCard={handleInspectRawCard}
        onClose={() => setBudgetSwapModalState({ open: false, targetCardId: null })}
      />

      {/* Scannable LGS Table QR Modal */}
      <TableQrModal
        open={tableQrOpen}
        deck={deck}
        cloudShareUrl={cloudShareUrl}
        cloudShareActive={cloudShareActive}
        onClose={() => setTableQrOpen(false)}
        onOpenShareSettings={() => {
          setTableQrOpen(false);
          setDeckManagerTab('share');
        }}
      />

      {/* Cloud Auth Modal */}
      <AuthModal
        open={authModalOpen}
        isConfigured={cloudAuth.isConfigured}
        currentUser={cloudAuth.user}
        loading={cloudAuth.authLoading || cloudAuth.profileLoading}
        error={cloudAuth.error}
        onClose={() => {
          setAuthModalOpen(false);
          cloudAuth.clearError();
        }}
        onClearError={cloudAuth.clearError}
        onSignInWithEmail={cloudAuth.signInWithEmail}
        onSignUpWithEmail={cloudAuth.signUpWithEmail}
        onSignInWithGoogle={cloudAuth.signInWithGoogle}
        onSendPasswordReset={cloudAuth.sendPasswordReset}
        onResendVerification={cloudAuth.resendVerificationEmail}
        onRefreshVerification={cloudAuth.refreshVerificationStatus}
        onSignOut={async () => {
          await cloudSync.signOutWithCleanup(false);
          setAuthModalOpen(false);
        }}
      />

      {/* Cloud Account & Backup Modal */}
      {cloudAuth.user && (
        <AccountModal
          open={accountModalOpen}
          user={cloudAuth.user}
          profile={cloudAuth.profile}
          syncStatus={cloudSync.overallSyncStatus}
          pendingCount={cloudSync.pendingCount}
          syncedDeckCount={cloudSync.syncedDeckCount}
          cardListCount={cloudSync.cardListCount}
          lastSyncedAt={cloudSync.lastSyncedAt}
          isSyncing={cloudSync.isSyncing}
          error={cloudSync.syncError ?? cloudAuth.error}
          onClose={() => {
            setAccountModalOpen(false);
            cloudAuth.clearError();
            cloudSync.clearSyncError();
          }}
          onSyncNow={async () => {
            await cloudSync.syncNow();
          }}
          onUpdateHandle={(newHandle, displayName) =>
            cloudAuth.updateHandle(newHandle, displayName)
          }
          onExportData={handleExportAccountData}
          onSignOut={handleSignOutAccount}
          onDeleteAccount={handleDeleteAccount}
        />
      )}

      {/* Friends & Shared Decks Modal */}
      <FriendsModal
        open={friendsModalOpen}
        currentUser={cloudAuth.user}
        currentProfile={cloudAuth.profile}
        friendships={friends.friendships}
        friendDecksByUid={friends.friendDecksByUid}
        friendCollectionsByUid={friends.friendCollectionsByUid}
        loading={friends.loading}
        busyId={friends.busyPairId}
        error={friends.error}
        prefillFriendHandle={pendingFriendHandle}
        commanderNamesById={commanderNamesById}
        onClose={() => {
          setFriendsModalOpen(false);
          setPendingFriendHandle(null);
          friends.clearError();
        }}
        onOpenAuth={() => {
          cloudAuth.activateCloud();
          setFriendsModalOpen(false);
          cloudAuth.clearError();
          setAuthModalOpen(true);
        }}
        onSendFriendRequest={friends.sendFriendRequest}
        onAcceptFriendRequest={friends.acceptFriendRequest}
        onRemoveFriendship={friends.removeFriendship}
        onLoadFriendDecks={friends.loadFriendDecks}
        onOpenSharedDeck={async (deckId) => {
          setFriendsModalOpen(false);
          await openSharedDeckById(deckId);
        }}
        onCloneSharedDeck={handleCloneFriendDeckById}
        onOpenSharedCollection={async (collectionId) => {
          setFriendsModalOpen(false);
          await openSharedCollectionById(collectionId);
        }}
      />

      {/* Commanders I Can Build Analyzer Modal */}
      <CommandersICanBuildModal
        open={commandersAnalyzerState.open}
        collections={collectionsState.collections}
        initialCollectionId={commandersAnalyzerState.collectionId}
        suppressEscapeClose={Boolean(inspectedMatch)}
        analyzeBuildCommanders={analyzeBuildCommanders}
        onStartDeckWithCommander={(commander, filterCollectionIds) => {
          const nextIdentity = setCommander(commander);
          const seedProfile = extractRippleProfile([commander]);
          setRippleSeedCards([commander]);
          updateFilter(
            {
              rippleSeedIds: [commander.id],
              rippleMode: 'all',
              rippleHookKey: null,
              themes: seedProfile.defaultThemes,
              themeQuery: '',
              roles: [],
              commanderOnly: false,
              partnerType: null,
              colorIdentity: nextIdentity ?? commander.colorIdentity,
              collectionFilterMode: 'in',
              collectionIds: filterCollectionIds,
              sortBy: 'synergy',
            },
            { immediate: true },
          );
          setActiveTab('search');
        }}
        onInspectCard={handleInspectRawCard}
        onClose={() => setCommandersAnalyzerState((s) => ({ ...s, open: false }))}
      />

      {/* Cloud Sync Conflict Resolution Modal */}
      <SyncConflictModal
        conflict={cloudSync.activeConflict}
        resolving={cloudSync.resolvingConflict}
        onResolve={async (resolution) => {
          await cloudSync.resolveActiveConflict(resolution);
        }}
        onClose={cloudSync.dismissActiveConflict}
      />

      {/* Shared Cloud Deck Preview & Clone Banner */}
      <SharedDeckBanner
        sharedDeck={sharedDeck}
        commanders={sharedDeckCommanders}
        loading={sharedDeckLoading}
        error={sharedDeckError}
        onCloneIntoStudio={() => {
          if (sharedDeck) {
            void cloneCloudDeckRecord(sharedDeck);
          }
        }}
        onDismiss={dismissSharedDeckBanner}
      />

      {/* Strictly Lazy-Loaded On-Device MTG Card Scanner Modal */}
      {scannerOpen && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-sm">
              <div className="flex items-center gap-2.5 rounded-2xl border border-slate-800 bg-slate-900 px-5 py-3 text-xs font-semibold text-slate-200 shadow-2xl">
                <RefreshCw className="h-4 w-4 animate-spin text-amber-400" />
                Loading card scanner...
              </div>
            </div>
          }
        >
          <CardScannerModal
            open={scannerOpen}
            activeDeck={deck}
            collections={collectionsState.collections}
            targetCollectionId={scannerTargetCollectionId}
            onSelectTargetCollection={setScannerTargetCollectionId}
            onCreateQuickCollection={(name) =>
              collectionsState.createNewCollection({ name, kind: 'collection' })
            }
            onAddPrintingToCollection={collectionsState.addPrintingToCollection}
            getCardQuantity={getCardQuantity}
            resolveCards={resolveCards}
            suppressEscapeClose={Boolean(inspectedMatch)}
            onAddCard={addCard}
            onInspectCard={handleInspectRawCard}
            onNotify={(message, isError) => setCloudNotice({ message, isError })}
            onClose={() => setScannerOpen(false)}
          />
        </Suspense>
      )}

      {/* Detailed Card Inspection Modal */}
      <CardDetailModal
        match={inspectedMatch}
        commanders={deck.commanders}
        enforceColorIdentity={deck.lockSearchToCommanderIdentity}
        quantityInDeck={inspectedMatch ? getCardQuantity(inspectedMatch.card.id) : 0}
        isCommander={inspectedMatch ? isCommander(inspectedMatch.card.id) : false}
        excludeCardIds={deckExcludedIds}
        findBudgetSwaps={findBudgetSwaps}
        onSwapInDeck={(outId, inCard) =>
          swapCard(outId, inCard, { moveOutToSideboard: true })
        }
        onInspectCard={handleInspectRawCard}
        onClose={() => setInspectedMatch(null)}
        onAddCard={addCard}
        onRemoveOneCard={removeOneCard}
        onSetCommander={handleSetCommander}
        onAddPartner={handleAddPartner}
        onFilterByRole={handleFilterByRole}
        onFilterByTheme={handleFilterByTheme}
        onFindSimilar={handleFindSimilar}
      />

      {/* Action Feedback Toast */}
      {activeNotice && (
        <div
          role="status"
          className={`fixed bottom-4 right-4 z-50 flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs font-medium shadow-xl backdrop-blur ${
            activeNotice.isError
              ? 'border-rose-500/40 bg-rose-950/95 text-rose-100'
              : 'border-emerald-500/40 bg-slate-900/95 text-emerald-100'
          }`}
        >
          {activeNotice.isError ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
          )}
          <span>{activeNotice.message}</span>
          <button
            type="button"
            onClick={() => {
              setCloudNotice(null);
              clearNotice();
            }}
            aria-label="Dismiss notification"
            className="ml-1 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      </div>

      {shouldRenderLegalFooter(activeTab) && <LegalFooter />}
    </div>
  );
}

export default App;
