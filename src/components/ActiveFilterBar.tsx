import type { ReactNode } from 'react';
import {
  ArrowDownAZ,
  ArrowDownWideNarrow,
  ArrowDownZA,
  ArrowUpNarrowWide,
  FileText,
  Grid2X2,
  LayoutGrid,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  PARTNER_TYPE_LABELS,
  RARITY_BY_ID,
  ROLE_BY_ID,
  SUPERTYPE_LAYOUT_BY_ID,
} from '../config/searchConfig.js';
import { formatNumericRangeLabel } from '../search/advancedFilters.js';
import { formatCmcEqualValues } from '../search/cmcFilter.js';
import { formatRippleThemeLabel, RIPPLE_MODE_META } from '../search/rippleEngine.js';
import type { ViewMode } from '../types/deck.js';
import { ALL_OWNED_COLLECTION_ID, type CollectionRecord } from '../types/collection.js';
import {
  getDefaultSortDirection,
  resolveSortDirection,
  type SearchFilter,
  type SearchResponsePayload,
  type SortDirection,
  type SortOption,
} from '../types/search.js';
import { ColorIdentityBadges, ManaSymbolBadge } from './ManaSymbol.js';

interface ActiveFilterBarProps {
  filter: SearchFilter;
  collections?: readonly CollectionRecord[];
  searchResult: SearchResponsePayload | null;
  isSearching: boolean;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  onUpdateFilter: (patch: Partial<SearchFilter>) => void;
  onResetFilters: () => void;
  onOpenMobileFilters?: () => void;
}

interface FilterChip {
  key: string;
  label: string;
  content?: ReactNode;
  onRemove: () => void;
}

function getSortDirectionLabel(
  sortBy: SortOption,
  sortDirection: SortDirection,
  hasActiveRipple: boolean,
): string {
  switch (sortBy) {
    case 'edhrec':
      if (hasActiveRipple) {
        return sortDirection === 'desc' ? 'Highest Ripple first' : 'Lowest Ripple first';
      }
      return sortDirection === 'desc' ? 'Most popular first' : 'Least popular first';
    case 'synergy':
      return sortDirection === 'desc' ? 'Highest Ripple score first' : 'Lowest Ripple score first';
    case 'cmc':
      return sortDirection === 'asc' ? 'Low to high' : 'High to low';
    case 'price':
      return sortDirection === 'asc' ? 'Low to high' : 'High to low';
    case 'power':
      return sortDirection === 'desc' ? 'Highest power first' : 'Lowest power first';
    case 'toughness':
      return sortDirection === 'desc' ? 'Highest toughness first' : 'Lowest toughness first';
    case 'name':
      return sortDirection === 'asc' ? 'A to Z' : 'Z to A';
  }
}

export function ActiveFilterBar({
  filter,
  collections = [],
  searchResult,
  isSearching,
  viewMode,
  onViewModeChange,
  onUpdateFilter,
  onResetFilters,
  onOpenMobileFilters,
}: ActiveFilterBarProps) {
  const chips: FilterChip[] = [];

  if (filter.query) {
    chips.push({
      key: 'query',
      label: `Search: "${filter.query}"`,
      onRemove: () => onUpdateFilter({ query: '' }),
    });
  }

  if (filter.rippleSeedIds && filter.rippleSeedIds.length > 0) {
    const modeLabel = RIPPLE_MODE_META[filter.rippleMode ?? 'all'].label;
    chips.push({
      key: 'ripple',
      label: `Ripple: ${modeLabel}`,
      onRemove: () =>
        onUpdateFilter({
          rippleSeedIds: [],
          rippleMode: 'all',
          rippleHookKey: null,
          sortBy: 'edhrec',
        }),
    });
  }

  if (filter.excludeCardIds && filter.excludeCardIds.length > 0) {
    chips.push({
      key: 'excludeDeck',
      label: 'Hiding Deck Cards',
      onRemove: () => onUpdateFilter({ excludeCardIds: [] }),
    });
  }

  if (filter.themeQuery) {
    chips.push({
      key: 'themeQuery',
      label: `Ripple: "${filter.themeQuery}"`,
      onRemove: () => onUpdateFilter({ themeQuery: '' }),
    });
  }

  if (filter.colorIdentity !== null) {
    chips.push({
      key: 'ci',
      label: `Identity: ${filter.colorIdentity.length > 0 ? filter.colorIdentity.join('') : 'Colorless'}`,
      content: (
        <span className="inline-flex items-center gap-1">
          <span>Identity:</span>
          <ColorIdentityBadges colors={filter.colorIdentity} size="xs" />
        </span>
      ),
      onRemove: () => onUpdateFilter({ colorIdentity: null }),
    });
  }

  if (filter.colorlessOnly) {
    chips.push({
      key: 'colorlessOnly',
      label: 'Colors: Colorless Only',
      content: (
        <span className="inline-flex items-center gap-1">
          <span>Colors:</span>
          <ManaSymbolBadge symbol="C" size="xs" />
          <span>Only</span>
        </span>
      ),
      onRemove: () => onUpdateFilter({ colorlessOnly: false }),
    });
  } else if (filter.colors.length > 0) {
    chips.push({
      key: 'colors',
      label: `Colors (${filter.colorMatchMode}): ${filter.colors.join('')}`,
      content: (
        <span className="inline-flex items-center gap-1">
          <span>Colors ({filter.colorMatchMode}):</span>
          <ColorIdentityBadges colors={filter.colors} size="xs" />
        </span>
      ),
      onRemove: () => onUpdateFilter({ colors: [] }),
    });
  }

  for (const role of filter.roles) {
    chips.push({
      key: `role-${role}`,
      label: `Role: ${ROLE_BY_ID[role]?.label ?? role}`,
      onRemove: () => onUpdateFilter({ roles: filter.roles.filter((r) => r !== role) }),
    });
  }

  for (const theme of filter.themes) {
    chips.push({
      key: `theme-${theme}`,
      label: `Ripple: ${formatRippleThemeLabel(theme)}`,
      onRemove: () =>
        onUpdateFilter({ themes: filter.themes.filter((t) => t !== theme) }),
    });
  }

  for (const typeName of filter.cardTypes) {
    chips.push({
      key: `type-${typeName}`,
      label: `Type: ${typeName}`,
      onRemove: () =>
        onUpdateFilter({ cardTypes: filter.cardTypes.filter((t) => t !== typeName) }),
    });
  }

  for (const sub of filter.subtypes) {
    chips.push({
      key: `sub-${sub}`,
      label: `Subtype: ${sub}`,
      onRemove: () => {
        const nextSubtypes = filter.subtypes.filter((s) => s !== sub);
        onUpdateFilter({
          subtypes: nextSubtypes,
          ...(nextSubtypes.length === 0 ? { subtypeMatchMode: 'or' } : {}),
        });
      },
    });
  }

  if ((filter.subtypeMatchMode ?? 'or') === 'and' && filter.subtypes.length >= 2) {
    chips.push({
      key: 'subtypeMatchMode',
      label: 'Subtypes: All',
      onRemove: () => onUpdateFilter({ subtypeMatchMode: 'or' }),
    });
  }

  for (const rarity of filter.rarities ?? []) {
    chips.push({
      key: `rarity-${rarity}`,
      label: `Rarity: ${RARITY_BY_ID[rarity]?.label ?? rarity}`,
      onRemove: () =>
        onUpdateFilter({ rarities: filter.rarities.filter((r) => r !== rarity) }),
    });
  }

  const equalCmcValues = filter.cmcOperator === '=' ? (filter.cmcValues ?? []) : [];
  if (equalCmcValues.length > 0) {
    chips.push({
      key: 'cmc',
      label: `MV = ${formatCmcEqualValues(equalCmcValues)}`,
      onRemove: () => onUpdateFilter({ cmcValue: null, cmcValues: [] }),
    });
  } else if (filter.cmcValue !== null) {
    chips.push({
      key: 'cmc',
      label: `MV ${filter.cmcOperator} ${filter.cmcValue}`,
      onRemove: () => onUpdateFilter({ cmcValue: null, cmcValues: [] }),
    });
  }

  if (filter.maxPriceUsd !== null) {
    chips.push({
      key: 'price',
      label: `Price ≤ $${filter.maxPriceUsd}`,
      onRemove: () => onUpdateFilter({ maxPriceUsd: null }),
    });
  }

  if (filter.commanderOnly) {
    chips.push({
      key: 'cmd',
      label: 'Commanders Only',
      onRemove: () => onUpdateFilter({ commanderOnly: false, partnerType: null }),
    });
  }

  if (filter.partnerType) {
    chips.push({
      key: 'partner',
      label: `Pairing: ${PARTNER_TYPE_LABELS[filter.partnerType]}`,
      onRemove: () => onUpdateFilter({ partnerType: null }),
    });
  }

  if ((filter.collectionFilterMode ?? 'off') !== 'off' && (filter.collectionIds?.length ?? 0) > 0) {
    const colIds = filter.collectionIds ?? [];
    const labelNames = colIds.map((id) =>
      id === ALL_OWNED_COLLECTION_ID
        ? 'All Owned'
        : (collections.find((c) => c.id === id)?.name ?? 'Collection'),
    );
    const prefix = filter.collectionFilterMode === 'not-in' ? 'Missing from' : 'In';
    chips.push({
      key: 'collections',
      label: `${prefix}: ${labelNames.join(', ')}`,
      onRemove: () => onUpdateFilter({ collectionFilterMode: 'off', collectionIds: [] }),
    });
  }

  const powerRangeLabel = formatNumericRangeLabel('Power', filter.powerMin, filter.powerMax);
  if (powerRangeLabel) {
    chips.push({
      key: 'power-range',
      label: powerRangeLabel,
      onRemove: () => onUpdateFilter({ powerMin: null, powerMax: null }),
    });
  }

  const toughnessRangeLabel = formatNumericRangeLabel(
    'Toughness',
    filter.toughnessMin,
    filter.toughnessMax,
  );
  if (toughnessRangeLabel) {
    chips.push({
      key: 'toughness-range',
      label: toughnessRangeLabel,
      onRemove: () => onUpdateFilter({ toughnessMin: null, toughnessMax: null }),
    });
  }

  const selectedKeywords = filter.keywords ?? [];
  for (const kw of selectedKeywords) {
    chips.push({
      key: `kw-${kw}`,
      label: `Keyword: ${kw}`,
      onRemove: () => {
        const nextKeywords = selectedKeywords.filter((k) => k !== kw);
        onUpdateFilter({
          keywords: nextKeywords,
          ...(nextKeywords.length === 0 ? { keywordMatchMode: 'or' } : {}),
        });
      },
    });
  }

  if ((filter.keywordMatchMode ?? 'or') === 'and' && selectedKeywords.length >= 2) {
    chips.push({
      key: 'keywordMatchMode',
      label: 'Keywords: All',
      onRemove: () => onUpdateFilter({ keywordMatchMode: 'or' }),
    });
  }

  const producedMana = filter.producedMana ?? [];
  if (producedMana.length > 0) {
    chips.push({
      key: 'produced-mana',
      label: `Produces: ${producedMana.join('')}`,
      content: (
        <span className="inline-flex items-center gap-1">
          <span>Produces:</span>
          <span className="inline-flex items-center gap-0.5">
            {producedMana.map((sym) => (
              <ManaSymbolBadge key={sym} symbol={sym} size="xs" />
            ))}
          </span>
        </span>
      ),
      onRemove: () => onUpdateFilter({ producedMana: [] }),
    });
  }

  for (const sl of filter.supertypeLayouts ?? []) {
    const meta = SUPERTYPE_LAYOUT_BY_ID[sl];
    chips.push({
      key: `sl-${sl}`,
      label: meta?.shortLabel ?? sl,
      onRemove: () =>
        onUpdateFilter({
          supertypeLayouts: (filter.supertypeLayouts ?? []).filter((item) => item !== sl),
        }),
    });
  }

  const activeSidebarFilterCount = chips.filter((chip) => chip.key !== 'query').length;
  const hasActiveRipple = Boolean(
    filter.themeQuery.trim() ||
      filter.themes.length > 0 ||
      (filter.rippleSeedIds?.length ?? 0) > 0,
  );
  const sortDirection = resolveSortDirection(filter.sortBy, filter.sortDirection);
  const isReversedSort = sortDirection !== getDefaultSortDirection(filter.sortBy);
  const sortDirectionLabel = getSortDirectionLabel(
    filter.sortBy,
    sortDirection,
    hasActiveRipple,
  );

  const rangeStart = searchResult?.rangeStart ?? 0;
  const shownCountLabel =
    searchResult && rangeStart > 0 && searchResult.matches.length > 0
      ? `${(rangeStart + 1).toLocaleString()}–${(rangeStart + searchResult.matches.length).toLocaleString()}`
      : searchResult?.matches.length.toLocaleString();

  const resultSummary = searchResult ? (
    <>
      Showing{' '}
      <span className="font-semibold text-slate-100">
        {shownCountLabel}
      </span>{' '}
      of{' '}
      <span className="font-semibold text-slate-100">
        {searchResult.totalMatches.toLocaleString()}
      </span>{' '}
      cards
      {isSearching && (
        <span className="font-mono text-slate-500"> (updating...)</span>
      )}
    </>
  ) : (
    <span>Loading card database...</span>
  );

  return (
    <>
      <div
        data-testid="catalog-sticky-controls"
        className="sticky top-[var(--app-header-height,138px)] z-20 -mx-4 border-b border-slate-800/80 bg-slate-950/92 px-3 py-2 backdrop-blur sm:px-4 md:top-[var(--app-header-height,106px)] lg:static lg:mx-0 lg:border-b-0 lg:bg-transparent lg:px-0 lg:py-0 lg:backdrop-blur-none"
      >
        <div className="flex items-center justify-between gap-1.5 sm:gap-2.5">
          <div
            className={
              onOpenMobileFilters
                ? 'flex shrink-0 items-center gap-2.5'
                : 'hidden lg:flex lg:shrink-0 lg:items-center lg:gap-2.5'
            }
          >
            {onOpenMobileFilters && (
              <button
                type="button"
                onClick={onOpenMobileFilters}
                aria-label="Open filters"
                data-testid="catalog-mobile-filters-button"
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 text-xs font-semibold text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200 lg:hidden"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-amber-400" />
                <span>Filters</span>
                {activeSidebarFilterCount > 0 && (
                  <span
                    data-testid="catalog-mobile-filters-count"
                    className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-slate-950"
                  >
                    {activeSidebarFilterCount}
                  </span>
                )}
              </button>
            )}

            <div className="hidden text-xs text-slate-400 lg:block">
              {resultSummary}
            </div>
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-1.5 sm:gap-2 lg:flex-none">
            <div className="flex min-w-0 flex-1 items-center gap-1 sm:flex-none">
              <select
                aria-label="Sort cards"
                value={filter.sortBy}
                onChange={(e) => {
                  const nextSortBy = e.target.value as SortOption;
                  onUpdateFilter({
                    sortBy: nextSortBy,
                    sortDirection: getDefaultSortDirection(nextSortBy),
                  });
                }}
                className="h-8 min-w-0 flex-1 truncate rounded-lg border border-slate-800 bg-slate-900 px-2 text-xs text-slate-200 outline-none focus:border-amber-400 sm:flex-none sm:px-2.5"
              >
                <option value="edhrec">Sort: EDHREC / Ripple</option>
                <option value="synergy">Sort: Ripple Score</option>
                <option value="cmc">Sort: Mana Value</option>
                <option value="price">Sort: Price</option>
                <option value="power">Sort: Power</option>
                <option value="toughness">Sort: Toughness</option>
                <option value="name">Sort: Alphabetical</option>
              </select>

              <button
                type="button"
                onClick={() =>
                  onUpdateFilter({
                    sortDirection: sortDirection === 'asc' ? 'desc' : 'asc',
                  })
                }
                data-testid="catalog-sort-direction-button"
                data-sort-direction={sortDirection}
                title={`${sortDirectionLabel} — Reverse sort order`}
                aria-label={`Reverse sort order (${sortDirectionLabel})`}
                aria-pressed={isReversedSort}
                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border transition outline-none focus:border-amber-400 ${
                  isReversedSort
                    ? 'border-amber-400/50 bg-amber-500/10 text-amber-200 hover:border-amber-400/80'
                    : 'border-slate-800 bg-slate-900 text-slate-300 hover:border-amber-400/60 hover:text-amber-200'
                }`}
              >
                {filter.sortBy === 'name' ? (
                  sortDirection === 'asc' ? (
                    <ArrowDownAZ className="h-3.5 w-3.5" />
                  ) : (
                    <ArrowDownZA className="h-3.5 w-3.5" />
                  )
                ) : sortDirection === 'asc' ? (
                  <ArrowUpNarrowWide className="h-3.5 w-3.5" />
                ) : (
                  <ArrowDownWideNarrow className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            <div
              role="group"
              aria-label="View mode"
              className="inline-flex h-8 shrink-0 items-center rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs"
            >
              <button
                type="button"
                onClick={() => onViewModeChange('standard')}
                title="Standard card grid"
                aria-label="Standard card grid"
                aria-pressed={viewMode === 'standard'}
                className={`inline-flex h-full items-center gap-1 rounded-md px-2 transition ${
                  viewMode === 'standard'
                    ? 'bg-slate-800 text-amber-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Grid</span>
              </button>
              <button
                type="button"
                onClick={() => onViewModeChange('compact')}
                title="Compact visual grid"
                aria-label="Compact visual grid"
                aria-pressed={viewMode === 'compact'}
                className={`inline-flex h-full items-center gap-1 rounded-md px-2 transition ${
                  viewMode === 'compact'
                    ? 'bg-slate-800 text-amber-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Grid2X2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Compact</span>
              </button>
              <button
                type="button"
                onClick={() => onViewModeChange('detailed')}
                title="Detailed card & Oracle text view"
                aria-label="Detailed card & Oracle text view"
                aria-pressed={viewMode === 'detailed'}
                className={`inline-flex h-full items-center gap-1 rounded-md px-2 transition ${
                  viewMode === 'detailed'
                    ? 'bg-slate-800 text-amber-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <FileText className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Text</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {chips.length > 0 ? (
        <div className="space-y-2">
          <div className="text-xs text-slate-400 lg:hidden">{resultSummary}</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {chips.map((chip) => (
              <button
                key={chip.key}
                type="button"
                onClick={chip.onRemove}
                aria-label={`Remove ${chip.label} filter`}
                className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-900 px-2.5 py-0.5 text-[11px] text-slate-200 transition hover:border-rose-400/60 hover:text-rose-200"
              >
                {chip.content ?? <span>{chip.label}</span>}
                <X className="h-3 w-3 text-slate-400" />
              </button>
            ))}
            <button
              type="button"
              onClick={onResetFilters}
              className="ml-1 text-[11px] font-medium text-slate-400 underline hover:text-slate-200"
            >
              Clear All
            </button>
          </div>
        </div>
      ) : (
        <div className="text-xs text-slate-400 lg:hidden">{resultSummary}</div>
      )}
    </>
  );
}
