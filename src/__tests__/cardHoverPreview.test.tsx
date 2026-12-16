import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CardHoverPreviewSurface } from '../components/CardHoverPreview.js';
import { DeckWorkspace } from '../components/DeckWorkspace.js';
import { FeaturedDeckModal } from '../components/FeaturedDeckModal.js';
import { computeDeckAnalytics } from '../deck/deckAnalytics.js';
import {
  CARD_HOVER_FADE_OUT_MS,
  CARD_HOVER_SHOW_DELAY_MS,
  cardHasBackFaceImage,
  computeCardHoverPreviewPosition,
} from '../hooks/useCardHoverPreview.js';
import type { CompactCard } from '../types/card.js';
import type { DeckDraft } from '../types/deck.js';
import type { FeaturedDeckRecord } from '../types/featuredDeck.js';

function makeCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
  const { id, name, ...rest } = overrides;
  return {
    id,
    oracleId: rest.oracleId ?? `oracle-${id}`,
    name,
    manaCost: rest.manaCost ?? '{1}{G}',
    cmc: rest.cmc ?? 2,
    typeLine: rest.typeLine ?? 'Creature — Elf Druid',
    oracleText: rest.oracleText ?? '{T}: Add {G}.',
    colors: rest.colors ?? ['G'],
    colorIdentity: rest.colorIdentity ?? ['G'],
    keywords: rest.keywords ?? [],
    edhrecRank: rest.edhrecRank ?? 120,
    priceUsd: rest.priceUsd ?? 1.25,
    imageNormal: rest.imageNormal ?? 'https://cards.scryfall.io/normal/front/1/2/card.jpg',
    imageSmall: rest.imageSmall ?? 'https://cards.scryfall.io/small/front/1/2/card.jpg',
    layout: rest.layout ?? 'normal',
    isCommanderEligible: rest.isCommanderEligible ?? false,
    roles: rest.roles ?? ['ramp'],
    themes: rest.themes ?? [],
    ...rest,
  };
}

describe('CardHoverPreview positioning and rendering', () => {
  it('uses a deliberate slight hover delay and quick fade-out timing', () => {
    expect(CARD_HOVER_SHOW_DELAY_MS).toBeGreaterThanOrEqual(150);
    expect(CARD_HOVER_SHOW_DELAY_MS).toBeLessThanOrEqual(350);
    expect(CARD_HOVER_FADE_OUT_MS).toBeGreaterThan(0);
    expect(CARD_HOVER_FADE_OUT_MS).toBeLessThanOrEqual(200);
  });

  it('places the enlarged card preview to the right of a left-column row and flips left near the right edge', () => {
    const viewport = { width: 1440, height: 900 };

    const leftRowPos = computeCardHoverPreviewPosition(
      { top: 400, bottom: 432, left: 40, right: 340, width: 300, height: 32 },
      viewport,
      false,
    );
    expect(leftRowPos.side).toBe('right');
    expect(leftRowPos.left).toBeGreaterThan(340);
    expect(leftRowPos.cardWidth).toBeGreaterThanOrEqual(280);
    expect(leftRowPos.top).toBeGreaterThanOrEqual(12);
    expect(leftRowPos.top + leftRowPos.cardHeight).toBeLessThanOrEqual(viewport.height - 12);

    const rightRowPos = computeCardHoverPreviewPosition(
      { top: 400, bottom: 432, left: 1120, right: 1420, width: 300, height: 32 },
      viewport,
      false,
    );
    expect(rightRowPos.side).toBe('left');
    expect(rightRowPos.left + rightRowPos.totalWidth).toBeLessThan(1120);
    expect(rightRowPos.left).toBeGreaterThanOrEqual(12);
  });

  it('clamps vertically inside the viewport for rows at the very top or very bottom', () => {
    const viewport = { width: 1280, height: 720 };

    const topRowPos = computeCardHoverPreviewPosition(
      { top: 8, bottom: 36, left: 40, right: 320, width: 280, height: 28 },
      viewport,
      false,
    );
    expect(topRowPos.top).toBe(12);

    const bottomRowPos = computeCardHoverPreviewPosition(
      { top: 684, bottom: 714, left: 40, right: 320, width: 280, height: 30 },
      viewport,
      false,
    );
    expect(bottomRowPos.top + bottomRowPos.cardHeight).toBeLessThanOrEqual(viewport.height - 12);
    expect(bottomRowPos.top).toBeGreaterThanOrEqual(12);
  });

  it('shows both faces side-by-side for DFCs when space allows and falls back to front face on narrow viewports', () => {
    const dfcCard = makeCard({
      id: 'bala-ged',
      name: 'Bala Ged Recovery // Bala Ged Sanctuary',
      layout: 'modal_dfc',
      imageNormal: 'https://cards.scryfall.io/normal/front/a/b/front.jpg',
      faces: [
        {
          name: 'Bala Ged Recovery',
          manaCost: '{2}{G}',
          typeLine: 'Sorcery',
          oracleText: 'Return target card from your graveyard to your hand.',
          imageNormal: 'https://cards.scryfall.io/normal/front/a/b/front.jpg',
        },
        {
          name: 'Bala Ged Sanctuary',
          manaCost: '',
          typeLine: 'Land',
          oracleText: 'Bala Ged Sanctuary enters tapped.\n{T}: Add {G}.',
          imageNormal: 'https://cards.scryfall.io/normal/back/a/b/back.jpg',
        },
      ],
    });
    expect(cardHasBackFaceImage(dfcCard)).toBe(true);

    const widePos = computeCardHoverPreviewPosition(
      { top: 300, bottom: 332, left: 40, right: 320, width: 280, height: 32 },
      { width: 1440, height: 900 },
      true,
    );
    expect(widePos.showBackFace).toBe(true);
    expect(widePos.totalWidth).toBeGreaterThan(widePos.cardWidth * 2);

    const narrowPos = computeCardHoverPreviewPosition(
      { top: 300, bottom: 332, left: 40, right: 320, width: 280, height: 32 },
      { width: 640, height: 760 },
      true,
    );
    expect(narrowPos.showBackFace).toBe(false);
    expect(narrowPos.totalWidth).toBe(narrowPos.cardWidth);

    const wideHtml = renderToStaticMarkup(
      <CardHoverPreviewSurface preview={{ card: dfcCard, position: widePos, closing: false }} />,
    );
    expect(wideHtml).toContain('https://cards.scryfall.io/normal/front/a/b/front.jpg');
    expect(wideHtml).toContain('https://cards.scryfall.io/normal/back/a/b/back.jpg');
    expect(wideHtml).toContain('card-hover-preview-enter');
    expect(wideHtml).toContain('mtg-card-corners');
  });

  it('renders closing fade-out styles and an offline oracle-text fallback when image URL is missing', () => {
    const offlineCard = makeCard({
      id: 'offline-card',
      name: 'Rhystic Study',
      manaCost: '{2}{U}',
      typeLine: 'Enchantment',
      oracleText: 'Whenever an opponent casts a spell, you may draw a card unless that player pays {1}.',
      imageNormal: '',
      imageSmall: '',
    });

    const pos = computeCardHoverPreviewPosition(
      { top: 200, bottom: 230, left: 40, right: 320, width: 280, height: 30 },
      { width: 1280, height: 800 },
      false,
    );

    const html = renderToStaticMarkup(
      <CardHoverPreviewSurface preview={{ card: offlineCard, position: pos, closing: true }} />,
    );
    expect(html).toContain('data-testid="card-hover-preview"');
    expect(html).toContain('opacity-0');
    expect(html).toContain('Rhystic Study');
    expect(html).toContain('Whenever an opponent casts a spell');
  });

  it('integrates CardHoverPreview cleanly in Studio Mainboard, Studio Maybeboard, and Home Quick View', () => {
    const commander = makeCard({
      id: 'cmd-1',
      name: 'Lathril, Blade of the Elves',
      isCommanderEligible: true,
      colorIdentity: ['B', 'G'],
    });
    const mainCard = makeCard({ id: 'main-1', name: 'Sol Ring', roles: ['ramp'] });
    const maybeCard = makeCard({ id: 'maybe-1', name: 'Heroic Intervention', roles: ['protection'] });

    const draft: DeckDraft = {
      id: 'deck-hover-test',
      name: 'Elves Studio Test',
      commanders: [commander],
      mainboard: { [mainCard.id]: { card: mainCard, quantity: 1 } },
      sideboard: { [maybeCard.id]: { card: maybeCard, quantity: 1 } },
      lockSearchToCommanderIdentity: true,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    };

    const studioHtml = renderToStaticMarkup(
      <DeckWorkspace
        deck={draft}
        analytics={computeDeckAnalytics(draft)}
        totalDeckPriceUsd={10}
        combinedColorIdentity={['B', 'G']}
        onRenameDeck={vi.fn()}
        onRemoveCommander={vi.fn()}
        onToggleIdentityLock={vi.fn()}
        onMatchSynergy={vi.fn()}
        onFindPartner={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onDeleteCard={vi.fn()}
        onMoveToSideboard={vi.fn()}
        onMoveToMainboard={vi.fn()}
        onAddToSideboard={vi.fn()}
        onRemoveOneSideboard={vi.fn()}
        onDeleteSideboard={vi.fn()}
        onMoveIllegalToSideboard={vi.fn()}
        onQuickFilterRole={vi.fn()}
        onOpenDeckManager={vi.fn()}
        onChooseCommander={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );
    expect(studioHtml).toContain('Sol Ring');
    expect(studioHtml).toContain('Heroic Intervention');
    expect(studioHtml).not.toContain('data-testid="card-hover-preview"');

    const featuredDeck: FeaturedDeckRecord = {
      id: 'featured-hover-test',
      name: 'Lathril Quick View',
      author: '@rippleplayer',
      source: 'ripple99',
      publishedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      commanderIds: [commander.id],
      mainboard: { [mainCard.id]: 1 },
      colorIdentity: ['B', 'G'],
      badges: ['community'],
      themes: ['tokens'],
      summary: 'Elfball decklist.',
      estimatedPriceUsd: 95,
      avgCmc: 2.7,
      roleSummary: { lands: 36, ramp: 12, draw: 10, removal: 8, wipe: 2 },
      qualityScore: 90,
    };

    const quickViewHtml = renderToStaticMarkup(
      <FeaturedDeckModal
        deck={featuredDeck}
        initialCommanders={[commander]}
        initialMainboard={{ [mainCard.id]: { card: mainCard, quantity: 1 } }}
        resolveCards={vi.fn(async () => ({ byId: {}, byName: {} }))}
        onImportDeck={vi.fn()}
        onInspectCard={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(quickViewHtml).toContain('Lathril, Blade of the Elves');
    expect(quickViewHtml).toContain('Sol Ring');
    expect(quickViewHtml).not.toContain('data-testid="card-hover-preview"');

    // Verify both Studio (Mainboard + Maybeboard) and FeaturedDeckModal attach hover handlers
    const deckWorkspaceSource = readFileSync(
      path.resolve(process.cwd(), 'src', 'components', 'DeckWorkspace.tsx'),
      'utf8',
    );
    expect(deckWorkspaceSource.match(/getCardHoverProps\(/g)?.length).toBe(2);
    expect(deckWorkspaceSource).toContain('<CardHoverPreview preview={cardHoverPreview} />');

    const featuredModalSource = readFileSync(
      path.resolve(process.cwd(), 'src', 'components', 'FeaturedDeckModal.tsx'),
      'utf8',
    );
    expect(featuredModalSource.match(/getCardHoverProps\(/g)?.length).toBe(2);
    expect(featuredModalSource).toContain('<CardHoverPreview preview={cardHoverPreview} />');
  });
});
