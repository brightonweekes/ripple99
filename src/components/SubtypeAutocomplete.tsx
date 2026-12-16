import { X } from 'lucide-react';
import { memo, useEffect, useId, useMemo, useReducer, useRef } from 'react';
import { POPULAR_SUBTYPES } from '../config/searchConfig.js';
import {
  buildSubtypeSearchIndex,
  querySubtypeSuggestions,
  resolveCanonicalSubtype,
} from '../search/subtypeAutocomplete.js';

export interface SubtypeInputState {
  readonly inputValue: string;
  readonly filterQuery: string;
  readonly isFocused: boolean;
  readonly activeIndex: number;
  readonly isTabCycling: boolean;
}

export type SubtypeInputAction =
  | { type: 'FOCUS' }
  | { type: 'BLUR' }
  | { type: 'CHANGE'; value: string }
  | { type: 'CLEAR' }
  | { type: 'SELECT_COMPLETE' }
  | { type: 'ESCAPE' }
  | { type: 'TAB'; items: readonly string[]; shiftKey: boolean }
  | { type: 'ARROW'; items: readonly string[]; delta: 1 | -1 };

export function createInitialSubtypeInputState(
  initialInput = '',
  initialOpen = false,
): SubtypeInputState {
  return {
    inputValue: initialInput,
    filterQuery: initialInput,
    isFocused: initialOpen,
    activeIndex: -1,
    isTabCycling: false,
  };
}

export function subtypeInputReducer(
  state: SubtypeInputState,
  action: SubtypeInputAction,
): SubtypeInputState {
  switch (action.type) {
    case 'FOCUS':
      return state.isFocused ? state : { ...state, isFocused: true };

    case 'BLUR':
      return {
        ...state,
        filterQuery: state.inputValue,
        isFocused: false,
        activeIndex: -1,
        isTabCycling: false,
      };

    case 'CHANGE':
      return {
        inputValue: action.value,
        filterQuery: action.value,
        isFocused: true,
        activeIndex: -1,
        isTabCycling: false,
      };

    case 'CLEAR':
    case 'SELECT_COMPLETE':
      return {
        ...state,
        inputValue: '',
        filterQuery: '',
        activeIndex: -1,
        isTabCycling: false,
      };

    case 'ESCAPE':
      return {
        ...state,
        filterQuery: state.inputValue,
        isFocused: false,
        activeIndex: -1,
        isTabCycling: false,
      };

    case 'TAB': {
      const len = action.items.length;
      if (!state.isFocused || state.filterQuery.trim().length === 0 || len === 0) {
        return state;
      }
      if (action.shiftKey) {
        if (!state.isTabCycling || state.activeIndex < 0) return state;
        const prevIndex = (state.activeIndex - 1 + len) % len;
        return {
          ...state,
          inputValue: action.items[prevIndex]!,
          activeIndex: prevIndex,
          isTabCycling: true,
        };
      }
      const nextIndex = state.isTabCycling
        ? state.activeIndex < 0 || state.activeIndex >= len
          ? 0
          : (state.activeIndex + 1) % len
        : state.activeIndex >= 0 && state.activeIndex < len
          ? state.activeIndex
          : 0;
      return {
        ...state,
        inputValue: action.items[nextIndex]!,
        activeIndex: nextIndex,
        isTabCycling: true,
      };
    }

    case 'ARROW': {
      const len = action.items.length;
      if (!state.isFocused || state.filterQuery.trim().length === 0 || len === 0) {
        return state;
      }
      const nextIndex =
        action.delta > 0
          ? (state.activeIndex + 1) % len
          : state.activeIndex <= 0
            ? len - 1
            : state.activeIndex - 1;
      return {
        ...state,
        inputValue: state.isTabCycling ? action.items[nextIndex]! : state.inputValue,
        activeIndex: nextIndex,
      };
    }
  }
}

export function resolveSubtypeEnterSelection(
  state: SubtypeInputState,
  visibleItems: readonly string[],
  fallbackValue = '',
): string | null {
  if (state.filterQuery.trim().length === 0 && state.inputValue.trim().length === 0) {
    return null;
  }
  if (visibleItems.length > 0) {
    if (state.activeIndex >= 0 && state.activeIndex < visibleItems.length) {
      return visibleItems[state.activeIndex]!;
    }
    return visibleItems[0]!;
  }
  const cleanFallback = fallbackValue.trim();
  return cleanFallback.length > 0 ? cleanFallback : null;
}

export interface SubtypeAutocompleteProps {
  availableSubtypes?: readonly string[];
  selectedSubtypes: readonly string[];
  onAddSubtype: (subtype: string) => void;
  /** Optional test hook for initial input state (unused in production). */
  initialInput?: string;
  /** Optional test hook for initial focused state (unused in production). */
  initialOpen?: boolean;
}

export const SubtypeAutocomplete = memo(function SubtypeAutocomplete({
  availableSubtypes,
  selectedSubtypes,
  onAddSubtype,
  initialInput = '',
  initialOpen = false,
}: SubtypeAutocompleteProps) {
  const [state, dispatch] = useReducer(
    subtypeInputReducer,
    undefined,
    () => createInitialSubtypeInputState(initialInput, initialOpen),
  );

  const listboxId = useId();
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listboxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) {
        clearTimeout(blurTimerRef.current);
      }
    };
  }, []);

  const hasFullCatalog = Boolean(availableSubtypes && availableSubtypes.length > 0);
  const sourceSubtypes = hasFullCatalog ? availableSubtypes! : POPULAR_SUBTYPES;

  const searchIndex = useMemo(
    () => buildSubtypeSearchIndex(sourceSubtypes),
    [sourceSubtypes],
  );

  const suggestions = useMemo(
    () => querySubtypeSuggestions(searchIndex, state.filterQuery, selectedSubtypes),
    [searchIndex, state.filterQuery, selectedSubtypes],
  );

  const hasTypedQuery = state.filterQuery.trim().length > 0;
  const isDropdownOpen = state.isFocused && hasTypedQuery;
  const visibleItems = suggestions.all;

  useEffect(() => {
    if (state.activeIndex < 0 || !isDropdownOpen) return;
    const optionEl = listboxRef.current?.querySelector<HTMLButtonElement>(
      `[data-option-index="${state.activeIndex}"]`,
    );
    optionEl?.scrollIntoView({ block: 'nearest' });
  }, [state.activeIndex, isDropdownOpen]);

  const cancelPendingBlur = () => {
    if (blurTimerRef.current !== null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  };

  const handleSelectSubtype = (subtype: string) => {
    cancelPendingBlur();
    const clean = subtype.trim();
    if (!clean) return;
    onAddSubtype(clean);
    dispatch({ type: 'SELECT_COMPLETE' });
  };

  const activeOptionId =
    isDropdownOpen && state.activeIndex >= 0 && state.activeIndex < visibleItems.length
      ? `${listboxId}-opt-${state.activeIndex}`
      : undefined;

  return (
    <div className="relative">
      <input
        type="text"
        role="combobox"
        aria-label="Add card subtype filter"
        aria-autocomplete="list"
        aria-expanded={isDropdownOpen}
        aria-controls={isDropdownOpen ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        value={state.inputValue}
        onFocus={() => {
          cancelPendingBlur();
          dispatch({ type: 'FOCUS' });
        }}
        onBlur={() => {
          cancelPendingBlur();
          blurTimerRef.current = setTimeout(() => {
            dispatch({ type: 'BLUR' });
            blurTimerRef.current = null;
          }, 120);
        }}
        onChange={(e) => {
          dispatch({ type: 'CHANGE', value: e.target.value });
        }}
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            if (!isDropdownOpen || visibleItems.length === 0) return;
            if (e.shiftKey && (!state.isTabCycling || state.activeIndex < 0)) return;
            e.preventDefault();
            dispatch({ type: 'TAB', items: visibleItems, shiftKey: e.shiftKey });
          } else if (e.key === 'ArrowDown') {
            if (!isDropdownOpen || visibleItems.length === 0) return;
            e.preventDefault();
            dispatch({ type: 'ARROW', items: visibleItems, delta: 1 });
          } else if (e.key === 'ArrowUp') {
            if (!isDropdownOpen || visibleItems.length === 0) return;
            e.preventDefault();
            dispatch({ type: 'ARROW', items: visibleItems, delta: -1 });
          } else if (e.key === 'Escape') {
            if (!isDropdownOpen) return;
            e.preventDefault();
            dispatch({ type: 'ESCAPE' });
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const fallback = hasFullCatalog
              ? ''
              : resolveCanonicalSubtype(searchIndex, state.inputValue);
            const selected = resolveSubtypeEnterSelection(state, visibleItems, fallback);
            if (selected) {
              handleSelectSubtype(selected);
            }
          }
        }}
        placeholder="Add tribe / subtype (Elf, Dragon, Aura...)"
        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 pr-7 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
      />

      {state.inputValue && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatch({ type: 'CLEAR' })}
          aria-label="Clear subtype input"
          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}

      {isDropdownOpen && (
        <div
          ref={listboxRef}
          id={listboxId}
          role="listbox"
          aria-label="Matching card subtypes"
          data-testid="subtype-suggestions-dropdown"
          className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-slate-700 bg-slate-900 p-1 shadow-xl [contain:layout_style]"
        >
          {visibleItems.length > 0 ? (
            visibleItems.map((sub, idx) => {
              const isHighlighted = idx === state.activeIndex;
              return (
                <button
                  key={sub}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  data-option-index={idx}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectSubtype(sub);
                  }}
                  className={`block w-full rounded px-2 py-1 text-left text-xs ${
                    isHighlighted
                      ? 'bg-slate-800 text-amber-200'
                      : 'text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  {sub}
                </button>
              );
            })
          ) : (
            <div className="px-2 py-1.5 text-xs text-slate-500">No matching subtypes</div>
          )}
        </div>
      )}
    </div>
  );
});
