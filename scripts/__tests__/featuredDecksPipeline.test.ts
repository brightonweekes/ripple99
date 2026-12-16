import { describe, expect, it } from 'vitest';
import type { CompactCard, FunctionalRole, ManaColor } from '../../src/types/card.js';
import {
  buildCatalogCardResolver,
  buildValidatedFeaturedDeck,
  curateFeaturedDecksFeed,
  resolveRawDeckCard,
} from '../lib/featured-deck-builder.js';
import {
  parseEdhTop16CommanderNames,
  type RawFeaturedDeckCandidate,
} from '../lib/featured-deck-sources.js';

function makeCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
  const { id, name, ...rest } = overrides;
  return {
    id,
    oracleId: rest.oracleId ?? `oracle-${id}`,
    name,
    manaCost: rest.manaCost ?? '{2}',
    cmc: rest.cmc ?? 2,
    typeLine: rest.typeLine ?? 'Creature — Human',
    oracleText: rest.oracleText ?? '',
    colors: rest.colors ?? [],
    colorIdentity: rest.colorIdentity ?? [],
    keywords: rest.keywords ?? [],
    edhrecRank: rest.edhrecRank ?? 500,
    priceUsd: rest.priceUsd ?? 1.0,
    imageNormal: rest.imageNormal ?? 'https://cards.scryfall.io/normal/front/a/b/abc.jpg',
    imageSmall: rest.imageSmall ?? 'https://cards.scryfall.io/small/front/a/b/abc.jpg',
    layout: rest.layout ?? 'normal',
    isCommanderEligible: rest.isCommanderEligible ?? false,
    roles: rest.roles ?? [],
    themes: rest.themes ?? [],
    ...rest,
  };
}

function buildSyntheticCatalog(): {
  cards: CompactCard[];
  commanderA: CompactCard;
  commanderB: CompactCard;
  commanderC: CompactCard;
  mainboardNames: Array<{ name: string; quantity: number }>;
} {
  const commanderA = makeCard({
    id: 'cmd-a',
    name: 'Meren of Clan Nel Toth',
    manaCost: '{2}{B}{G}',
    cmc: 4,
    typeLine: 'Legendary Creature — Human Shaman',
    colors: ['B', 'G'],
    colorIdentity: ['B', 'G'],
    isCommanderEligible: true,
    themes: ['graveyard', 'sacrifice'],
    priceUsd: 4.5,
  });

  const commanderB = makeCard({
    id: 'cmd-b',
    name: 'Tymna the Weaver',
    manaCost: '{1}{W}{B}',
    cmc: 3,
    typeLine: 'Legendary Creature — Human Cleric',
    colors: ['W', 'B'],
    colorIdentity: ['W', 'B'],
    isCommanderEligible: true,
    themes: ['draw-payoff'],
    priceUsd: 25,
  });

  const commanderC = makeCard({
    id: 'cmd-c',
    name: 'Lathril, Blade of the Elves',
    manaCost: '{2}{B}{G}',
    cmc: 4,
    typeLine: 'Legendary Creature — Elf Noble',
    colors: ['B', 'G'],
    colorIdentity: ['B', 'G'],
    isCommanderEligible: true,
    themes: ['tokens', 'graveyard'],
    priceUsd: 1.5,
  });

  const swamp = makeCard({
    id: 'land-swamp',
    name: 'Swamp',
    manaCost: '',
    cmc: 0,
    typeLine: 'Basic Land — Swamp',
    colorIdentity: ['B'],
    maxCopies: null,
    priceUsd: 0.1,
  });

  const forest = makeCard({
    id: 'land-forest',
    name: 'Forest',
    manaCost: '',
    cmc: 0,
    typeLine: 'Basic Land — Forest',
    colorIdentity: ['G'],
    maxCopies: null,
    priceUsd: 0.1,
  });

  const offColorCard = makeCard({
    id: 'card-counterspell',
    name: 'Counterspell',
    manaCost: '{U}{U}',
    cmc: 2,
    typeLine: 'Instant',
    colors: ['U'],
    colorIdentity: ['U'],
    roles: ['removal'],
    priceUsd: 1.0,
  });

  const mdfcCard = makeCard({
    id: 'card-mdfc',
    name: 'Malakir Rebirth // Malakir Mire',
    manaCost: '{B}',
    cmc: 1,
    typeLine: 'Instant // Land',
    colors: ['B'],
    colorIdentity: ['B'],
    roles: ['protection'],
    priceUsd: 5.0,
  });

  const cards: CompactCard[] = [
    commanderA,
    commanderB,
    commanderC,
    swamp,
    forest,
    offColorCard,
    mdfcCard,
  ];
  const mainboardNames: Array<{ name: string; quantity: number }> = [
    { name: 'Swamp', quantity: 18 },
    { name: 'Forest', quantity: 18 },
  ];

  // Add 63 unique colorless/BG cards with healthy role & theme spread (36 lands + 63 spells + 1 cmd = 100)
  for (let i = 1; i <= 63; i++) {
    const roles: FunctionalRole[] = [];
    const themes: string[] = [];
    if (i <= 10) roles.push('ramp');
    else if (i <= 20) roles.push('draw');
    else if (i <= 28) roles.push('removal');
    else if (i <= 31) roles.push('wipe');

    if (i % 2 === 0) themes.push('graveyard');
    if (i % 3 === 0) themes.push('sacrifice');

    const ci: ManaColor[] = i % 2 === 0 ? ['B'] : ['G'];
    const name = `Synergy Spell ${i}`;
    cards.push(
      makeCard({
        id: `spell-${i}`,
        name,
        cmc: (i % 4) + 1,
        colors: ci,
        colorIdentity: ci,
        roles,
        themes,
        priceUsd: 0.75,
      }),
    );
    mainboardNames.push({ name, quantity: 1 });
  }

  return { cards, commanderA, commanderB, commanderC, mainboardNames };
}

describe('Featured Decks Nightly Pipeline', () => {
  it('resolves exact names, oracleIds, and MDFC front-face names', () => {
    const { cards } = buildSyntheticCatalog();
    const resolver = buildCatalogCardResolver(cards);

    expect(resolveRawDeckCard({ name: 'Malakir Rebirth', quantity: 1 }, resolver)?.id).toBe(
      'card-mdfc',
    );
    expect(
      resolveRawDeckCard({ name: 'Unknown Alias', oracleId: 'oracle-cmd-a', quantity: 1 }, resolver)
        ?.id,
    ).toBe('cmd-a');
    expect(parseEdhTop16CommanderNames('Tymna the Weaver / Kraum, Ludevic\'s Opus')).toEqual([
      'Tymna the Weaver',
      "Kraum, Ludevic's Opus",
    ]);
  });

  it('validates healthy 100-card lists and assigns max 2 badges', () => {
    const { cards, mainboardNames } = buildSyntheticCatalog();
    const resolver = buildCatalogCardResolver(cards);

    const candidate: RawFeaturedDeckCandidate = {
      id: 'archidekt-1001',
      name: 'Budget Meren Value',
      author: 'builder1',
      source: 'archidekt',
      sourceUrl: 'https://archidekt.com/decks/1001',
      publishedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      commanders: [{ name: 'Meren of Clan Nel Toth', quantity: 1 }],
      mainboard: mainboardNames,
      popularityHint: 12,
    };

    const built = buildValidatedFeaturedDeck(candidate, resolver);
    expect(built).not.toBeNull();
    expect(built!.commanderIds).toEqual(['cmd-a']);
    expect(built!.colorIdentity).toEqual(['B', 'G']);
    expect(built!.badges.length).toBeGreaterThanOrEqual(1);
    expect(built!.badges.length).toBeLessThanOrEqual(2);
    expect(built!.badges).toContain('budget');
    expect(built!.roleSummary.lands).toBe(36);
    expect(built!.roleSummary.ramp).toBe(10);
    expect(built!.summary.length).toBeGreaterThan(20);
  });

  it('rejects decks with wrong card counts, off-color cards, or unresolved cards', () => {
    const { cards, mainboardNames } = buildSyntheticCatalog();
    const resolver = buildCatalogCardResolver(cards);

    // 99 cards total -> reject
    const shortDeck: RawFeaturedDeckCandidate = {
      id: 'bad-short',
      name: 'Short Deck',
      author: 'user',
      source: 'archidekt',
      publishedAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-14T00:00:00.000Z',
      commanders: [{ name: 'Meren of Clan Nel Toth', quantity: 1 }],
      mainboard: mainboardNames.slice(0, mainboardNames.length - 1),
    };
    expect(buildValidatedFeaturedDeck(shortDeck, resolver)).toBeNull();

    // Off-color Counterspell in BG deck -> reject
    const offColorDeck: RawFeaturedDeckCandidate = {
      ...shortDeck,
      id: 'bad-color',
      mainboard: [
        ...mainboardNames.slice(0, mainboardNames.length - 1),
        { name: 'Counterspell', quantity: 1 },
      ],
    };
    expect(buildValidatedFeaturedDeck(offColorDeck, resolver)).toBeNull();

    // Missing / unknown card -> reject
    const missingCardDeck: RawFeaturedDeckCandidate = {
      ...shortDeck,
      id: 'bad-missing',
      mainboard: [
        ...mainboardNames.slice(0, mainboardNames.length - 1),
        { name: 'Totally Fake Card Name', quantity: 1 },
      ],
    };
    expect(buildValidatedFeaturedDeck(missingCardDeck, resolver)).toBeNull();
  });

  it('deduplicates commanders and interleaves sources for first-fold variety', () => {
    const { cards, mainboardNames } = buildSyntheticCatalog();
    const resolver = buildCatalogCardResolver(cards);

    const makeValid = (
      id: string,
      source: RawFeaturedDeckCandidate['source'],
      commanderName: string,
    ) =>
      buildValidatedFeaturedDeck(
        {
          id,
          name: `Deck ${id}`,
          author: 'tester',
          source,
          publishedAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:00.000Z',
          commanders: [{ name: commanderName, quantity: 1 }],
          mainboard: mainboardNames,
        },
        resolver,
      )!;

    // 3 Archidekt decks for the same commander + 1 Precon + 1 EDHTop16
    const pool = [
      makeValid('arch-1', 'archidekt', 'Meren of Clan Nel Toth'),
      makeValid('arch-2', 'archidekt', 'Meren of Clan Nel Toth'),
      makeValid('arch-3', 'archidekt', 'Meren of Clan Nel Toth'),
      makeValid('precon-1', 'precon', 'Lathril, Blade of the Elves'),
      makeValid('edh-1', 'edhtop16', 'Lathril, Blade of the Elves'),
    ];

    const feed = curateFeaturedDecksFeed(pool, {
      targetPoolSize: 10,
      maxPerCommander: 2,
    });

    // At most 2 decks for Meren
    const merenCount = feed.decks.filter((d) => d.commanderIds[0] === 'cmd-a').length;
    expect(merenCount).toBe(2);

    // Interleaved order: arch, arch, precon, edhtop16
    expect(feed.decks.map((d) => d.source)).toEqual([
      'archidekt',
      'archidekt',
      'precon',
      'edhtop16',
    ]);
    expect(feed.version).toHaveLength(16);
  });
});
