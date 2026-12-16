import {
  BookMarked,
  ChevronDown,
  ChevronRight,
  Crown,
  RotateCcw,
  SlidersHorizontal,
  Users,
  Waves,
  X,
} from 'lucide-react';
import { useCallback, useMemo, useState } from 'react';
import { useBodyScrollLock } from '../hooks/useBodyScrollLock.js';
import {
  BUDGET_PRESETS,
  CARD_TYPE_OPTIONS,
  CMC_QUICK_PILLS,
  MANA_COLOR_CONFIG,
  PARTNER_TYPE_LABELS,
  POPULAR_SUBTYPES,
  PRESET_THEME_CHIPS,
  RARITY_METADATA,
  ROLE_METADATA,
  SUPERTYPE_LAYOUT_METADATA,
  THEME_CATEGORIES,
  THEME_METADATA,
} from '../config/searchConfig.js';
import {
  CLEAR_ADVANCED_FILTERS_PATCH,
  countActiveAdvancedFilters,
} from '../search/advancedFilters.js';
import {
  getCmcOperatorChangePatch,
  getCmcPillClickPatch,
  getSelectedEqualCmcValues,
  isCmcPillActive,
  isCmcPillHighlighted,
} from '../search/cmcFilter.js';
import { canHaveSecondCommander, getCombinedColorIdentity } from '../search/commanderRules.js';
import {
  formatRippleThemeLabel,
  resolveCanonicalThemeInput,
} from '../search/rippleEngine.js';
import {
  MANA_PRODUCED_SYMBOLS,
  type CardRarity,
  type CompactCard,
  type FunctionalRole,
  type ManaColor,
  type ManaProducedSymbol,
  type PartnerCategory,
} from '../types/card.js';
import { ALL_OWNED_COLLECTION_ID, type CollectionRecord } from '../types/collection.js';
import type {
  CmcOperator,
  CollectionFilterMode,
  ColorMatchMode,
  KeywordMatchMode,
  SearchFilter,
  SubtypeMatchMode,
  SupertypeLayoutFilter,
} from '../types/search.js';
import { KeywordAutocomplete } from './KeywordAutocomplete.js';
import { ColorIdentityBadges, ManaSymbolBadge } from './ManaSymbol.js';
import { SubtypeAutocomplete } from './SubtypeAutocomplete.js';

const EXTRA_KEYWORD_SUGGESTIONS = [
  'Deathtouch',
  'Monarch',
  'Goad',
  'Defender',
  'Toxic',
  'Cascade',
  'Convoke',
  'Myriad',
  'Exalted',
  'Madness',
  'Delve',
  'Dungeon',
  'Shrine',
  'Gate',
] as const;

const RIPPLE_SUGGESTION_POOL: ReadonlyArray<{
  id: string;
  label: string;
  kind: 'Mechanic' | 'Tribe' | 'Keyword';
}> = (() => {
  const seen = new Set<string>();
  const items: Array<{ id: string; label: string; kind: 'Mechanic' | 'Tribe' | 'Keyword' }> = [];
  for (const t of THEME_METADATA) {
    if (!seen.has(t.id)) {
      seen.add(t.id);
      items.push({ id: t.id, label: t.label, kind: 'Mechanic' });
    }
  }
  for (const sub of POPULAR_SUBTYPES) {
    const id = resolveCanonicalThemeInput(sub);
    if (id && !seen.has(id)) {
      seen.add(id);
      items.push({ id, label: formatRippleThemeLabel(id), kind: 'Tribe' });
    }
  }
  for (const kw of EXTRA_KEYWORD_SUGGESTIONS) {
    const id = resolveCanonicalThemeInput(kw);
    if (id && !seen.has(id)) {
      seen.add(id);
      items.push({ id, label: formatRippleThemeLabel(id), kind: 'Keyword' });
    }
  }
  return items;
})();

function ManaFilterButton({
  symbol,
  label,
  active,
  activeRingClass,
  onClick,
}: {
  symbol: string;
  label: string;
  active: boolean;
  activeRingClass: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={`inline-flex h-7 w-7 items-center justify-center rounded-full p-0 transition ${
        active
          ? `scale-105 opacity-100 ring-2 ring-offset-1 ring-offset-slate-950 ${activeRingClass}`
          : 'opacity-45 grayscale-[35%] ring-1 ring-slate-700/80 hover:opacity-85 hover:grayscale-0'
      }`}
    >
      <ManaSymbolBadge symbol={symbol} size="lg" className="!ring-0" />
    </button>
  );
}

interface FilterSidebarProps {
  filter: SearchFilter;
  availableSubtypes?: readonly string[];
  availableKeywords?: readonly string[];
  commanders: readonly CompactCard[];
  collections?: readonly CollectionRecord[];
  mobileOpen: boolean;
  initialAdvancedOpen?: boolean;
  onCloseMobile: () => void;
  onUpdateFilter: (patch: Partial<SearchFilter>) => void;
  onResetFilters: () => void;
  onFindPartner: () => void;
}

export function FilterSidebar({
  filter,
  availableSubtypes,
  availableKeywords,
  commanders,
  collections = [],
  mobileOpen,
  initialAdvancedOpen = false,
  onCloseMobile,
  onUpdateFilter,
  onResetFilters,
  onFindPartner,
}: FilterSidebarProps) {
  useBodyScrollLock(mobileOpen);
  const [colorTab, setColorTab] = useState<'identity' | 'colors'>('identity');
  const [showAllMechanics, setShowAllMechanics] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);
  const [rippleInput, setRippleInput] = useState('');
  const [rippleFocused, setRippleFocused] = useState(false);

  const rippleSuggestions = useMemo(() => {
    const q = rippleInput.trim().toLowerCase();
    const activeSet = new Set(filter.themes);
    return RIPPLE_SUGGESTION_POOL.filter(
      (item) =>
        !activeSet.has(item.id) &&
        (!q ||
          item.label.toLowerCase().includes(q) ||
          item.id.toLowerCase().includes(q)),
    ).slice(0, 8);
  }, [rippleInput, filter.themes]);

  const toggleColorIdentity = (color: ManaColor) => {
    if (filter.colorIdentity === null) {
      onUpdateFilter({ colorIdentity: [color] });
      return;
    }
    const exists = filter.colorIdentity.includes(color);
    const next = exists
      ? filter.colorIdentity.filter((c) => c !== color)
      : [...filter.colorIdentity, color];
    onUpdateFilter({ colorIdentity: next.length === 0 ? null : next });
  };

  const toggleCardColor = (color: ManaColor) => {
    const exists = filter.colors.includes(color);
    const next = exists ? filter.colors.filter((c) => c !== color) : [...filter.colors, color];
    onUpdateFilter({ colors: next, colorlessOnly: false });
  };

  const toggleRole = (role: FunctionalRole) => {
    const exists = filter.roles.includes(role);
    const next = exists ? filter.roles.filter((r) => r !== role) : [...filter.roles, role];
    onUpdateFilter({ roles: next });
  };

  const applyNextThemes = (nextThemes: string[]) => {
    if (nextThemes.length === 0 && !filter.themeQuery.trim()) {
      onUpdateFilter({
        themes: [],
        rippleSeedIds: [],
        rippleMode: 'all',
        rippleHookKey: null,
        excludeCardIds: [],
        sortBy: filter.sortBy === 'synergy' ? 'edhrec' : filter.sortBy,
      });
      return;
    }
    onUpdateFilter({
      themes: nextThemes,
      rippleHookKey: null,
      sortBy: filter.sortBy === 'edhrec' ? 'synergy' : filter.sortBy,
    });
  };

  const addRippleTheme = (rawOrId: string) => {
    const resolved = rawOrId.startsWith('tribe:') || rawOrId.startsWith('custom:')
      ? rawOrId
      : resolveCanonicalThemeInput(rawOrId);
    if (!resolved) return;
    if (!filter.themes.includes(resolved)) {
      applyNextThemes([...filter.themes, resolved]);
    }
    setRippleInput('');
  };

  const toggleTheme = (themeId: string) => {
    const exists = filter.themes.includes(themeId);
    const next = exists
      ? filter.themes.filter((t) => t !== themeId)
      : [...filter.themes, themeId];
    applyNextThemes(next);
  };

  const togglePresetChip = (chipThemes: readonly string[]) => {
    const allPresent = chipThemes.every((id) => filter.themes.includes(id));
    if (allPresent) {
      applyNextThemes(filter.themes.filter((id) => !chipThemes.includes(id)));
    } else {
      const merged = [...filter.themes];
      for (const id of chipThemes) {
        if (!merged.includes(id)) merged.push(id);
      }
      applyNextThemes(merged);
    }
  };

  const clearAllRippleThemes = () => {
    setRippleInput('');
    onUpdateFilter({
      themes: [],
      themeQuery: '',
      rippleSeedIds: [],
      rippleMode: 'all',
      rippleHookKey: null,
      excludeCardIds: [],
      sortBy: filter.sortBy === 'synergy' ? 'edhrec' : filter.sortBy,
    });
  };

  const toggleCardType = (typeName: string) => {
    const exists = filter.cardTypes.includes(typeName);
    const next = exists
      ? filter.cardTypes.filter((t) => t !== typeName)
      : [...filter.cardTypes, typeName];
    onUpdateFilter({ cardTypes: next });
  };

  const toggleRarity = (rarity: CardRarity) => {
    const exists = filter.rarities.includes(rarity);
    const next = exists
      ? filter.rarities.filter((r) => r !== rarity)
      : [...filter.rarities, rarity];
    onUpdateFilter({ rarities: next });
  };

  const addSubtype = useCallback(
    (rawSubtype: string) => {
      const clean = rawSubtype.trim();
      if (!clean) return;
      if (!filter.subtypes.some((s) => s.toLowerCase() === clean.toLowerCase())) {
        onUpdateFilter({ subtypes: [...filter.subtypes, clean] });
      }
    },
    [filter.subtypes, onUpdateFilter],
  );

  const removeSubtype = (sub: string) => {
    const next = filter.subtypes.filter((s) => s !== sub);
    onUpdateFilter({
      subtypes: next,
      ...(next.length === 0 ? { subtypeMatchMode: 'or' } : {}),
    });
  };

  const subtypeMatchMode: SubtypeMatchMode = filter.subtypeMatchMode ?? 'or';
  const selectedKeywords = filter.keywords ?? [];
  const keywordMatchMode: KeywordMatchMode = filter.keywordMatchMode ?? 'or';
  const selectedProducedMana = filter.producedMana ?? [];
  const selectedSupertypeLayouts = filter.supertypeLayouts ?? [];
  const activeAdvancedCount = countActiveAdvancedFilters(filter);

  const addKeyword = useCallback(
    (rawKeyword: string) => {
      const clean = rawKeyword.trim();
      if (!clean) return;
      if (!selectedKeywords.some((k) => k.toLowerCase() === clean.toLowerCase())) {
        onUpdateFilter({ keywords: [...selectedKeywords, clean] });
      }
    },
    [selectedKeywords, onUpdateFilter],
  );

  const removeKeyword = (kw: string) => {
    const next = selectedKeywords.filter((k) => k !== kw);
    onUpdateFilter({
      keywords: next,
      ...(next.length === 0 ? { keywordMatchMode: 'or' } : {}),
    });
  };

  const toggleProducedMana = (symbol: ManaProducedSymbol) => {
    const exists = selectedProducedMana.includes(symbol);
    const next = exists
      ? selectedProducedMana.filter((s) => s !== symbol)
      : MANA_PRODUCED_SYMBOLS.filter(
          (s) => s === symbol || selectedProducedMana.includes(s),
        );
    onUpdateFilter({ producedMana: next });
  };

  const toggleSupertypeLayout = (id: SupertypeLayoutFilter) => {
    const exists = selectedSupertypeLayouts.includes(id);
    const next = exists
      ? selectedSupertypeLayouts.filter((item) => item !== id)
      : [...selectedSupertypeLayouts, id];
    onUpdateFilter({ supertypeLayouts: next });
  };

  const parseStatInput = (raw: string): number | null => {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const canPair = commanders.length === 1 && canHaveSecondCommander(commanders[0]!);
  const commanderIdentity = getCombinedColorIdentity(commanders);

  const sidebarContent = (
    <div className="sidebar-scroll flex h-full flex-col gap-4 overflow-y-auto overscroll-contain p-4 text-xs">
      {/* Mobile Drawer Header */}
      <div className="flex items-center justify-between border-b border-slate-800 pb-2 lg:hidden">
        <span className="text-sm font-bold text-slate-100">Filters &amp; Ripple</span>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close filters"
          className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 1. Commander Color Identity & Card Colors */}
      <section className="space-y-2" data-filter-section="color-identity">
        <div className="flex items-center justify-between gap-2">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setColorTab('identity')}
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                colorTab === 'identity'
                  ? 'bg-slate-800 text-amber-200'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Identity Lock
            </button>
            <button
              type="button"
              onClick={() => setColorTab('colors')}
              className={`rounded-md px-2 py-0.5 font-medium transition ${
                colorTab === 'colors'
                  ? 'bg-slate-800 text-sky-200'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Card Colors
            </button>
          </div>

          {colorTab === 'identity' && filter.colorIdentity !== null && (
            <button
              type="button"
              onClick={() => onUpdateFilter({ colorIdentity: null })}
              className="text-[11px] text-slate-400 underline hover:text-slate-200"
            >
              Unlock
            </button>
          )}
        </div>

        {colorTab === 'identity' ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {MANA_COLOR_CONFIG.map((c) => (
                <ManaFilterButton
                  key={c.code}
                  symbol={c.code}
                  label={`${c.name} (${c.code})`}
                  active={filter.colorIdentity?.includes(c.code) ?? false}
                  activeRingClass="ring-amber-400"
                  onClick={() => toggleColorIdentity(c.code)}
                />
              ))}
              <ManaFilterButton
                symbol="C"
                label="Colorless Identity Only (C)"
                active={filter.colorIdentity !== null && filter.colorIdentity.length === 0}
                activeRingClass="ring-amber-400"
                onClick={() =>
                  onUpdateFilter({
                    colorIdentity:
                      filter.colorIdentity !== null && filter.colorIdentity.length === 0
                        ? null
                        : [],
                  })
                }
              />
            </div>

            {commanders.length > 0 && (
              <button
                type="button"
                onClick={() => onUpdateFilter({ colorIdentity: commanderIdentity })}
                className="inline-flex items-center gap-1.5 text-[11px] text-amber-300/90 hover:text-amber-200"
              >
                <Crown className="h-3 w-3 shrink-0" />
                <span>Sync lock to active Commander</span>
                <ColorIdentityBadges colors={commanderIdentity} size="xs" />
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              {MANA_COLOR_CONFIG.map((c) => (
                <ManaFilterButton
                  key={c.code}
                  symbol={c.code}
                  label={`${c.name} (${c.code})`}
                  active={!filter.colorlessOnly && filter.colors.includes(c.code)}
                  activeRingClass="ring-sky-400"
                  onClick={() => toggleCardColor(c.code)}
                />
              ))}
              <ManaFilterButton
                symbol="C"
                label="Colorless Only (C)"
                active={filter.colorlessOnly}
                activeRingClass="ring-sky-400"
                onClick={() =>
                  onUpdateFilter({
                    colorlessOnly: !filter.colorlessOnly,
                    colors: [],
                  })
                }
              />
            </div>

            <select
              aria-label="Color match mode"
              value={filter.colorMatchMode}
              onChange={(e) =>
                onUpdateFilter({ colorMatchMode: e.target.value as ColorMatchMode })
              }
              className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-slate-200"
            >
              <option value="include">Includes selected colors</option>
              <option value="exact">Exact colors only</option>
              <option value="at-most">At most selected colors</option>
            </select>
          </div>
        )}
      </section>

      {/* 2. Mana Value Quick Pills */}
      <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="mana-value">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Mana Value
          </h2>
          <div className="inline-flex rounded-md border border-slate-800 bg-slate-950 p-0.5 text-[10px]">
            {(['<=', '=', '>='] as const).map((op) => (
              <button
                key={op}
                type="button"
                aria-pressed={filter.cmcOperator === op}
                title={
                  op === '<='
                    ? 'Less than or equal to'
                    : op === '>='
                      ? 'Greater than or equal to'
                      : 'Exact match (select multiple)'
                }
                onClick={() => {
                  const patch = getCmcOperatorChangePatch(filter, op as CmcOperator);
                  if (Object.keys(patch).length > 0) {
                    onUpdateFilter(patch);
                  }
                }}
                className={`rounded px-1.5 py-0.5 font-mono transition ${
                  filter.cmcOperator === op
                    ? 'bg-amber-500/20 font-bold text-amber-200'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {op === '<=' ? '≤' : op === '>=' ? '≥' : '='}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-7 gap-1">
          {CMC_QUICK_PILLS.map((pill) => {
            const active = isCmcPillActive(filter, pill.value);
            const highlighted = isCmcPillHighlighted(filter, pill.value);
            return (
              <button
                key={pill.label}
                type="button"
                aria-pressed={active}
                onClick={() => onUpdateFilter(getCmcPillClickPatch(filter, pill))}
                className={`rounded-md border py-1 text-center font-mono text-[11px] transition ${
                  highlighted
                    ? 'border-amber-400 bg-amber-500/25 font-bold text-amber-100'
                    : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-600'
                }`}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        {filter.cmcOperator === '=' && (
          <div className="flex items-center justify-between text-[10px] text-slate-400">
            <span>Select any combination</span>
            {getSelectedEqualCmcValues(filter).length > 0 && (
              <button
                type="button"
                onClick={() => onUpdateFilter({ cmcValue: null, cmcValues: [] })}
                className="text-slate-400 transition hover:text-slate-200"
              >
                Clear
              </button>
            )}
          </div>
        )}
      </section>

      {/* 3. Rarity */}
      <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="rarity">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Rarity
          </h2>
          {filter.rarities.length > 0 && (
            <button
              type="button"
              onClick={() => onUpdateFilter({ rarities: [] })}
              className="text-[11px] text-slate-400 hover:text-slate-200"
            >
              Clear
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          {RARITY_METADATA.map((rarity) => {
            const active = filter.rarities.includes(rarity.id);
            return (
              <button
                key={rarity.id}
                type="button"
                aria-pressed={active}
                onClick={() => toggleRarity(rarity.id)}
                className={`rounded-md border px-2 py-1 text-center text-[11px] transition ${
                  active
                    ? rarity.activeClass
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                }`}
              >
                {rarity.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* 4. Card Types & Tribal Subtype Selector */}
      <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="card-types">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Card Types &amp; Subtypes
        </h2>
        <div className="flex flex-wrap gap-1">
          {CARD_TYPE_OPTIONS.map((typeName) => {
            const active = filter.cardTypes.includes(typeName);
            return (
              <button
                key={typeName}
                type="button"
                onClick={() => toggleCardType(typeName)}
                className={`rounded-md border px-2 py-0.5 text-[11px] transition ${
                  active
                    ? 'border-amber-400/70 bg-amber-500/20 font-medium text-amber-100'
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                }`}
              >
                {typeName}
              </button>
            );
          })}
        </div>

        {/* Subtype autocomplete */}
        <SubtypeAutocomplete
          availableSubtypes={availableSubtypes}
          selectedSubtypes={filter.subtypes}
          onAddSubtype={addSubtype}
        />

        {filter.subtypes.length >= 2 && (
          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-slate-400">Match</span>
            <div
              role="group"
              aria-label="Subtype match mode"
              data-testid="subtype-match-mode-toggle"
              className="inline-flex rounded-md border border-slate-800 bg-slate-950 p-0.5 text-[10px]"
            >
              {(
                [
                  {
                    id: 'or',
                    label: 'Any',
                    title: 'Match cards with at least one selected subtype (OR)',
                  },
                  {
                    id: 'and',
                    label: 'All',
                    title: 'Match cards that have every selected subtype (AND)',
                  },
                ] as const
              ).map((opt) => {
                const active = subtypeMatchMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    title={opt.title}
                    onClick={() => onUpdateFilter({ subtypeMatchMode: opt.id })}
                    className={`rounded px-2 py-0.5 font-medium transition ${
                      active
                        ? 'bg-amber-500/20 font-semibold text-amber-200'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {filter.subtypes.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {filter.subtypes.map((sub) => (
              <span
                key={sub}
                className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-200"
              >
                {sub}
                <button
                  type="button"
                  onClick={() => removeSubtype(sub)}
                  aria-label={`Remove subtype ${sub}`}
                  className="hover:text-white"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {filter.subtypes.length >= 2 && subtypeMatchMode === 'and' && (
          <p className="text-[10px] text-slate-400">
            {filter.subtypes.length === 2
              ? `Must have both ${filter.subtypes[0]} and ${filter.subtypes[1]}`
              : `Must have all ${filter.subtypes.length} selected subtypes`}
          </p>
        )}
      </section>

      {/* 5. Functional Roles */}
      <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="functional-roles">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Functional Roles
        </h2>
        <div className="flex flex-wrap gap-1.5">
          {ROLE_METADATA.map((role) => {
            const active = filter.roles.includes(role.id);
            return (
              <button
                key={role.id}
                type="button"
                onClick={() => toggleRole(role.id)}
                title={role.shortDescription}
                className={`rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                  active
                    ? role.badgeClass
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                }`}
              >
                {role.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* 6. Budget */}
      <section className="space-y-2.5 border-t border-slate-800/80 pt-3" data-filter-section="budget">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          Budget
        </h2>

        <div className="flex flex-wrap gap-1">
          {BUDGET_PRESETS.map((preset) => {
            const active = filter.maxPriceUsd === preset.value;
            return (
              <button
                key={preset.value}
                type="button"
                onClick={() =>
                  onUpdateFilter({ maxPriceUsd: active ? null : preset.value })
                }
                className={`rounded-md border px-2 py-0.5 font-mono text-[11px] transition ${
                  active
                    ? 'border-emerald-400 bg-emerald-500/20 font-semibold text-emerald-200'
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-600'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        <label className="flex items-center justify-between gap-2 text-slate-300">
          <span>Custom Max USD:</span>
          <input
            type="number"
            min={0}
            step={0.5}
            value={filter.maxPriceUsd ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              onUpdateFilter({ maxPriceUsd: v === '' ? null : Number(v) });
            }}
            placeholder="Any"
            className="w-20 rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-right font-mono text-slate-100 placeholder-slate-500"
          />
        </label>
      </section>

      {/* 7. Ripple Themes & Mechanics */}
      <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="ripple-themes">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-violet-300">
            <Waves className="h-3.5 w-3.5" />
            Ripple Themes &amp; Mechanics
          </h2>
          {(filter.themes.length > 0 || filter.themeQuery) && (
            <button
              type="button"
              onClick={clearAllRippleThemes}
              className="text-[11px] text-slate-400 hover:text-slate-200"
            >
              Clear
            </button>
          )}
        </div>

        <div className="relative">
          <input
            type="text"
            value={rippleInput}
            onFocus={() => setRippleFocused(true)}
            onBlur={() => setTimeout(() => setRippleFocused(false), 150)}
            onChange={(e) => setRippleInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && rippleInput.trim()) {
                e.preventDefault();
                addRippleTheme(rippleInput);
              }
            }}
            placeholder='Add mechanic, tribe, or keyword (Enter)'
            aria-label="Add Ripple theme, tribe, or keyword"
            className="w-full rounded-lg border border-violet-500/40 bg-slate-950 px-2.5 py-1.5 pr-7 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-violet-400"
          />
          {rippleInput && (
            <button
              type="button"
              onClick={() => setRippleInput('')}
              aria-label="Clear theme input"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}

          {rippleFocused && (rippleSuggestions.length > 0 || rippleInput.trim().length >= 2) && (
            <div className="absolute left-0 right-0 top-full z-20 mt-1 max-h-48 overflow-y-auto rounded-lg border border-violet-500/40 bg-slate-900 p-1 shadow-xl">
              {rippleSuggestions.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    addRippleTheme(item.id);
                  }}
                  className="flex w-full items-center justify-between rounded px-2 py-1 text-left text-xs text-slate-200 hover:bg-violet-500/20 hover:text-violet-100"
                >
                  <span>{item.label}</span>
                  <span className="text-[10px] text-slate-400">{item.kind}</span>
                </button>
              ))}
              {rippleInput.trim().length >= 2 &&
                !rippleSuggestions.some(
                  (s) => s.label.toLowerCase() === rippleInput.trim().toLowerCase(),
                ) && (
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      addRippleTheme(rippleInput);
                    }}
                    className="flex w-full items-center justify-between rounded border-t border-slate-800 px-2 py-1 text-left text-xs text-violet-200 hover:bg-violet-500/20"
                  >
                    <span>Add &ldquo;{rippleInput.trim()}&rdquo;</span>
                    <span className="text-[10px] text-violet-400">Custom</span>
                  </button>
                )}
            </div>
          )}
        </div>

        {filter.themes.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {filter.themes.map((themeId) => {
              const label = formatRippleThemeLabel(themeId);
              return (
                <span
                  key={themeId}
                  className="inline-flex items-center gap-1 rounded-md border border-violet-400/50 bg-violet-500/20 px-2 py-0.5 text-[11px] font-medium text-violet-100"
                >
                  {label}
                  <button
                    type="button"
                    onClick={() => toggleTheme(themeId)}
                    aria-label={`Remove ${label} theme`}
                    className="hover:text-white"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap gap-1">
          {PRESET_THEME_CHIPS.map((chip) => {
            const active =
              chip.themes.length > 0 &&
              chip.themes.every((id) => filter.themes.includes(id));
            return (
              <button
                key={chip.label}
                type="button"
                onClick={() => togglePresetChip(chip.themes)}
                className={`rounded-full border px-2 py-0.5 text-[11px] transition ${
                  active
                    ? 'border-violet-400 bg-violet-500/25 text-violet-100'
                    : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-violet-400/50'
                }`}
              >
                {chip.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setShowAllMechanics((v) => !v)}
          className="flex w-full items-center justify-between rounded-lg border border-slate-800 bg-slate-950/50 px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:border-slate-700 hover:text-white"
        >
          <span className="flex items-center gap-1.5">
            Browse All Mechanics
            {filter.themes.length > 0 && (
              <span className="rounded bg-violet-500/25 px-1.5 text-[10px] text-violet-200">
                {filter.themes.length}
              </span>
            )}
          </span>
          {showAllMechanics ? (
            <ChevronDown className="h-3.5 w-3.5" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5" />
          )}
        </button>

        {showAllMechanics && (
          <div className="max-h-60 space-y-2.5 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/80 p-2.5">
            {THEME_CATEGORIES.map((group) => (
              <div key={group.category} className="space-y-1">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {group.category}
                </p>
                <div className="flex flex-wrap gap-1">
                  {group.themes.map((theme) => {
                    const active = filter.themes.includes(theme.id);
                    return (
                      <button
                        key={theme.id}
                        type="button"
                        onClick={() => toggleTheme(theme.id)}
                        className={`rounded border px-1.5 py-0.5 text-[10px] transition ${
                          active
                            ? 'border-violet-400 bg-violet-500/25 font-semibold text-violet-100'
                            : 'border-slate-800 bg-slate-900 text-slate-300 hover:border-slate-600'
                        }`}
                      >
                        {theme.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* 8. Collections */}
      {collections.length > 0 && (
        <section className="space-y-2 border-t border-slate-800/80 pt-3" data-filter-section="collections">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <BookMarked className="h-3.5 w-3.5 text-amber-400" />
              Collections
            </h2>
            {(filter.collectionFilterMode ?? 'off') !== 'off' && (
              <button
                type="button"
                onClick={() =>
                  onUpdateFilter({ collectionFilterMode: 'off', collectionIds: [] })
                }
                className="text-[10px] font-medium text-amber-300 hover:text-amber-200"
              >
                Clear
              </button>
            )}
          </div>

          <div className="grid grid-cols-3 gap-1 rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
            {(
              [
                { id: 'off', label: 'Any' },
                { id: 'in', label: 'In Binder' },
                { id: 'not-in', label: 'Missing' },
              ] as ReadonlyArray<{ id: CollectionFilterMode; label: string }>
            ).map((opt) => {
              const active = (filter.collectionFilterMode ?? 'off') === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    if (opt.id === 'off') {
                      onUpdateFilter({ collectionFilterMode: 'off', collectionIds: [] });
                    } else {
                      const currentIds = filter.collectionIds ?? [];
                      onUpdateFilter({
                        collectionFilterMode: opt.id,
                        collectionIds:
                          currentIds.length > 0 ? currentIds : [ALL_OWNED_COLLECTION_ID],
                      });
                    }
                  }}
                  className={`rounded-md py-1 font-semibold transition ${
                    active
                      ? 'bg-amber-500/20 text-amber-200'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {(filter.collectionFilterMode ?? 'off') !== 'off' && (
            <div className="space-y-1 pt-0.5 text-[11px]">
              <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-2 py-1 text-slate-200">
                <span className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={(filter.collectionIds ?? []).includes(ALL_OWNED_COLLECTION_ID)}
                    onChange={(e) => {
                      if (e.target.checked) {
                        onUpdateFilter({ collectionIds: [ALL_OWNED_COLLECTION_ID] });
                      } else {
                        const firstId = collections[0]?.id;
                        onUpdateFilter({
                          collectionIds: firstId ? [firstId] : [],
                          collectionFilterMode: firstId ? filter.collectionFilterMode : 'off',
                        });
                      }
                    }}
                    className="h-3.5 w-3.5 rounded accent-amber-400"
                  />
                  <span className="font-semibold">All Owned</span>
                </span>
              </label>

              {collections.map((col) => {
                const selectedIds = filter.collectionIds ?? [];
                const checked = selectedIds.includes(col.id);
                return (
                  <label
                    key={col.id}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 text-slate-300 hover:bg-slate-800/40"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const withoutAll = selectedIds.filter(
                            (id) => id !== ALL_OWNED_COLLECTION_ID,
                          );
                          const next = e.target.checked
                            ? [...withoutAll, col.id]
                            : withoutAll.filter((id) => id !== col.id);
                          onUpdateFilter({
                            collectionIds: next,
                            collectionFilterMode:
                              next.length === 0 ? 'off' : filter.collectionFilterMode,
                          });
                        }}
                        className="h-3.5 w-3.5 rounded accent-amber-400"
                      />
                      <span className="truncate">{col.name}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[10px] text-slate-500">
                      {col.totalCards}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 9. Advanced Filters (Collapsible) */}
      <section className="space-y-2.5 border-t border-slate-800/80 pt-3" data-filter-section="advanced-filters">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            data-testid="advanced-filters-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}
            className={`flex flex-1 items-center justify-between rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition ${
              advancedOpen || activeAdvancedCount > 0
                ? 'border-amber-400/50 bg-amber-500/10 text-amber-100 hover:border-amber-400/70'
                : 'border-slate-800 bg-slate-950/60 text-slate-200 hover:border-slate-700 hover:text-white'
            }`}
          >
            <span className="flex items-center gap-1.5">
              <SlidersHorizontal className="h-3.5 w-3.5 text-amber-400" />
              <span>Advanced Filters</span>
              {activeAdvancedCount > 0 && (
                <span
                  data-testid="advanced-filters-active-count"
                  className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-slate-950"
                >
                  {activeAdvancedCount}
                </span>
              )}
            </span>
            {advancedOpen ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>

          {activeAdvancedCount > 0 && (
            <button
              type="button"
              onClick={() => onUpdateFilter(CLEAR_ADVANCED_FILTERS_PATCH)}
              className="shrink-0 rounded-lg border border-slate-800 bg-slate-950/60 px-2 py-1.5 text-[10px] font-medium text-slate-400 transition hover:border-slate-600 hover:text-slate-200"
            >
              Clear
            </button>
          )}
        </div>

        {advancedOpen && (
          <div
            data-testid="advanced-filters-panel"
            className="space-y-3.5 rounded-lg border border-slate-800/90 bg-slate-950/55 p-3"
          >
            {/* Power & Toughness */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Power &amp; Toughness
                </h3>
                {(filter.powerMin !== null && filter.powerMin !== undefined) ||
                (filter.powerMax !== null && filter.powerMax !== undefined) ||
                (filter.toughnessMin !== null && filter.toughnessMin !== undefined) ||
                (filter.toughnessMax !== null && filter.toughnessMax !== undefined) ? (
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateFilter({
                        powerMin: null,
                        powerMax: null,
                        toughnessMin: null,
                        toughnessMax: null,
                      })
                    }
                    className="text-[10px] text-slate-400 hover:text-slate-200"
                  >
                    Clear
                  </button>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <div className="grid grid-cols-[64px_1fr_auto_1fr] items-center gap-1.5">
                  <span className="text-[11px] text-slate-300">Power</span>
                  <input
                    type="number"
                    step={1}
                    aria-label="Minimum power"
                    placeholder="Min"
                    value={filter.powerMin ?? ''}
                    onChange={(e) =>
                      onUpdateFilter({ powerMin: parseStatInput(e.target.value) })
                    }
                    className="w-full rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-center font-mono text-[11px] text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
                  />
                  <span className="text-slate-500">–</span>
                  <input
                    type="number"
                    step={1}
                    aria-label="Maximum power"
                    placeholder="Max"
                    value={filter.powerMax ?? ''}
                    onChange={(e) =>
                      onUpdateFilter({ powerMax: parseStatInput(e.target.value) })
                    }
                    className="w-full rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-center font-mono text-[11px] text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
                  />
                </div>

                <div className="grid grid-cols-[64px_1fr_auto_1fr] items-center gap-1.5">
                  <span className="text-[11px] text-slate-300">Toughness</span>
                  <input
                    type="number"
                    step={1}
                    aria-label="Minimum toughness"
                    placeholder="Min"
                    value={filter.toughnessMin ?? ''}
                    onChange={(e) =>
                      onUpdateFilter({ toughnessMin: parseStatInput(e.target.value) })
                    }
                    className="w-full rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-center font-mono text-[11px] text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
                  />
                  <span className="text-slate-500">–</span>
                  <input
                    type="number"
                    step={1}
                    aria-label="Maximum toughness"
                    placeholder="Max"
                    value={filter.toughnessMax ?? ''}
                    onChange={(e) =>
                      onUpdateFilter({ toughnessMax: parseStatInput(e.target.value) })
                    }
                    className="w-full rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-center font-mono text-[11px] text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
                  />
                </div>
              </div>
            </div>

            {/* Keywords */}
            <div className="space-y-2 border-t border-slate-800/70 pt-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Keywords
                </h3>
                {selectedKeywords.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onUpdateFilter({ keywords: [], keywordMatchMode: 'or' })}
                    className="text-[10px] text-slate-400 hover:text-slate-200"
                  >
                    Clear
                  </button>
                )}
              </div>

              <KeywordAutocomplete
                availableKeywords={availableKeywords}
                selectedKeywords={selectedKeywords}
                onAddKeyword={addKeyword}
              />

              {selectedKeywords.length >= 2 && (
                <div className="flex items-center justify-between gap-2 pt-0.5">
                  <span className="text-[11px] text-slate-400">Match</span>
                  <div
                    role="group"
                    aria-label="Keyword match mode"
                    data-testid="keyword-match-mode-toggle"
                    className="inline-flex rounded-md border border-slate-800 bg-slate-950 p-0.5 text-[10px]"
                  >
                    {(
                      [
                        {
                          id: 'or',
                          label: 'Any',
                          title: 'Match cards with at least one selected keyword (OR)',
                        },
                        {
                          id: 'and',
                          label: 'All',
                          title: 'Match cards that have every selected keyword (AND)',
                        },
                      ] as const
                    ).map((opt) => {
                      const active = keywordMatchMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={active}
                          title={opt.title}
                          onClick={() => onUpdateFilter({ keywordMatchMode: opt.id })}
                          className={`rounded px-2 py-0.5 font-medium transition ${
                            active
                              ? 'bg-amber-500/20 font-semibold text-amber-200'
                              : 'text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {selectedKeywords.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {selectedKeywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[11px] text-sky-200"
                    >
                      {kw}
                      <button
                        type="button"
                        onClick={() => removeKeyword(kw)}
                        aria-label={`Remove keyword ${kw}`}
                        className="hover:text-white"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Mana Produced */}
            <div className="space-y-2 border-t border-slate-800/70 pt-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Mana Produced
                </h3>
                {selectedProducedMana.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onUpdateFilter({ producedMana: [] })}
                    className="text-[10px] text-slate-400 hover:text-slate-200"
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {MANA_COLOR_CONFIG.map((c) => (
                  <ManaFilterButton
                    key={`pm-${c.code}`}
                    symbol={c.code}
                    label={`Produces ${c.name} (${c.code})`}
                    active={selectedProducedMana.includes(c.code)}
                    activeRingClass="ring-emerald-400"
                    onClick={() => toggleProducedMana(c.code)}
                  />
                ))}
                <ManaFilterButton
                  symbol="C"
                  label="Produces Colorless (C)"
                  active={selectedProducedMana.includes('C')}
                  activeRingClass="ring-emerald-400"
                  onClick={() => toggleProducedMana('C')}
                />
              </div>

              {selectedProducedMana.length >= 2 && (
                <p className="text-[10px] text-slate-400">
                  Must produce all selected mana types
                </p>
              )}
            </div>

            {/* Supertypes & Layouts */}
            <div className="space-y-2 border-t border-slate-800/70 pt-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Supertypes &amp; Layouts
                </h3>
                {selectedSupertypeLayouts.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onUpdateFilter({ supertypeLayouts: [] })}
                    className="text-[10px] text-slate-400 hover:text-slate-200"
                  >
                    Clear
                  </button>
                )}
              </div>

              <div className="flex flex-wrap gap-1.5">
                {SUPERTYPE_LAYOUT_METADATA.map((item) => {
                  const active = selectedSupertypeLayouts.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      title={item.description}
                      onClick={() => toggleSupertypeLayout(item.id)}
                      className={`rounded-md border px-2 py-0.5 text-[11px] transition ${
                        active
                          ? 'border-amber-400/70 bg-amber-500/20 font-medium text-amber-100'
                          : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Commander & Pairing Mechanics */}
            <div className="space-y-2.5 border-t border-slate-800/70 pt-3">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Commander &amp; Pairing
                </h3>
                {(filter.commanderOnly || filter.partnerType) && (
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateFilter({ commanderOnly: false, partnerType: null })
                    }
                    className="text-[10px] text-slate-400 hover:text-slate-200"
                  >
                    Clear
                  </button>
                )}
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-slate-200">
                <input
                  type="checkbox"
                  checked={filter.commanderOnly}
                  onChange={(e) => onUpdateFilter({ commanderOnly: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border-slate-700 bg-slate-950 accent-amber-400"
                />
                <span>Eligible Commanders Only</span>
              </label>

              <select
                aria-label="Partner mechanic filter"
                value={filter.partnerType ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  onUpdateFilter({
                    partnerType: val === '' ? null : (val as PartnerCategory),
                    commanderOnly: val !== '' ? true : filter.commanderOnly,
                  });
                }}
                className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2 py-1.5 text-xs text-slate-200"
              >
                <option value="">Any Pairing Mechanic</option>
                {(Object.entries(PARTNER_TYPE_LABELS) as [PartnerCategory, string][]).map(
                  ([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ),
                )}
              </select>

              {canPair && (
                <button
                  type="button"
                  onClick={onFindPartner}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 font-medium text-amber-200 transition hover:bg-amber-500/25"
                >
                  <Users className="h-3.5 w-3.5" />
                  Find Legal Partner for {commanders[0]!.name.split(',')[0]}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Reset All */}
      <div className="mt-auto border-t border-slate-800/80 pt-3">
        <button
          type="button"
          onClick={onResetFilters}
          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-medium text-slate-300 transition hover:border-slate-500 hover:text-white"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Reset All Filters
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Sticky Sidebar */}
      <aside
        data-testid="catalog-desktop-sidebar"
        className="hidden w-72 shrink-0 border-r border-slate-800/80 bg-slate-900/40 lg:sticky lg:top-[var(--app-header-height,106px)] lg:block lg:h-[calc(100dvh-var(--app-header-height,106px))] xl:top-[var(--app-header-height,57px)] xl:h-[calc(100dvh-var(--app-header-height,57px))]"
      >
        {sidebarContent}
      </aside>

      {/* Mobile Slide-Over Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex overscroll-contain lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/75 backdrop-blur-xs"
            onClick={onCloseMobile}
          />
          <aside className="relative z-10 h-full w-80 max-w-[85vw] overscroll-contain border-r border-slate-800 bg-slate-900 shadow-2xl">
            {sidebarContent}
          </aside>
        </div>
      )}
    </>
  );
}
