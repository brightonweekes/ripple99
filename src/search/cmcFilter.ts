import type { CmcOperator, SearchFilter } from '../types/search.js';

export const CMC_SIX_PLUS_VALUE = 6;

export interface CmcPillDescriptor {
  label: string;
  value: number;
  forceOp?: '>=';
}

type CmcFilterSlice = Pick<SearchFilter, 'cmcOperator' | 'cmcValue'> & {
  cmcValues?: readonly number[];
};

/**
 * Returns the deduplicated, ascending-sorted list of active Mana Values
 * when the filter is in `=` multi-select mode. Falls back to `[cmcValue]`
 * for programmatic callers that set `{ cmcOperator: '=', cmcValue: n }` without `cmcValues`.
 */
export function getSelectedEqualCmcValues(filter: CmcFilterSlice): number[] {
  const raw = filter.cmcValues;
  if (raw && raw.length > 0) {
    const unique = Array.from(new Set(raw));
    unique.sort((a, b) => a - b);
    return unique;
  }
  if (filter.cmcOperator === '=' && filter.cmcValue !== null) {
    return [filter.cmcValue];
  }
  return [];
}

/**
 * Returns whether a Mana Value quick-pill is the directly selected toggle value.
 */
export function isCmcPillActive(filter: CmcFilterSlice, pillValue: number): boolean {
  if (filter.cmcOperator === '=') {
    return getSelectedEqualCmcValues(filter).includes(pillValue);
  }
  return filter.cmcValue === pillValue;
}

/**
 * Returns whether a Mana Value quick-pill should be visually highlighted.
 * - `=`: highlights each selected pill in `cmcValues`.
 * - `>=`: highlights all pills from the selected value up through `6+`.
 * - `<=`: highlights all pills from `0` up through the selected value.
 */
export function isCmcPillHighlighted(filter: CmcFilterSlice, pillValue: number): boolean {
  if (filter.cmcOperator === '=') {
    return getSelectedEqualCmcValues(filter).includes(pillValue);
  }
  if (filter.cmcValue === null) {
    return false;
  }
  if (filter.cmcOperator === '>=') {
    return pillValue >= filter.cmcValue;
  }
  if (filter.cmcOperator === '<=') {
    return pillValue <= filter.cmcValue;
  }
  return filter.cmcValue === pillValue;
}

/**
 * Computes the SearchFilter patch when the user switches the CMC operator (`<=`, `=`, `>=`).
 * Preserves active selections smoothly when moving between single-select and `=` multi-select.
 */
export function getCmcOperatorChangePatch(
  filter: CmcFilterSlice,
  nextOp: CmcOperator,
): Partial<SearchFilter> {
  if (nextOp === filter.cmcOperator) {
    return {};
  }

  if (nextOp === '=') {
    const carried =
      filter.cmcValue !== null
        ? [filter.cmcValue]
        : getSelectedEqualCmcValues(filter);
    return {
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: carried,
    };
  }

  if (filter.cmcOperator === '=') {
    const selected = getSelectedEqualCmcValues(filter);
    if (selected.length === 0) {
      return { cmcOperator: nextOp, cmcValue: null, cmcValues: [] };
    }
    const bound =
      nextOp === '<=' || nextOp === '<'
        ? Math.max(...selected)
        : Math.min(...selected);
    return {
      cmcOperator: nextOp,
      cmcValue: bound,
      cmcValues: [],
    };
  }

  return {
    cmcOperator: nextOp,
    cmcValues: [],
  };
}

/**
 * Computes the SearchFilter patch when the user clicks a Mana Value quick-pill.
 * - In `=` mode: toggles the pill in/out of `cmcValues` (including `6+`, without changing operator).
 * - In `<=` / `>=` modes: single-select toggle (preserving `6+` quick-switch to `>=` from `<=`).
 */
export function getCmcPillClickPatch(
  filter: CmcFilterSlice,
  pill: CmcPillDescriptor,
): Partial<SearchFilter> {
  if (filter.cmcOperator === '=') {
    const current = getSelectedEqualCmcValues(filter);
    const exists = current.includes(pill.value);
    const next = exists
      ? current.filter((v) => v !== pill.value)
      : [...current, pill.value].sort((a, b) => a - b);
    return {
      cmcOperator: '=',
      cmcValue: null,
      cmcValues: next,
    };
  }

  if (filter.cmcValue === pill.value) {
    return { cmcValue: null, cmcValues: [] };
  }

  if (pill.forceOp) {
    return { cmcValue: pill.value, cmcOperator: pill.forceOp, cmcValues: [] };
  }

  return { cmcValue: pill.value, cmcValues: [] };
}

/**
 * Formats selected multi-value CMC pills for chips and labels (e.g. "0, 2, 5, 6+").
 */
export function formatCmcEqualValues(values: readonly number[]): string {
  return [...values]
    .sort((a, b) => a - b)
    .map((v) => (v === CMC_SIX_PLUS_VALUE ? '6+' : String(v)))
    .join(', ');
}
