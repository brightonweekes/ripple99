import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AccountModal } from '../components/AccountModal.js';
import { AuthModal } from '../components/AuthModal.js';
import { BudgetSwapsModal } from '../components/BudgetSwapsModal.js';
import { CardDetailModal } from '../components/CardDetailModal.js';
import { CollectionImportExportModal } from '../components/CollectionImportExportModal.js';
import { CommandersICanBuildModal } from '../components/CommandersICanBuildModal.js';
import { DeckManagerModal } from '../components/DeckManagerModal.js';
import {
  FeaturedDeckModal,
  packSnapshotColumns,
  type CardGroupSection,
} from '../components/FeaturedDeckModal.js';
import { FriendsModal } from '../components/FriendsModal.js';
import { LegalFooter } from '../components/LegalFooter.js';
import { QuickDeckDrawer } from '../components/QuickDeckDrawer.js';
import { SharedDeckBanner } from '../components/SharedDeckBanner.js';
import { SUBMENU_SIZE_TOKENS, SubmenuDialog } from '../components/SubmenuDialog.js';
import { SyncConflictModal } from '../components/SyncConflictModal.js';
import { TableQrModal } from '../components/TableQrModal.js';
import {
  acquireBodyScrollLock,
  getActiveBodyScrollLockCount,
  releaseBodyScrollLock,
} from '../hooks/useBodyScrollLock.js';
import type { CompactCard } from '../types/card.js';
import type { CloudDeckRecord, CloudUser, SyncConflict } from '../types/cloud.js';
import type { CollectionRecord } from '../types/collection.js';
import type { DeckDraft } from '../types/deck.js';
import type { FeaturedDeckRecord } from '../types/featuredDeck.js';

const SAMPLE_CARD: CompactCard = {
  id: 'card-sai',
  oracleId: 'oracle-sai',
  name: 'Sai, Master Thopterist',
  manaCost: '{2}{U}',
  cmc: 3,
  typeLine: 'Legendary Creature — Human Artificer',
  oracleText:
    'Whenever you cast an artifact spell, create a 1/1 colorless Thopter artifact creature token with flying.\n{1}{U}, Sacrifice two artifacts: Draw a card.',
  colors: ['U'],
  colorIdentity: ['U'],
  keywords: ['Flying'],
  edhrecRank: 790,
  priceUsd: 0.38,
  imageNormal: 'https://cards.scryfall.io/normal/front/1/9/sai.jpg',
  imageSmall: 'https://cards.scryfall.io/small/front/1/9/sai.jpg',
  layout: 'normal',
  isCommanderEligible: true,
  roles: ['draw'],
  themes: ['tokens', 'artifacts'],
};

const SAMPLE_DRAFT: DeckDraft = {
  id: 'deck-1',
  name: 'Actual Marisi Deck',
  commanders: [SAMPLE_CARD],
  mainboard: {
    [SAMPLE_CARD.id]: { card: SAMPLE_CARD, quantity: 1 },
  },
  sideboard: {},
  lockSearchToCommanderIdentity: true,
  visibility: 'public',
  syncStatus: 'synced',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

const SAMPLE_USER: CloudUser = {
  uid: 'uid-1',
  email: 'player@example.com',
  emailVerified: true,
  displayName: 'Commander Player',
  providerIds: ['password'],
};

const SAMPLE_COLLECTION: CollectionRecord = {
  id: 'col-1',
  name: 'Main Binder',
  kind: 'collection',
  countsAsOwned: true,
  visibility: 'private',
  totalCards: 10,
  uniqueItems: 5,
  bucketCount: 1,
  unpricedCount: 0,
  estimatedUsd: 42.5,
  revision: 1,
  syncStatus: 'local',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

const SAMPLE_FEATURED_DECK: FeaturedDeckRecord = {
  id: 'featured-jeskai',
  name: 'Jeskai Striker',
  summary: 'Spellslinger and token generator deck.',
  source: 'precon',
  author: 'Official Precon',
  badges: ['precon', 'starter-friendly'],
  colorIdentity: ['W', 'U', 'R'],
  commanderIds: [SAMPLE_CARD.id],
  mainboard: { [SAMPLE_CARD.id]: 1 },
  themes: ['tokens'],
  roleSummary: { lands: 37, ramp: 10, draw: 14, removal: 9, wipe: 3 },
  avgCmc: 3.14,
  estimatedPriceUsd: 68,
  qualityScore: 92,
  publishedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

describe('SubmenuDialog 3-tier sizing system', () => {
  it('renders standardized lg, md, and sm tokens and honors open=false', () => {
    const closed = renderToStaticMarkup(
      <SubmenuDialog open={false} onClose={() => {}}>
        Hidden
      </SubmenuDialog>,
    );
    expect(closed).toBe('');

    const largeHtml = renderToStaticMarkup(
      <SubmenuDialog open onClose={() => {}} ariaLabel="Large Menu">
        Large Body
      </SubmenuDialog>,
    );
    expect(largeHtml).toContain('data-submenu-size="lg"');
    expect(largeHtml).toContain('md:max-w-[1840px]');
    expect(largeHtml).toContain('lg:h-[min(92dvh,1120px)]');

    const medWorkspaceHtml = renderToStaticMarkup(
      <SubmenuDialog open onClose={() => {}} size="md" heightMode="workspace" ariaLabel="Med WS">
        Medium WS
      </SubmenuDialog>,
    );
    expect(medWorkspaceHtml).toContain('data-submenu-size="md"');
    expect(medWorkspaceHtml).toContain('md:max-w-[1240px]');
    expect(medWorkspaceHtml).toContain('lg:h-[min(86dvh,900px)]');

    const medAutoHtml = renderToStaticMarkup(
      <SubmenuDialog open onClose={() => {}} size="md" heightMode="auto" zIndexClass="z-[60]" ariaLabel="Med Auto">
        Medium Auto
      </SubmenuDialog>,
    );
    expect(medAutoHtml).toContain('z-[60]');
    expect(medAutoHtml).toContain('md:max-w-[1240px]');
    expect(medAutoHtml).toContain('md:max-h-[min(90dvh,960px)]');

    const smallHtml = renderToStaticMarkup(
      <SubmenuDialog open onClose={() => {}} size="sm" ariaLabel="Small Menu">
        Small Body
      </SubmenuDialog>,
    );
    expect(smallHtml).toContain('data-submenu-size="sm"');
    expect(smallHtml).toContain('max-w-[600px]');
    expect(smallHtml).toContain('md:max-h-[min(88dvh,840px)]');
  });

  it('keeps CardScannerModal locked to the shared lg workspace tokens', () => {
    const scannerPath = path.resolve(process.cwd(), 'src/components/CardScannerModal.tsx');
    const source = readFileSync(scannerPath, 'utf8');
    expect(source).toContain('SUBMENU_SIZE_TOKENS.lg.workspace.backdrop');
    expect(source).toContain('SUBMENU_SIZE_TOKENS.lg.workspace.panel');
    expect(SUBMENU_SIZE_TOKENS.lg.workspace.panel).toContain('md:max-w-[1840px]');
    expect(SUBMENU_SIZE_TOKENS.lg.workspace.panel).toContain('lg:h-[min(92dvh,1120px)]');
  });

  it('assigns Large (lg) tier with multi-column/flex layouts to DeckManager, FeaturedDeck, BudgetSwaps, and CommandersICanBuild', () => {
    const deckManagerHtml = renderToStaticMarkup(
      <DeckManagerModal
        open
        initialTab="import-export"
        activeDeck={SAMPLE_DRAFT}
        savedDecks={[]}
        resolveCards={vi.fn()}
        onClose={vi.fn()}
        onCreateNewDeck={vi.fn()}
        onSwitchDeck={vi.fn()}
        onDuplicateCurrentDeck={vi.fn()}
        onDeleteDeck={vi.fn()}
        onImportDeckDraft={vi.fn()}
      />,
    );
    expect(deckManagerHtml).toContain('data-submenu-size="lg"');
    expect(deckManagerHtml).toContain('md:max-w-[1840px]');
    expect(deckManagerHtml).toContain('min-h-[260px] w-full flex-1 resize-none');

    const featuredHtml = renderToStaticMarkup(
      <FeaturedDeckModal
        deck={SAMPLE_FEATURED_DECK}
        initialCommanders={[SAMPLE_CARD]}
        initialMainboard={SAMPLE_DRAFT.mainboard}
        resolveCards={vi.fn()}
        onImportDeck={vi.fn()}
        onInspectCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(featuredHtml).toContain('data-submenu-size="lg"');
    expect(featuredHtml).toContain('data-testid="featured-decklist-columns"');

    const budgetHtml = renderToStaticMarkup(
      <BudgetSwapsModal
        open
        draft={SAMPLE_DRAFT}
        findBudgetSwaps={vi.fn()}
        onSwapCard={vi.fn()}
        onInspectCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(budgetHtml).toContain('data-submenu-size="lg"');
    expect(budgetHtml).toContain('z-[55]');

    const commandersHtml = renderToStaticMarkup(
      <CommandersICanBuildModal
        open
        collections={[SAMPLE_COLLECTION]}
        analyzeBuildCommanders={vi.fn()}
        onStartDeckWithCommander={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(commandersHtml).toContain('data-submenu-size="lg"');
  });

  it('assigns Medium (md) tier to CardDetail, CollectionImportExport, signed-in Friends, Account, and SyncConflict', () => {
    const detailHtml = renderToStaticMarkup(
      <CardDetailModal
        match={{ card: SAMPLE_CARD, synergyScore: 0, matchedReasons: [] }}
        commanders={[]}
        enforceColorIdentity={false}
        quantityInDeck={0}
        isCommander={false}
        onClose={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onSetCommander={vi.fn()}
        onAddPartner={vi.fn()}
        onFilterByRole={vi.fn()}
        onFilterByTheme={vi.fn()}
        onFindSimilar={vi.fn()}
      />,
    );
    expect(detailHtml).toContain('data-submenu-size="md"');
    expect(detailHtml).toContain('z-[60]');
    expect(detailHtml).toContain('xl:grid-cols-[380px_1fr]');

    const collectionModalHtml = renderToStaticMarkup(
      <CollectionImportExportModal
        open
        initialTab="import"
        collection={SAMPLE_COLLECTION}
        items={[]}
        resolveCardsByNames={vi.fn()}
        onImportItems={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(collectionModalHtml).toContain('data-submenu-size="md"');
    expect(collectionModalHtml).toContain('lg:grid-cols-[1fr_300px]');

    const friendsSignedInHtml = renderToStaticMarkup(
      <FriendsModal
        open
        currentUser={SAMPLE_USER}
        currentProfile={{
          uid: 'uid-1',
          handle: 'urza',
          handleLower: 'urza',
          displayName: 'Urza',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        }}
        friendships={[]}
        friendDecksByUid={{}}
        loading={false}
        busyId={null}
        error={null}
        onClose={vi.fn()}
        onOpenAuth={vi.fn()}
        onSendFriendRequest={vi.fn()}
        onAcceptFriendRequest={vi.fn()}
        onRemoveFriendship={vi.fn()}
        onLoadFriendDecks={vi.fn()}
        onOpenSharedDeck={vi.fn()}
        onCloneSharedDeck={vi.fn()}
      />,
    );
    expect(friendsSignedInHtml).toContain('data-submenu-size="md"');
    expect(friendsSignedInHtml).toContain('lg:grid-cols-[360px_1fr]');

    const friendsSignedOutHtml = renderToStaticMarkup(
      <FriendsModal
        open
        currentUser={null}
        currentProfile={null}
        friendships={[]}
        friendDecksByUid={{}}
        loading={false}
        busyId={null}
        error={null}
        onClose={vi.fn()}
        onOpenAuth={vi.fn()}
        onSendFriendRequest={vi.fn()}
        onAcceptFriendRequest={vi.fn()}
        onRemoveFriendship={vi.fn()}
        onLoadFriendDecks={vi.fn()}
        onOpenSharedDeck={vi.fn()}
        onCloneSharedDeck={vi.fn()}
      />,
    );
    expect(friendsSignedOutHtml).toContain('data-submenu-size="sm"');

    const accountHtml = renderToStaticMarkup(
      <AccountModal
        open
        user={SAMPLE_USER}
        profile={null}
        syncStatus="synced"
        pendingCount={0}
        syncedDeckCount={2}
        cardListCount={1}
        lastSyncedAt="2026-12-16T00:00:00.000Z"
        isSyncing={false}
        error={null}
        onClose={vi.fn()}
        onSyncNow={vi.fn()}
        onUpdateHandle={vi.fn()}
        onExportData={vi.fn()}
        onSignOut={vi.fn()}
        onDeleteAccount={vi.fn()}
      />,
    );
    expect(accountHtml).toContain('data-submenu-size="md"');
    expect(accountHtml).toContain('lg:grid-cols-2');

    const conflict: SyncConflict = {
      kind: 'deck',
      id: 'deck-1',
      detectedAt: '2026-12-16T00:00:00.000Z',
      localRecord: {
        id: 'deck-1',
        name: 'Local Deck',
        commanderIds: [SAMPLE_CARD.id],
        mainboard: { [SAMPLE_CARD.id]: 1 },
        sideboard: {},
        lockSearchToCommanderIdentity: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
      cloudRecord: {
        id: 'deck-1',
        ownerUid: 'uid-1',
        ownerHandle: 'urza',
        name: 'Cloud Deck',
        commanderOracleIds: [SAMPLE_CARD.oracleId],
        mainboard: { [SAMPLE_CARD.oracleId]: 1 },
        sideboard: {},
        lockSearchToCommanderIdentity: true,
        colorIdentity: ['U'],
        cardCount: 100,
        synergyThemes: [],
        visibility: 'private',
        sharedWithUids: [],
        revision: 2,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
        deletedAt: null,
      },
    };
    const conflictHtml = renderToStaticMarkup(
      <SyncConflictModal
        conflict={conflict}
        resolving={false}
        onResolve={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(conflictHtml).toContain('data-submenu-size="md"');
    expect(conflictHtml).toContain('md:grid-cols-3');
  });

  it('assigns Small (sm) tier to Auth, TableQr, SharedDeckBanner, LegalFooter and scales QuickDeckDrawer', () => {
    const authHtml = renderToStaticMarkup(
      <AuthModal
        open
        isConfigured
        currentUser={null}
        loading={false}
        error={null}
        onClose={vi.fn()}
        onClearError={vi.fn()}
        onSignInWithEmail={vi.fn()}
        onSignUpWithEmail={vi.fn()}
        onSignInWithGoogle={vi.fn()}
        onSendPasswordReset={vi.fn()}
        onResendVerification={vi.fn()}
        onRefreshVerification={vi.fn()}
        onSignOut={vi.fn()}
      />,
    );
    expect(authHtml).toContain('data-submenu-size="sm"');
    expect(authHtml).toContain('max-w-[600px]');

    const qrHtml = renderToStaticMarkup(
      <TableQrModal
        open
        deck={SAMPLE_DRAFT}
        cloudShareUrl="https://ripple99.app/?deck=deck-1"
        cloudShareActive
        onClose={vi.fn()}
      />,
    );
    expect(qrHtml).toContain('data-submenu-size="sm"');
    expect(qrHtml).toContain('md:h-80 md:w-80');

    const sharedDeck: CloudDeckRecord = {
      id: 'deck-shared',
      ownerUid: 'uid-2',
      ownerHandle: 'jace',
      name: 'Shared Deck',
      commanderOracleIds: [SAMPLE_CARD.oracleId],
      mainboard: { [SAMPLE_CARD.oracleId]: 1 },
      sideboard: {},
      lockSearchToCommanderIdentity: true,
      colorIdentity: ['U'],
      cardCount: 100,
      synergyThemes: ['tokens'],
      visibility: 'public',
      sharedWithUids: [],
      revision: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      deletedAt: null,
    };
    const sharedHtml = renderToStaticMarkup(
      <SharedDeckBanner
        sharedDeck={sharedDeck}
        commanders={[SAMPLE_CARD]}
        loading={false}
        error={null}
        onCloneIntoStudio={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(sharedHtml).toContain('data-submenu-size="sm"');
    expect(sharedHtml).toContain('border-violet-500/40');

    const legalHtml = renderToStaticMarkup(<LegalFooter defaultPolicyOpen />);
    expect(legalHtml).toContain('data-submenu-size="sm"');

    const drawerHtml = renderToStaticMarkup(
      <QuickDeckDrawer
        open
        deck={SAMPLE_DRAFT}
        totalCardCount={1}
        sideboardCardCount={0}
        totalDeckPriceUsd={0.38}
        combinedColorIdentity={['U']}
        onClose={vi.fn()}
        onRenameDeck={vi.fn()}
        onRemoveCommander={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onDeleteCard={vi.fn()}
        onMoveToSideboard={vi.fn()}
        onMoveToMainboard={vi.fn()}
        onDeleteSideboard={vi.fn()}
        onClearDeck={vi.fn()}
        onToggleIdentityLock={vi.fn()}
        onMatchSynergy={vi.fn()}
        onOpenFullWorkspace={vi.fn()}
        onOpenDeckManager={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );
    expect(drawerHtml).toContain('lg:max-w-[520px]');
    expect(drawerHtml).toContain('2xl:max-w-[580px]');
    expect(drawerHtml).toContain('overscroll-contain');
  });

  it('reference-counts root scroll locking for stacked submenus and restores previous styles cleanly', () => {
    const htmlStyle = { overflow: 'auto', overscrollBehavior: '' };
    const bodyStyle = { overflow: '', overscrollBehavior: '', paddingRight: '' };
    let clientWidth = 1425;

    const fakeDocument = {
      documentElement: {
        style: htmlStyle,
        get clientWidth() {
          return clientWidth;
        },
      },
      body: {
        style: bodyStyle,
      },
    };
    const fakeWindow = {
      getComputedStyle: () => ({ paddingRight: '0px' }),
    };

    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });
    Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });

    try {
      expect(getActiveBodyScrollLockCount()).toBe(0);

      // Simulate first modal opening
      acquireBodyScrollLock();
      expect(getActiveBodyScrollLockCount()).toBe(1);
      expect(htmlStyle.overflow).toBe('hidden');
      expect(bodyStyle.overflow).toBe('hidden');
      expect(htmlStyle.overscrollBehavior).toBe('none');
      expect(bodyStyle.overscrollBehavior).toBe('none');

      // Simulate second stacked modal opening (e.g. CardDetailModal over FeaturedDeckModal)
      acquireBodyScrollLock();
      expect(getActiveBodyScrollLockCount()).toBe(2);

      // Closing top modal keeps body locked for the underlying modal
      releaseBodyScrollLock();
      expect(getActiveBodyScrollLockCount()).toBe(1);
      expect(htmlStyle.overflow).toBe('hidden');
      expect(bodyStyle.overflow).toBe('hidden');

      // Closing the last modal restores previous overflow & overscroll styles
      releaseBodyScrollLock();
      expect(getActiveBodyScrollLockCount()).toBe(0);
      expect(htmlStyle.overflow).toBe('auto');
      expect(bodyStyle.overflow).toBe('');
      expect(htmlStyle.overscrollBehavior).toBe('');
      expect(bodyStyle.overscrollBehavior).toBe('');

      // Extra release is safely clamped at 0
      releaseBodyScrollLock();
      expect(getActiveBodyScrollLockCount()).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'document', { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, 'window', { value: prevWindow, configurable: true });
    }
  });

  it('packs FeaturedDeckModal decklist columns evenly with Lands pinned rightmost on 3–4 columns', () => {
    const makeSection = (key: string, label: string, count: number): CardGroupSection => ({
      key,
      label,
      totalCount: count,
      entries: Array.from({ length: count }, (_, idx) => ({
        card: { ...SAMPLE_CARD, id: `${key}-${idx}`, name: `${label} ${idx + 1}` },
        quantity: 1,
      })),
    });

    const fullDeckSections: CardGroupSection[] = [
      makeSection('ramp', 'Ramp', 10),
      makeSection('card-draw', 'Card Draw', 10),
      makeSection('targeted-removal', 'Targeted Removal', 8),
      makeSection('board-wipes', 'Board Wipes', 3),
      makeSection('tutors', 'Tutors', 1),
      makeSection('recursion', 'Recursion', 2),
      makeSection('protection', 'Protection', 2),
      makeSection('synergy-core', 'Synergy & Core', 30),
      makeSection('lands', 'Lands', 38),
    ];

    // 4 columns (2xl+): 3 balanced non-land columns + dedicated rightmost Lands column
    const cols4 = packSnapshotColumns(fullDeckSections, 4);
    expect(cols4).toHaveLength(4);
    expect(cols4[3]?.map((s) => s.key)).toEqual(['lands']);
    const nonLand4Weights = cols4.slice(0, 3).map((col) =>
      col.reduce((sum, s) => sum + s.entries.length + 3.5, 0),
    );
    expect(Math.max(...nonLand4Weights) - Math.min(...nonLand4Weights)).toBeLessThanOrEqual(5);
    expect(cols4.flat().map((s) => s.key).sort()).toEqual(
      fullDeckSections.map((s) => s.key).sort(),
    );

    // 3 columns (lg): 2 balanced non-land columns + dedicated rightmost Lands column
    const cols3 = packSnapshotColumns(fullDeckSections, 3);
    expect(cols3).toHaveLength(3);
    expect(cols3[2]?.map((s) => s.key)).toEqual(['lands']);

    // 2 columns (sm/md): balances Lands alongside non-lands so neither column is 2x taller
    const cols2 = packSnapshotColumns(fullDeckSections, 2);
    expect(cols2).toHaveLength(2);
    const weights2 = cols2.map((col) =>
      col.reduce((sum, s) => sum + s.entries.length + 3.5, 0),
    );
    expect(Math.abs((weights2[0] ?? 0) - (weights2[1] ?? 0))).toBeLessThanOrEqual(5);

    // Mono-color deck with < 10 unique land rows packs Lands naturally instead of wasting a column
    const monoSections: CardGroupSection[] = [
      makeSection('ramp', 'Ramp', 10),
      makeSection('card-draw', 'Card Draw', 10),
      makeSection('synergy-core', 'Synergy & Core', 30),
      makeSection('lands', 'Lands', 5),
    ];
    const monoCols = packSnapshotColumns(monoSections, 3);
    expect(monoCols).toHaveLength(3);
    expect(monoCols.some((col) => col.length === 2 && col.some((s) => s.key === 'lands'))).toBe(
      true,
    );

    // 1 column preserves exact canonical order
    const cols1 = packSnapshotColumns(fullDeckSections, 1);
    expect(cols1).toHaveLength(1);
    expect(cols1[0]?.map((s) => s.key)).toEqual(fullDeckSections.map((s) => s.key));
  });
});
