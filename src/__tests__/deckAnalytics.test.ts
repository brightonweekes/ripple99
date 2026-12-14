import { describe, expect, it } from 'vitest';
import {
  computeBasicLandAutoFill,
  computeDeckAnalytics,
} from '../deck/deckAnalytics.js';
import type { CompactCard } from '../types/card.js';
import type { DeckDraft } from '../types/deck.js';

function makeCard(overrides: Partial<CompactCard> = {}): CompactCard {
  const id = overrides.id ?? 'c-1';
  return {
    id,
    oracleId: `oracle-${id}`,
    name: overrides.name ?? 'Card',
    manaCost: '{2}',
    cmc: 2,
    typeLine: 'Artifact',
    oracleText: '',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 50,
    priceUsd: 1.0,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: [],
    themes: [],
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: 'deck-test',
    name: 'Test Deck',
    commanders: [],
    mainboard: {},
    sideboard: {},
    lockSearchToCommanderIdentity: true,
    createdAt: '2026-11-13T00:00:00.000Z',
    updatedAt: '2026-11-13T00:00:00.000Z',
    ...overrides,
  };
}

describe('deckAnalytics', () => {
  it('computes CMC buckets, average CMC, pip demand, mana sources, and role counts while ignoring sideboard', () => {
    const cmd = makeCard({
      id: 'cmd',
      name: 'Meren of Clan Nel Toth',
      manaCost: '{2}{B}{G}',
      cmc: 4,
      typeLine: 'Legendary Creature — Human Shaman',
      colors: ['B', 'G'],
      colorIdentity: ['B', 'G'],
      isCommanderEligible: true,
      roles: ['recursion'],
    });
    const llanowar = makeCard({
      id: 'elf',
      name: 'Llanowar Elves',
      manaCost: '{G}',
      cmc: 1,
      typeLine: 'Creature — Elf Druid',
      oracleText: '{T}: Add {G}.',
      colors: ['G'],
      colorIdentity: ['G'],
      roles: ['ramp'],
    });
    const hybridSpell = makeCard({
      id: 'hybrid',
      name: 'Assassin Hybrid Test',
      manaCost: '{1}{B/G}{B}',
      cmc: 3,
      typeLine: 'Instant',
      colors: ['B', 'G'],
      colorIdentity: ['B', 'G'],
      roles: ['removal'],
    });
    const highDrop = makeCard({
      id: 'crater',
      name: 'Craterhoof Behemoth',
      manaCost: '{5}{G}{G}{G}',
      cmc: 8,
      typeLine: 'Creature — Beast',
      colors: ['G'],
      colorIdentity: ['G'],
    });
    const solRing = makeCard({
      id: 'sol',
      name: 'Sol Ring',
      manaCost: '{1}',
      cmc: 1,
      typeLine: 'Artifact',
      oracleText: '{T}: Add {C}{C}.',
      roles: ['ramp'],
    });
    const commandTower = makeCard({
      id: 'tower',
      name: 'Command Tower',
      manaCost: '',
      cmc: 0,
      typeLine: 'Land',
      oracleText: "{T}: Add one mana of any color in your commander's color identity.",
      roles: ['ramp'],
    });
    const swamp = makeCard({
      id: 'swamp',
      name: 'Swamp',
      manaCost: '',
      cmc: 0,
      typeLine: 'Basic Land — Swamp',
      colorIdentity: ['B'],
      maxCopies: null,
    });
    const benched = makeCard({
      id: 'sb1',
      name: 'Rhystic Study',
      manaCost: '{2}{U}',
      cmc: 3,
      typeLine: 'Enchantment',
      colorIdentity: ['U'],
      roles: ['draw'],
    });

    const deck = makeDraft({
      commanders: [cmd],
      mainboard: {
        [llanowar.id]: { card: llanowar, quantity: 1 },
        [hybridSpell.id]: { card: hybridSpell, quantity: 1 },
        [highDrop.id]: { card: highDrop, quantity: 1 },
        [solRing.id]: { card: solRing, quantity: 1 },
        [commandTower.id]: { card: commandTower, quantity: 1 },
        [swamp.id]: { card: swamp, quantity: 3 },
      },
      sideboard: {
        [benched.id]: { card: benched, quantity: 1 },
      },
    });

    const report = computeDeckAnalytics(deck);

    // 1 cmd + 8 mainboard = 9 (sideboard ignored from 100-card stats)
    expect(report.commanderCount).toBe(1);
    expect(report.mainboardCount).toBe(8);
    expect(report.totalCount).toBe(9);
    expect(report.sideboardCount).toBe(1);
    expect(report.landCount).toBe(4); // tower + 3 swamps
    expect(report.nonLandCount).toBe(4); // elf, hybrid, craterhoof, solRing

    // Buckets: MV 1 -> 2 (elf creature, sol ring non-creature), MV 3 -> 1, MV 7+ -> 1
    expect(report.cmcBuckets[1]).toEqual({ label: '1', total: 2, creatures: 1, nonCreatures: 1 });
    expect(report.cmcBuckets[3]).toEqual({ label: '3', total: 1, creatures: 0, nonCreatures: 1 });
    expect(report.cmcBuckets[7]).toEqual({ label: '7+', total: 1, creatures: 1, nonCreatures: 0 });

    // Avg CMC non-lands with commander: (4 + 1 + 3 + 8 + 1) / 5 = 3.4
    expect(report.averageCmc).toBe(3.4);

    // Pips: Meren(1B,1G) + Llanowar(1G) + Hybrid(2B,1G) + Crater(3G) => B: 3, G: 6
    expect(report.pipCounts.B).toBe(3);
    expect(report.pipCounts.G).toBe(6);
    expect(report.pipCounts.U).toBe(0);

    // Sources: Llanowar(G), Sol Ring(C), Command Tower(B,G), 3 Swamps(3 B) => B: 4, G: 2, C: 1
    expect(report.sourceCounts.B).toBe(4);
    expect(report.sourceCounts.G).toBe(2);
    expect(report.sourceCounts.C).toBe(1);

    // Roles: Lands 4, Ramp 3 (elf + solRing + commandTower), Removal 1
    expect(report.roleCounts.lands).toBe(4);
    expect(report.roleCounts.ramp).toBe(3);
    expect(report.roleCounts.removal).toBe(1);
    expect(report.roleCounts.draw).toBe(0); // sideboard card excluded

    // Sideboard blue card is NOT flagged as illegal in mainboard
    expect(report.illegalColorCardIds).toEqual([]);
  });

  it('flags off-color mainboard cards and copy limit violations accurately', () => {
    const cmd = makeCard({
      id: 'cmd',
      name: 'Talrand',
      colorIdentity: ['U'],
      isCommanderEligible: true,
    });
    const offColor = makeCard({
      id: 'bolt',
      name: 'Lightning Bolt',
      manaCost: '{R}',
      cmc: 1,
      typeLine: 'Instant',
      colorIdentity: ['R'],
    });
    const duplicate = makeCard({
      id: 'dup',
      name: 'Counterspell',
      manaCost: '{U}{U}',
      cmc: 2,
      typeLine: 'Instant',
      colorIdentity: ['U'],
    });

    const deck = makeDraft({
      commanders: [cmd],
      mainboard: {
        [offColor.id]: { card: offColor, quantity: 1 },
        [duplicate.id]: { card: duplicate, quantity: 2 },
      },
    });

    const report = computeDeckAnalytics(deck);
    expect(report.illegalColorCardIds).toEqual(['bolt']);
    expect(report.overCopyLimitCardIds).toEqual(['dup']);
    expect(report.isCommanderLegal100).toBe(false);
    expect(report.issues.some((i) => i.type === 'color-identity')).toBe(true);
    expect(report.issues.some((i) => i.type === 'copy-limit')).toBe(true);
  });

  it('auto-fills basic lands to 100 proportionally to colored mana pip demand', () => {
    const cmd = makeCard({
      id: 'cmd',
      name: 'Azorius Cmd',
      manaCost: '{W}{U}',
      cmc: 2,
      colorIdentity: ['W', 'U'],
      isCommanderEligible: true,
    });
    const heavyBlue = makeCard({
      id: 'u-spell',
      name: 'Cryptic Command',
      manaCost: '{1}{U}{U}{U}',
      cmc: 4,
      typeLine: 'Instant',
      colorIdentity: ['U'],
    });
    const deck = makeDraft({
      commanders: [cmd],
      mainboard: {
        [heavyBlue.id]: { card: heavyBlue, quantity: 1 },
      },
    });
    // Total cards so far = 2 -> need 98 basic lands
    // Pips: W = 1, U = 4 (ratio 20% W, 80% U -> ~20 Plains, ~78 Island)
    const basics: Record<string, CompactCard> = {
      Plains: makeCard({ id: 'plains', name: 'Plains', typeLine: 'Basic Land — Plains', manaCost: '', cmc: 0, maxCopies: null }),
      Island: makeCard({ id: 'island', name: 'Island', typeLine: 'Basic Land — Island', manaCost: '', cmc: 0, maxCopies: null }),
      Swamp: makeCard({ id: 'swamp', name: 'Swamp', typeLine: 'Basic Land — Swamp', manaCost: '', cmc: 0, maxCopies: null }),
    };

    const plan = computeBasicLandAutoFill(deck, basics, 100);
    const totalAdded = plan.reduce((acc, p) => acc + p.addQuantity, 0);
    expect(totalAdded).toBe(98);

    const plainsPlan = plan.find((p) => p.card.name === 'Plains');
    const islandPlan = plan.find((p) => p.card.name === 'Island');
    expect(plainsPlan).toBeDefined();
    expect(islandPlan).toBeDefined();
    expect(islandPlan!.addQuantity).toBeGreaterThan(plainsPlan!.addQuantity);
    expect(plan.some((p) => p.card.name === 'Swamp')).toBe(false);
  });

  it('handles empty decks, legal 100-card decks, MDFCs, special mana pips, fetchland sources, and auto-fill edge cases', () => {
    // 1. Empty deck divide-by-zero guards & missing-commander warning
    const emptyReport = computeDeckAnalytics(makeDraft());
    expect(emptyReport.averageCmc).toBe(0);
    expect(emptyReport.averageCmcWithLands).toBe(0);
    expect(emptyReport.isCommanderLegal100).toBe(false);
    expect(emptyReport.issues.some((i) => i.type === 'missing-commander')).toBe(true);

    // 2. Legal 100-card deck happy path & singular over/under messages & >2 commanders
    const cmd = makeCard({
      id: 'cmd-g',
      name: 'Mono-G Cmd',
      manaCost: '{G}',
      cmc: 1,
      typeLine: 'Legendary Creature — Elf',
      colorIdentity: ['G'],
      isCommanderEligible: true,
    });
    const forest = makeCard({
      id: 'forest',
      name: 'Forest',
      manaCost: '',
      cmc: 0,
      typeLine: 'Basic Land — Forest',
      colorIdentity: ['G'],
      maxCopies: null,
    });
    const legal100 = computeDeckAnalytics(
      makeDraft({
        commanders: [cmd],
        mainboard: { [forest.id]: { card: forest, quantity: 99 } },
      }),
    );
    expect(legal100.isCommanderLegal100).toBe(true);
    expect(legal100.issues).toEqual([]);
    expect(legal100.averageCmcWithLands).toBe(0.01);

    const over101 = computeDeckAnalytics(
      makeDraft({
        commanders: [cmd],
        mainboard: { [forest.id]: { card: forest, quantity: 100 } },
      }),
    );
    expect(over101.isCommanderLegal100).toBe(false);
    expect(over101.issues.some((i) => i.severity === 'error' && i.message.includes('1 card over'))).toBe(true);

    const threeCmds = computeDeckAnalytics(
      makeDraft({
        commanders: [cmd, { ...cmd, id: 'c2' }, { ...cmd, id: 'c3' }],
        mainboard: { [forest.id]: { card: forest, quantity: 97 } },
      }),
    );
    expect(threeCmds.isCommanderLegal100).toBe(false);

    // 3. MDFC spell-front vs land-front, Phyrexian/twobrid/{C}/{X} pips, fetchland & non-ramp mana sources, qty <= 0 skipped
    const mdfcSpellFront = makeCard({
      id: 'mdfc-spell',
      name: 'Bala Ged Recovery // Bala Ged Sanctuary',
      manaCost: '{2}{G}',
      cmc: 3,
      typeLine: 'Sorcery // Land',
      oracleText: 'Return target card.\n//\n{T}: Add {G}.',
      colorIdentity: ['G'],
      layout: 'modal_dfc',
    });
    const mdfcLandFront = makeCard({
      id: 'mdfc-land',
      name: 'Barkchannel Pathway // Tidechannel Pathway',
      manaCost: '',
      cmc: 0,
      typeLine: 'Land // Land',
      oracleText: '{T}: Add {G}.',
      colorIdentity: ['G'],
      layout: 'modal_dfc',
    });
    const specialPips = makeCard({
      id: 'special-pips',
      name: 'Phyrexian Twobrid',
      manaCost: '{X}{C}{G/P}{2/W}',
      cmc: 2,
      typeLine: 'Artifact Creature — Golem',
      oracleText: '{T}: Add {G}.', // not a land or ramp role -> should NOT count as mana source
      colorIdentity: ['W', 'G'],
    });
    const fetchland = makeCard({
      id: 'fetch',
      name: 'Flooded Strand',
      manaCost: '',
      cmc: 0,
      typeLine: 'Land',
      oracleText: '{T}, Pay 1 life, Sacrifice Flooded Strand: Search your library for a Plains or Island card.',
    });
    const anyColorNoCmd = makeCard({
      id: 'orchard',
      name: 'City of Brass',
      manaCost: '',
      cmc: 0,
      typeLine: 'Land',
      oracleText: '{T}: Add one mana of any color.',
    });
    const zeroQty = makeCard({ id: 'zero', name: 'Zero Copy', manaCost: '{R}', cmc: 1, typeLine: 'Instant' });

    const complexReport = computeDeckAnalytics(
      makeDraft({
        commanders: [],
        mainboard: {
          [mdfcSpellFront.id]: { card: mdfcSpellFront, quantity: 1 },
          [mdfcLandFront.id]: { card: mdfcLandFront, quantity: 1 },
          [specialPips.id]: { card: specialPips, quantity: 1 },
          [fetchland.id]: { card: fetchland, quantity: 1 },
          [anyColorNoCmd.id]: { card: anyColorNoCmd, quantity: 1 },
          [zeroQty.id]: { card: zeroQty, quantity: 0 },
        },
      }),
    );
    expect(complexReport.landCount).toBe(3); // mdfcLandFront + fetchland + anyColorNoCmd (spell-front MDFC is non-land)
    expect(complexReport.nonLandCount).toBe(2); // mdfcSpellFront + specialPips (zeroQty skipped)
    expect(complexReport.pipCounts).toEqual({ W: 1, U: 0, B: 0, R: 0, G: 2, C: 1 });
    // Fetchland contributes W+U; City of Brass with no commander falls back to WUBRG; mdfcSpellFront+LandFront add G
    expect(complexReport.sourceCounts.W).toBeGreaterThanOrEqual(2);
    expect(complexReport.sourceCounts.U).toBeGreaterThanOrEqual(2);
    expect(complexReport.sourceCounts.R).toBe(1); // from City of Brass WUBRG fallback only
    expect(complexReport.typeCounts.Creature).toBe(1); // Artifact Creature prioritizes Creature

    // 4. computeBasicLandAutoFill: slotsNeeded === 0, colorless -> Wastes, equal weights when 0 pips, missing basics
    const wastes = makeCard({ id: 'wastes', name: 'Wastes', typeLine: 'Basic Land', manaCost: '', cmc: 0, maxCopies: null });
    const plains = makeCard({ id: 'plains', name: 'Plains', typeLine: 'Basic Land — Plains', manaCost: '', cmc: 0, maxCopies: null });
    const colorlessCmd = makeCard({ id: 'koz', name: 'Kozilek', colorIdentity: [], isCommanderEligible: true });

    expect(computeBasicLandAutoFill(makeDraft({ commanders: [cmd], mainboard: { [forest.id]: { card: forest, quantity: 99 } } }), { Forest: forest }, 100)).toEqual([]);
    expect(computeBasicLandAutoFill(makeDraft({ commanders: [colorlessCmd] }), { Wastes: wastes }, 10)).toEqual([
      { card: wastes, addQuantity: 9 },
    ]);
    // Colored commander with 0 colored pips splits evenly across its colors
    const zeroPipWb = makeCard({ id: 'wb', name: 'Colorless Cost WB', manaCost: '{3}', colorIdentity: ['W', 'G'], isCommanderEligible: true });
    const evenPlan = computeBasicLandAutoFill(makeDraft({ commanders: [zeroPipWb] }), { Plains: plains, Forest: forest }, 11);
    expect(evenPlan.reduce((s, p) => s + p.addQuantity, 0)).toBe(10);
    expect(evenPlan.map((p) => p.addQuantity).sort()).toEqual([5, 5]);
    // Missing basic lands returns []
    expect(computeBasicLandAutoFill(makeDraft({ commanders: [cmd] }), {}, 10)).toEqual([]);
  });
});
