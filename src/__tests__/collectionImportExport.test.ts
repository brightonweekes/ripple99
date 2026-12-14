import { describe, expect, it, vi } from 'vitest';
import {
  exportCollectionToCsv,
  exportCollectionToText,
  parseCollectionImport,
  resolveCollectionImport,
} from '../collections/collectionImportExport.js';
import type { CompactCard } from '../types/card.js';
import type { CollectionItemRecord } from '../types/collection.js';

const SOL_RING: CompactCard = {
  id: 'id-sol',
  oracleId: 'ora-sol',
  name: 'Sol Ring',
  manaCost: '{1}',
  cmc: 1,
  typeLine: 'Artifact',
  oracleText: '{T}: Add {C}{C}.',
  colors: [],
  colorIdentity: [],
  keywords: [],
  edhrecRank: 1,
  priceUsd: 1.25,
  imageNormal: '',
  imageSmall: '',
  layout: 'normal',
  isCommanderEligible: false,
  roles: ['ramp'],
  themes: [],
};

const RHYSTIC: CompactCard = {
  id: 'id-rhystic',
  oracleId: 'ora-rhystic',
  name: 'Rhystic Study',
  manaCost: '{2}{U}',
  cmc: 3,
  typeLine: 'Enchantment',
  oracleText: 'Whenever an opponent casts a spell, you may draw a card unless that player pays {1}.',
  colors: ['U'],
  colorIdentity: ['U'],
  keywords: [],
  edhrecRank: 5,
  priceUsd: 42.0,
  imageNormal: '',
  imageSmall: '',
  layout: 'normal',
  isCommanderEligible: false,
  roles: ['draw'],
  themes: [],
};

describe('collectionImportExport CSV & Text parsing/export', () => {
  it('detects and parses ManaBox CSV preserving set, collector number, finish, and Scryfall ID', () => {
    const csv = [
      'Name,Set code,Set name,Collector number,Foil,Quantity,Scryfall ID',
      '"Sol Ring",CMM,"Commander Masters",410,foil,2,11111111-1111-1111-1111-111111111111',
      '"Rhystic Study",WOT,"Enchanting Tales",25,normal,1,22222222-2222-2222-2222-222222222222',
    ].join('\n');

    const parsed = parseCollectionImport(csv);
    expect(parsed.format).toBe('csv');
    expect(parsed.detectedSource).toBe('manabox');
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toEqual({
      name: 'Sol Ring',
      quantity: 2,
      finish: 'foil',
      setCode: 'cmm',
      setName: 'Commander Masters',
      collectorNumber: '410',
      scryfallId: '11111111-1111-1111-1111-111111111111',
    });
    expect(parsed.rows[1]?.finish).toBe('nonfoil');
  });

  it('detects and parses Moxfield and Dragon Shield CSV formats', () => {
    const moxfield = [
      'Count,Tradelist Count,Name,Edition,Condition,Language,Foil,Collector Number',
      '3,1,"Sol Ring",cmm,Near Mint,English,etched,410',
    ].join('\n');
    const parsedMox = parseCollectionImport(moxfield);
    expect(parsedMox.detectedSource).toBe('moxfield');
    expect(parsedMox.rows[0]).toMatchObject({
      name: 'Sol Ring',
      quantity: 3,
      setCode: 'cmm',
      collectorNumber: '410',
      finish: 'etched',
    });

    const ds = [
      'Quantity,Card Name,Set Code,Card Number,Printing',
      '1,"Rhystic Study",WOT,25,Foil',
    ].join('\n');
    const parsedDs = parseCollectionImport(ds);
    expect(parsedDs.detectedSource).toBe('dragon-shield');
    expect(parsedDs.rows[0]).toMatchObject({
      name: 'Rhystic Study',
      quantity: 1,
      setCode: 'wot',
      collectorNumber: '25',
      finish: 'foil',
    });
  });

  it('parses plain text with set/collector annotations, finishes, and inline notes', () => {
    const text = [
      '// Name: Commander Staples',
      '// Description: Foil staples',
      '2 Sol Ring (CMM) 410 *F* // note: borderless',
      '1x Rhystic Study [WOT] 25 *E*',
      '1 Unknown Fake Card',
    ].join('\n');

    const parsed = parseCollectionImport(text);
    expect(parsed.format).toBe('text');
    expect(parsed.name).toBe('Commander Staples');
    expect(parsed.description).toBe('Foil staples');
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[0]).toEqual({
      name: 'Sol Ring',
      quantity: 2,
      finish: 'foil',
      setCode: 'cmm',
      collectorNumber: '410',
      note: 'borderless',
    });
    expect(parsed.rows[1]?.finish).toBe('etched');
  });

  it('resolves imports via Scryfall batch API + catalog fallback and exports cleanly to CSV & Text', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: '11111111-1111-1111-1111-111111111111',
              oracle_id: 'ora-sol',
              name: 'Sol Ring',
              set: 'cmm',
              set_name: 'Commander Masters',
              collector_number: '410',
              finishes: ['nonfoil', 'foil'],
              legalities: { commander: 'legal' },
              prices: { usd: '2.00', usd_foil: '8.50', usd_etched: null },
            },
          ],
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const input = [
      '2 Sol Ring (CMM) 410 *F*',
      '1 Rhystic Study',
      '1 Not A Real Card',
    ].join('\n');

    const resolved = await resolveCollectionImport(input, {
      resolveCardsByNames: async () => ({
        'Sol Ring': SOL_RING,
        'Rhystic Study': RHYSTIC,
      }),
      fetchImpl: mockFetch,
      minIntervalMs: 0,
    });

    expect(resolved.totalCards).toBe(3);
    expect(resolved.printingMatchedCount).toBe(1);
    expect(resolved.oracleFallbackCount).toBe(1);
    expect(resolved.missingNames).toEqual(['Not A Real Card']);
    expect(resolved.items[0]).toMatchObject({
      oracleId: 'ora-sol',
      scryfallId: '11111111-1111-1111-1111-111111111111',
      finish: 'foil',
      priceUsd: 8.5,
    });
    expect(resolved.items[1]).toMatchObject({
      oracleId: 'ora-rhystic',
      finish: 'nonfoil',
      priceUsd: 42.0,
    });

    const sampleItems: CollectionItemRecord[] = [
      {
        id: 'col::1',
        collectionId: 'col',
        itemKey: 'p:11111111-1111-1111-1111-111111111111:foil',
        bucket: 0,
        oracleId: 'ora-sol',
        scryfallId: '11111111-1111-1111-1111-111111111111',
        finish: 'foil',
        quantity: 2,
        setCode: 'cmm',
        collectorNumber: '410',
        name: 'Sol Ring',
        commanderLegal: true,
        lastPriceUsd: 8.5,
        note: 'NM',
        addedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        deletedAt: null,
      },
    ];

    const csvOut = exportCollectionToCsv(sampleItems);
    expect(csvOut).toContain('Count,Name,Edition,Collector Number,Foil,Scryfall ID,Price USD,Note');
    expect(csvOut).toContain('2,Sol Ring,CMM,410,foil,11111111-1111-1111-1111-111111111111,8.50,NM');

    const textOut = exportCollectionToText(sampleItems, { name: 'Staples' });
    expect(textOut).toContain('// Name: Staples');
    expect(textOut).toContain('2 Sol Ring (CMM) 410 *F* // note: NM');
  });

  it('handles RFC 4180 CSV edge cases, plain-text commas, offline fallback, DFC front-face matching, and CSV/text escaping', async () => {
    // Quoted commas, escaped quotes "", UTF-8 BOM, CRLF, Archidekt CSV, and invalid non-UUID Scryfall ID ignored
    const archidektCsv = [
      '\uFEFFQuantity,Name,Edition Code,Collector Number,Finish,Scryfall ID',
      '2,"Korvold, ""Fae-Cursed"" King",ELD,329,foil,not-a-uuid',
      '',
    ].join('\r\n');
    const parsedArch = parseCollectionImport(archidektCsv);
    expect(parsedArch.format).toBe('csv');
    expect(parsedArch.rows).toHaveLength(1);
    expect(parsedArch.rows[0]).toMatchObject({
      name: 'Korvold, "Fae-Cursed" King',
      quantity: 2,
      setCode: 'eld',
      collectorNumber: '329',
      finish: 'foil',
    });
    expect(parsedArch.rows[0]?.scryfallId).toBeUndefined();

    // Plain text whose first line contains a comma falls back cleanly from CSV detection to text parser
    const plainComma = [
      '1 Korvold, Fae-Cursed King (foil) #Commander',
      '2 Sol Ring (etched) ^Ramp',
      '# comment line',
    ].join('\n');
    const parsedPlain = parseCollectionImport(plainComma);
    expect(parsedPlain.format).toBe('text');
    expect(parsedPlain.rows).toHaveLength(2);
    expect(parsedPlain.rows[0]).toMatchObject({ name: 'Korvold, Fae-Cursed King', finish: 'foil' });
    expect(parsedPlain.rows[1]).toMatchObject({ name: 'Sol Ring', finish: 'etched' });
    expect(parseCollectionImport('   ').rows).toEqual([]);

    // resolveOnlinePrintings: false skips fetch; Scryfall HTTP failure falls back to catalog & DFC front-face
    const failingFetch = vi.fn(async () => new Response('Down', { status: 503 })) as unknown as typeof fetch;
    const dfcCard: CompactCard = {
      ...SOL_RING,
      id: 'id-esika',
      oracleId: 'ora-esika',
      name: 'Esika, God of the Tree // The Prismatic Bridge',
      priceUsd: 12.0,
    };
    const offlineResolved = await resolveCollectionImport('1 Sol Ring (CMM) 410 *F*\n1 Esika, God of the Tree', {
      resolveCardsByNames: async () => ({
        'sol ring': SOL_RING,
        'esika, god of the tree // the prismatic bridge': dfcCard,
      }),
      resolveOnlinePrintings: false,
      fetchImpl: failingFetch,
      minIntervalMs: 0,
    });
    expect(failingFetch).not.toHaveBeenCalled();
    expect(offlineResolved.oracleFallbackCount).toBe(2);
    // Foil item via catalog fallback must NOT copy nonfoil priceUsd
    expect(offlineResolved.items[0]?.priceUsd).toBeNull();
    expect(offlineResolved.items[1]?.oracleId).toBe('ora-esika');

    const httpFailResolved = await resolveCollectionImport('1 Sol Ring (CMM) 410', {
      resolveCardsByNames: async () => ({ 'sol ring': SOL_RING }),
      fetchImpl: failingFetch,
      minIntervalMs: 0,
    });
    expect(failingFetch).toHaveBeenCalledTimes(1);
    expect(httpFailResolved.oracleFallbackCount).toBe(1);

    // Export escaping for commas/quotes, multiline notes, and filtering out deleted / qty <= 0 items
    const exportItems: CollectionItemRecord[] = [
      {
        id: 'col::1',
        collectionId: 'col',
        itemKey: 'o:ora-sol:etched',
        bucket: 0,
        oracleId: 'ora-sol',
        finish: 'etched',
        quantity: 1,
        name: 'Korvold, "Fae-Cursed" King',
        commanderLegal: true,
        lastPriceUsd: null,
        note: 'Line 1\nLine 2',
        addedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        deletedAt: null,
      },
      {
        id: 'col::deleted',
        collectionId: 'col',
        itemKey: 'o:ora-del:nonfoil',
        bucket: 0,
        oracleId: 'ora-del',
        finish: 'nonfoil',
        quantity: 1,
        name: 'Deleted Card',
        commanderLegal: true,
        lastPriceUsd: 5,
        addedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:00:00.000Z',
        deletedAt: '2026-12-09T00:00:00.000Z',
      },
    ];
    const escapedCsv = exportCollectionToCsv(exportItems);
    expect(escapedCsv).toContain('"Korvold, ""Fae-Cursed"" King"');
    expect(escapedCsv).not.toContain('Deleted Card');
    const escapedText = exportCollectionToText(exportItems, { name: 'Binder', description: 'Notes' });
    expect(escapedText).toContain('// Description: Notes');
    expect(escapedText).toContain('*E* // note: Line 1 Line 2');
    expect(escapedText).not.toContain('Deleted Card');
  });
});
