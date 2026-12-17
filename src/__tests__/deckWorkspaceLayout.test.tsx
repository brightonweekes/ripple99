import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DeckWorkspace } from '../components/DeckWorkspace.js';
import { computeDeckAnalytics } from '../deck/deckAnalytics.js';
import type { CompactCard } from '../types/card.js';
import type { DeckDraft } from '../types/deck.js';

function makeCard(overrides: Partial<CompactCard> = {}): CompactCard {
  const id = overrides.id ?? 'card-1';
  return {
    id,
    oracleId: overrides.oracleId ?? `oracle-${id}`,
    name: overrides.name ?? 'Test Card',
    manaCost: overrides.manaCost ?? '{2}{R}',
    cmc: overrides.cmc ?? 3,
    typeLine: overrides.typeLine ?? 'Legendary Creature — Elemental',
    oracleText: overrides.oracleText ?? 'Whenever you cast an Elemental spell, draw a card.',
    colors: overrides.colors ?? ['R'],
    colorIdentity: overrides.colorIdentity ?? ['W', 'U', 'B', 'R', 'G'],
    power: overrides.power ?? '3',
    toughness: overrides.toughness ?? '3',
    keywords: overrides.keywords ?? [],
    edhrecRank: overrides.edhrecRank ?? 100,
    priceUsd: overrides.priceUsd ?? 0.39,
    imageNormal: overrides.imageNormal ?? 'https://cards.scryfall.io/normal/front/a/b/test.jpg',
    imageSmall: overrides.imageSmall ?? 'https://cards.scryfall.io/small/front/a/b/test.jpg',
    layout: overrides.layout ?? 'normal',
    isCommanderEligible: overrides.isCommanderEligible ?? true,
    roles: overrides.roles ?? [],
    themes: overrides.themes ?? [],
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: overrides.id ?? 'deck-layout-test',
    name: overrides.name ?? 'Layout Test Deck',
    commanders: overrides.commanders ?? [],
    mainboard: overrides.mainboard ?? {},
    sideboard: overrides.sideboard ?? {},
    lockSearchToCommanderIdentity: overrides.lockSearchToCommanderIdentity ?? true,
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00.000Z',
  };
}

function renderWorkspaceHtml(deck: DeckDraft): string {
  const analytics = computeDeckAnalytics(deck);
  return renderToStaticMarkup(
    <DeckWorkspace
      deck={deck}
      analytics={analytics}
      totalDeckPriceUsd={0}
      combinedColorIdentity={[]}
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
}

describe('DeckWorkspace — Studio Command Zone & Mana Curve responsive space filling', () => {
  it('stretches empty Command Zone and Mana Curve panels vertically to fill available height', () => {
    const spell = makeCard({
      id: 'spell-1',
      name: 'Lightning Bolt',
      manaCost: '{R}',
      cmc: 1,
      typeLine: 'Instant',
      isCommanderEligible: false,
      power: undefined,
      toughness: undefined,
    });
    const html = renderWorkspaceHtml(
      makeDraft({
        commanders: [],
        mainboard: {
          [spell.id]: { card: spell, quantity: 1 },
        },
      }),
    );

    const commandZoneMatch = html.match(
      /<section[^>]*data-testid="studio-command-zone"[^>]*>([\s\S]*?)<\/section>/,
    );
    expect(commandZoneMatch).not.toBeNull();
    expect(commandZoneMatch![0]).toContain('flex flex-col');
    expect(commandZoneMatch![1]).toContain('<button type="button"');
    expect(commandZoneMatch![1]).toContain('flex w-full flex-1');
    expect(commandZoneMatch![1]).toContain(
      'Click anywhere in this box to select a commander and begin',
    );
    expect(commandZoneMatch![1]).not.toContain('Choose Commander');

    const manaCurveMatch = html.match(
      /<section[^>]*data-testid="studio-mana-curve"[^>]*>([\s\S]*?)<\/section>/,
    );
    expect(manaCurveMatch).not.toBeNull();
    expect(manaCurveMatch![0]).toContain('flex flex-col');
    expect(manaCurveMatch![1]).toContain('flex min-h-28 flex-1 items-stretch');
    expect(manaCurveMatch![1]).toContain('relative min-h-20 w-full flex-1');
    expect(manaCurveMatch![1]).toContain('absolute inset-x-0 bottom-0');
    expect(manaCurveMatch![1]).not.toContain('flex h-28 items-end');
    expect(manaCurveMatch![1]).not.toContain('flex h-20 w-full items-end');
  });

  it('fills full width and height with a single commander instead of reserving a half-width second column', () => {
    const ashling = makeCard({
      id: 'ashling',
      name: 'Ashling, the Limitless',
      typeLine: 'Legendary Creature — Elemental',
      oracleText: 'Evoke costs you pay are reduced by {4}.',
      power: '3',
      toughness: '3',
    });

    const html = renderWorkspaceHtml(makeDraft({ commanders: [ashling] }));
    const commandZoneMatch = html.match(
      /<section[^>]*data-testid="studio-command-zone"[^>]*>([\s\S]*?)<\/section>/,
    );
    expect(commandZoneMatch).not.toBeNull();
    const sectionBody = commandZoneMatch![1]!;

    expect(sectionBody).toContain('grid flex-1 auto-rows-fr gap-3 grid-cols-1');
    expect(sectionBody).not.toContain('sm:grid-cols-2');
    expect(sectionBody).toContain('h-full min-h-[5.5rem]');
    expect(sectionBody).toContain('https://cards.scryfall.io/art_crop/front/a/b/test.jpg');
    expect(sectionBody).toContain('3/3');
    expect(sectionBody).toContain('Evoke costs you pay are reduced by {4}.');
  });

  it('switches to a balanced 2-commander layout that fills available space for partner pairs', () => {
    const tymna = makeCard({
      id: 'tymna',
      name: 'Tymna the Weaver',
      partnerType: 'partner',
    });
    const thrasios = makeCard({
      id: 'thrasios',
      name: 'Thrasios, Triton Hero',
      partnerType: 'partner',
    });

    const html = renderWorkspaceHtml(makeDraft({ commanders: [tymna, thrasios] }));
    const commandZoneMatch = html.match(
      /<section[^>]*data-testid="studio-command-zone"[^>]*>([\s\S]*?)<\/section>/,
    );
    expect(commandZoneMatch).not.toBeNull();
    const sectionBody = commandZoneMatch![1]!;

    expect(sectionBody).toContain('grid flex-1 auto-rows-fr gap-3 sm:grid-cols-2 3xl:grid-cols-1');
    expect(sectionBody).not.toContain('4xl:grid-cols-2');
    expect(sectionBody).toContain('Tymna the Weaver');
    expect(sectionBody).toContain('Thrasios, Triton Hero');
  });
});
