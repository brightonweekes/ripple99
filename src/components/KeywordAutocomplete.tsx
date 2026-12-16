import { X } from 'lucide-react';
import { memo, useEffect, useId, useMemo, useReducer, useRef } from 'react';
import { POPULAR_KEYWORDS } from '../config/searchConfig.js';
import {
  buildSubtypeSearchIndex,
  querySubtypeSuggestions,
  resolveCanonicalSubtype,
} from '../search/subtypeAutocomplete.js';
import {
  createInitialSubtypeInputState,
  resolveSubtypeEnterSelection,
  subtypeInputReducer,
} from './SubtypeAutocomplete.js';

export interface KeywordAutocompleteProps {
  availableKeywords?: readonly string[];
  selectedKeywords: readonly string[];
  onAddKeyword: (keyword: string) => void;
  /** Optional test hook for initial input state (unused in production). */
  initialInput?: string;
  /** Optional test hook for initial focused state (unused in production). */
  initialOpen?: boolean;
}

export const KeywordAutocomplete = memo(function KeywordAutocomplete({
  availableKeywords,
  selectedKeywords,
  onAddKeyword,
  initialInput = '',
  initialOpen = false,
}: KeywordAutocompleteProps) {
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

  const hasFullCatalog = Boolean(availableKeywords && availableKeywords.length > 0);
  const sourceKeywords = hasFullCatalog ? availableKeywords! : POPULAR_KEYWORDS;

  const searchIndex = useMemo(
    () => buildSubtypeSearchIndex(sourceKeywords),
    [sourceKeywords],
  );

  const suggestions = useMemo(
    () => querySubtypeSuggestions(searchIndex, state.filterQuery, selectedKeywords),
    [searchIndex, state.filterQuery, selectedKeywords],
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

  const handleSelectKeyword = (keyword: string) => {
    cancelPendingBlur();
    const clean = keyword.trim();
    if (!clean) return;
    onAddKeyword(clean);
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
        aria-label="Add keyword filter"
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
              handleSelectKeyword(selected);
            }
          }
        }}
        placeholder="Add keyword (Flying, Flash, Ward...)"
        className="w-full rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 pr-7 text-xs text-slate-100 placeholder-slate-500 outline-none focus:border-amber-400"
      />

      {state.inputValue && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dispatch({ type: 'CLEAR' })}
          aria-label="Clear keyword input"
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
          aria-label="Matching card keywords"
          data-testid="keyword-suggestions-dropdown"
          className="absolute left-0 right-0 top-full z-20 mt-1 max-h-56 overflow-y-auto overscroll-contain rounded-lg border border-slate-700 bg-slate-900 p-1 shadow-xl [contain:layout_style]"
        >
          {visibleItems.length > 0 ? (
            visibleItems.map((kw, idx) => {
              const isHighlighted = idx === state.activeIndex;
              return (
                <button
                  key={kw}
                  id={`${listboxId}-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={isHighlighted}
                  data-option-index={idx}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectKeyword(kw);
                  }}
                  className={`block w-full rounded px-2 py-1 text-left text-xs ${
                    isHighlighted
                      ? 'bg-slate-800 text-amber-200'
                      : 'text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  {kw}
                </button>
              );
            })
          ) : (
            <div className="px-2 py-1.5 text-xs text-slate-500">No matching keywords</div>
          )}
        </div>
      )}
    </div>
  );
});
