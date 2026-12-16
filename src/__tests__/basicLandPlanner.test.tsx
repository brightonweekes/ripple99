import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DeckWorkspace } from '../components/DeckWorkspace.js';
import {
  applyBasicLandCountsToDraft,
  BASIC_LAND_NAMES,
  computeBasicLandRecommendation,
  computeDefaultBasicLandTarget,
  computeProjectedSourceCounts,
  getCurrentBasicLandCounts,
  sumBasicLandCounts,
  type BasicLandCardMap,
} from '../deck/basicLandPlanner.js';
import { computeDeckAnalytics } from '../deck/deckAnalytics.js';
import type { CompactCard, ManaColor } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';

function makeCard(overrides: Partial<CompactCard> = {}): CompactCard {
  const id = overrides.id ?? 'card-1';
  return {
    id,
    oracleId: overrides.oracleId ?? `oracle-${id}`,
    name: overrides.name ?? 'Test Spell',
    manaCost: overrides.manaCost ?? '{2}',
    cmc: overrides.cmc ?? 2,
    typeLine: overrides.typeLine ?? 'Creature — Human',
    oracleText: overrides.oracleText ?? '',
    colors: overrides.colors ?? [],
    colorIdentity: overrides.colorIdentity ?? [],
    keywords: overrides.keywords ?? [],
    edhrecRank: overrides.edhrecRank ?? 500,
    priceUsd: overrides.priceUsd ?? 1.0,
    imageNormal: overrides.imageNormal ?? '',
    imageSmall: overrides.imageSmall ?? '',
    layout: overrides.layout ?? 'normal',
    isCommanderEligible: overrides.isCommanderEligible ?? false,
    roles: overrides.roles ?? [],
    themes: overrides.themes ?? [],
    ...overrides,
  };
}

function makeBasic(color: ManaColor): CompactCard {
  const name = BASIC_LAND_NAMES[color];
  return makeCard({
    id: `basic-${color.toLowerCase()}`,
    oracleId: `oracle-basic-${color.toLowerCase()}`,
    name,
    manaCost: '',
    cmc: 0,
    typeLine: `Basic Land — ${name}`,
    oracleText: `({T}: Add {${color}}.)`,
    colors: [],
    colorIdentity: [color],
    maxCopies: null,
  });
}

const ALL_BASIC_CARDS: BasicLandCardMap = {
  W: makeBasic('W'),
  U: makeBasic('U'),
  B: makeBasic('B'),
  R: makeBasic('R'),
  G: makeBasic('G'),
};

function makeDraft(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: overrides.id ?? 'deck-basics-test',
    name: overrides.name ?? 'Basic Land Planner Test',
    commanders: overrides.commanders ?? [],
    mainboard: overrides.mainboard ?? {},
    sideboard: overrides.sideboard ?? {},
    lockSearchToCommanderIdentity: overrides.lockSearchToCommanderIdentity ?? true,
    ...(overrides.roleTargets !== undefined ? { roleTargets: overrides.roleTargets } : {}),
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00.000Z',
  };
}

function makeSpellBlock(
  prefix: string,
  count: number,
  manaCost: string,
  cmc: number,
  colors: ManaColor[],
): Record<string, DeckCardEntry> {
  const entries: Record<string, DeckCardEntry> = {};
  for (let i = 0; i < count; i++) {
    const id = `${prefix}-${i}`;
    entries[id] = {
      card: makeCard({
        id,
        name: `${prefix} ${i}`,
        manaCost,
        cmc,
        colors,
        colorIdentity: colors,
      }),
      quantity: 1,
    };
  }
  return entries;
}

describe('Basic Land Planner — Default Target Heuristic', () => {
  it('defaults to Fill to 100 when spell base is mostly built (e.g. 62/100 -> +38 basics)', () => {
    const commander = makeCard({
      id: 'cmd-ur',
      name: 'Niv-Mizzet',
      manaCost: '{U}{U}{R}{R}',
      cmc: 4,
      colorIdentity: ['U', 'R'],
      colors: ['U', 'R'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('u-spell', 35, '{1}{U}', 2, ['U']),
        ...makeSpellBlock('r-spell', 26, '{1}{R}', 2, ['R']),
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const target = computeDefaultBasicLandTarget(deck, analytics);

    expect(analytics.totalCount).toBe(62);
    expect(target.slotsTo100).toBe(38);
    expect(target.slotsToLandTarget).toBe(36);
    expect(target.defaultPreset).toBe('to-100');
    expect(target.defaultAddCount).toBe(38);
  });

  it('defaults to Lands Role Target when deck is early in construction', () => {
    const commander = makeCard({
      id: 'cmd-g',
      name: 'Selvala',
      manaCost: '{1}{G}{G}',
      cmc: 3,
      colorIdentity: ['G'],
      colors: ['G'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      roleTargets: { lands: 38 },
      mainboard: {
        ...makeSpellBlock('g-spell', 20, '{1}{G}', 2, ['G']),
        'nonbasic-1': {
          card: makeCard({
            id: 'nonbasic-1',
            name: 'Boseiju, Who Endures',
            manaCost: '',
            cmc: 0,
            typeLine: 'Legendary Land',
            oracleText: '{T}: Add {G}.',
            colorIdentity: ['G'],
          }),
          quantity: 1,
        },
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const target = computeDefaultBasicLandTarget(deck, analytics);

    expect(analytics.totalCount).toBe(22);
    expect(target.slotsTo100).toBe(78);
    expect(target.landTarget).toBe(38);
    expect(target.slotsToLandTarget).toBe(37);
    expect(target.defaultPreset).toBe('to-land-target');
    expect(target.defaultAddCount).toBe(37);
  });

  it('defaults to 0 added basics when deck is already at 100 cards', () => {
    const commander = makeCard({
      id: 'cmd-mono-r',
      name: 'Krenko',
      manaCost: '{2}{R}{R}',
      cmc: 4,
      colorIdentity: ['R'],
      colors: ['R'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('r-spell', 63, '{1}{R}', 2, ['R']),
        [ALL_BASIC_CARDS.R!.id]: { card: ALL_BASIC_CARDS.R!, quantity: 36 },
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const target = computeDefaultBasicLandTarget(deck, analytics);

    expect(analytics.totalCount).toBe(100);
    expect(target.slotsTo100).toBe(0);
    expect(target.defaultPreset).toBe('current');
    expect(target.defaultAddCount).toBe(0);
  });
});

describe('Basic Land Planner — Ratio Estimation & Compensation', () => {
  it('allocates exact sum proportionally for 2-color deck and never adds Wastes', () => {
    const commander = makeCard({
      id: 'cmd-ur',
      name: 'Izzet Leader',
      manaCost: '{1}{U}{R}',
      cmc: 3,
      colorIdentity: ['U', 'R'],
      colors: ['U', 'R'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('u-spell', 37, '{2}{U}', 3, ['U']),
        ...makeSpellBlock('r-spell', 24, '{2}{R}', 3, ['R']),
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics);

    expect(sumBasicLandCounts(rec.counts)).toBe(38);
    expect(rec.counts.W).toBe(0);
    expect(rec.counts.B).toBe(0);
    expect(rec.counts.G).toBe(0);
    expect(rec.counts.U).toBeGreaterThan(rec.counts.R);
    expect(rec.counts.U + rec.counts.R).toBe(38);
  });

  it('compensates for existing mono-color non-basic lands instead of splitting blindly', () => {
    const commander = makeCard({
      id: 'cmd-bg',
      name: 'Golgari Leader',
      manaCost: '{2}{B}{G}',
      cmc: 4,
      colorIdentity: ['B', 'G'],
      colors: ['B', 'G'],
      isCommanderEligible: true,
    });
    // Equal B and G pip demand, but 6 existing Green-only nonbasic lands
    const greenNonBasics: Record<string, DeckCardEntry> = {};
    for (let i = 0; i < 6; i++) {
      const id = `g-land-${i}`;
      greenNonBasics[id] = {
        card: makeCard({
          id,
          name: `Green Utility Land ${i}`,
          manaCost: '',
          cmc: 0,
          typeLine: 'Land',
          oracleText: '{T}: Add {G}.',
          colorIdentity: ['G'],
        }),
        quantity: 1,
      };
    }

    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('b-spell', 30, '{2}{B}', 3, ['B']),
        ...makeSpellBlock('g-spell', 30, '{2}{G}', 3, ['G']),
        ...greenNonBasics,
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics, { targetTotalBasics: 24 });

    expect(sumBasicLandCounts(rec.counts)).toBe(24);
    // 6 existing Green lands + 9 Forests = 15 G, 0 existing Black + 15 Swamps = 15 B
    expect(rec.counts.B).toBe(15);
    expect(rec.counts.G).toBe(9);
  });

  it('credits rainbow lands fractionally so minor colors still get fetchable basics', () => {
    const commander = makeCard({
      id: 'cmd-wub',
      name: 'Esper Leader',
      manaCost: '{1}{W}{U}{B}',
      cmc: 4,
      colorIdentity: ['W', 'U', 'B'],
      colors: ['W', 'U', 'B'],
      isCommanderEligible: true,
    });
    const rainbowLands: Record<string, DeckCardEntry> = {};
    for (let i = 0; i < 9; i++) {
      const id = `rainbow-${i}`;
      rainbowLands[id] = {
        card: makeCard({
          id,
          name: `Rainbow Land ${i}`,
          manaCost: '',
          cmc: 0,
          typeLine: 'Land',
          oracleText: '{T}: Add one mana of any color.',
          colorIdentity: [],
        }),
        quantity: 1,
      };
    }

    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('w-spell', 25, '{2}{W}', 3, ['W']),
        ...makeSpellBlock('u-spell', 15, '{2}{U}', 3, ['U']),
        ...makeSpellBlock('b-spell', 10, '{2}{B}', 3, ['B']),
        ...rainbowLands,
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics, { targetTotalBasics: 21 });

    expect(sumBasicLandCounts(rec.counts)).toBe(21);
    expect(rec.counts.W).toBeGreaterThan(rec.counts.U);
    expect(rec.counts.U).toBeGreaterThan(rec.counts.B);
    expect(rec.counts.B).toBeGreaterThanOrEqual(2);
  });

  it('weights early-game pips higher and accounts for activated-ability pips on commanders', () => {
    const kenrithLike = makeCard({
      id: 'cmd-kenrith',
      name: 'Five-Color King',
      manaCost: '{4}{W}',
      cmc: 5,
      oracleText: '{R}: All creatures gain haste.\n{1}{G}: Put a +1/+1 counter.\n{3}{U}: Draw a card.\n{4}{B}: Return creature.',
      colorIdentity: ['W', 'U', 'B', 'R', 'G'],
      colors: ['W'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [kenrithLike],
      mainboard: {
        ...makeSpellBlock('w-late', 10, '{5}{W}', 6, ['W']),
        ...makeSpellBlock('g-early', 10, '{G}', 1, ['G']),
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics, { targetTotalBasics: 25 });

    expect(sumBasicLandCounts(rec.counts)).toBe(25);
    // All 5 colors should have >= 1 basic thanks to commander activated abilities
    expect(rec.counts.W).toBeGreaterThanOrEqual(1);
    expect(rec.counts.U).toBeGreaterThanOrEqual(1);
    expect(rec.counts.B).toBeGreaterThanOrEqual(1);
    expect(rec.counts.R).toBeGreaterThanOrEqual(1);
    expect(rec.counts.G).toBeGreaterThanOrEqual(1);
    // Early-game 1-drop Green pips weigh slightly higher than 6-drop White pips
    expect(rec.counts.G).toBeGreaterThanOrEqual(rec.counts.W);
  });

  it('respects Partner commanders (2 commanders = 98 mainboard slots)', () => {
    const partnerA = makeCard({
      id: 'partner-a',
      name: 'Partner W',
      manaCost: '{1}{W}',
      cmc: 2,
      colorIdentity: ['W'],
      colors: ['W'],
      isCommanderEligible: true,
      partnerType: 'partner',
    });
    const partnerB = makeCard({
      id: 'partner-b',
      name: 'Partner U',
      manaCost: '{1}{U}',
      cmc: 2,
      colorIdentity: ['U'],
      colors: ['U'],
      isCommanderEligible: true,
      partnerType: 'partner',
    });
    const deck = makeDraft({
      commanders: [partnerA, partnerB],
      mainboard: {
        ...makeSpellBlock('w-spell', 30, '{2}{W}', 3, ['W']),
        ...makeSpellBlock('u-spell', 30, '{2}{U}', 3, ['U']),
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics);

    expect(analytics.totalCount).toBe(62);
    expect(sumBasicLandCounts(rec.counts)).toBe(38);
    expect(rec.counts.W).toBe(19);
    expect(rec.counts.U).toBe(19);
  });

  it('preserves existing basics as a floor in fill mode, and redistributes freely in rebalance mode', () => {
    const commander = makeCard({
      id: 'cmd-wu',
      name: 'Azorius Leader',
      manaCost: '{2}{W}{U}',
      cmc: 4,
      colorIdentity: ['W', 'U'],
      colors: ['W', 'U'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('w-spell', 30, '{2}{W}', 3, ['W']),
        ...makeSpellBlock('u-spell', 30, '{2}{U}', 3, ['U']),
        [ALL_BASIC_CARDS.W!.id]: { card: ALL_BASIC_CARDS.W!, quantity: 18 },
      },
    });
    const analytics = computeDeckAnalytics(deck);

    // Fill 6 more slots -> keeps all 18 Plains and puts all 6 new basics into Island
    const fillRec = computeBasicLandRecommendation(deck, analytics, {
      addCount: 6,
      mode: 'fill',
    });
    expect(fillRec.counts.W).toBe(18);
    expect(fillRec.counts.U).toBe(6);

    // Rebalance 24 total basics -> splits evenly 12 / 12
    const rebalanceRec = computeBasicLandRecommendation(deck, analytics, {
      targetTotalBasics: 24,
      mode: 'rebalance',
    });
    expect(rebalanceRec.counts.W).toBe(12);
    expect(rebalanceRec.counts.U).toBe(12);
  });

  it('returns 0 colored basics for a colorless commander', () => {
    const commander = makeCard({
      id: 'cmd-colorless',
      name: 'Zhulodok',
      manaCost: '{5}{C}',
      cmc: 6,
      colorIdentity: [],
      colors: [],
      isCommanderEligible: true,
    });
    const deck = makeDraft({ commanders: [commander] });
    const analytics = computeDeckAnalytics(deck);
    const rec = computeBasicLandRecommendation(deck, analytics);

    expect(rec.candidateColors).toEqual([]);
    expect(sumBasicLandCounts(rec.counts)).toBe(0);
  });

  it('leaves Snow-Covered basics untouched while crediting them as existing sources', () => {
    const commander = makeCard({
      id: 'cmd-wu',
      name: 'Azorius Leader',
      manaCost: '{2}{W}{U}',
      cmc: 4,
      colorIdentity: ['W', 'U'],
      colors: ['W', 'U'],
      isCommanderEligible: true,
    });
    const snowPlains = makeCard({
      id: 'snow-plains',
      name: 'Snow-Covered Plains',
      manaCost: '',
      cmc: 0,
      typeLine: 'Basic Snow Land — Plains',
      oracleText: '({T}: Add {W}.)',
      colorIdentity: ['W'],
      maxCopies: null,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        ...makeSpellBlock('w-spell', 30, '{2}{W}', 3, ['W']),
        ...makeSpellBlock('u-spell', 30, '{2}{U}', 3, ['U']),
        [snowPlains.id]: { card: snowPlains, quantity: 6 },
      },
    });
    const analytics = computeDeckAnalytics(deck);

    // Snow-Covered Plains is NOT counted as a standard editable basic
    expect(getCurrentBasicLandCounts(deck).W).toBe(0);

    // Recommendation credits the 6 Snow-Covered Plains and suggests more Islands
    const rec = computeBasicLandRecommendation(deck, analytics, { targetTotalBasics: 20 });
    expect(rec.counts.U).toBe(13);
    expect(rec.counts.W).toBe(7);

    // Applying standard basics keeps Snow-Covered Plains completely intact
    const applied = applyBasicLandCountsToDraft(deck, rec.counts, ALL_BASIC_CARDS);
    expect(applied.draft.mainboard[snowPlains.id]?.quantity).toBe(6);
    expect(applied.draft.mainboard[ALL_BASIC_CARDS.U!.id]?.quantity).toBe(13);
    expect(applied.draft.mainboard[ALL_BASIC_CARDS.W!.id]?.quantity).toBe(7);
  });
});

describe('Basic Land Planner — Atomic Draft Mutation & Live Preview', () => {
  it('applies additions, updates, and removals atomically and respects Identity Lock', () => {
    const commander = makeCard({
      id: 'cmd-ug',
      name: 'Simic Leader',
      manaCost: '{1}{U}{G}',
      cmc: 3,
      colorIdentity: ['U', 'G'],
      colors: ['U', 'G'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      lockSearchToCommanderIdentity: true,
      mainboard: {
        [ALL_BASIC_CARDS.U!.id]: { card: ALL_BASIC_CARDS.U!, quantity: 5 },
      },
    });

    const applied = applyBasicLandCountsToDraft(
      deck,
      { U: 0, G: 12, R: 4 }, // R is off-identity and should be blocked
      ALL_BASIC_CARDS,
    );

    expect(applied.changed).toBe(true);
    expect(applied.blockedColors).toEqual(['R']);
    expect(applied.draft.mainboard[ALL_BASIC_CARDS.U!.id]).toBeUndefined();
    expect(applied.draft.mainboard[ALL_BASIC_CARDS.G!.id]?.quantity).toBe(12);
    expect(applied.draft.mainboard[ALL_BASIC_CARDS.R!.id]).toBeUndefined();
    expect(applied.totalAdded).toBe(12);
    expect(applied.totalRemoved).toBe(5);
  });

  it('computes projected source counts accurately for live chart preview', () => {
    const commander = makeCard({
      id: 'cmd-ur',
      name: 'Izzet Leader',
      manaCost: '{U}{R}',
      cmc: 2,
      colorIdentity: ['U', 'R'],
      colors: ['U', 'R'],
      isCommanderEligible: true,
    });
    const deck = makeDraft({
      commanders: [commander],
      mainboard: {
        [ALL_BASIC_CARDS.U!.id]: { card: ALL_BASIC_CARDS.U!, quantity: 4 },
      },
    });
    const analytics = computeDeckAnalytics(deck);
    const currentBasics = getCurrentBasicLandCounts(deck);
    const projected = computeProjectedSourceCounts(currentBasics, analytics, {
      W: 0,
      U: 16,
      B: 0,
      R: 14,
      G: 0,
    });

    expect(projected.U).toBe(16);
    expect(projected.R).toBe(14);
    expect(projected.C).toBe(analytics.sourceCounts.C);
  });
});

describe('DeckWorkspace — Pips vs. Mana Sources Basics Trigger', () => {
  function renderWorkspaceHtml(deck: DeckDraft, withHandler = true): string {
    const analytics = computeDeckAnalytics(deck);
    const identity = deck.commanders.flatMap((c) => c.colorIdentity);
    return renderToStaticMarkup(
      <DeckWorkspace
        deck={deck}
        analytics={analytics}
        totalDeckPriceUsd={0}
        combinedColorIdentity={identity}
        basicLandCards={ALL_BASIC_CARDS}
        onApplyBasicLands={withHandler ? vi.fn() : undefined}
        onRenameDeck={vi.fn()}
        onRemoveCommander={vi.fn()}
        onToggleIdentityLock={vi.fn()}
        onMatchSynergy={vi.fn()}
        onFindPartner={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onDeleteCard={vi.fn()}
        onMoveToSideboard={vi.fn()}
        onMoveToMainboard={vi.fn()}
        onAddToSideboard={vi.fn()}
        onRemoveOneSideboard={vi.fn()}
        onDeleteSideboard={vi.fn()}
        onMoveIllegalToSideboard={vi.fn()}
        onQuickFilterRole={vi.fn()}
        onOpenDeckManager={vi.fn()}
        onChooseCommander={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );
  }

  it('shows neutral Edit button inside Pips vs. Mana Sources when deck is under 100 cards', () => {
    const commander = makeCard({
      id: 'cmd-ur',
      name: 'Izzet Leader',
      manaCost: '{U}{R}',
      cmc: 2,
      colorIdentity: ['U', 'R'],
      colors: ['U', 'R'],
      isCommanderEligible: true,
    });
    const html = renderWorkspaceHtml(makeDraft({ commanders: [commander] }));
    expect(html).toContain('Pips vs. Mana Sources');
    expect(html).toContain('Edit basic lands');
    expect(html).not.toContain('Fill Basics');
    expect(html).not.toContain('Wastes');
  });

  it('shows the same Edit button when deck is already at 100 cards', () => {
    const commander = makeCard({
      id: 'cmd-r',
      name: 'Krenko',
      manaCost: '{2}{R}{R}',
      cmc: 4,
      colorIdentity: ['R'],
      colors: ['R'],
      isCommanderEligible: true,
    });
    const html = renderWorkspaceHtml(
      makeDraft({
        commanders: [commander],
        mainboard: {
          ...makeSpellBlock('r-spell', 63, '{1}{R}', 2, ['R']),
          [ALL_BASIC_CARDS.R!.id]: { card: ALL_BASIC_CARDS.R!, quantity: 36 },
        },
      }),
    );
    expect(html).toContain('Edit basic lands');
    expect(html).not.toContain('Fill Basics');
  });

  it('hides the Basics button for colorless commanders under Identity Lock', () => {
    const commander = makeCard({
      id: 'cmd-c',
      name: 'Zhulodok',
      manaCost: '{5}{C}',
      cmc: 6,
      colorIdentity: [],
      colors: [],
      isCommanderEligible: true,
    });
    const html = renderWorkspaceHtml(makeDraft({ commanders: [commander] }));
    expect(html).toContain('Pips vs. Mana Sources');
    expect(html).not.toContain('Fill Basics');
    expect(html).not.toContain('Edit basic lands');
  });
});
