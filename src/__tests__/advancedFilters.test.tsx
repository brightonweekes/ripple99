import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { CardDetailModal } from '../components/CardDetailModal.js';
import { CardTile } from '../components/CardTile.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import {
  compactCardForDisk,
  formatCardPowerToughness,
  hydrateCompactCard,
  type CompactCard,
} from '../types/card.js';
import type { CollectionRecord } from '../types/collection.js';
import { DEFAULT_SEARCH_FILTER, type SearchFilter } from '../types/search.js';

function makeCard(
  overrides: Partial<CompactCard> & { id: string; name: string },
): CompactCard {
  return {
    oracleId: `ora-${overrides.id}`,
    manaCost: '{2}',
    cmc: 2,
    typeLine: 'Creature — Human',
    oracleText: '',
    colors: ['W'],
    colorIdentity: ['W'],
    keywords: [],
    edhrecRank: 100,
    priceUsd: 1.0,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: [],
    themes: [],
    ...overrides,
  };
}

const SAMPLE_COLLECTION: CollectionRecord = {
  id: 'col-1',
  name: 'Trade Binder',
  kind: 'trade',
  countsAsOwned: true,
  isDefault: true,
  bucketCount: 8,
  totalCards: 12,
  uniqueItems: 10,
  estimatedUsd: 50,
  unpricedCount: 0,
  visibility: 'private',
  revision: 1,
  syncStatus: 'local',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('Sidebar Ordering & Collapsible Advanced Filters UI', () => {
  it('renders static sections in the exact requested order with Advanced Filters collapsed by default', () => {
    const html = renderToStaticMarkup(
      <FilterSidebar
        filter={DEFAULT_SEARCH_FILTER}
        commanders={[]}
        collections={[SAMPLE_COLLECTION]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );

    const sections = Array.from(
      html.matchAll(/data-filter-section="([^"]+)"/g),
      (m) => m[1],
    );
    expect(sections).toEqual([
      'color-identity',
      'mana-value',
      'rarity',
      'card-types',
      'functional-roles',
      'budget',
      'ripple-themes',
      'collections',
      'advanced-filters',
    ]);

    expect(html).toContain('data-testid="advanced-filters-toggle"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="advanced-filters-panel"');
    expect(html).not.toContain('data-testid="advanced-filters-active-count"');
    expect(html).not.toContain('Eligible Commanders Only');
  });

  it('shows active badge count when collapsed and renders all advanced controls when expanded', () => {
    const activeFilter: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      powerMin: 2,
      powerMax: 5,
      toughnessMin: 3,
      keywords: ['Flying', 'Lifelink'],
      keywordMatchMode: 'and',
      producedMana: ['U', 'G'],
      supertypeLayouts: ['legendary', 'double-faced'],
      commanderOnly: true,
      partnerType: 'partner',
    };

    const collapsedHtml = renderToStaticMarkup(
      <FilterSidebar
        filter={activeFilter}
        commanders={[]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );
    // 1 (power) + 1 (toughness) + 2 (keywords) + 1 (producedMana) + 2 (supertypeLayouts) + 1 (commanderOnly) + 1 (partnerType) = 9
    expect(collapsedHtml).toContain('data-testid="advanced-filters-active-count"');
    expect(collapsedHtml).toContain('>9<');
    expect(collapsedHtml).not.toContain('data-testid="advanced-filters-panel"');

    const expandedHtml = renderToStaticMarkup(
      <FilterSidebar
        filter={activeFilter}
        commanders={[]}
        mobileOpen={false}
        initialAdvancedOpen={true}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );
    expect(expandedHtml).toContain('data-testid="advanced-filters-panel"');
    expect(expandedHtml).toContain('aria-label="Minimum power"');
    expect(expandedHtml).toContain('aria-label="Maximum power"');
    expect(expandedHtml).toContain('aria-label="Minimum toughness"');
    expect(expandedHtml).toContain('aria-label="Maximum toughness"');
    expect(expandedHtml).toContain('aria-label="Add keyword filter"');
    expect(expandedHtml).toContain('data-testid="keyword-match-mode-toggle"');
    expect(expandedHtml).toContain('Produces Blue (U)');
    expect(expandedHtml).toContain('Produces Colorless (C)');
    expect(expandedHtml).toContain('Double-Faced / MDFC');
    expect(expandedHtml).toContain('Split / Adventure');
    expect(expandedHtml).toContain('Saga');
    expect(expandedHtml).toContain('Commander &amp; Pairing');
    expect(expandedHtml).toContain('Eligible Commanders Only');
    expect(expandedHtml).toContain('aria-label="Partner mechanic filter"');
  });

  it('renders removable chips in ActiveFilterBar for all active advanced filters', () => {
    const html = renderToStaticMarkup(
      <ActiveFilterBar
        filter={{
          ...DEFAULT_SEARCH_FILTER,
          powerMin: 2,
          powerMax: 5,
          toughnessMin: 4,
          keywords: ['Flying', 'Haste'],
          keywordMatchMode: 'and',
          producedMana: ['U', 'G'],
          supertypeLayouts: ['legendary', 'saga'],
        }}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );

    expect(html).toContain('Power 2–5');
    expect(html).toContain('Toughness ≥ 4');
    expect(html).toContain('Keyword: Flying');
    expect(html).toContain('Keyword: Haste');
    expect(html).toContain('Keywords: All');
    expect(html).toContain('Produces:');
    expect(html).toContain('Legendary');
    expect(html).toContain('Saga');
  });
});

describe('Advanced Filters Search Engine & P/T Sorting', () => {
  const catalog: CompactCard[] = [
    makeCard({
      id: 'grizzly',
      name: 'Grizzly Bears',
      typeLine: 'Creature — Bear',
      power: '2',
      toughness: '2',
      keywords: [],
      edhrecRank: 500,
    }),
    makeCard({
      id: 'serra',
      name: 'Serra Angel',
      typeLine: 'Creature — Angel',
      power: '4',
      toughness: '4',
      keywords: ['Flying', 'Vigilance'],
      edhrecRank: 200,
    }),
    makeCard({
      id: 'banesmasher',
      name: 'Baneslayer Angel',
      typeLine: 'Creature — Angel',
      power: '5',
      toughness: '5',
      keywords: ['Flying', 'First strike', 'Lifelink'],
      edhrecRank: 300,
    }),
    makeCard({
      id: 'tarmogoyf',
      name: 'Tarmogoyf',
      typeLine: 'Creature — Lhurgoyf',
      power: '*',
      toughness: '1+*',
      keywords: [],
      edhrecRank: 400,
    }),
    makeCard({
      id: 'parasite',
      name: 'Spinal Parasite',
      typeLine: 'Artifact Creature — Insect',
      power: '-1',
      toughness: '-1',
      keywords: ['Sunburst'],
      edhrecRank: 900,
    }),
    makeCard({
      id: 'abbey',
      name: 'Westvale Abbey // Ormendahl, Profane Prince',
      typeLine: 'Land // Legendary Creature — Demon',
      layout: 'transform',
      producedMana: ['C'],
      keywords: ['Flying', 'Lifelink', 'Indestructible', 'Haste', 'Transform'],
      faces: [
        {
          name: 'Westvale Abbey',
          manaCost: '',
          typeLine: 'Land',
          oracleText: '{T}: Add {C}.',
        },
        {
          name: 'Ormendahl, Profane Prince',
          manaCost: '',
          typeLine: 'Legendary Creature — Demon',
          oracleText: 'Flying, lifelink, indestructible, haste',
          power: '9',
          toughness: '7',
        },
      ],
      edhrecRank: 150,
    }),
    makeCard({
      id: 'valki',
      name: 'Valki, God of Lies // Tibalt, Cosmic Impostor',
      typeLine: 'Legendary Creature — God // Legendary Planeswalker — Tibalt',
      layout: 'modal_dfc',
      faces: [
        {
          name: 'Valki, God of Lies',
          manaCost: '{1}{B}',
          typeLine: 'Legendary Creature — God',
          oracleText: '',
          power: '2',
          toughness: '1',
        },
        {
          name: 'Tibalt, Cosmic Impostor',
          manaCost: '{5}{B}{R}',
          typeLine: 'Legendary Planeswalker — Tibalt',
          oracleText: '',
        },
      ],
      edhrecRank: 180,
    }),
    makeCard({
      id: 'fable',
      name: 'Fable of the Mirror-Breaker // Reflection of Kiki-Jiki',
      typeLine: 'Enchantment — Saga // Enchantment Creature — Goblin Shaman',
      layout: 'transform',
      faces: [
        {
          name: 'Fable of the Mirror-Breaker',
          manaCost: '{2}{R}',
          typeLine: 'Enchantment — Saga',
          oracleText: '',
        },
        {
          name: 'Reflection of Kiki-Jiki',
          manaCost: '',
          typeLine: 'Enchantment Creature — Goblin Shaman',
          oracleText: '',
          power: '2',
          toughness: '2',
        },
      ],
      edhrecRank: 50,
    }),
    makeCard({
      id: 'bonecrusher',
      name: 'Bonecrusher Giant // Stomp',
      typeLine: 'Creature — Giant // Instant — Adventure',
      layout: 'adventure',
      faces: [
        {
          name: 'Bonecrusher Giant',
          manaCost: '{2}{R}',
          typeLine: 'Creature — Giant',
          oracleText: '',
          power: '4',
          toughness: '3',
        },
        {
          name: 'Stomp',
          manaCost: '{1}{R}',
          typeLine: 'Instant — Adventure',
          oracleText: '',
        },
      ],
      edhrecRank: 120,
    }),
    makeCard({
      id: 'signet',
      name: 'Arcane Signet',
      typeLine: 'Artifact',
      producedMana: ['W', 'U', 'B', 'R', 'G'],
      edhrecRank: 1,
    }),
    makeCard({
      id: 'solring',
      name: 'Sol Ring',
      typeLine: 'Artifact',
      producedMana: ['C'],
      edhrecRank: 2,
    }),
    makeCard({
      id: 'snowleg',
      name: 'Jorn, God of Winter // Kaldring, the Rimestaff',
      typeLine: 'Legendary Snow Creature — God // Legendary Snow Artifact',
      layout: 'modal_dfc',
      faces: [
        {
          name: 'Jorn, God of Winter',
          manaCost: '{2}{G}',
          typeLine: 'Legendary Snow Creature — God',
          oracleText: '',
          power: '3',
          toughness: '3',
        },
        {
          name: 'Kaldring, the Rimestaff',
          manaCost: '{1}{U}{B}',
          typeLine: 'Legendary Snow Artifact',
          oracleText: '',
        },
      ],
      edhrecRank: 250,
    }),
  ];

  const engine = new CardSearchEngine(catalog);

  it('filters inclusive Power & Toughness ranges, supports negatives, excludes *, and checks DFC faces', () => {
    // Power 2..5 AND Toughness 2..5 inclusive
    const midRange = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      powerMin: 2,
      powerMax: 5,
      toughnessMin: 2,
      toughnessMax: 5,
    });
    expect(midRange.matches.map((m) => m.card.id).sort()).toEqual([
      'banesmasher',
      'bonecrusher',
      'fable',
      'grizzly',
      'serra',
      'snowleg',
    ]);
    // Valki (2/1) excluded because toughness 1 < 2; Tarmogoyf (* / 1+*) excluded; Abbey (9/7) excluded.

    // Back-face creature match (Westvale Abbey // Ormendahl 9/7)
    const bigBois = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      powerMin: 8,
    });
    expect(bigBois.matches.map((m) => m.card.id)).toEqual(['abbey']);

    // Negative power support (-1/-1 Spinal Parasite)
    const neg = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      powerMax: 0,
    });
    expect(neg.matches.map((m) => m.card.id)).toEqual(['parasite']);
  });

  it('sorts by Power and Toughness in both directions with non-numeric / non-creatures always last', () => {
    const byPowerDesc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      sortBy: 'power',
      sortDirection: 'desc',
    });
    const idsDesc = byPowerDesc.matches.map((m) => m.card.id);
    // Ormendahl (9) first, Spinal Parasite (-1) last among numeric creatures, non-numeric (*, artifacts) at very end
    expect(idsDesc[0]).toBe('abbey');
    expect(idsDesc[1]).toBe('banesmasher');
    expect(idsDesc.slice(-3).sort()).toEqual(['signet', 'solring', 'tarmogoyf']);

    const byPowerAsc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      sortBy: 'power',
      sortDirection: 'asc',
    });
    const idsAsc = byPowerAsc.matches.map((m) => m.card.id);
    expect(idsAsc[0]).toBe('parasite');
    expect(idsAsc.slice(-3).sort()).toEqual(['signet', 'solring', 'tarmogoyf']);

    const byToughDesc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      sortBy: 'toughness',
      sortDirection: 'desc',
    });
    expect(byToughDesc.matches[0]!.card.id).toBe('abbey');
    expect(byToughDesc.matches[1]!.card.id).toBe('banesmasher');
  });

  it('filters Keywords with OR (Any) default and AND (All) mode, and extracts catalog keywords', () => {
    expect(engine.getAvailableKeywords()).toContain('Flying');
    expect(engine.getAvailableKeywords()).toContain('Lifelink');

    const anyKw = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      keywords: ['Vigilance', 'Haste'],
    });
    expect(anyKw.matches.map((m) => m.card.id).sort()).toEqual(['abbey', 'serra']);

    const allKw = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      keywords: ['Flying', 'Lifelink'],
      keywordMatchMode: 'and',
    });
    expect(allKw.matches.map((m) => m.card.id).sort()).toEqual(['abbey', 'banesmasher']);
  });

  it('filters Mana Produced with strict ALL semantics', () => {
    const simicFixers = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      producedMana: ['U', 'G'],
    });
    expect(simicFixers.matches.map((m) => m.card.id)).toEqual(['signet']);

    const colorlessMana = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      producedMana: ['C'],
    });
    expect(colorlessMana.matches.map((m) => m.card.id).sort()).toEqual(['abbey', 'solring']);
  });

  it('filters Supertypes & Layouts with AND across groups and OR within layouts', () => {
    // Legendary AND Snow
    const legSnow = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      supertypeLayouts: ['legendary', 'snow'],
    });
    expect(legSnow.matches.map((m) => m.card.id)).toEqual(['snowleg']);

    // Legendary AND Double-Faced
    const legDfc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      supertypeLayouts: ['legendary', 'double-faced'],
    });
    expect(legDfc.matches.map((m) => m.card.id).sort()).toEqual(['abbey', 'snowleg', 'valki']);

    // Split/Adventure OR Saga (catches transforming Kamigawa Saga too!)
    const adventureOrSaga = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      supertypeLayouts: ['split-adventure', 'saga'],
    });
    expect(adventureOrSaga.matches.map((m) => m.card.id).sort()).toEqual(['bonecrusher', 'fable']);
  });
});

describe('Disk Serialization & P/T UI Display', () => {
  it('compactCardForDisk and hydrateCompactCard round-trip p/t and pm without duplicating DFC faces', () => {
    const single = makeCard({
      id: 'c1',
      name: 'Birds of Paradise',
      power: '0',
      toughness: '1',
      producedMana: ['W', 'U', 'B', 'R', 'G'],
    });
    const disk = compactCardForDisk(single);
    expect(disk.p).toBe('0');
    expect(disk.t).toBe('1');
    expect(disk.pm).toBe('WUBRG');
    expect(disk.power).toBeUndefined();
    expect(disk.producedMana).toBeUndefined();

    const hydrated = hydrateCompactCard(disk);
    expect(hydrated.power).toBe('0');
    expect(hydrated.toughness).toBe('1');
    expect(hydrated.producedMana).toEqual(['W', 'U', 'B', 'R', 'G']);

    const dfc = makeCard({
      id: 'c2',
      name: 'Bonecrusher Giant // Stomp',
      power: '4',
      toughness: '3',
      faces: [
        { name: 'Bonecrusher Giant', manaCost: '{2}{R}', typeLine: 'Creature — Giant', oracleText: '', power: '4', toughness: '3' },
        { name: 'Stomp', manaCost: '{1}{R}', typeLine: 'Instant — Adventure', oracleText: '' },
      ],
    });
    const diskDfc = compactCardForDisk(dfc);
    expect(diskDfc.p).toBeUndefined();
    expect(diskDfc.t).toBeUndefined();
    expect(formatCardPowerToughness(dfc)).toBe('4/3');
  });

  it('displays Power/Toughness badges in CardTile Detailed view and CardDetailModal', () => {
    const creature = makeCard({
      id: 'c3',
      name: 'Questing Beast',
      typeLine: 'Legendary Creature — Beast',
      power: '4',
      toughness: '4',
      oracleText: 'Vigilance, deathtouch, haste',
    });

    const tileHtml = renderToStaticMarkup(
      <CardTile
        match={{ card: creature, synergyScore: 0, matchedReasons: [] }}
        viewMode="detailed"
        quantityInDeck={0}
        isCommander={false}
        canAddAsPartner={false}
        canAddMore={true}
        onInspect={vi.fn()}
        onAddCard={vi.fn()}
        onSetCommander={vi.fn()}
        onAddPartner={vi.fn()}
      />,
    );
    expect(tileHtml).toContain('data-testid="card-tile-pt-badge"');
    expect(tileHtml).toContain('>4/4<');

    const modalHtml = renderToStaticMarkup(
      <CardDetailModal
        match={{ card: creature, synergyScore: 0, matchedReasons: [] }}
        quantityInDeck={0}
        isCommander={false}
        commanders={[]}
        enforceColorIdentity={true}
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
    expect(modalHtml).toContain('data-testid="card-detail-pt-badge"');
    expect(modalHtml).toContain('P/T 4/4');
  });
});
