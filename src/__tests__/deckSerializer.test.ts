import { describe, expect, it } from 'vitest';
import { exportDeckToText, parseDeckListText, resolveDeckDraftFromText } from '../deck/deckSerializer.js';
import { decodeDeckFromUrlParam, encodeDeckToUrlParam } from '../deck/urlCodec.js';
import type { CompactCard } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';

function makeCard(id: string, name: string, isCommander = false): CompactCard {
  return {
    id,
    oracleId: `oracle-${id}`,
    name,
    manaCost: '{1}',
    cmc: 1,
    typeLine: isCommander ? 'Legendary Creature — Dragon' : 'Artifact',
    oracleText: '',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 10,
    priceUsd: 2.0,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: isCommander,
    roles: [],
    themes: [],
  };
}

describe('deckSerializer (Moxfield/MTGO text & ?d= URL codec)', () => {
  it('parses Moxfield, Archidekt, and MTGO decklists including set codes, foil flags, and sections', () => {
    const raw = `
      // Name: Jund Treasure Sacrifice
      COMMANDER:
      1 Korvold, Fae-Cursed King (ELD) 329 *F*

      MAINBOARD:
      1x Sol Ring (CMM) 419
      1 Arcane Signet [CMR] 297 #Ramp
      16 Forest (DMU) 281 *F*
      1 Bala Ged Recovery // Bala Ged Sanctuary

      Considering:
      1 Pitiless Plunderer
      SB: 1 Deadly Dispute
    `;

    const parsed = parseDeckListText(raw);
    expect(parsed.name).toBe('Jund Treasure Sacrifice');
    expect(parsed.lines).toEqual([
      { name: 'Korvold, Fae-Cursed King', quantity: 1, section: 'commander' },
      { name: 'Sol Ring', quantity: 1, section: 'mainboard' },
      { name: 'Arcane Signet', quantity: 1, section: 'mainboard' },
      { name: 'Forest', quantity: 16, section: 'mainboard' },
      { name: 'Bala Ged Recovery // Bala Ged Sanctuary', quantity: 1, section: 'mainboard' },
      { name: 'Pitiless Plunderer', quantity: 1, section: 'sideboard' },
      { name: 'Deadly Dispute', quantity: 1, section: 'sideboard' },
    ]);
  });

  it('supports inline *CMDR* markers without explicit section headers', () => {
    const raw = `
      1 Thrasios, Triton Hero *CMDR*
      1 Tymna the Weaver [Commander]
      1 Rhystic Study
    `;
    const parsed = parseDeckListText(raw);
    expect(parsed.lines).toEqual([
      { name: 'Thrasios, Triton Hero', quantity: 1, section: 'commander' },
      { name: 'Tymna the Weaver', quantity: 1, section: 'commander' },
      { name: 'Rhystic Study', quantity: 1, section: 'mainboard' },
    ]);
  });

  it('exports a DeckDraft and round-trips through parseDeckListText', () => {
    const cmd = makeCard('cmd-1', 'Atraxa, Praetors’ Voice', true);
    const sol = makeCard('sol-1', 'Sol Ring');
    const forest = makeCard('for-1', 'Forest');
    const maybe = makeCard('sb-1', 'Doubling Season');

    const draft: DeckDraft = {
      id: 'd1',
      name: 'Superfriends Value',
      commanders: [cmd],
      mainboard: {
        [sol.id]: { card: sol, quantity: 1 },
        [forest.id]: { card: forest, quantity: 10 },
      },
      sideboard: {
        [maybe.id]: { card: maybe, quantity: 1 },
      },
      lockSearchToCommanderIdentity: true,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
    };

    const text = exportDeckToText(draft, true);
    expect(text).toContain('// Name: Superfriends Value');
    expect(text).toContain('COMMANDER:\n1 Atraxa, Praetors’ Voice');
    expect(text).toContain('10 Forest');
    expect(text).toContain('SIDEBOARD:\n1 Doubling Season');

    const reparsed = parseDeckListText(text);
    expect(reparsed.name).toBe('Superfriends Value');
    expect(reparsed.lines.find((l) => l.name === 'Forest')?.quantity).toBe(10);
    expect(reparsed.lines.find((l) => l.name === 'Doubling Season')?.section).toBe('sideboard');
  });

  it('binary-packs a full 100-card Scryfall UUID deck into a compact ?d= URL param and decodes cleanly', () => {
    const uuid = (n: number) =>
      `${n.toString(16).padStart(8, '0')}-1111-4444-8888-aaaaaaaaaaaa`;

    const cmd = makeCard(uuid(0), 'Korvold, Fae-Cursed King', true);
    const mainboard: Record<string, DeckCardEntry> = {};
    for (let i = 1; i <= 63; i++) {
      const card = makeCard(uuid(i), `Singleton Card ${i}`);
      mainboard[card.id] = { card, quantity: 1 };
    }
    const swamp = makeCard(uuid(999), 'Swamp');
    mainboard[swamp.id] = { card: swamp, quantity: 36 };
    const sbCard = makeCard(uuid(888), 'Considering Card');

    const draft: DeckDraft = {
      id: 'd-url',
      name: 'Korvold Jund 100',
      commanders: [cmd],
      mainboard,
      sideboard: { [sbCard.id]: { card: sbCard, quantity: 1 } },
      lockSearchToCommanderIdentity: true,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
    };

    const param = encodeDeckToUrlParam(draft);
    // 1 cmd + 64 mainboard entries + 1 sideboard entry = ~1,530 chars (binary UUIDs)
    expect(param.length).toBeLessThan(2000);
    expect(param).not.toMatch(/[+/=]/);

    const decoded = decodeDeckFromUrlParam(param);
    expect(decoded).not.toBeNull();
    expect(decoded!.name).toBe('Korvold Jund 100');
    expect(decoded!.commanderIds).toEqual([uuid(0)]);
    expect(decoded!.mainboard.length).toBe(64);
    expect(decoded!.mainboard.find(([id]) => id === uuid(999))?.[1]).toBe(36);
    expect(decoded!.sideboard).toEqual([[uuid(888), 1]]);

    // Corrupted inputs return null gracefully
    expect(decodeDeckFromUrlParam('not-valid-base64!!!')).toBeNull();
    expect(decodeDeckFromUrlParam('')).toBeNull();
  });

  it('covers parseDeckListText, exportDeckToText, resolveDeckDraftFromText, and urlCodec edge cases', async () => {
    // CRLF, comments, qty-less lines, 0 clamped to 1, stacked annotations, section aliases
    const messy = [
      '# top comment',
      '// regular comment',
      'Command Zone:',
      'Korvold, Fae-Cursed King (ELD) 329 *F* *E* #Cmd',
      'Main Deck:',
      '0 Sol Ring',
      'SB: Arcane Signet',
      'Maybeboard:',
      '2 Pitiless Plunderer',
    ].join('\r\n');
    const parsed = parseDeckListText(messy);
    expect(parsed.lines).toEqual([
      { name: 'Korvold, Fae-Cursed King', quantity: 1, section: 'commander' },
      { name: 'Sol Ring', quantity: 1, section: 'mainboard' },
      { name: 'Arcane Signet', quantity: 1, section: 'sideboard' },
      { name: 'Pitiless Plunderer', quantity: 2, section: 'sideboard' },
    ]);

    // exportDeckToText: includeSideboard=false, qty <= 0 skipped, alphabetical sort
    const cA = makeCard('a', 'Arcane Signet');
    const cZ = makeCard('z', 'Zulaport Cutthroat');
    const cZero = makeCard('zero', 'Zero Card');
    const sb = makeCard('sb', 'Benched Card');
    const expDraft: DeckDraft = {
      id: 'exp-1',
      name: 'Sort Test',
      commanders: [],
      mainboard: {
        [cZ.id]: { card: cZ, quantity: 1 },
        [cA.id]: { card: cA, quantity: 2 },
        [cZero.id]: { card: cZero, quantity: 0 },
      },
      sideboard: { [sb.id]: { card: sb, quantity: 1 } },
      lockSearchToCommanderIdentity: true,
      createdAt: '2026-11-13T00:00:00.000Z',
      updatedAt: '2026-11-13T00:00:00.000Z',
    };
    const noSbText = exportDeckToText(expDraft, false);
    expect(noSbText).not.toContain('SIDEBOARD:');
    expect(noSbText).not.toContain('Zero Card');
    expect(noSbText.indexOf('2 Arcane Signet')).toBeLessThan(noSbText.indexOf('1 Zulaport Cutthroat'));

    // resolveDeckDraftFromText: empty -> null, deduped missingNames, commander cap 2 + dup skip + ineligible -> mainboard, dup line summing
    expect(
      await resolveDeckDraftFromText('   ', async () => ({ byId: {}, byName: {}, basicLands: {} })),
    ).toBeNull();
    const cmd1 = makeCard('cmd-1', 'Cmd One', true);
    const cmd2 = makeCard('cmd-2', 'Cmd Two', true);
    const cmd3 = makeCard('cmd-3', 'Cmd Three', true);
    const notCmd = makeCard('nc-1', 'Sol Ring', false);
    const lookupMap: Record<string, CompactCard> = {
      'cmd one': cmd1,
      'cmd two': cmd2,
      'cmd three': cmd3,
      'sol ring': notCmd,
    };
    const resolved = await resolveDeckDraftFromText(
      `
      COMMANDER:
      1 cmd one
      1 Cmd One
      1 Cmd Two
      1 Cmd Three
      1 Sol Ring
      MAINBOARD:
      2 Sol Ring
      1 Missing Card
      1 Missing Card
      `,
      async () => ({ byId: {}, byName: lookupMap, basicLands: {} }),
      'Fallback Deck',
    );
    expect(resolved).not.toBeNull();
    expect(resolved!.draft.name).toBe('Fallback Deck');
    expect(resolved!.draft.commanders.map((c) => c.id)).toEqual(['cmd-1', 'cmd-2']);
    // 3rd commander & ineligible Sol Ring fall into mainboard; duplicate Sol Ring sums to 3
    expect(resolved!.draft.mainboard['cmd-3']?.quantity).toBe(1);
    expect(resolved!.draft.mainboard['nc-1']?.quantity).toBe(3);
    expect(resolved!.missingNames).toEqual(['Missing Card']);

    // urlCodec edge cases: j_ fallback, qty > 255 clamp, qty <= 0 omitted, 120-char name truncation, malformed j_ & binary guards
    const uuid1 = '11111111-1111-4111-8111-111111111111';
    const uuid2 = '22222222-2222-4222-8222-222222222222';
    const longName = '🐉'.repeat(70); // > 120 chars
    const binEdgeParam = encodeDeckToUrlParam({
      ...expDraft,
      name: longName,
      commanders: [makeCard(uuid1, 'Cmd1', true), makeCard(uuid2, 'Cmd2', true)],
      mainboard: {
        [uuid1]: { card: makeCard(uuid1, 'Many'), quantity: 500 },
        [uuid2]: { card: makeCard(uuid2, 'None'), quantity: 0 },
      },
      sideboard: {},
    });
    const binEdgeDecoded = decodeDeckFromUrlParam(binEdgeParam);
    expect(binEdgeDecoded?.name.length).toBeLessThanOrEqual(120);
    expect(binEdgeDecoded?.commanderIds).toEqual([uuid1, uuid2]);
    expect(binEdgeDecoded?.mainboard).toEqual([[uuid1, 255]]);

    // Malformed j_ payload & corrupted binary (wrong magic / truncated)
    const badJsonParam = `j_${Buffer.from(JSON.stringify({ name: 123 })).toString('base64url')}`;
    expect(decodeDeckFromUrlParam(badJsonParam)).toBeNull();
    const wrongMagic = Buffer.from([0x02, 0, 0, 0, 0, 0, 0, 0]).toString('base64url');
    expect(decodeDeckFromUrlParam(wrongMagic)).toBeNull();
    const truncatedBin = Buffer.from([0x01, 0, 50, 0, 0, 0, 0, 0]).toString('base64url');
    expect(decodeDeckFromUrlParam(truncatedBin)).toBeNull();
  });
});
