import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import type { CompactCard } from '../types/card.js';
import {
  DEFAULT_SEARCH_FILTER,
  getDefaultSortDirection,
  resolveSortDirection,
  type SearchFilter,
  type SearchResponsePayload,
} from '../types/search.js';

function makeCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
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

const SAMPLE_RESULT: SearchResponsePayload = {
  requestId: 1,
  matches: [],
  totalMatches: 10,
  page: 1,
  pageSize: 96,
  totalPages: 1,
  executionTimeMs: 0,
};

function renderFilterBar(filterPatch: Partial<SearchFilter>): string {
  return renderToStaticMarkup(
    <ActiveFilterBar
      filter={{ ...DEFAULT_SEARCH_FILTER, ...filterPatch }}
      searchResult={SAMPLE_RESULT}
      isSearching={false}
      viewMode="standard"
      onViewModeChange={() => {}}
      onUpdateFilter={() => {}}
      onResetFilters={() => {}}
    />,
  );
}

describe('Catalog Sort Dropdown & Reverse Order', () => {
  it('renders deduplicated sort options alongside a reverse order button', () => {
    const html = renderFilterBar({ sortBy: 'edhrec' });

    const optionValues = Array.from(
      html.matchAll(/<option value="([^"]+)"[^>]*>/g),
      (m) => m[1],
    );
    expect(optionValues).toEqual([
      'edhrec',
      'synergy',
      'cmc',
      'price',
      'power',
      'toughness',
      'name',
    ]);
    expect(html).toContain('Sort: EDHREC / Ripple');
    expect(html).toContain('Sort: Ripple Score');
    expect(html).toContain('Sort: Mana Value');
    expect(html).toContain('Sort: Price');
    expect(html).toContain('Sort: Power');
    expect(html).toContain('Sort: Toughness');
    expect(html).toContain('Sort: Alphabetical');
    expect(html).not.toContain('Low → High');
    expect(html).not.toContain('High → Low');
    expect(html).not.toContain('A → Z');
    expect(html).not.toContain('Z → A');

    // Reverse button sits immediately after the sort select and reflects default state
    const selectIdx = html.indexOf('aria-label="Sort cards"');
    const reverseIdx = html.indexOf('data-testid="catalog-sort-direction-button"');
    const viewIdx = html.indexOf('aria-label="View mode"');
    expect(selectIdx).toBeGreaterThan(0);
    expect(reverseIdx).toBeGreaterThan(selectIdx);
    expect(viewIdx).toBeGreaterThan(reverseIdx);
    expect(html).toContain('data-sort-direction="desc"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="Reverse sort order (Most popular first)"');
  });

  it('updates reverse button labels and pressed state across all sort modes', () => {
    const edhrecReversed = renderFilterBar({ sortBy: 'edhrec', sortDirection: 'asc' });
    expect(edhrecReversed).toContain('data-sort-direction="asc"');
    expect(edhrecReversed).toContain('aria-pressed="true"');
    expect(edhrecReversed).toContain('aria-label="Reverse sort order (Least popular first)"');

    const edhrecWithRipple = renderFilterBar({
      sortBy: 'edhrec',
      themes: ['lifegain'],
      sortDirection: 'asc',
    });
    expect(edhrecWithRipple).toContain('aria-label="Reverse sort order (Lowest Ripple first)"');

    const nameDefault = renderFilterBar({ sortBy: 'name' });
    expect(nameDefault).toContain('data-sort-direction="asc"');
    expect(nameDefault).toContain('aria-pressed="false"');
    expect(nameDefault).toContain('aria-label="Reverse sort order (A to Z)"');

    const nameReversed = renderFilterBar({ sortBy: 'name', sortDirection: 'desc' });
    expect(nameReversed).toContain('data-sort-direction="desc"');
    expect(nameReversed).toContain('aria-pressed="true"');
    expect(nameReversed).toContain('aria-label="Reverse sort order (Z to A)"');

    const priceReversed = renderFilterBar({ sortBy: 'price', sortDirection: 'desc' });
    expect(priceReversed).toContain('data-sort-direction="desc"');
    expect(priceReversed).toContain('aria-pressed="true"');
    expect(priceReversed).toContain('aria-label="Reverse sort order (High to low)"');

    const cmcDefault = renderFilterBar({ sortBy: 'cmc' });
    expect(cmcDefault).toContain('data-sort-direction="asc"');
    expect(cmcDefault).toContain('aria-pressed="false"');
    expect(cmcDefault).toContain('aria-label="Reverse sort order (Low to high)"');

    const powerDefault = renderFilterBar({ sortBy: 'power' });
    expect(powerDefault).toContain('data-sort-direction="desc"');
    expect(powerDefault).toContain('aria-pressed="false"');
    expect(powerDefault).toContain('aria-label="Reverse sort order (Highest power first)"');

    const powerReversed = renderFilterBar({ sortBy: 'power', sortDirection: 'asc' });
    expect(powerReversed).toContain('data-sort-direction="asc"');
    expect(powerReversed).toContain('aria-pressed="true"');
    expect(powerReversed).toContain('aria-label="Reverse sort order (Lowest power first)"');

    const toughnessDefault = renderFilterBar({ sortBy: 'toughness' });
    expect(toughnessDefault).toContain('data-sort-direction="desc"');
    expect(toughnessDefault).toContain('aria-label="Reverse sort order (Highest toughness first)"');
  });

  it('resolves default sort directions consistently and reverses every sort mode in CardSearchEngine', () => {
    expect(getDefaultSortDirection('edhrec')).toBe('desc');
    expect(getDefaultSortDirection('synergy')).toBe('desc');
    expect(getDefaultSortDirection('power')).toBe('desc');
    expect(getDefaultSortDirection('toughness')).toBe('desc');
    expect(getDefaultSortDirection('cmc')).toBe('asc');
    expect(getDefaultSortDirection('price')).toBe('asc');
    expect(getDefaultSortDirection('name')).toBe('asc');
    expect(resolveSortDirection('name')).toBe('asc');
    expect(resolveSortDirection('name', 'desc')).toBe('desc');

    // Pre-sorted by edhrecRank to verify pre-sorted fast path is bypassed when reversed
    const cards: CompactCard[] = [
      makeCard({ id: 'a', name: 'Bravo', edhrecRank: 10, cmc: 4, priceUsd: 10.0, themes: ['lifegain'], oracleText: 'Whenever you gain life, draw a card and gain 2 life.' }),
      makeCard({ id: 'b', name: 'Alpha', edhrecRank: 20, cmc: 1, priceUsd: 0.5, themes: ['lifegain'], oracleText: 'Gain 1 life.' }),
      makeCard({ id: 'c', name: 'Delta', edhrecRank: 30, cmc: 3, priceUsd: 5.0, themes: ['lifegain'], oracleText: 'Whenever you gain life, put a +1/+1 counter on target creature.' }),
      makeCard({ id: 'd', name: 'Charlie', edhrecRank: null, cmc: 2, priceUsd: null, themes: [] }),
    ];
    const engine = new CardSearchEngine(cards);

    // 1. EDHREC (pre-sorted fast path on desc, full reverse on asc, null last in both)
    expect(
      engine.searchCatalogPage({ ...DEFAULT_SEARCH_FILTER, sortBy: 'edhrec', sortDirection: 'desc' }, 1, 96).matches.map((m) => m.card.id),
    ).toEqual(['a', 'b', 'c', 'd']);
    expect(
      engine.searchCatalogPage({ ...DEFAULT_SEARCH_FILTER, sortBy: 'edhrec', sortDirection: 'asc' }, 2, 96).matches.map((m) => m.card.id),
    ).toEqual(['c', 'b', 'a', 'd']);

    // 2. Alphabetical (A -> Z and Z -> A)
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'name', sortDirection: 'asc' }).matches.map((m) => m.card.name),
    ).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'name', sortDirection: 'desc' }).matches.map((m) => m.card.name),
    ).toEqual(['Delta', 'Charlie', 'Bravo', 'Alpha']);

    // 3. Mana Value (Low -> High and High -> Low)
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'cmc', sortDirection: 'asc' }).matches.map((m) => m.card.cmc),
    ).toEqual([1, 2, 3, 4]);
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'cmc', sortDirection: 'desc' }).matches.map((m) => m.card.cmc),
    ).toEqual([4, 3, 2, 1]);

    // 4. Price (Low -> High and High -> Low, null price last in both)
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'price', sortDirection: 'asc' }).matches.map((m) => m.card.id),
    ).toEqual(['b', 'c', 'a', 'd']);
    expect(
      engine.search({ ...DEFAULT_SEARCH_FILTER, sortBy: 'price', sortDirection: 'desc' }).matches.map((m) => m.card.id),
    ).toEqual(['a', 'c', 'b', 'd']);

    // 5. Synergy / Ripple score (desc vs asc)
    const synDesc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      themes: ['lifegain'],
      sortBy: 'synergy',
      sortDirection: 'desc',
    });
    const synAsc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      themes: ['lifegain'],
      sortBy: 'synergy',
      sortDirection: 'asc',
    });
    expect(synDesc.matches.length).toBe(3);
    expect(synAsc.matches.length).toBe(3);
    expect(synDesc.matches[0]!.synergyScore).toBeGreaterThanOrEqual(synDesc.matches[2]!.synergyScore);
    expect(synAsc.matches[0]!.synergyScore).toBeLessThanOrEqual(synAsc.matches[2]!.synergyScore);
    expect(synAsc.matches.map((m) => m.card.id)).toEqual([...synDesc.matches].reverse().map((m) => m.card.id));

    // 6. EDHREC with active theme delegates to synergy while respecting sortDirection
    const edhrecThemeDesc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      themes: ['lifegain'],
      sortBy: 'edhrec',
    });
    const edhrecThemeAsc = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      themes: ['lifegain'],
      sortBy: 'edhrec',
      sortDirection: 'asc',
    });
    expect(edhrecThemeDesc.matches.map((m) => m.card.id)).toEqual(synDesc.matches.map((m) => m.card.id));
    expect(edhrecThemeAsc.matches.map((m) => m.card.id)).toEqual(synAsc.matches.map((m) => m.card.id));
  });
});
