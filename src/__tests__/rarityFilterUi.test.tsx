import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import { DEFAULT_SEARCH_FILTER, type SearchFilter } from '../types/search.js';

describe('Catalog Rarity Filter UI', () => {
  it('renders all four rarity toggles in FilterSidebar with accurate aria-pressed state', () => {
    const emptyHtml = renderToStaticMarkup(
      <FilterSidebar
        filter={DEFAULT_SEARCH_FILTER}
        commanders={[]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );

    expect(emptyHtml).toContain('Rarity');
    expect(emptyHtml).toContain('Common');
    expect(emptyHtml).toContain('Uncommon');
    expect(emptyHtml).toContain('Rare');
    expect(emptyHtml).toContain('Mythic');
    expect(emptyHtml).not.toContain('Rarity: Common');

    const activeFilter: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      rarities: ['common', 'mythic'],
    };
    const activeHtml = renderToStaticMarkup(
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

    expect(activeHtml).toMatch(/aria-pressed="true"[^>]*>Common</);
    expect(activeHtml).toMatch(/aria-pressed="false"[^>]*>Uncommon</);
    expect(activeHtml).toMatch(/aria-pressed="false"[^>]*>Rare</);
    expect(activeHtml).toMatch(/aria-pressed="true"[^>]*>Mythic</);
  });

  it('renders removable rarity chips in ActiveFilterBar for any active combination', () => {
    const emptyBar = renderToStaticMarkup(
      <ActiveFilterBar
        filter={DEFAULT_SEARCH_FILTER}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(emptyBar).not.toContain('Rarity:');

    const comboFilter: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      rarities: ['uncommon', 'rare', 'mythic'],
    };
    const activeBar = renderToStaticMarkup(
      <ActiveFilterBar
        filter={comboFilter}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(activeBar).not.toContain('Rarity: Common');
    expect(activeBar).toContain('Rarity: Uncommon');
    expect(activeBar).toContain('Rarity: Rare');
    expect(activeBar).toContain('Rarity: Mythic');
  });
});
