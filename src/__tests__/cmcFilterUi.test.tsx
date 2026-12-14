import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import { CMC_QUICK_PILLS } from '../config/searchConfig.js';
import {
  formatCmcEqualValues,
  getCmcOperatorChangePatch,
  getCmcPillClickPatch,
} from '../search/cmcFilter.js';
import { DEFAULT_SEARCH_FILTER, type CmcOperator, type SearchFilter } from '../types/search.js';

function renderSidebar(filter: SearchFilter): string {
  return renderToStaticMarkup(
    <FilterSidebar
      filter={filter}
      commanders={[]}
      mobileOpen={false}
      onCloseMobile={vi.fn()}
      onUpdateFilter={vi.fn()}
      onResetFilters={vi.fn()}
      onFindPartner={vi.fn()}
    />,
  );
}

function renderActiveBar(filter: SearchFilter): string {
  return renderToStaticMarkup(
    <ActiveFilterBar
      filter={filter}
      searchResult={null}
      isSearching={false}
      viewMode="standard"
      onViewModeChange={vi.fn()}
      onUpdateFilter={vi.fn()}
      onResetFilters={vi.fn()}
    />,
  );
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyPatch(filter: SearchFilter, patch: Partial<SearchFilter>): SearchFilter {
  return { ...filter, ...patch };
}

describe('Catalog Mana Value (CMC) Filter UI & Multi-Select State', () => {
  it('leaves all mana value pills unhighlighted when no mana value is selected', () => {
    const html = renderSidebar(DEFAULT_SEARCH_FILTER);

    for (const pill of CMC_QUICK_PILLS) {
      const pattern = new RegExp(
        `<button[^>]*aria-pressed="false"[^>]*border-slate-800[^>]*>${escapeRegex(pill.label)}</button>`,
      );
      expect(html).toMatch(pattern);
    }
  });

  it('highlights the full range for <= (0 through selected) and >= (selected through 6+) while keeping aria-pressed on the selected pill', () => {
    const operators: CmcOperator[] = ['<=', '>='];

    for (const cmcOperator of operators) {
      for (const selected of CMC_QUICK_PILLS) {
        const html = renderSidebar({
          ...DEFAULT_SEARCH_FILTER,
          cmcOperator,
          cmcValue: selected.value,
        });

        for (const pill of CMC_QUICK_PILLS) {
          const isSelected = pill.value === selected.value;
          const isInRange =
            cmcOperator === '<='
              ? pill.value <= selected.value
              : pill.value >= selected.value;
          const expectedPressed = isSelected ? 'true' : 'false';
          const expectedClass = isInRange ? 'border-amber-400' : 'border-slate-800';
          const pattern = new RegExp(
            `<button[^>]*aria-pressed="${expectedPressed}"[^>]*${expectedClass}[^>]*>${escapeRegex(pill.label)}</button>`,
          );
          expect(
            html,
            `operator=${cmcOperator}, selected=${selected.label}, pill=${pill.label}`,
          ).toMatch(pattern);
        }
      }
    }
  });

  it('highlights any multi-select combination in = mode (e.g., 0, 2, 5, 6+) and renders ActiveFilterBar chip', () => {
    const multiFilter: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: [0, 2, 5, 6],
    };

    const html = renderSidebar(multiFilter);
    const expectedActive = new Set([0, 2, 5, 6]);

    for (const pill of CMC_QUICK_PILLS) {
      const isSelected = expectedActive.has(pill.value);
      const expectedPressed = isSelected ? 'true' : 'false';
      const expectedClass = isSelected ? 'border-amber-400' : 'border-slate-800';
      const pattern = new RegExp(
        `<button[^>]*aria-pressed="${expectedPressed}"[^>]*${expectedClass}[^>]*>${escapeRegex(pill.label)}</button>`,
      );
      expect(html, `pill=${pill.label}`).toMatch(pattern);
    }

    expect(html).toContain('Select any combination');
    expect(html).toContain('>Clear</button>');

    const barHtml = renderActiveBar(multiFilter);
    expect(barHtml).toContain('MV = 0, 2, 5, 6+');
    expect(formatCmcEqualValues([6, 2, 0, 5])).toBe('0, 2, 5, 6+');
  });

  it('toggles multiple values including 6+ in = mode without switching away from =', () => {
    const pillByValue = (v: number) => CMC_QUICK_PILLS.find((p) => p.value === v)!;

    let state = applyPatch(DEFAULT_SEARCH_FILTER, getCmcOperatorChangePatch(DEFAULT_SEARCH_FILTER, '='));
    expect(state.cmcOperator).toBe('=');
    expect(state.cmcValues).toEqual([]);

    // Pick 0, 2, 5, 6+ in arbitrary order
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(5)));
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(0)));
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(6)));
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(2)));

    expect(state.cmcOperator).toBe('=');
    expect(state.cmcValue).toBeNull();
    expect(state.cmcValues).toEqual([0, 2, 5, 6]);

    // Deselect 2 while keeping 0, 5, 6+
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(2)));
    expect(state.cmcOperator).toBe('=');
    expect(state.cmcValues).toEqual([0, 5, 6]);

    // Deselect 6+ while staying in =
    state = applyPatch(state, getCmcPillClickPatch(state, pillByValue(6)));
    expect(state.cmcOperator).toBe('=');
    expect(state.cmcValues).toEqual([0, 5]);
  });

  it('smoothly converts selections when switching operators into and out of = mode', () => {
    // Switching <= 3 -> = carries 3 into cmcValues
    const leThree: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      cmcOperator: '<=',
      cmcValue: 3,
      cmcValues: [],
    };
    const asEqual = applyPatch(leThree, getCmcOperatorChangePatch(leThree, '='));
    expect(asEqual.cmcOperator).toBe('=');
    expect(asEqual.cmcValue).toBeNull();
    expect(asEqual.cmcValues).toEqual([3]);

    // Switching = [0, 2, 5] -> <= preserves upper bound (5)
    const multi: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: [0, 2, 5],
    };
    const toLe = applyPatch(multi, getCmcOperatorChangePatch(multi, '<='));
    expect(toLe.cmcOperator).toBe('<=');
    expect(toLe.cmcValue).toBe(5);
    expect(toLe.cmcValues).toEqual([]);

    // Switching = [2, 5, 6] -> >= preserves lower bound (2)
    const multiHigh: SearchFilter = {
      ...DEFAULT_SEARCH_FILTER,
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: [2, 5, 6],
    };
    const toGe = applyPatch(multiHigh, getCmcOperatorChangePatch(multiHigh, '>='));
    expect(toGe.cmcOperator).toBe('>=');
    expect(toGe.cmcValue).toBe(2);
    expect(toGe.cmcValues).toEqual([]);

    // Clicking 6+ from <= still quick-switches to >= 6
    const fromLe = applyPatch(
      DEFAULT_SEARCH_FILTER,
      getCmcPillClickPatch(DEFAULT_SEARCH_FILTER, CMC_QUICK_PILLS[6]!),
    );
    expect(fromLe.cmcOperator).toBe('>=');
    expect(fromLe.cmcValue).toBe(6);
    expect(fromLe.cmcValues).toEqual([]);
  });
});
