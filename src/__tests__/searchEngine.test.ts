import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  buildCommanderSynergyQuery,
  canPairCommanders,
  getChooseCommanderFilter,
  getCombinedColorIdentity,
  getCompatiblePartnerFilter,
} from '../search/commanderRules.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import {
  resolveCardRarity,
  type CompactCard,
  type SerializedCompactCard,
} from '../types/card.js';
import { DEFAULT_SEARCH_FILTER, type SearchFilter } from '../types/search.js';

const IS_CI = Boolean(process.env.CI);
const MAX_INDEX_BUILD_MS = IS_CI ? 200 : 100;
const MAX_QUERY_MS = IS_CI ? 50 : 25;

function withFilter(patch: Partial<SearchFilter>): SearchFilter {
  return { ...DEFAULT_SEARCH_FILTER, ...patch };
}

function measureMedianExecutionMs(
  engine: CardSearchEngine,
  filter: SearchFilter,
  firstSampleMs?: number,
): number {
  const samples: number[] = firstSampleMs !== undefined ? [firstSampleMs] : [];
  while (samples.length < 3) {
    samples.push(engine.search(filter).executionTimeMs);
  }
  samples.sort((a, b) => a - b);
  return samples[1]!;
}

describe('CardSearchEngine against real 32,000+-card Commander catalog', () => {
  let realCards: CompactCard[] = [];
  let engine: CardSearchEngine;
  let indexBuildTimeMs = 0;

  beforeAll(() => {
    const cardsPath = path.resolve(process.cwd(), 'public', 'data', 'cards.min.json');
    realCards = JSON.parse(readFileSync(cardsPath, 'utf8')) as CompactCard[];

    const start = performance.now();
    engine = new CardSearchEngine(realCards);
    indexBuildTimeMs = performance.now() - start;

    // Warm up V8 JIT paths before measuring query latency under parallel test load
    engine.search(withFilter({}));
    engine.search(
      withFilter({
        colorIdentity: ['B', 'R', 'G'],
        roles: ['ramp'],
        cmcOperator: '<=',
        cmcValue: 3,
        maxPriceUsd: 10,
        sortBy: 'price',
        sortDirection: 'asc',
      }),
    );
    engine.search(
      withFilter({
        colorIdentity: ['B', 'R', 'G'],
        themeQuery: 'aristocrats sacrifice tokens',
      }),
    );
    engine.search(getChooseCommanderFilter({ sortBy: 'synergy', pageSize: 48 }));
  });

  it('indexes all ~32,643 cards within latency budget', () => {
    expect(engine.totalCount).toBeGreaterThan(28_000);
    expect(indexBuildTimeMs).toBeLessThan(MAX_INDEX_BUILD_MS);
  });

  it('executes complex queries across all 32,000+ cards within latency budget', () => {
    const broadFilter = withFilter({});
    const broadRes = engine.search(broadFilter);
    expect(broadRes.totalMatches).toBe(engine.totalCount);
    expect(measureMedianExecutionMs(engine, broadFilter, broadRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);

    const complexFilter = withFilter({
      colorIdentity: ['B', 'R', 'G'],
      roles: ['ramp'],
      cmcOperator: '<=',
      cmcValue: 3,
      maxPriceUsd: 10,
      sortBy: 'price',
      sortDirection: 'asc',
    });
    const complexRes = engine.search(complexFilter);
    expect(complexRes.totalMatches).toBeGreaterThan(20);
    expect(measureMedianExecutionMs(engine, complexFilter, complexRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);

    const themeFilter = withFilter({
      colorIdentity: ['B', 'R', 'G'],
      themeQuery: 'aristocrats sacrifice tokens',
    });
    const themeRes = engine.search(themeFilter);
    expect(themeRes.totalMatches).toBeGreaterThan(50);
    expect(measureMedianExecutionMs(engine, themeFilter, themeRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
  });

  it('enforces strict Commander Color Identity bitmask lock', () => {
    const golgariRes = engine.search(
      withFilter({
        colorIdentity: ['B', 'G'],
        pageSize: 200,
      }),
    );

    expect(golgariRes.matches.length).toBeGreaterThan(0);
    for (const { card } of golgariRes.matches) {
      for (const c of card.colorIdentity) {
        expect(['B', 'G']).toContain(c);
      }
    }

    // Colorless lock must only allow cards with empty colorIdentity
    const colorlessRes = engine.search(
      withFilter({
        colorIdentity: [],
        pageSize: 100,
      }),
    );
    expect(colorlessRes.totalMatches).toBeGreaterThan(500);
    for (const { card } of colorlessRes.matches) {
      expect(card.colorIdentity).toEqual([]);
    }
  });

  it('supports card color matching modes (include, exact, at-most, colorlessOnly)', () => {
    const exactAzorius = engine.search(
      withFilter({
        colors: ['W', 'U'],
        colorMatchMode: 'exact',
      }),
    );
    expect(exactAzorius.totalMatches).toBeGreaterThan(50);
    for (const { card } of exactAzorius.matches) {
      expect(card.colors).toEqual(['W', 'U']);
    }

    const colorlessCards = engine.search(
      withFilter({
        colorlessOnly: true,
      }),
    );
    for (const { card } of colorlessCards.matches) {
      expect(card.colors).toEqual([]);
    }
  });

  it('supports CMC operators, card types without Island/Land collision, and subtypes', () => {
    const zeroMvArtifacts = engine.search(
      withFilter({
        cardTypes: ['Artifact'],
        cmcOperator: '=',
        cmcValue: 0,
      }),
    );
    expect(zeroMvArtifacts.totalMatches).toBeGreaterThan(20);
    for (const { card } of zeroMvArtifacts.matches) {
      expect(card.cmc).toBe(0);
      expect(card.typeLine.toLowerCase()).toContain('artifact');
    }

    // Filtering by Land should include Lands, and never non-land cards with "Island" in name/subtype
    const landsOnly = engine.search(
      withFilter({
        cardTypes: ['Land'],
        pageSize: 100,
      }),
    );
    expect(landsOnly.totalMatches).toBeGreaterThan(500);
    for (const { card } of landsOnly.matches) {
      expect(card.typeLine).toMatch(/\bLand\b/);
    }

    const dragons = engine.search(
      withFilter({
        subtypes: ['Dragon'],
        commanderOnly: true,
      }),
    );
    expect(dragons.totalMatches).toBeGreaterThan(30);
    expect(dragons.matches.some((m) => m.card.name.includes('Korvold'))).toBe(true);
  });

  it('supports exact quoted phrase search and multi-word query matching', () => {
    const exactPhrase = engine.search(
      withFilter({
        query: '"whenever you sacrifice a permanent"',
      }),
    );
    expect(exactPhrase.totalMatches).toBeGreaterThan(0);
    expect(
      exactPhrase.matches.some((m) => m.card.name === 'Korvold, Fae-Cursed King'),
    ).toBe(true);

    const multiWord = engine.search(
      withFilter({
        query: 'sol ring',
      }),
    );
    expect(multiWord.matches[0]?.card.name).toBe('Sol Ring');
  });

  it('scores and ranks cards via Method A Theme Matcher with human-readable reasons', () => {
    const aristocrats = engine.search(
      withFilter({
        colorIdentity: ['W', 'B'],
        themeQuery: 'aristocrats sacrifice tokens',
        pageSize: 60,
      }),
    );

    expect(aristocrats.totalMatches).toBeGreaterThan(50);
    const topMatches = aristocrats.matches;
    expect(topMatches[0]!.synergyScore).toBeGreaterThanOrEqual(
      topMatches[topMatches.length - 1]!.synergyScore,
    );
    expect(topMatches[0]!.matchedReasons.length).toBeGreaterThan(0);

    // Cards hitting all three concepts (aristocrats + sacrifice + tokens) should rank highest
    const topNames = new Set(topMatches.map((m) => m.card.name));
    expect(
      topNames.has('Bastion of Remembrance') ||
        topNames.has('Pitiless Plunderer') ||
        topNames.has('Elenda, the Dusk Rose') ||
        topNames.has('Warren Soultrader'),
    ).toBe(true);

    // Pure aristocrats query should surface Blood Artist / Zulaport Cutthroat / Cruel Celebrant
    const pureAristocrats = engine.search(
      withFilter({
        colorIdentity: ['W', 'B'],
        themeQuery: 'aristocrats',
        pageSize: 60,
      }),
    );
    const pureNames = new Set(pureAristocrats.matches.map((m) => m.card.name));
    expect(
      pureNames.has('Zulaport Cutthroat') ||
        pureNames.has('Blood Artist') ||
        pureNames.has('Cruel Celebrant'),
    ).toBe(true);
  });

  it('supports Commander-only, partnerType, price cap, sorting, pagination, and getCardsByIds', () => {
    const partnerWith = engine.search(
      withFilter({
        commanderOnly: true,
        partnerType: 'partner-with',
      }),
    );
    expect(partnerWith.totalMatches).toBeGreaterThan(10);
    for (const { card } of partnerWith.matches) {
      expect(card.isCommanderEligible).toBe(true);
      expect(card.partnerType).toBe('partner-with');
    }

    const budgetAsc = engine.search(
      withFilter({
        roles: ['removal'],
        maxPriceUsd: 1,
        sortBy: 'price',
        sortDirection: 'asc',
        pageSize: 20,
      }),
    );
    expect(budgetAsc.matches.length).toBe(20);
    for (let i = 1; i < budgetAsc.matches.length; i++) {
      const prev = budgetAsc.matches[i - 1]!.card.priceUsd!;
      const curr = budgetAsc.matches[i]!.card.priceUsd!;
      expect(curr).toBeLessThanOrEqual(1);
      expect(prev).toBeLessThanOrEqual(curr);
    }

    const page1 = engine.search(withFilter({ page: 1, pageSize: 10 }));
    const page2 = engine.search(withFilter({ page: 2, pageSize: 10 }));
    expect(page1.matches[0]!.card.id).not.toBe(page2.matches[0]!.card.id);

    const ids = page1.matches.slice(0, 3).map((m) => m.card.id);
    const fetched = engine.getCardsByIds(ids);
    expect(fetched.map((c) => c.id)).toEqual(ids);
  });

  it('integrates getCompatiblePartnerFilter and buildCommanderSynergyQuery against the real catalog', () => {
    const backgroundCmd = realCards.find(
      (c) => c.isCommanderEligible && c.partnerType === 'choose-background',
    );
    expect(backgroundCmd).toBeDefined();

    const bgPartnerFilter = getCompatiblePartnerFilter(backgroundCmd!);
    expect(bgPartnerFilter).not.toBeNull();
    const bgResults = engine.search(withFilter({ ...bgPartnerFilter!, pageSize: 50 }));
    expect(bgResults.totalMatches).toBeGreaterThan(15);
    for (const { card } of bgResults.matches) {
      expect(canPairCommanders(backgroundCmd!, card)).toBe(true);
    }

    const pir = realCards.find(
      (c) => c.name === 'Pir, Imaginative Rascal' && c.partnerType === 'partner-with',
    );
    expect(pir).toBeDefined();
    const pirPartnerFilter = getCompatiblePartnerFilter(pir!);
    expect(pirPartnerFilter).not.toBeNull();
    const pirResults = engine.search(withFilter(pirPartnerFilter!));
    expect(pirResults.matches.some((m) => m.card.name === 'Toothy, Imaginary Friend')).toBe(true);

    const korvold = realCards.find((c) => c.name === 'Korvold, Fae-Cursed King');
    expect(korvold).toBeDefined();
    const synergyQuery = buildCommanderSynergyQuery([korvold!]);
    expect(synergyQuery.length).toBeGreaterThan(0);

    const synergyFilter = withFilter({
      colorIdentity: getCombinedColorIdentity([korvold!]),
      themeQuery: synergyQuery,
      sortBy: 'synergy',
      pageSize: 48,
    });
    const synergyRes = engine.search(synergyFilter);
    expect(measureMedianExecutionMs(engine, synergyFilter, synergyRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
    expect(synergyRes.totalMatches).toBeGreaterThan(50);
    expect(synergyRes.matches[0]!.synergyScore).toBeGreaterThan(0);
    for (const { card } of synergyRes.matches) {
      for (const color of card.colorIdentity) {
        expect(['B', 'R', 'G']).toContain(color);
      }
    }
  });

  it('resolves cards by exact name, case-insensitive name, and front-face DFC alias', () => {
    const resolved = engine.getCardsByNames([
      'sol ring',
      'Arcane Signet',
      'Bala Ged Recovery',
      'Does Not Exist Card 999',
    ]);

    expect(resolved['sol ring']?.name).toBe('Sol Ring');
    expect(resolved['arcane signet']?.name).toBe('Arcane Signet');
    expect(resolved['bala ged recovery']?.name).toBe('Bala Ged Recovery // Bala Ged Sanctuary');
    expect(resolved['does not exist card 999']).toBeUndefined();
  });

  it('includes restored Reserved List staples and sorts price descending correctly (BUG-001)', () => {
    const priceDesc = engine.search(withFilter({ sortBy: 'price', sortDirection: 'desc', pageSize: 15 }));

    // Strictly non-increasing prices at top of catalog
    for (let i = 1; i < priceDesc.matches.length; i++) {
      expect(priceDesc.matches[i - 1]!.card.priceUsd!).toBeGreaterThanOrEqual(
        priceDesc.matches[i]!.card.priceUsd!,
      );
    }

    const staples = engine.getCardsByNames([
      'Timetwister',
      'Underground Sea',
      'Mox Diamond',
      'The Tabernacle at Pendrell Vale',
      'Crucible of Worlds',
      "Gaea's Cradle",
    ]);
    for (const name of [
      'Timetwister',
      'Underground Sea',
      'Mox Diamond',
      'The Tabernacle at Pendrell Vale',
      'Crucible of Worlds',
      "Gaea's Cradle",
    ]) {
      const card = staples[name.toLowerCase()];
      expect(card).toBeDefined();
      expect(card!.priceUsd).not.toBeNull();
      expect(card!.priceUsd!).toBeGreaterThan(0);
    }
  });

  it('filters exclusively to eligible commanders when using getChooseCommanderFilter', () => {
    const cmdFilter = getChooseCommanderFilter({ sortBy: 'synergy', pageSize: 48 });
    const result = engine.search(cmdFilter);

    expect(result.totalMatches).toBeGreaterThan(3_700);
    expect(result.totalMatches).toBeLessThan(engine.totalCount);
    expect(result.matches.length).toBe(48);
    expect(measureMedianExecutionMs(engine, cmdFilter, result.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
    for (const { card } of result.matches) {
      expect(card.isCommanderEligible).toBe(true);
    }
  });

  it('resolves both card.id and oracleId fallback in getCardsByIdMap, getCardsByIds, and getOracleIdMap', () => {
    const solRing = engine.getCardByName('Sol Ring')!;
    const korvold = engine.getCardByName('Korvold, Fae-Cursed King')!;
    expect(solRing).toBeDefined();
    expect(korvold).toBeDefined();
    expect(solRing.id).not.toBe(solRing.oracleId);
    expect(korvold.id).not.toBe(korvold.oracleId);

    const byIdMap = engine.getCardsByIdMap([
      solRing.id,
      korvold.oracleId,
      'missing-card-id',
    ]);
    expect(byIdMap[solRing.id]?.name).toBe('Sol Ring');
    expect(byIdMap[korvold.oracleId]?.name).toBe('Korvold, Fae-Cursed King');
    expect(byIdMap['missing-card-id']).toBeUndefined();

    const byIds = engine.getCardsByIds([
      solRing.oracleId,
      korvold.id,
      'missing-card-id',
    ]);
    expect(byIds.map((c) => c.name)).toEqual([
      'Sol Ring',
      'Korvold, Fae-Cursed King',
    ]);

    const oracleMap = engine.getOracleIdMap([solRing.id, korvold.oracleId, 'missing']);
    expect(oracleMap).toEqual({
      [solRing.id]: solRing.oracleId,
      [korvold.oracleId]: korvold.oracleId,
    });

    // Direct card.id lookup takes precedence over oracleId fallback if an ID collides
    const firstPrinting: CompactCard = {
      ...solRing,
      id: 'printing-1',
      oracleId: 'shared-oracle',
      name: 'First Printing',
    };
    const secondPrinting: CompactCard = {
      ...solRing,
      id: 'printing-2',
      oracleId: 'shared-oracle',
      name: 'Second Printing',
    };
    const syntheticEngine = new CardSearchEngine([firstPrinting, secondPrinting]);

    const syntheticMap = syntheticEngine.getCardsByIdMap(['printing-2', 'shared-oracle']);
    expect(syntheticMap['printing-2']?.name).toBe('Second Printing');
    expect(syntheticMap['shared-oracle']?.name).toBe('First Printing');
    expect(
      syntheticEngine.getCardsByIds(['shared-oracle', 'printing-2']).map((c) => c.id),
    ).toEqual(['printing-1', 'printing-2']);
  });

  it('produces identical ordering, scores, and matchedReasons between bounded top-K selection and full sorting across all sort modes', () => {
    const korvold = realCards.find((c) => c.name === 'Korvold, Fae-Cursed King')!;
    const synergyQuery = buildCommanderSynergyQuery([korvold]);
    const colorIdentity = getCombinedColorIdentity([korvold]);

    // Slice ~600 BRG cards (> TOP_K_HEAP_LIMIT=256 and > 4*endIdx) so both heap top-K and full sort execute cleanly
    const slice = realCards
      .filter((c) => c.colorIdentity.every((col) => colorIdentity.includes(col)))
      .slice(0, 600);
    const sliceEngine = new CardSearchEngine(slice);

    const sortModes: Array<{ sortBy: SearchFilter['sortBy']; sortDirection: 'asc' | 'desc' }> = [
      { sortBy: 'synergy', sortDirection: 'desc' },
      { sortBy: 'synergy', sortDirection: 'asc' },
      { sortBy: 'edhrec', sortDirection: 'desc' },
      { sortBy: 'edhrec', sortDirection: 'asc' },
      { sortBy: 'price', sortDirection: 'asc' },
      { sortBy: 'price', sortDirection: 'desc' },
      { sortBy: 'cmc', sortDirection: 'asc' },
      { sortBy: 'cmc', sortDirection: 'desc' },
      { sortBy: 'name', sortDirection: 'asc' },
      { sortBy: 'name', sortDirection: 'desc' },
    ];

    for (const { sortBy, sortDirection } of sortModes) {
      const page1 = sliceEngine.search(
        withFilter({ colorIdentity, themeQuery: synergyQuery, sortBy, sortDirection, page: 1, pageSize: 20 }),
      );
      const page2 = sliceEngine.search(
        withFilter({ colorIdentity, themeQuery: synergyQuery, sortBy, sortDirection, page: 2, pageSize: 20 }),
      );
      // pageSize=300 exceeds TOP_K_HEAP_LIMIT (256), exercising full subarray sort
      const full = sliceEngine.search(
        withFilter({ colorIdentity, themeQuery: synergyQuery, sortBy, sortDirection, page: 1, pageSize: 300 }),
      );

      expect(page1.totalMatches).toBe(full.totalMatches);
      expect(page1.matches).toEqual(full.matches.slice(0, 20));
      expect(page2.matches).toEqual(full.matches.slice(20, 40));
    }

    // Verify empty match and combined explicit themes + role pills
    const emptyRes = engine.search(withFilter({ query: 'definitely_nonexistent_card_xyz_999' }));
    expect(emptyRes.totalMatches).toBe(0);
    expect(emptyRes.totalPages).toBe(1);
    expect(emptyRes.matches).toEqual([]);

    const pillRes = engine.search(
      withFilter({ roles: ['ramp'], themes: ['treasure'], pageSize: 20 }),
    );
    expect(pillRes.totalMatches).toBeGreaterThan(0);
    for (const m of pillRes.matches) {
      expect(m.matchedReasons).toContain('Theme: Treasures');
    }

    // Unified Ripple search: mixing mechanics, whole-word tribes, and custom keywords within <25ms
    const mixFilter = withFilter({ themes: ['lifegain', 'plus-one-counters'], pageSize: 60 });
    const mixedRes = engine.search(mixFilter);
    expect(measureMedianExecutionMs(engine, mixFilter, mixedRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
    expect(mixedRes.totalMatches).toBeGreaterThan(0);
    const mixedTopNames = new Set(mixedRes.matches.slice(0, 60).map((m) => m.card.name));
    expect(
      mixedTopNames.has('Heliod, Sun-Crowned') ||
        mixedTopNames.has('Archangel of Thune') ||
        mixedTopNames.has('Exemplar of Light'),
    ).toBe(true);

    const ratFilter = withFilter({ themes: ['tribe:Rat'], pageSize: 40 });
    const ratRes = engine.search(ratFilter);
    expect(measureMedianExecutionMs(engine, ratFilter, ratRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
    expect(ratRes.totalMatches).toBeGreaterThan(0);
    const ratTopNames = new Set(ratRes.matches.map((m) => m.card.name));
    expect(ratTopNames.has('Marrow-Gnawer') || ratTopNames.has('Pack Rat')).toBe(true);

    const ratGemRes = engine.search(
      withFilter({ themes: ['tribe:Rat'], rippleMode: 'hidden-gems', pageSize: 20 }),
    );
    expect(ratGemRes.totalMatches).toBeGreaterThan(0);
    for (const m of ratGemRes.matches) {
      expect(m.card.priceUsd).not.toBeNull();
      expect(m.card.priceUsd!).toBeLessThanOrEqual(5);
    }

    const dtFilter = withFilter({ themes: ['custom:deathtouch'], pageSize: 40 });
    const dtRes = engine.search(dtFilter);
    expect(measureMedianExecutionMs(engine, dtFilter, dtRes.executionTimeMs)).toBeLessThan(MAX_QUERY_MS);
    expect(dtRes.totalMatches).toBeGreaterThan(0);
    expect(new Set(dtRes.matches.map((m) => m.card.name)).has('Fynn, the Fangbearer')).toBe(true);
  });

  it('handles colorMatchMode, CMC operators, unsorted null tie-breakers, query edge cases, pagination clamping, and name lookup transitions', () => {
    const mk = (overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard => ({
      oracleId: `ora-${overrides.id}`,
      manaCost: '{2}',
      cmc: 2,
      typeLine: 'Creature — Elf Warrior',
      oracleText: 'Whenever you gain life, put a +1/+1 counter on this creature.',
      colors: ['G'],
      colorIdentity: ['G'],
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
    });

    // Intentionally unsorted by edhrecRank with null ranks & null prices
    const syntheticCards: CompactCard[] = [
      mk({ id: 'c1', name: 'Null Rank Priced', edhrecRank: null, priceUsd: 5.0, cmc: 4, colors: ['W', 'U'], colorIdentity: ['W', 'U'], roles: ['ramp', 'draw'], typeLine: 'Creature — Wizard' }),
      mk({ id: 'c2', name: 'Top Rank Unpriced', edhrecRank: 10, priceUsd: null, cmc: 1, colors: ['W'], colorIdentity: ['W', 'B'], roles: ['ramp'], typeLine: 'Creature — Goblin' }),
      mk({ id: 'c3', name: 'Mid Rank Cheap', edhrecRank: 50, priceUsd: 0.5, cmc: 3, colors: ['W', 'U', 'B'], colorIdentity: ['W', 'U', 'B'], roles: ['draw'], themes: ['plus-one-counters'], typeLine: 'Creature — Elf' }),
      mk({ id: 'c4', name: 'Esika, God of the Tree // The Prismatic Bridge', edhrecRank: 20, priceUsd: 10.0, cmc: 3, colors: ['G'], colorIdentity: ['W', 'U', 'B', 'R', 'G'], typeLine: 'Legendary Creature — God' }),
      mk({ id: 'c5', name: 'Colorless Rock', edhrecRank: 5, priceUsd: 1.0, cmc: 0, colors: [], colorIdentity: [], roles: ['ramp'], typeLine: 'Artifact' }),
    ];
    const synEngine = new CardSearchEngine(syntheticCards);

    // colorMatchMode: include, at-most, identity-lock
    expect(
      synEngine.search(withFilter({ colors: ['W', 'U'], colorMatchMode: 'include' })).matches.map((m) => m.card.id).sort(),
    ).toEqual(['c1', 'c3']);
    expect(
      synEngine.search(withFilter({ colors: ['W'], colorMatchMode: 'at-most' })).matches.map((m) => m.card.id).sort(),
    ).toEqual(['c2', 'c5']);
    expect(
      synEngine.search(withFilter({ colors: ['W', 'U'], colorMatchMode: 'identity-lock' })).matches.map((m) => m.card.id).sort(),
    ).toEqual(['c1', 'c5']);

    // CMC operators: >=, <, >
    expect(synEngine.search(withFilter({ cmcOperator: '>=', cmcValue: 3 })).matches.map((m) => m.card.id).sort()).toEqual(['c1', 'c3', 'c4']);
    expect(synEngine.search(withFilter({ cmcOperator: '<', cmcValue: 2 })).matches.map((m) => m.card.id).sort()).toEqual(['c2', 'c5']);
    expect(synEngine.search(withFilter({ cmcOperator: '>', cmcValue: 3 })).matches.map((m) => m.card.id)).toEqual(['c1']);

    // Multi-role AND, multi-subtype OR, excludeCardIds
    expect(synEngine.search(withFilter({ roles: ['ramp', 'draw'] })).matches.map((m) => m.card.id)).toEqual(['c1']);
    expect(synEngine.search(withFilter({ subtypes: ['Wizard', 'Goblin'] })).matches.map((m) => m.card.id).sort()).toEqual(['c1', 'c2']);
    expect(synEngine.search(withFilter({ excludeCardIds: ['c1', 'c2', 'c3', 'c4'] })).matches.map((m) => m.card.id)).toEqual(['c5']);

    // Unsorted catalog sorts edhrecRank with null last in both directions; priceUsd null sorts last in BOTH asc and desc
    expect(synEngine.search(withFilter({ sortBy: 'edhrec' })).matches.map((m) => m.card.id)).toEqual(['c5', 'c2', 'c4', 'c3', 'c1']);
    expect(synEngine.search(withFilter({ sortBy: 'edhrec', sortDirection: 'asc' })).matches.map((m) => m.card.id)).toEqual(['c3', 'c4', 'c2', 'c5', 'c1']);
    expect(synEngine.search(withFilter({ sortBy: 'price', sortDirection: 'asc' })).matches.at(-1)?.card.id).toBe('c2');
    expect(synEngine.search(withFilter({ sortBy: 'price', sortDirection: 'desc' })).matches.at(-1)?.card.id).toBe('c2');
    expect(synEngine.search(withFilter({ sortBy: 'name', sortDirection: 'asc' })).matches.map((m) => m.card.id)).toEqual(['c5', 'c4', 'c3', 'c1', 'c2']);
    expect(synEngine.search(withFilter({ sortBy: 'name', sortDirection: 'desc' })).matches.map((m) => m.card.id)).toEqual(['c2', 'c1', 'c3', 'c4', 'c5']);

    // Query edge cases: unclosed quote, empty quotes, whitespace, +1/+1 themeQuery with stop words
    expect(synEngine.search(withFilter({ query: '"whenever you' })).totalMatches).toBe(5);
    expect(synEngine.search(withFilter({ query: '""   ' })).totalMatches).toBe(5);
    expect(synEngine.search(withFilter({ themeQuery: '+1/+1 and the with' })).totalMatches).toBeGreaterThan(0);

    // Pagination clamping: page <= 0, page > totalPages, pageSize <= 0
    expect(synEngine.search(withFilter({ page: 0, pageSize: 2 })).page).toBe(1);
    expect(synEngine.search(withFilter({ page: 99, pageSize: 2 })).page).toBe(3);
    expect(synEngine.search(withFilter({ page: 1, pageSize: 0 })).pageSize).toBeGreaterThanOrEqual(1);

    // Name lookups across small-batch scan (<8), DFC frontOnly fallback, empty name, and Map transition (>=8)
    expect(synEngine.getCardByName('   ')).toBeUndefined();
    expect(synEngine.getCardByName('Esika, God of the Tree // Wrong Back')?.id).toBe('c4');
    for (let i = 0; i < 9; i++) {
      expect(synEngine.getCardByName('colorless rock')?.id).toBe('c5');
    }
    const batch = synEngine.getCardsByNames(['Colorless Rock', 'Esika, God of the Tree', 'Missing']);
    expect(batch['colorless rock']?.id).toBe('c5');
    expect(batch['esika, god of the tree']?.id).toBe('c4');
    expect(batch['missing']).toBeUndefined();
  });

  it('filters by single and combined rarities via O(1) bitmasks within latency budget', () => {
    const commonRes = engine.search(withFilter({ rarities: ['common'], pageSize: 100 }));
    const uncommonRes = engine.search(withFilter({ rarities: ['uncommon'], pageSize: 100 }));
    const rareRes = engine.search(withFilter({ rarities: ['rare'], pageSize: 100 }));
    const mythicRes = engine.search(withFilter({ rarities: ['mythic'], pageSize: 100 }));

    expect(commonRes.totalMatches).toBeGreaterThan(5_000);
    expect(uncommonRes.totalMatches).toBeGreaterThan(5_000);
    expect(rareRes.totalMatches).toBeGreaterThan(5_000);
    expect(mythicRes.totalMatches).toBeGreaterThan(1_000);

    for (const { card } of commonRes.matches) {
      expect(resolveCardRarity(card as SerializedCompactCard)).toBe('common');
    }
    for (const { card } of mythicRes.matches) {
      expect(resolveCardRarity(card as SerializedCompactCard)).toBe('mythic');
    }

    // Any combination uses OR semantics (disjoint counts sum cleanly)
    const artisanFilter = withFilter({ rarities: ['common', 'uncommon'], pageSize: 100 });
    const artisanRes = engine.search(artisanFilter);
    expect(artisanRes.totalMatches).toBe(commonRes.totalMatches + uncommonRes.totalMatches);
    for (const { card } of artisanRes.matches) {
      expect(['common', 'uncommon']).toContain(resolveCardRarity(card as SerializedCompactCard));
    }
    expect(measureMedianExecutionMs(engine, artisanFilter)).toBeLessThan(MAX_QUERY_MS);

    const commonMythicRes = engine.search(withFilter({ rarities: ['common', 'mythic'], pageSize: 100 }));
    expect(commonMythicRes.totalMatches).toBe(commonRes.totalMatches + mythicRes.totalMatches);
    for (const { card } of commonMythicRes.matches) {
      expect(['common', 'mythic']).toContain(resolveCardRarity(card as SerializedCompactCard));
    }

    const allFourRes = engine.search(
      withFilter({ rarities: ['common', 'uncommon', 'rare', 'mythic'], pageSize: 50 }),
    );
    expect(allFourRes.totalMatches).toBe(
      commonRes.totalMatches +
        uncommonRes.totalMatches +
        rareRes.totalMatches +
        mythicRes.totalMatches,
    );

    // Composes with other catalog filters (e.g. colorIdentity + cardTypes + rarities)
    const greenMythicCreatures = engine.search(
      withFilter({
        colorIdentity: ['G'],
        cardTypes: ['Creature'],
        rarities: ['mythic'],
        pageSize: 50,
      }),
    );
    expect(greenMythicCreatures.totalMatches).toBeGreaterThan(20);
    for (const { card } of greenMythicCreatures.matches) {
      expect(resolveCardRarity(card as SerializedCompactCard)).toBe('mythic');
      expect(card.typeLine).toContain('Creature');
      for (const c of card.colorIdentity) {
        expect(c).toBe('G');
      }
    }
  });

  it('supports multi-select Mana Values in = mode including 6+ bucket within latency budget', () => {
    const mv0 = engine.search(withFilter({ cmcOperator: '=', cmcValue: 0, pageSize: 5 }));
    const mv2 = engine.search(withFilter({ cmcOperator: '=', cmcValue: 2, pageSize: 5 }));
    const mv5 = engine.search(withFilter({ cmcOperator: '=', cmcValue: 5, pageSize: 5 }));
    const mv6Plus = engine.search(withFilter({ cmcOperator: '>=', cmcValue: 6, pageSize: 5 }));

    // Combination: 0, 2, 5, 6+ (exact disjoint sum)
    const comboWithSixPlusFilter = withFilter({
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: [0, 2, 5, 6],
      sortBy: 'cmc',
      sortDirection: 'desc',
      pageSize: 200,
    });
    const comboWithSixPlus = engine.search(comboWithSixPlusFilter);
    expect(comboWithSixPlus.totalMatches).toBe(
      mv0.totalMatches + mv2.totalMatches + mv5.totalMatches + mv6Plus.totalMatches,
    );
    // Highest CMC cards (7+) must be included when 6+ is selected
    expect(comboWithSixPlus.matches[0]?.card.cmc).toBeGreaterThan(6);
    for (const { card } of comboWithSixPlus.matches) {
      const valid = card.cmc === 0 || card.cmc === 2 || card.cmc === 5 || card.cmc >= 6;
      expect(valid).toBe(true);
    }
    expect(measureMedianExecutionMs(engine, comboWithSixPlusFilter)).toBeLessThan(MAX_QUERY_MS);

    // Combination without 6+: 0, 2, 5 — must exclude 1, 3, 4, and 6+
    const comboWithoutSixPlus = engine.search(
      withFilter({
        cmcOperator: '=',
        cmcValue: null,
        cmcValues: [0, 2, 5],
        sortBy: 'cmc',
        sortDirection: 'desc',
        pageSize: 200,
      }),
    );
    expect(comboWithoutSixPlus.totalMatches).toBe(
      mv0.totalMatches + mv2.totalMatches + mv5.totalMatches,
    );
    for (const { card } of comboWithoutSixPlus.matches) {
      expect([0, 2, 5]).toContain(card.cmc);
    }

    // 6+ alone in = mode matches all cards with cmc >= 6
    const sixPlusOnlyInEqual = engine.search(
      withFilter({
        cmcOperator: '=',
        cmcValue: null,
        cmcValues: [6],
        sortBy: 'cmc',
        sortDirection: 'asc',
        pageSize: 50,
      }),
    );
    expect(sixPlusOnlyInEqual.totalMatches).toBe(mv6Plus.totalMatches);
    for (const { card } of sixPlusOnlyInEqual.matches) {
      expect(card.cmc).toBeGreaterThanOrEqual(6);
    }
  });
});
