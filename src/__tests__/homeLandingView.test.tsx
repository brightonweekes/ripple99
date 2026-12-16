import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { shouldRenderLegalFooter } from '../App.js';
import { FeaturedDeckModal, groupSnapshotEntries } from '../components/FeaturedDeckModal.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { HomeLandingView } from '../components/HomeLandingView.js';
import {
  computeParallaxTarget,
  HOME_PARALLAX_BASE_SCALE,
  HOME_PARALLAX_MAX_TRAVEL_RATIO,
  stepDampedValue,
} from '../components/HomeParallaxBackdrop.js';
import {
  formatRelativeUpdatedAt,
  selectLastEditedDeck,
} from '../components/ResumeDeckCard.js';
import type { SavedDeckRecord } from '../db/cardDb.js';
import { shuffleFeaturedDecks } from '../hooks/useFeaturedDecks.js';
import { deriveArtCropImageUrl, type CompactCard } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';
import type { FeaturedDeckRecord } from '../types/featuredDeck.js';

function makeCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
  const { id, name, ...rest } = overrides;
  return {
    id,
    oracleId: rest.oracleId ?? `oracle-${id}`,
    name,
    manaCost: rest.manaCost ?? '{2}{G}',
    cmc: rest.cmc ?? 3,
    typeLine: rest.typeLine ?? 'Creature — Elf',
    oracleText: rest.oracleText ?? '',
    colors: rest.colors ?? ['G'],
    colorIdentity: rest.colorIdentity ?? ['G'],
    keywords: rest.keywords ?? [],
    edhrecRank: rest.edhrecRank ?? 200,
    priceUsd: rest.priceUsd ?? 2.5,
    imageNormal: rest.imageNormal ?? 'https://cards.scryfall.io/normal/front/1/2/1234.jpg',
    imageSmall: rest.imageSmall ?? 'https://cards.scryfall.io/small/front/1/2/1234.jpg',
    layout: rest.layout ?? 'normal',
    isCommanderEligible: rest.isCommanderEligible ?? false,
    roles: rest.roles ?? [],
    themes: rest.themes ?? [],
    ...rest,
  };
}

function makeEmptyDraft(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: overrides.id ?? 'deck-starter',
    name: overrides.name ?? 'Untitled Commander Deck',
    commanders: overrides.commanders ?? [],
    mainboard: overrides.mainboard ?? {},
    sideboard: overrides.sideboard ?? {},
    lockSearchToCommanderIdentity: true,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeSavedRecord(overrides: Partial<SavedDeckRecord> = {}): SavedDeckRecord {
  return {
    id: overrides.id ?? 'saved-1',
    name: overrides.name ?? 'Untitled Commander Deck',
    commanderIds: overrides.commanderIds ?? [],
    mainboard: overrides.mainboard ?? {},
    sideboard: overrides.sideboard ?? {},
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeFeaturedDeck(idx: number): FeaturedDeckRecord {
  return {
    id: `featured-${idx}`,
    name: `Featured Commander List ${idx}`,
    author: idx % 3 === 0 ? '@rippleplayer' : `brewer_${idx}`,
    source: idx % 3 === 0 ? 'ripple99' : idx % 3 === 1 ? 'precon' : 'archidekt',
    sourceUrl: idx % 3 === 2 ? `https://archidekt.com/decks/${idx}` : undefined,
    publishedAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    commanderIds: ['cmd-meren'],
    mainboard: { 'card-sol-ring': 1, 'card-swamp': 98 },
    colorIdentity: ['B', 'G'],
    badges: idx % 3 === 0 ? ['community', 'budget'] : ['precon', 'starter-friendly'],
    themes: ['graveyard', 'sacrifice'],
    summary: `Play creatures, sacrifice them for value, and recur threats with Meren (#${idx}).`,
    estimatedPriceUsd: 78 + idx,
    avgCmc: 2.95,
    roleSummary: { lands: 36, ramp: 10, draw: 10, removal: 8, wipe: 3 },
    qualityScore: 90 - idx,
  };
}

describe('Overhauled Home Tab & Deck Discovery', () => {
  const meren = makeCard({
    id: 'cmd-meren',
    name: 'Meren of Clan Nel Toth',
    manaCost: '{2}{B}{G}',
    cmc: 4,
    typeLine: 'Legendary Creature — Human Shaman',
    colors: ['B', 'G'],
    colorIdentity: ['B', 'G'],
    isCommanderEligible: true,
  });

  const solRing = makeCard({
    id: 'card-sol-ring',
    name: 'Sol Ring',
    manaCost: '{1}',
    cmc: 1,
    typeLine: 'Artifact',
    colors: [],
    colorIdentity: [],
    roles: ['ramp'],
    priceUsd: 1.5,
  });

  const swamp = makeCard({
    id: 'card-swamp',
    name: 'Swamp',
    manaCost: '',
    cmc: 0,
    typeLine: 'Basic Land — Swamp',
    colors: [],
    colorIdentity: ['B'],
    maxCopies: null,
    priceUsd: 0.1,
  });

  it('derives Scryfall art_crop URL cleanly from imageNormal', () => {
    expect(
      deriveArtCropImageUrl('https://cards.scryfall.io/normal/front/1/2/1234.jpg'),
    ).toBe('https://cards.scryfall.io/art_crop/front/1/2/1234.jpg');
    expect(deriveArtCropImageUrl('')).toBe('');
  });

  it('omits "Pick up where you left off" for brand-new visitors with untouched starter decks', () => {
    const emptyDraft = makeEmptyDraft();
    const untouchedRecord = makeSavedRecord({ id: emptyDraft.id });

    expect(selectLastEditedDeck([untouchedRecord], emptyDraft)).toBeNull();

    const decks = Array.from({ length: 28 }, (_, i) => makeFeaturedDeck(i + 1));
    const html = renderToStaticMarkup(
      <HomeLandingView
        deck={emptyDraft}
        savedDecks={[untouchedRecord]}
        syncReady={true}
        initialFeaturedDecks={decks}
        initialResolvedCards={{ [meren.id]: meren }}
        resolveCards={vi.fn(async () => ({ byId: {}, byName: {} }))}
        onStartNewDeck={vi.fn()}
        onOpenImportModal={vi.fn()}
        onBrowseCatalog={vi.fn()}
        onResumeDeck={vi.fn()}
        onOpenAllDecks={vi.fn()}
        onImportFeaturedDeck={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );

    // Spacious Hero Brand Slot + 3 quiet utility buttons, no legacy search input or filter tabs
    expect(html).toContain('data-testid="home-hero-brand-slot"');
    expect(html).toContain('Build Decks, Not Piles.');
    expect(html).toContain('New Deck');
    expect(html).toContain('Import List');
    expect(html).toContain('Browse Catalog');
    expect(html).not.toContain('Search Any Card. See Its Top Synergies.');
    expect(html).not.toContain('<input');

    // No resume card for new users
    expect(html).not.toContain('Pick up where you left off');

    // Pure trending grid shows first 24 cards + Show More + Shuffle
    expect(html).toContain('Featured Commander List 1');
    expect(html).toContain('Featured Commander List 24');
    expect(html).not.toContain('Featured Commander List 25');
    expect(html).toContain('Show More Decks');
    expect(html).toContain('Shuffle');
  });

  it('shows "Pick up where you left off" with the most recently edited deck for returning users', () => {
    const olderDeck = makeSavedRecord({
      id: 'deck-older',
      name: 'Older Brew',
      commanderIds: [meren.id],
      mainboard: { [swamp.id]: 40 },
      updatedAt: '2026-12-11T10:00:00.000Z',
    });
    const newestDeck = makeSavedRecord({
      id: 'deck-newest',
      name: 'Meren Reanimator',
      commanderIds: [meren.id],
      mainboard: { [swamp.id]: 36, [solRing.id]: 1 },
      updatedAt: '2026-12-15T18:00:00.000Z',
    });

    const selected = selectLastEditedDeck([olderDeck, newestDeck], makeEmptyDraft());
    expect(selected?.id).toBe('deck-newest');
    expect(selected?.totalCards).toBe(38);

    const html = renderToStaticMarkup(
      <HomeLandingView
        deck={makeEmptyDraft()}
        savedDecks={[olderDeck, newestDeck]}
        syncReady={true}
        initialFeaturedDecks={[makeFeaturedDeck(1)]}
        initialResolvedCards={{ [meren.id]: meren }}
        resolveCards={vi.fn(async () => ({ byId: {}, byName: {} }))}
        onStartNewDeck={vi.fn()}
        onOpenImportModal={vi.fn()}
        onBrowseCatalog={vi.fn()}
        onResumeDeck={vi.fn()}
        onOpenAllDecks={vi.fn()}
        onImportFeaturedDeck={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );

    expect(html).toContain('Pick up where you left off');
    expect(html).toContain('Meren Reanimator');
    expect(html).toContain('38/100');
    expect(html).toContain('Open in Studio');
    expect(html).toContain('All Decks (2)');
  });

  it('formats relative edit timestamps cleanly and shuffles deck order without keeping the same lead deck', () => {
    const now = Date.parse('2026-12-15T20:00:00.000Z');
    expect(formatRelativeUpdatedAt('2026-12-15T19:59:30.000Z', now)).toBe('Edited just now');
    expect(formatRelativeUpdatedAt('2026-12-15T19:40:00.000Z', now)).toBe('Edited 20m ago');
    expect(formatRelativeUpdatedAt('2026-12-15T16:00:00.000Z', now)).toBe('Edited 4h ago');
    expect(formatRelativeUpdatedAt('2026-12-13T20:00:00.000Z', now)).toBe('Edited 2d ago');

    const decks = Array.from({ length: 6 }, (_, i) => makeFeaturedDeck(i + 1));
    const shuffled = shuffleFeaturedDecks(decks, () => 0.42);
    expect(shuffled).toHaveLength(6);
    expect(shuffled[0]!.id).not.toBe(decks[0]!.id);
  });

  it('renders FeaturedDeckModal with gameplan, health snapshot, grouped cards, and import CTA', () => {
    const featured = makeFeaturedDeck(1);
    const mainboard: Record<string, DeckCardEntry> = {
      [solRing.id]: { card: solRing, quantity: 1 },
      [swamp.id]: { card: swamp, quantity: 36 },
    };

    const byRole = groupSnapshotEntries(Object.values(mainboard), 'role');
    expect(byRole.map((g) => g.label)).toEqual(['Ramp', 'Lands']);

    const byType = groupSnapshotEntries(Object.values(mainboard), 'type');
    expect(byType.map((g) => g.label)).toEqual(['Artifacts', 'Lands']);

    const html = renderToStaticMarkup(
      <FeaturedDeckModal
        deck={featured}
        initialCommanders={[meren]}
        initialMainboard={mainboard}
        resolveCards={vi.fn(async () => ({ byId: {}, byName: {} }))}
        onImportDeck={vi.fn()}
        onInspectCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="featured-deck-modal"');
    expect(html).toContain(featured.name);
    expect(html).toContain(featured.summary);
    expect(html).toContain('Est. Price');
    expect(html).toContain('Avg MV');
    expect(html).toContain('By Role');
    expect(html).toContain('By Type');
    expect(html).toContain('Sol Ring');
    expect(html).toContain('Import &amp; Edit in Studio');
    expect(html).toContain('Copy Decklist');
  });

  it('keeps HeaderBar clean on Home and enables LegalFooter across all tabs including Home', () => {
    const headerHtml = renderToStaticMarkup(
      <HeaderBar
        query=""
        onQueryChange={vi.fn()}
        activeTab="home"
        onTabChange={vi.fn()}
        commanders={[]}
        totalDeckCards={0}
        syncStatus={{ stage: 'ready', progressPercent: 100, message: 'Ready' }}
        onOpenDeckDrawer={vi.fn()}
        onOpenDeckManager={vi.fn()}
        onMatchCommanderSynergy={vi.fn()}
        onFindPartner={vi.fn()}
        onClearCommanders={vi.fn()}
      />,
    );

    expect(headerHtml).not.toContain('Search name, type');
    expect(headerHtml).toContain('bg-slate-950');
    expect(shouldRenderLegalFooter('home')).toBe(true);
    expect(shouldRenderLegalFooter('search')).toBe(true);
    expect(shouldRenderLegalFooter('deck')).toBe(true);
    expect(shouldRenderLegalFooter('collections')).toBe(true);
  });

  it('renders the Path to Exile Home parallax backdrop behind opaque menu and card surfaces', () => {
    const emptyDraft = makeEmptyDraft();
    const html = renderToStaticMarkup(
      <HomeLandingView
        deck={emptyDraft}
        savedDecks={[]}
        syncReady={true}
        initialFeaturedDecks={[makeFeaturedDeck(1)]}
        initialResolvedCards={{ [meren.id]: meren }}
        resolveCards={vi.fn(async () => ({ byId: {}, byName: {} }))}
        onStartNewDeck={vi.fn()}
        onOpenImportModal={vi.fn()}
        onBrowseCatalog={vi.fn()}
        onResumeDeck={vi.fn()}
        onOpenAllDecks={vi.fn()}
        onImportFeaturedDeck={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="home-parallax-backdrop"');
    expect(html).toContain('data-testid="home-parallax-art-layer"');
    // Featured deck cards must remain solid opaque surfaces so the background does not bleed through
    expect(html).not.toContain('bg-slate-900/75');
    expect(html).not.toContain('bg-slate-900/85');
  });

  it('computes slow bounded parallax offsets and silky damped lag convergence', () => {
    const atTop = computeParallaxTarget(0, 1000);
    expect(atTop.offsetPx).toBe(0);
    expect(atTop.scale).toBeCloseTo(HOME_PARALLAX_BASE_SCALE, 5);

    const mid = computeParallaxTarget(600, 1000);
    // Moves far slower than foreground scroll (600px)
    expect(mid.offsetPx).toBeGreaterThan(50);
    expect(mid.offsetPx).toBeLessThan(120);
    expect(mid.scale).toBeGreaterThan(HOME_PARALLAX_BASE_SCALE);

    // Never exceeds the safe overshoot travel bound even on extremely deep scroll
    const extreme = computeParallaxTarget(50_000, 1000);
    expect(extreme.offsetPx).toBeLessThanOrEqual(1000 * HOME_PARALLAX_MAX_TRAVEL_RATIO);
    expect(extreme.offsetPx).toBeGreaterThan(1000 * HOME_PARALLAX_MAX_TRAVEL_RATIO * 0.98);

    // Damped stepping lags behind target on a single frame and converges smoothly over time
    const oneFrame = stepDampedValue(0, 100, 1 / 60);
    expect(oneFrame).toBeGreaterThan(2);
    expect(oneFrame).toBeLessThan(15);

    // Frame-rate independence: two 120Hz steps match one 60Hz step
    const twoFastFrames = stepDampedValue(stepDampedValue(0, 100, 1 / 120), 100, 1 / 120);
    expect(twoFastFrames).toBeCloseTo(oneFrame, 6);
  });
});
