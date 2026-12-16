import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ActiveFilterBar } from '../components/ActiveFilterBar.js';
import { FilterSidebar } from '../components/FilterSidebar.js';
import {
  createInitialSubtypeInputState,
  resolveSubtypeEnterSelection,
  SubtypeAutocomplete,
  subtypeInputReducer,
} from '../components/SubtypeAutocomplete.js';
import { CardSearchEngine } from '../search/searchEngine.js';
import {
  buildSubtypeSearchIndex,
  extractCatalogSubtypes,
  matchesSubtypeToken,
  querySubtypeSuggestions,
  resolveCanonicalSubtype,
  type SubtypeSearchIndex,
} from '../search/subtypeAutocomplete.js';
import type { CompactCard } from '../types/card.js';
import { DEFAULT_SEARCH_FILTER, type WorkerResponseMessage } from '../types/search.js';
import { SearchWorkerController } from '../workers/searchWorker.js';

function makeSyntheticCard(id: string, name: string, typeLine: string): CompactCard {
  return {
    id,
    oracleId: `oracle-${id}`,
    name,
    manaCost: '{2}',
    cmc: 2,
    typeLine,
    oracleText: '',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 100,
    priceUsd: 1.0,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: [],
    themes: [],
  };
}

describe('Full-Catalog Subtype Autocomplete & Whole-Token Filtering', () => {
  let realCards: CompactCard[] = [];
  let engine: CardSearchEngine;
  let allSubtypes: readonly string[] = [];
  let index: SubtypeSearchIndex = [];

  beforeAll(() => {
    const cardsPath = path.resolve(process.cwd(), 'public', 'data', 'cards.min.json');
    realCards = JSON.parse(readFileSync(cardsPath, 'utf8')) as CompactCard[];
    engine = new CardSearchEngine(realCards);
    allSubtypes = engine.getAvailableSubtypes();
    index = buildSubtypeSearchIndex(allSubtypes);
  });

  it('extracts all unique subtypes across the real Commander catalog cleanly', () => {
    expect(allSubtypes.length).toBeGreaterThan(400);

    // Core tribes, artifact/enchantment/land subtypes, multi-word, punctuated, and short subtypes
    expect(allSubtypes).toContain('Elf');
    expect(allSubtypes).toContain('Dragon');
    expect(allSubtypes).toContain('Equipment');
    expect(allSubtypes).toContain('Aura');
    expect(allSubtypes).toContain('Saga');
    expect(allSubtypes).toContain('Plains');
    expect(allSubtypes).toContain('Time Lord');
    expect(allSubtypes).toContain("Urza's");
    expect(allSubtypes).toContain('Power-Plant');
    expect(allSubtypes).toContain("C'tan");
    expect(allSubtypes).toContain('Q');
    expect(allSubtypes).toContain('Ox');
    expect(allSubtypes).toContain('Rat');

    // "Time Lord" stays combined without producing orphan "Time" or "Lord" tokens
    expect(allSubtypes).not.toContain('Time');
    expect(allSubtypes).not.toContain('Lord');

    // Supertypes and card types are excluded
    for (const nonSubtype of ['Legendary', 'Basic', 'Snow', 'Creature', 'Artifact', 'Instant', 'Sorcery']) {
      expect(allSubtypes).not.toContain(nonSubtype);
    }

    // Strictly sorted A-to-Z (case-insensitive)
    for (let i = 1; i < allSubtypes.length; i++) {
      expect(allSubtypes[i - 1]!.toLowerCase() < allSubtypes[i]!.toLowerCase()).toBe(true);
    }
  });

  it('extracts subtypes from both faces of double-faced cards', () => {
    const extracted = extractCatalogSubtypes([
      { typeLine: 'Legendary Creature — Human Wizard // Enchantment — Aura Curse' },
      { typeLine: 'Legendary Creature — Time Lord Doctor' },
      { typeLine: 'Instant' },
    ]);
    expect(extracted).toEqual(['Aura', 'Curse', 'Doctor', 'Human', 'Time Lord', 'Wizard']);
  });

  it('returns empty results for empty or whitespace-only input', () => {
    expect(querySubtypeSuggestions(index, '')).toEqual({
      startsWith: [],
      includes: [],
      all: [],
    });
    expect(querySubtypeSuggestions(index, '   \t  ')).toEqual({
      startsWith: [],
      includes: [],
      all: [],
    });
  });

  it('returns ALL startsWith matches first followed by ALL includes-only matches with zero cap', () => {
    for (const letter of ['a', 'd', 's', 'q']) {
      const res = querySubtypeSuggestions(index, letter);

      expect(res.startsWith.length).toBeGreaterThan(0);
      expect(res.all).toEqual([...res.startsWith, ...res.includes]);
      expect(new Set(res.all).size).toBe(res.all.length);

      for (const s of res.startsWith) {
        expect(s.toLowerCase().startsWith(letter)).toBe(true);
      }
      for (const s of res.includes) {
        expect(s.toLowerCase().startsWith(letter)).toBe(false);
        expect(s.toLowerCase().includes(letter)).toBe(true);
      }

      // Every single subtype in the catalog matching the letter must be present (no 8-item cap)
      const expectedTotal = allSubtypes.filter((s) => s.toLowerCase().includes(letter)).length;
      expect(res.all.length).toBe(expectedTotal);
    }

    // Specifically verify broad single-letter queries are uncapped
    const aResults = querySubtypeSuggestions(index, 'a');
    expect(aResults.all.length).toBeGreaterThan(200);
    expect(aResults.startsWith.length).toBeGreaterThan(20);
    expect(aResults.includes.length).toBeGreaterThan(150);

    // Multi-character query: "dr" starts with Dragon/Drake/Dreadnought/Druid, then includes Eldrazi/Hydra/etc.
    const drResults = querySubtypeSuggestions(index, 'dr');
    expect(drResults.startsWith).toContain('Dragon');
    expect(drResults.startsWith).toContain('Druid');
    expect(drResults.includes).toContain('Eldrazi');
    expect(drResults.includes).toContain('Hydra');
    expect(drResults.all.indexOf('Dragon')).toBeLessThan(drResults.all.indexOf('Eldrazi'));
    expect(drResults.all.indexOf('Druid')).toBeLessThan(drResults.all.indexOf('Hydra'));
  });

  it('excludes already-selected subtypes case-insensitively and resolves canonical casing', () => {
    const res = querySubtypeSuggestions(index, 'd', ['dragon', 'WIZARD']);
    expect(res.all).not.toContain('Dragon');
    expect(res.all).not.toContain('Wizard');
    expect(res.startsWith).toContain('Demon');
    expect(res.includes).toContain('Advisor');

    expect(resolveCanonicalSubtype(index, 'elf')).toBe('Elf');
    expect(resolveCanonicalSubtype(index, 'time lord')).toBe('Time Lord');
    expect(resolveCanonicalSubtype(index, 'CustomThing')).toBe('CustomThing');
    expect(resolveCanonicalSubtype(index, '   ')).toBe('');
  });

  it('executes 1,000 autocomplete queries across all catalog subtypes nearly instantaneously', () => {
    const probes = ['a', 'd', 'dr', 'dra', 's', 'el', 'q', 'lord', "urza'", '-', 'z', 'ra'];
    // Warm up
    for (const q of probes) {
      querySubtypeSuggestions(index, q);
    }

    const start = performance.now();
    let checksum = 0;
    for (let i = 0; i < 1000; i++) {
      const res = querySubtypeSuggestions(index, probes[i % probes.length]!);
      checksum += res.all.length;
    }
    const elapsedMs = performance.now() - start;

    expect(checksum).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('matches subtypes on whole-token boundaries without substring false positives', () => {
    expect(matchesSubtypeToken('human pirate', 'rat')).toBe(false);
    expect(matchesSubtypeToken('zombie rat', 'rat')).toBe(true);
    expect(matchesSubtypeToken('rat', 'rat')).toBe(true);
    expect(matchesSubtypeToken('fox', 'ox')).toBe(false);
    expect(matchesSubtypeToken('ox', 'ox')).toBe(true);
    expect(matchesSubtypeToken('time lord doctor', 'time lord')).toBe(true);
    expect(matchesSubtypeToken("urza's power-plant", 'power-plant')).toBe(true);
    expect(matchesSubtypeToken("urza's tower", 'urza')).toBe(false);
    expect(matchesSubtypeToken("urza's tower", "urza's")).toBe(true);

    // Real catalog verification across previously colliding subtypes
    const rats = engine.search({ ...DEFAULT_SEARCH_FILTER, subtypes: ['Rat'], pageSize: 500 });
    expect(rats.totalMatches).toBeGreaterThan(40);
    expect(rats.matches.some((m) => /\bpirate\b/i.test(m.card.typeLine) && !/\brat\b/i.test(m.card.typeLine))).toBe(
      false,
    );

    const oxen = engine.search({ ...DEFAULT_SEARCH_FILTER, subtypes: ['Ox'], pageSize: 200 });
    expect(oxen.totalMatches).toBeGreaterThan(5);
    expect(oxen.matches.some((m) => /\bfox\b/i.test(m.card.typeLine) && !/\box\b/i.test(m.card.typeLine))).toBe(
      false,
    );

    const qCards = engine.search({ ...DEFAULT_SEARCH_FILTER, subtypes: ['Q'], pageSize: 100 });
    expect(qCards.totalMatches).toBeGreaterThan(0);
    expect(qCards.totalMatches).toBeLessThan(20);
    expect(qCards.matches.some((m) => /equipment|squirrel/i.test(m.card.typeLine))).toBe(false);

    const timeLords = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Time Lord'],
      pageSize: 100,
    });
    expect(timeLords.totalMatches).toBeGreaterThan(10);
    for (const m of timeLords.matches) {
      expect(m.card.typeLine).toContain('Time Lord');
    }

    const urzaPw = engine.search({ ...DEFAULT_SEARCH_FILTER, subtypes: ['Urza'], pageSize: 50 });
    expect(urzaPw.totalMatches).toBeGreaterThan(0);
    expect(urzaPw.matches.some((m) => m.card.typeLine.includes("Urza's"))).toBe(false);

    const urzasLands = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ["Urza's"],
      pageSize: 50,
    });
    expect(urzasLands.totalMatches).toBeGreaterThanOrEqual(5);
  });

  it('emits CATALOG_SUBTYPES from SearchWorkerController on catalog initialization', async () => {
    const messages: WorkerResponseMessage[] = [];
    const sampleCards: CompactCard[] = [
      makeSyntheticCard('1', 'Card A', 'Creature — Elf Druid'),
      makeSyntheticCard('2', 'Card B', 'Legendary Creature — Time Lord Doctor'),
      makeSyntheticCard('3', 'Card C', 'Artifact — Equipment'),
    ];

    const controller = new SearchWorkerController(
      (msg) => messages.push(msg),
      {
        clearCache: async () => undefined,
        syncCatalog: async () => ({
          cards: sampleCards,
          fromCache: true,
          loadTimeMs: 1,
          manifest: {
            version: 'test',
            generatedAt: '2026-01-01T00:00:00Z',
            scryfallUpdatedAt: '2026-01-01T00:00:00Z',
            totalCards: sampleCards.length,
            commanderCount: 0,
            rawSizeBytes: 100,
            gzipSizeBytes: 50,
            brotliSizeBytes: 40,
            roleCounts: {
              ramp: 0,
              draw: 0,
              removal: 0,
              wipe: 0,
              tutor: 0,
              recursion: 0,
              protection: 0,
            },
            themeCounts: {},
          },
        }),
      },
    );

    await controller.initializeCatalog();

    const subtypeMsg = messages.find((m) => m.type === 'CATALOG_SUBTYPES');
    expect(subtypeMsg).toBeDefined();
    expect(subtypeMsg?.type === 'CATALOG_SUBTYPES' ? subtypeMsg.subtypes : []).toEqual([
      'Doctor',
      'Druid',
      'Elf',
      'Equipment',
      'Time Lord',
    ]);
  });

  it('renders no dropdown on click/focus with empty input, and renders all startsWith then includes seamlessly once typed', () => {
    // 1. Focused with empty input => NO dropdown rendered
    const emptyFocusedHtml = renderToStaticMarkup(
      <SubtypeAutocomplete
        availableSubtypes={allSubtypes}
        selectedSubtypes={[]}
        onAddSubtype={vi.fn()}
        initialOpen={true}
        initialInput=""
      />,
    );
    expect(emptyFocusedHtml).toContain('aria-expanded="false"');
    expect(emptyFocusedHtml).not.toContain('data-testid="subtype-suggestions-dropdown"');

    // 2. Typed first character ("d") => ALL startsWith then ALL includes, no headings
    const typedHtml = renderToStaticMarkup(
      <SubtypeAutocomplete
        availableSubtypes={allSubtypes}
        selectedSubtypes={['Dragon']}
        onAddSubtype={vi.fn()}
        initialOpen={true}
        initialInput="d"
      />,
    );
    expect(typedHtml).toContain('aria-expanded="true"');
    expect(typedHtml).toContain('data-testid="subtype-suggestions-dropdown"');
    expect(typedHtml).not.toContain('Starts with');
    expect(typedHtml).not.toContain('Contains');

    // Extract rendered option labels in DOM order
    const optionMatches = Array.from(
      typedHtml.matchAll(/role="option"[^>]*>([^<]+)<\/button>/g),
    ).map((m) => m[1]!.replace(/&#x27;/g, "'"));

    const expected = querySubtypeSuggestions(index, 'd', ['Dragon']);
    expect(optionMatches).toEqual(expected.all);
    expect(optionMatches).not.toContain('Dragon');
    expect(optionMatches.length).toBeGreaterThan(50);

    // Last startsWith appears strictly before first includes-only item
    const lastStartsWith = expected.startsWith[expected.startsWith.length - 1]!;
    const firstIncludes = expected.includes[0]!;
    expect(optionMatches.indexOf(lastStartsWith)).toBeLessThan(
      optionMatches.indexOf(firstIncludes),
    );

    // 3. Unmatched text => clean empty state
    const noMatchHtml = renderToStaticMarkup(
      <SubtypeAutocomplete
        availableSubtypes={allSubtypes}
        selectedSubtypes={[]}
        onAddSubtype={vi.fn()}
        initialOpen={true}
        initialInput="zzzxq"
      />,
    );
    expect(noMatchHtml).toContain('No matching subtypes');

    // 4. FilterSidebar renders cleanly with availableSubtypes and starts with closed dropdown
    const sidebarHtml = renderToStaticMarkup(
      <FilterSidebar
        filter={DEFAULT_SEARCH_FILTER}
        availableSubtypes={allSubtypes}
        commanders={[]}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
        onFindPartner={vi.fn()}
      />,
    );
    expect(sidebarHtml).toContain('Add card subtype filter');
    expect(sidebarHtml).not.toContain('data-testid="subtype-suggestions-dropdown"');
  });

  it('selects and autocompletes the top dropdown item on first Tab and cycles top-to-bottom on subsequent Tabs without shrinking the list', () => {
    const drItems = querySubtypeSuggestions(index, 'dr').all;
    expect(drItems.length).toBeGreaterThan(5);

    // Start focused, type "dr"
    let state = createInitialSubtypeInputState();
    state = subtypeInputReducer(state, { type: 'FOCUS' });
    state = subtypeInputReducer(state, { type: 'CHANGE', value: 'dr' });
    expect(state.inputValue).toBe('dr');
    expect(state.filterQuery).toBe('dr');
    expect(state.activeIndex).toBe(-1);

    // 1st Tab: selects and autocompletes highest value (index 0) while preserving filterQuery
    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    expect(state.activeIndex).toBe(0);
    expect(state.inputValue).toBe(drItems[0]);
    expect(state.filterQuery).toBe('dr');
    expect(state.isTabCycling).toBe(true);

    // 2nd & 3rd Tab: cycles top-to-bottom through index 1 and 2
    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    expect(state.activeIndex).toBe(1);
    expect(state.inputValue).toBe(drItems[1]);
    expect(state.filterQuery).toBe('dr');

    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    expect(state.activeIndex).toBe(2);
    expect(state.inputValue).toBe(drItems[2]);
    expect(state.filterQuery).toBe('dr');

    // Shift+Tab while cycling steps back one item
    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: true });
    expect(state.activeIndex).toBe(1);
    expect(state.inputValue).toBe(drItems[1]);

    // Cycling all the way past the bottom wraps cleanly back to the top (index 0)
    for (let step = 1; step < drItems.length; step++) {
      state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
      expect(state.activeIndex).toBe((step + 1) % drItems.length);
      expect(state.inputValue).toBe(drItems[state.activeIndex]);
    }
    expect(state.activeIndex).toBe(0);
    expect(state.inputValue).toBe(drItems[0]);

    // Typing after Tab resets cycle and filters by newly typed value
    state = subtypeInputReducer(state, { type: 'CHANGE', value: 'dra' });
    expect(state.inputValue).toBe('dra');
    expect(state.filterQuery).toBe('dra');
    expect(state.activeIndex).toBe(-1);
    expect(state.isTabCycling).toBe(false);

    // Selecting resets everything cleanly
    state = subtypeInputReducer(state, { type: 'SELECT_COMPLETE' });
    expect(state.inputValue).toBe('');
    expect(state.filterQuery).toBe('');
    expect(state.activeIndex).toBe(-1);

    // Tab on empty input is a no-op (preserves normal keyboard focus traversal)
    const emptyBefore = state;
    const emptyAfter = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    expect(emptyAfter).toBe(emptyBefore);
  });

  it('autocompletes and enters the top dropdown result on Enter when nothing is selected with Tab', () => {
    const drItems = querySubtypeSuggestions(index, 'dr').all;
    expect(drItems[0]).toBe('Dragon');

    // Type "dr" without pressing Tab => Enter selects top result ("Dragon") instead of raw "dr"
    let state = createInitialSubtypeInputState();
    state = subtypeInputReducer(state, { type: 'CHANGE', value: 'dr' });
    expect(state.activeIndex).toBe(-1);
    expect(resolveSubtypeEnterSelection(state, drItems)).toBe('Dragon');

    // After pressing Tab twice (index 1: "Drake") => Enter selects "Drake"
    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    state = subtypeInputReducer(state, { type: 'TAB', items: drItems, shiftKey: false });
    expect(state.activeIndex).toBe(1);
    expect(resolveSubtypeEnterSelection(state, drItems)).toBe(drItems[1]);

    // Empty input or no matching catalog subtypes => Enter does not add raw typo text
    const emptyState = createInitialSubtypeInputState();
    expect(resolveSubtypeEnterSelection(emptyState, drItems)).toBeNull();
    const typoState = subtypeInputReducer(emptyState, { type: 'CHANGE', value: 'zzzxq' });
    expect(resolveSubtypeEnterSelection(typoState, [])).toBeNull();
  });

  it('filters subtypes with OR ("Any") and AND ("All") across 2 and 3+ subtypes while allowing extra subtypes', () => {
    // 1. Real catalog 2-subtype OR vs AND: Elf + Cleric
    const orRes = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric'],
      subtypeMatchMode: 'or',
      pageSize: 500,
    });
    const andRes = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric'],
      subtypeMatchMode: 'and',
      pageSize: 500,
    });

    expect(andRes.totalMatches).toBeGreaterThan(0);
    expect(orRes.totalMatches).toBeGreaterThan(andRes.totalMatches);
    for (const { card } of andRes.matches) {
      expect(card.typeLine).toMatch(/\bElf\b/i);
      expect(card.typeLine).toMatch(/\bCleric\b/i);
    }

    // Verify progressive catalog cache invalidates cleanly when toggling subtypeMatchMode
    const cachedOr = engine.searchCatalogPage({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric'],
      subtypeMatchMode: 'or',
    });
    const cachedAnd = engine.searchCatalogPage({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric'],
      subtypeMatchMode: 'and',
    });
    expect(cachedAnd.totalMatches).toBe(andRes.totalMatches);
    expect(cachedOr.totalMatches).toBe(orRes.totalMatches);

    // 2. Real catalog 3-subtype AND: Forest + Island + Plains (triomes)
    const triomeAnd = engine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Forest', 'Island', 'Plains'],
      subtypeMatchMode: 'and',
      pageSize: 50,
    });
    expect(triomeAnd.totalMatches).toBeGreaterThan(0);
    for (const { card } of triomeAnd.matches) {
      expect(card.typeLine).toMatch(/\bForest\b/i);
      expect(card.typeLine).toMatch(/\bIsland\b/i);
      expect(card.typeLine).toMatch(/\bPlains\b/i);
    }

    // 3. Multi-subtype AND (3 subtypes) allows extra subtypes on the card and enforces whole tokens
    const syntheticEngine = new CardSearchEngine([
      makeSyntheticCard('exact3', 'Exact Three', 'Creature — Elf Cleric Warrior'),
      makeSyntheticCard('extra4', 'Four With Extra', 'Legendary Creature — Elf Cleric Warrior Ally'),
      makeSyntheticCard('only2a', 'Only Two A', 'Creature — Elf Cleric'),
      makeSyntheticCard('only2b', 'Only Two B', 'Creature — Elf Warrior'),
      makeSyntheticCard('only1', 'Only One', 'Creature — Cleric'),
      makeSyntheticCard('pirate', 'Human Pirate', 'Creature — Human Pirate'),
      makeSyntheticCard('humanRat', 'Human Rat', 'Creature — Human Rat'),
    ]);

    const threeAnd = syntheticEngine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric', 'Warrior'],
      subtypeMatchMode: 'and',
    });
    expect(threeAnd.matches.map((m) => m.card.id).sort()).toEqual(['exact3', 'extra4']);

    const threeOr = syntheticEngine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Elf', 'Cleric', 'Warrior'],
      subtypeMatchMode: 'or',
    });
    expect(threeOr.matches.map((m) => m.card.id).sort()).toEqual([
      'exact3',
      'extra4',
      'only1',
      'only2a',
      'only2b',
    ]);

    // Whole-token boundary check in AND mode: Human + Rat must not match Human Pirate
    const humanAndRat = syntheticEngine.search({
      ...DEFAULT_SEARCH_FILTER,
      subtypes: ['Human', 'Rat'],
      subtypeMatchMode: 'and',
    });
    expect(humanAndRat.matches.map((m) => m.card.id)).toEqual(['humanRat']);
  });

  it('progressively discloses Any/All toggle in FilterSidebar at 2+ subtypes and renders Subtypes: All chip in ActiveFilterBar', () => {
    const renderSidebarWith = (subtypes: string[], subtypeMatchMode: 'or' | 'and' = 'or') =>
      renderToStaticMarkup(
        <FilterSidebar
          filter={{ ...DEFAULT_SEARCH_FILTER, subtypes, subtypeMatchMode }}
          availableSubtypes={allSubtypes}
          commanders={[]}
          mobileOpen={false}
          onCloseMobile={vi.fn()}
          onUpdateFilter={vi.fn()}
          onResetFilters={vi.fn()}
          onFindPartner={vi.fn()}
        />,
      );

    // 0 or 1 subtype => toggle hidden
    expect(renderSidebarWith([])).not.toContain('data-testid="subtype-match-mode-toggle"');
    expect(renderSidebarWith(['Elf'])).not.toContain('data-testid="subtype-match-mode-toggle"');

    // 2 subtypes in OR mode => toggle shown with Any active, no All helper hint
    const twoOrHtml = renderSidebarWith(['Elf', 'Cleric'], 'or');
    expect(twoOrHtml).toContain('data-testid="subtype-match-mode-toggle"');
    expect(twoOrHtml).toMatch(/aria-pressed="true"[^>]*>Any</);
    expect(twoOrHtml).toMatch(/aria-pressed="false"[^>]*>All</);
    expect(twoOrHtml).not.toContain('Must have both');

    // 2 subtypes in AND mode => All active + 2-subtype micro-hint
    const twoAndHtml = renderSidebarWith(['Elf', 'Cleric'], 'and');
    expect(twoAndHtml).toMatch(/aria-pressed="false"[^>]*>Any</);
    expect(twoAndHtml).toMatch(/aria-pressed="true"[^>]*>All</);
    expect(twoAndHtml).toContain('Must have both Elf and Cleric');

    // 3 subtypes in AND mode => N-subtype micro-hint
    const threeAndHtml = renderSidebarWith(['Elf', 'Cleric', 'Warrior'], 'and');
    expect(threeAndHtml).toContain('Must have all 3 selected subtypes');

    // ActiveFilterBar: omits "Subtypes: All" in OR mode or with 1 subtype; shows it in AND mode with 2+
    const barOr = renderToStaticMarkup(
      <ActiveFilterBar
        filter={{ ...DEFAULT_SEARCH_FILTER, subtypes: ['Elf', 'Cleric'], subtypeMatchMode: 'or' }}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(barOr).toContain('Subtype: Elf');
    expect(barOr).toContain('Subtype: Cleric');
    expect(barOr).not.toContain('Subtypes: All');

    const barOneAnd = renderToStaticMarkup(
      <ActiveFilterBar
        filter={{ ...DEFAULT_SEARCH_FILTER, subtypes: ['Elf'], subtypeMatchMode: 'and' }}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(barOneAnd).not.toContain('Subtypes: All');

    const barTwoAnd = renderToStaticMarkup(
      <ActiveFilterBar
        filter={{ ...DEFAULT_SEARCH_FILTER, subtypes: ['Elf', 'Cleric'], subtypeMatchMode: 'and' }}
        searchResult={null}
        isSearching={false}
        viewMode="standard"
        onViewModeChange={vi.fn()}
        onUpdateFilter={vi.fn()}
        onResetFilters={vi.fn()}
      />,
    );
    expect(barTwoAnd).toContain('Subtype: Elf');
    expect(barTwoAnd).toContain('Subtype: Cleric');
    expect(barTwoAnd).toContain('Subtypes: All');
  });
});
