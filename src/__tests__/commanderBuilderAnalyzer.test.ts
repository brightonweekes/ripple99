import { describe, expect, it } from 'vitest';
import { CardSearchEngine } from '../search/searchEngine.js';
import type { CompactCard } from '../types/card.js';
import { ALL_OWNED_COLLECTION_ID } from '../types/collection.js';
import { DEFAULT_SEARCH_FILTER } from '../types/search.js';

function makeCard(overrides: Partial<CompactCard> & Pick<CompactCard, 'id' | 'oracleId' | 'name'>): CompactCard {
  return {
    manaCost: '{2}',
    cmc: 2,
    typeLine: 'Artifact',
    oracleText: '',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 100,
    priceUsd: 2.0,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: [],
    themes: [],
    ...overrides,
  };
}

describe('CardSearchEngine collection filtering & Commanders I Can Build analyzer', () => {
  const korvold = makeCard({
    id: 'cmd-korvold',
    oracleId: 'ora-korvold',
    name: 'Korvold, Fae-Cursed King',
    manaCost: '{2}{B}{R}{G}',
    cmc: 5,
    typeLine: 'Legendary Creature — Dragon Noble',
    oracleText: 'Whenever you sacrifice a permanent, put a +1/+1 counter on Korvold and draw a card.',
    colors: ['B', 'R', 'G'],
    colorIdentity: ['B', 'R', 'G'],
    isCommanderEligible: true,
    roles: ['draw'],
    themes: ['sacrifice', 'tokens'],
    priceUsd: 9.5,
  });

  const teysa = makeCard({
    id: 'cmd-teysa',
    oracleId: 'ora-teysa',
    name: 'Teysa Karlov',
    manaCost: '{2}{W}{B}',
    cmc: 4,
    typeLine: 'Legendary Creature — Human Advisor',
    oracleText: 'If a creature dying causes a triggered ability of a permanent you control to trigger, that ability triggers an additional time.',
    colors: ['W', 'B'],
    colorIdentity: ['W', 'B'],
    isCommanderEligible: true,
    themes: ['sacrifice', 'tokens'],
    priceUsd: 1.5,
  });

  const cards: CompactCard[] = [
    korvold,
    teysa,
    makeCard({
      id: 'c-sol',
      oracleId: 'ora-sol',
      name: 'Sol Ring',
      roles: ['ramp'],
      themes: ['artifacts'],
    }),
    makeCard({
      id: 'c-blood',
      oracleId: 'ora-blood',
      name: 'Blood Artist',
      colors: ['B'],
      colorIdentity: ['B'],
      typeLine: 'Creature — Vampire',
      oracleText: 'Whenever Blood Artist or another creature dies, target player loses 1 life and you gain 1 life.',
      themes: ['sacrifice', 'lifegain'],
    }),
    makeCard({
      id: 'c-viscera',
      oracleId: 'ora-viscera',
      name: 'Viscera Seer',
      colors: ['B'],
      colorIdentity: ['B'],
      typeLine: 'Creature — Vampire Wizard',
      oracleText: 'Sacrifice a creature: Scry 1.',
      themes: ['sacrifice'],
    }),
    makeCard({
      id: 'c-dock',
      oracleId: 'ora-bitterblossom',
      name: 'Bitterblossom',
      colors: ['B'],
      colorIdentity: ['B'],
      typeLine: 'Kindred Enchantment — Faerie',
      oracleText: 'At the beginning of your upkeep, you lose 1 life and create a 1/1 black Faerie Rogue creature token.',
      themes: ['tokens'],
    }),
    makeCard({
      id: 'c-swords',
      oracleId: 'ora-swords',
      name: 'Swords to Plowshares',
      colors: ['W'],
      colorIdentity: ['W'],
      typeLine: 'Instant',
      oracleText: 'Exile target creature.',
      roles: ['removal'],
    }),
    makeCard({
      id: 'c-forest',
      oracleId: 'ora-forest',
      name: 'Forest',
      typeLine: 'Basic Land — Forest',
      colorIdentity: ['G'],
      maxCopies: null,
    }),
  ];

  it('filters search results by All Owned, specific collections, and Missing (not-in)', () => {
    const engine = new CardSearchEngine(cards);
    engine.setCollectionIndex(
      {
        'col-main': ['ora-korvold', 'ora-sol', 'ora-blood', 'ora-viscera'],
        'col-trade': ['ora-swords'],
      },
      ['ora-korvold', 'ora-sol', 'ora-blood', 'ora-viscera', 'ora-swords'],
    );

    const inMain = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      collectionFilterMode: 'in',
      collectionIds: ['col-main'],
    });
    expect(inMain.matches.map((m) => m.card.name).sort()).toEqual([
      'Blood Artist',
      'Korvold, Fae-Cursed King',
      'Sol Ring',
      'Viscera Seer',
    ]);

    const inAllOwned = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      collectionFilterMode: 'in',
      collectionIds: [ALL_OWNED_COLLECTION_ID],
    });
    expect(inAllOwned.totalMatches).toBe(5);

    const missing = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      collectionFilterMode: 'not-in',
      collectionIds: [ALL_OWNED_COLLECTION_ID],
    });
    expect(missing.matches.map((m) => m.card.name).sort()).toEqual([
      'Bitterblossom',
      'Forest',
      'Teysa Karlov',
    ]);
  });

  it('ranks owned Commanders and discovers unowned Commanders matching owned synergy pool', () => {
    const engine = new CardSearchEngine(cards);
    engine.setCollectionIndex(
      {
        'col-main': ['ora-korvold', 'ora-sol', 'ora-blood', 'ora-viscera', 'ora-bitterblossom', 'ora-swords', 'ora-forest'],
      },
      ['ora-korvold', 'ora-sol', 'ora-blood', 'ora-viscera', 'ora-bitterblossom', 'ora-swords', 'ora-forest'],
    );

    const ownedRes = engine.analyzeBuildCommanders({
      collectionIds: [ALL_OWNED_COLLECTION_ID],
      mode: 'owned-commanders',
    });
    expect(ownedRes.ownedPoolSize).toBe(7);
    expect(ownedRes.candidates).toHaveLength(1);
    expect(ownedRes.candidates[0]?.commander.name).toBe('Korvold, Fae-Cursed King');
    expect(ownedRes.candidates[0]?.isOwnedCommander).toBe(true);
    expect(ownedRes.candidates[0]?.ownedSynergyCount).toBeGreaterThanOrEqual(3);
    expect(ownedRes.candidates[0]?.ownedRoleCounts.ramp).toBe(1);

    const discoverRes = engine.analyzeBuildCommanders({
      collectionIds: [ALL_OWNED_COLLECTION_ID],
      mode: 'discover-unowned',
    });
    expect(discoverRes.candidates).toHaveLength(1);
    expect(discoverRes.candidates[0]?.commander.name).toBe('Teysa Karlov');
    expect(discoverRes.candidates[0]?.isOwnedCommander).toBe(false);
    expect(discoverRes.candidates[0]?.ownedSynergyCount).toBeGreaterThanOrEqual(3);
    expect(discoverRes.candidates[0]?.ownedRoleCounts.removal).toBe(1);
    expect(discoverRes.candidates[0]?.ownedRoleCounts.lands).toBe(0);
    expect(ownedRes.candidates[0]?.ownedRoleCounts.lands).toBe(1);
  });

  it('handles empty owned pool, colorIdentity, maxCommanderPriceUsd, limit clamping, and synergy cutoffs', () => {
    const colorlessCmd = makeCard({
      id: 'cmd-kozilek',
      oracleId: 'ora-kozilek',
      name: 'Kozilek, the Great Distortion',
      typeLine: 'Legendary Creature — Eldrazi',
      colorIdentity: [],
      isCommanderEligible: true,
      themes: ['artifacts'],
      priceUsd: null,
      edhrecRank: null,
    });
    const extendedCards = [...cards, colorlessCmd];
    const engine = new CardSearchEngine(extendedCards);

    // Empty owned pool returns empty candidates cleanly
    engine.setCollectionIndex({}, []);
    expect(
      engine.analyzeBuildCommanders({ collectionIds: [ALL_OWNED_COLLECTION_ID], mode: 'owned-commanders' }),
    ).toMatchObject({ candidates: [], ownedPoolSize: 0 });

    // Own Korvold, Teysa, Kozilek + Sol Ring + Blood Artist (below discover-unowned >= 3 synergy threshold)
    engine.setCollectionIndex(
      {
        'col-a': ['ora-korvold', 'ora-kozilek', 'ora-sol'],
        'col-b': ['ora-teysa', 'ora-blood'],
      },
      ['ora-korvold', 'ora-kozilek', 'ora-sol', 'ora-teysa', 'ora-blood'],
    );

    // Multi-collection union & empty collectionIds defaulting to ALL_OWNED
    const defaultIdsRes = engine.analyzeBuildCommanders({ collectionIds: [], mode: 'owned-commanders' });
    expect(defaultIdsRes.ownedPoolSize).toBe(5);
    expect(defaultIdsRes.candidates.length).toBeGreaterThanOrEqual(2);

    // discover-unowned excludes unowned commanders when owned synergy count < 3
    engine.setCollectionIndex(
      {
        'col-a': ['ora-korvold', 'ora-kozilek', 'ora-sol'],
        'col-b': ['ora-blood'],
      },
      ['ora-korvold', 'ora-kozilek', 'ora-sol', 'ora-blood'],
    );
    const lowSynergyDiscover = engine.analyzeBuildCommanders({
      collectionIds: ['col-a', 'col-b'],
      mode: 'discover-unowned',
    });
    expect(lowSynergyDiscover.candidates.some((c) => c.commander.id === 'cmd-teysa')).toBe(false);

    // maxCommanderPriceUsd excludes both expensive ($9.50) and null-priced commanders
    engine.setCollectionIndex(
      { 'col-all': ['ora-korvold', 'ora-teysa', 'ora-kozilek', 'ora-sol', 'ora-blood'] },
      ['ora-korvold', 'ora-teysa', 'ora-kozilek', 'ora-sol', 'ora-blood'],
    );
    const budgetOwned = engine.analyzeBuildCommanders({
      collectionIds: [ALL_OWNED_COLLECTION_ID],
      mode: 'owned-commanders',
      maxCommanderPriceUsd: 5.0,
    });
    expect(budgetOwned.candidates.map((c) => c.commander.id)).toEqual(['cmd-teysa']);

    // Colorless colorIdentity filter restricts to colorless commanders only
    const colorlessOnly = engine.analyzeBuildCommanders({
      collectionIds: [ALL_OWNED_COLLECTION_ID],
      mode: 'owned-commanders',
      colorIdentity: [],
    });
    expect(colorlessOnly.candidates.map((c) => c.commander.id)).toEqual(['cmd-kozilek']);

    // limit clamping: limit <= 0 clamps to 1
    const clamped = engine.analyzeBuildCommanders({
      collectionIds: [ALL_OWNED_COLLECTION_ID],
      mode: 'owned-commanders',
      limit: 0,
    });
    expect(clamped.candidates).toHaveLength(1);
  });
});
