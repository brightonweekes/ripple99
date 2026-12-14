import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BORDER_CODE,
  cosineSimilarityFloatVsInt8,
  decodeArtVectorsBinary,
  decodeBorderColor,
  decodeFrameEra,
  decodePrintingsBinary,
  decodeSetSymbolsBinary,
  decodeTreatmentLabels,
  DEFAULT_ART_VECTOR_DIM,
  DEFAULT_SET_SYMBOL_DIM,
  encodeArtVectorsBinary,
  encodePrintingsBinary,
  encodeSetSymbolsBinary,
  FRAME_ERA,
  isValidScannerManifest,
  ORACLE_FLAG,
  PRICE_CENTS_UNKNOWN,
  priceCentsToUsd,
  PRINTING_FLAG,
  quantizeUnitVectorToInt8,
  readUuidBytes,
  SCANNER_BINARY_SCHEMA_VERSION,
  usdToPriceCents,
  writeUuidBytes,
  type ScannerArtVectorsIndex,
  type ScannerPrintingsIndex,
  type ScannerSetSymbolsIndex,
} from '../../src/scanner/scannerBinaryCodec.js';
import {
  computeDualCardDescriptor,
  computeDualCardDescriptorInt8,
  computeSetSymbolDescriptor,
  computeSetSymbolDescriptorInt8,
  type RgbaImageData,
} from '../../src/scanner/visualDescriptor.js';
import { buildScannerIndex } from '../build-scanner-index.js';
import {
  buildScannerCatalogFromCards,
  type ScryfallPrintingRaw,
} from '../lib/scanner-catalog.js';
import {
  projectVectorDeterministic,
  rasterizeSvgToRgba,
  readVectorDiskCache,
  writeVectorDiskCache,
} from '../lib/scanner-embedder.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

/** Deterministic pseudo-random MTG-like synthetic card artwork generator for retrieval tests. */
function makeSyntheticCardRgba(seed: number, width = 96, height = 134): RgbaImageData {
  const data = new Uint8Array(width * height * 4);
  let s = (seed * 2654435761 + 1013904223) >>> 0;
  const rand = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };

  // Pick card frame color (border + frame hue)
  const borderR = Math.floor(rand() * 40);
  const borderG = Math.floor(rand() * 40);
  const borderB = Math.floor(rand() * 40);
  const frameR = 60 + Math.floor(rand() * 170);
  const frameG = 60 + Math.floor(rand() * 170);
  const frameB = 60 + Math.floor(rand() * 170);

  // Generate 6 distinct geometric blobs/stripes inside art box + card body (precompute trig!)
  const shapes = Array.from({ length: 6 }, () => {
    const angle = rand() * Math.PI;
    return {
      cx: 0.1 + rand() * 0.8,
      cy: 0.12 + rand() * 0.72,
      invRx: 1 / (0.08 + rand() * 0.25),
      invRy: 1 / (0.06 + rand() * 0.22),
      r: Math.floor(rand() * 255),
      g: Math.floor(rand() * 255),
      b: Math.floor(rand() * 255),
      cos: Math.cos(angle),
      sin: Math.sin(angle),
    };
  });

  for (let y = 0; y < height; y++) {
    const yn = y / height;
    for (let x = 0; x < width; x++) {
      const xn = x / width;
      const isBorder = xn < 0.05 || xn > 0.95 || yn < 0.04 || yn > 0.96;
      let r = isBorder ? borderR : frameR;
      let g = isBorder ? borderG : frameG;
      let b = isBorder ? borderB : frameB;

      if (!isBorder) {
        // Subtle gradient across card
        r = Math.min(255, Math.max(0, Math.round(r * (0.75 + 0.5 * yn))));
        g = Math.min(255, Math.max(0, Math.round(g * (0.75 + 0.5 * xn))));
        b = Math.min(255, Math.max(0, Math.round(b * (1.2 - 0.4 * yn))));

        for (const sh of shapes) {
          const dx = xn - sh.cx;
          const dy = yn - sh.cy;
          const rx = (dx * sh.cos + dy * sh.sin) * sh.invRx;
          const ry = (-dx * sh.sin + dy * sh.cos) * sh.invRy;
          if (rx * rx + ry * ry <= 1) {
            r = Math.round(r * 0.25 + sh.r * 0.75);
            g = Math.round(g * 0.25 + sh.g * 0.75);
            b = Math.round(b * 0.25 + sh.b * 0.75);
          }
        }
      }

      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }

  return { data, width, height };
}

/** Applies simulated real-world camera lighting, color tint, contrast compression & slight shift. */
function perturbCardLighting(src: RgbaImageData, variant: number): RgbaImageData {
  const { width, height } = src;
  const out = new Uint8Array(width * height * 4);

  // Vary brightness, contrast, warm/cool white balance, and 1-2px framing jitter
  const brightness = variant % 3 === 0 ? -24 : variant % 3 === 1 ? 22 : 6;
  const contrast = variant % 2 === 0 ? 0.85 : 1.15;
  const rGain = variant % 4 === 0 ? 1.14 : variant % 4 === 1 ? 0.9 : 1.04;
  const gGain = 1.0;
  const bGain = variant % 4 === 0 ? 0.86 : variant % 4 === 1 ? 1.14 : 0.96;
  const shiftX = (variant % 3) - 1;
  const shiftY = ((variant >> 1) % 3) - 1;

  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  for (let y = 0; y < height; y++) {
    const sy = Math.min(height - 1, Math.max(0, y + shiftY));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(width - 1, Math.max(0, x + shiftX));
      // Mild 3-tap horizontal blur + lighting perturbation
      const sxL = Math.max(0, sx - 1);
      const sxR = Math.min(width - 1, sx + 1);
      const iC = (sy * width + sx) * 4;
      const iL = (sy * width + sxL) * 4;
      const iR = (sy * width + sxR) * 4;

      const rAvg = (src.data[iL]! + 2 * src.data[iC]! + src.data[iR]!) / 4;
      const gAvg = (src.data[iL + 1]! + 2 * src.data[iC + 1]! + src.data[iR + 1]!) / 4;
      const bAvg = (src.data[iL + 2]! + 2 * src.data[iC + 2]! + src.data[iR + 2]!) / 4;

      const dst = (y * width + x) * 4;
      out[dst] = clamp((rAvg - 128) * contrast * rGain + 128 + brightness);
      out[dst + 1] = clamp((gAvg - 128) * contrast * gGain + 128 + brightness);
      out[dst + 2] = clamp((bAvg - 128) * contrast * bGain + 128 + brightness);
      out[dst + 3] = 255;
    }
  }

  return { data: out, width, height };
}

describe('Phase 1 — Offline Scanner Index Pipeline & Binary Codecs', () => {
  it('encodes and decodes scanner-printings.bin, scanner-art-vectors.bin, and scanner-set-symbols.bin losslessly', () => {
    const uuid1 = 'a1b2c3d4-e5f6-4789-abcd-0123456789ef';
    const uuid2 = '11223344-5566-4778-899a-bbccddeeff00';
    const oracle1 = '99887766-5544-4332-a110-fedcba987654';

    const scryfallIdBytes = new Uint8Array(32);
    writeUuidBytes(uuid1, scryfallIdBytes, 0);
    writeUuidBytes(uuid2, scryfallIdBytes, 16);

    const printings: ScannerPrintingsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      sets: [
        { setCode: 'cmm', setName: 'Commander Masters', releaseYear: 2023, setTypeCode: 3 },
        { setCode: 'plst', setName: 'The List', releaseYear: 2020, setTypeCode: 0 },
      ],
      oracles: [{ oracleId: oracle1, name: 'Sol Ring', flags: ORACLE_FLAG.COMMANDER_LEGAL }],
      scryfallIdBytes,
      oracleIdx: new Uint32Array([0, 0]),
      artIdx: new Uint32Array([0, 1]),
      setIdx: new Uint16Array([0, 1]),
      releaseYear: new Uint16Array([2023, 2020]),
      borderCode: new Uint8Array([BORDER_CODE.borderless, BORDER_CODE.black]),
      frameEra: new Uint8Array([FRAME_ERA['2015'], FRAME_ERA['2015']]),
      treatmentFlags: new Uint16Array([
        PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.HAS_FOIL | PRINTING_FLAG.BORDERLESS,
        PRINTING_FLAG.HAS_NONFOIL | PRINTING_FLAG.THE_LIST,
      ]),
      priceUsdCents: new Uint32Array([usdToPriceCents(14.75), PRICE_CENTS_UNKNOWN]),
      priceFoilCents: new Uint32Array([usdToPriceCents(29.99), usdToPriceCents(3.5)]),
      priceEtchedCents: new Uint32Array([PRICE_CENTS_UNKNOWN, PRICE_CENTS_UNKNOWN]),
      collectorNumbers: ['690★', 'C19-221a'],
      artworkCount: 2,
    };

    const decodedP = decodePrintingsBinary(encodePrintingsBinary(printings));
    expect(decodedP.sets).toEqual(printings.sets);
    expect(decodedP.oracles).toEqual(printings.oracles);
    expect(readUuidBytes(decodedP.scryfallIdBytes, 0)).toBe(uuid1);
    expect(readUuidBytes(decodedP.scryfallIdBytes, 16)).toBe(uuid2);
    expect(decodedP.collectorNumbers).toEqual(['690★', 'C19-221a']);
    expect(priceCentsToUsd(decodedP.priceUsdCents[0]!)).toBe(14.75);
    expect(priceCentsToUsd(decodedP.priceUsdCents[1]!)).toBeNull();
    expect(decodeBorderColor(decodedP.borderCode[0]!)).toBe('borderless');
    expect(decodeFrameEra(decodedP.frameEra[0]!)).toBe('2015');
    expect(decodeTreatmentLabels(decodedP.treatmentFlags[0]!)).toEqual(['Borderless']);
    expect(decodeTreatmentLabels(decodedP.treatmentFlags[1]!)).toEqual(['The List']);

    const artVecs: ScannerArtVectorsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      vectorDim: 4,
      modelId: 'test-model-v1',
      oracleIdx: new Uint32Array([0, 0]),
      representativePrintingIdx: new Uint32Array([0, 1]),
      faceIndex: new Uint8Array([0, 1]),
      vectors: new Int8Array([127, 0, -64, 32, -127, 64, 0, 12]),
    };
    const decodedV = decodeArtVectorsBinary(encodeArtVectorsBinary(artVecs));
    expect(decodedV.modelId).toBe('test-model-v1');
    expect(decodedV.vectorDim).toBe(4);
    expect(Array.from(decodedV.faceIndex)).toEqual([0, 1]);
    expect(Array.from(decodedV.vectors)).toEqual(Array.from(artVecs.vectors));

    const symIdx: ScannerSetSymbolsIndex = {
      schemaVersion: SCANNER_BINARY_SCHEMA_VERSION,
      descriptorDim: 4,
      setCodes: ['cmm', 'lea'],
      descriptors: new Int8Array([10, -20, 30, -40, 50, 60, -70, 80]),
    };
    const decodedS = decodeSetSymbolsBinary(encodeSetSymbolsBinary(symIdx));
    expect(decodedS.setCodes).toEqual(['cmm', 'lea']);
    expect(Array.from(decodedS.descriptors)).toEqual(Array.from(symIdx.descriptors));

    // Rejects corrupted magic bytes
    expect(() => decodePrintingsBinary(new Uint8Array([0, 1, 2, 3, 4, 5]))).toThrow(/Invalid printings binary magic/);
  });

  it('deduplicates identical-art reprints while separating alternate treatments, banned cards, and MDFC faces', () => {
    const sampleCards: ScryfallPrintingRaw[] = [
      // Two identical-art M15 black-border Sol Rings -> should share 1 artwork job!
      {
        id: '00000000-0000-4000-8000-000000000001',
        oracle_id: '10000000-0000-4000-8000-000000000001',
        name: 'Sol Ring',
        layout: 'normal',
        set: 'c21',
        set_name: 'Commander 2021',
        collector_number: '263',
        illustration_id: 'art-mike-bierek',
        frame: '2015',
        border_color: 'black',
        released_at: '2021-04-23',
        games: ['paper'],
        legalities: { commander: 'legal' },
        finishes: ['nonfoil'],
        prices: { usd: '1.25' },
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/sol-c21.jpg' },
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        oracle_id: '10000000-0000-4000-8000-000000000001',
        name: 'Sol Ring',
        layout: 'normal',
        set: 'cmm',
        set_name: 'Commander Masters',
        collector_number: '410',
        illustration_id: 'art-mike-bierek',
        frame: '2015',
        border_color: 'black',
        released_at: '2023-08-04',
        games: ['paper'],
        legalities: { commander: 'legal' },
        finishes: ['nonfoil', 'foil'],
        prices: { usd: '1.10', usd_foil: '2.40' },
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/sol-cmm.jpg' },
      },
      // Borderless Showcase Sol Ring -> MUST get its own artwork job!
      {
        id: '00000000-0000-4000-8000-000000000003',
        oracle_id: '10000000-0000-4000-8000-000000000001',
        name: 'Sol Ring',
        layout: 'normal',
        set: 'cmm',
        set_name: 'Commander Masters',
        collector_number: '690',
        illustration_id: 'art-sol-borderless',
        frame: '2015',
        frame_effects: ['showcase'],
        border_color: 'borderless',
        released_at: '2023-08-04',
        games: ['paper'],
        legalities: { commander: 'legal' },
        finishes: ['nonfoil', 'foil', 'etched'],
        prices: { usd: '18.50', usd_foil: '32.00', usd_etched: '24.00' },
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/sol-bl.jpg' },
      },
      // Banned paper card (Mana Crypt) -> MUST be included with COMMANDER_LEGAL bit = 0
      {
        id: '00000000-0000-4000-8000-000000000004',
        oracle_id: '10000000-0000-4000-8000-000000000002',
        name: 'Mana Crypt',
        layout: 'normal',
        set: '2xm',
        set_name: 'Double Masters',
        collector_number: '270',
        illustration_id: 'art-crypt',
        frame: '2015',
        border_color: 'black',
        released_at: '2020-08-07',
        games: ['paper'],
        legalities: { commander: 'banned' },
        finishes: ['nonfoil', 'foil'],
        prices: { usd: '88.00' },
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/crypt.jpg' },
      },
      // Double-faced MDFC -> MUST emit 2 artwork jobs (front faceIndex=0 and back faceIndex=1)
      {
        id: '00000000-0000-4000-8000-000000000005',
        oracle_id: '10000000-0000-4000-8000-000000000003',
        name: 'Bala Ged Recovery // Bala Ged Sanctuary',
        layout: 'modal_dfc',
        set: 'znr',
        set_name: 'Zendikar Rising',
        collector_number: '180',
        frame: '2015',
        border_color: 'black',
        released_at: '2020-09-25',
        games: ['paper'],
        legalities: { commander: 'legal' },
        card_faces: [
          {
            name: 'Bala Ged Recovery',
            illustration_id: 'art-bg-front',
            image_uris: { normal: 'https://cards.scryfall.io/normal/front/bg.jpg' },
          },
          {
            name: 'Bala Ged Sanctuary',
            illustration_id: 'art-bg-back',
            image_uris: { normal: 'https://cards.scryfall.io/normal/back/bg.jpg' },
          },
        ],
      },
      // Digital-only Arena card -> MUST be skipped
      {
        id: '00000000-0000-4000-8000-000000000006',
        oracle_id: '10000000-0000-4000-8000-000000000004',
        name: 'Arena Digital Only',
        layout: 'normal',
        set: 'ymid',
        collector_number: '1',
        digital: true,
        games: ['arena'],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/arena.jpg' },
      },
    ];

    const built = buildScannerCatalogFromCards(sampleCards);
    expect(built.printingsIndex.collectorNumbers).toEqual(['263', '410', '690', '270', '180']);
    expect(built.stats.skippedRecords).toBe(1);
    expect(built.stats.commanderLegalOracles).toBe(2);
    expect(built.stats.nonCommanderOracles).toBe(1);
    expect(built.stats.multiFaceArtworks).toBe(1);

    // 2 identical Sol Rings share artIdx=0; borderless Sol Ring is artIdx=1; Mana Crypt=2; MDFC front=3 & back=4
    expect(built.printingsIndex.artIdx[0]).toBe(built.printingsIndex.artIdx[1]);
    expect(built.printingsIndex.artIdx[2]).not.toBe(built.printingsIndex.artIdx[0]);
    expect(built.artworkJobs).toHaveLength(5);
    expect(built.artworkJobs[4]?.faceIndex).toBe(1);

    // Commander legality flag preserved per oracle
    const cryptOracle = built.printingsIndex.oracles.find((o) => o.name === 'Mana Crypt');
    expect(cryptOracle).toBeDefined();
    expect(Boolean(cryptOracle!.flags & ORACLE_FLAG.COMMANDER_LEGAL)).toBe(false);

    // Edge cases: ineligible printings (oversized, memorabilia, missing image_status),
    // treatment flags (retro/extended/full-art/textless/serialized), empty finishes -> HAS_NONFOIL,
    // missing illustration_id fallback, and earliest release year retained across out-of-order printings
    const edgeBuilt = buildScannerCatalogFromCards([
      {
        id: '00000000-0000-4000-8000-000000000010',
        oracle_id: '10000000-0000-4000-8000-000000000010',
        name: 'Oversized Card',
        layout: 'normal',
        set: 'cmd',
        collector_number: '1',
        oversized: true,
        games: ['paper'],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/ov.jpg' },
      },
      {
        id: '00000000-0000-4000-8000-000000000011',
        oracle_id: '10000000-0000-4000-8000-000000000011',
        name: 'Memorabilia Card',
        layout: 'normal',
        set: 'ced',
        set_type: 'memorabilia',
        collector_number: '2',
        games: ['paper'],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/mem.jpg' },
      },
      {
        id: '00000000-0000-4000-8000-000000000012',
        oracle_id: '10000000-0000-4000-8000-000000000012',
        name: 'Missing Image Card',
        layout: 'normal',
        set: 'cmm',
        collector_number: '3',
        image_status: 'missing',
        games: ['paper'],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/miss.jpg' },
      },
      {
        id: '00000000-0000-4000-8000-000000000013',
        oracle_id: '10000000-0000-4000-8000-000000000013',
        name: 'Fancy Printing Later',
        layout: 'normal',
        set: 'cmm',
        set_name: 'Commander Masters',
        collector_number: '500',
        frame: '1997',
        frame_effects: ['extendedart'],
        full_art: true,
        textless: true,
        promo_types: ['serialized'],
        released_at: '2025-01-01',
        games: ['paper'],
        finishes: [],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/fancy.jpg' },
      },
      {
        id: '00000000-0000-4000-8000-000000000014',
        oracle_id: '10000000-0000-4000-8000-000000000013',
        name: 'Fancy Printing Earlier',
        layout: 'normal',
        set: 'cmm',
        set_name: 'Commander Masters',
        collector_number: '501',
        released_at: '2023-08-04',
        games: ['paper'],
        image_uris: { normal: 'https://cards.scryfall.io/normal/front/fancy2.jpg' },
      },
    ]);
    expect(edgeBuilt.stats.skippedRecords).toBe(3);
    expect(edgeBuilt.printingsIndex.collectorNumbers).toEqual(['500', '501']);
    expect(edgeBuilt.printingsIndex.sets[0]!.releaseYear).toBe(2023);
    const flags0 = edgeBuilt.printingsIndex.treatmentFlags[0]!;
    expect(Boolean(flags0 & PRINTING_FLAG.HAS_NONFOIL)).toBe(true);
    expect(Boolean(flags0 & PRINTING_FLAG.RETRO)).toBe(true);
    expect(Boolean(flags0 & PRINTING_FLAG.EXTENDED_ART)).toBe(true);
    expect(Boolean(flags0 & PRINTING_FLAG.FULL_ART)).toBe(true);
    expect(Boolean(flags0 & PRINTING_FLAG.TEXTLESS)).toBe(true);
    expect(Boolean(flags0 & PRINTING_FLAG.SERIALIZED)).toBe(true);
    // Missing illustration_id falls back per card so both get separate artwork jobs
    expect(edgeBuilt.artworkJobs).toHaveLength(2);
  });

  it('matches set symbols accurately across Common (black), Uncommon (silver), Rare (gold), and Mythic (orange) colors', async () => {
    const svgs: Record<string, string> = {
      circle: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><circle cx="32" cy="32" r="22" fill="#000"/></svg>',
      triangle: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><polygon points="32,6 58,56 6,56" fill="#000"/></svg>',
      diamond: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><polygon points="32,4 58,32 32,60 6,32" fill="#000"/></svg>',
      cross: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><path d="M24 6 H40 V24 H58 V40 H40 V58 H24 V40 H6 V24 H24 Z" fill="#000"/></svg>',
      bars: '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect x="8" y="10" width="12" height="44" fill="#000"/><rect x="26" y="10" width="12" height="44" fill="#000"/><rect x="44" y="10" width="12" height="44" fill="#000"/></svg>',
    };

    const setNames = Object.keys(svgs);
    const db = new Int8Array(setNames.length * DEFAULT_SET_SYMBOL_DIM);

    const refRgbas = await Promise.all(
      setNames.map((name) => rasterizeSvgToRgba(svgs[name]!, 32)),
    );
    for (let i = 0; i < setNames.length; i++) {
      db.set(computeSetSymbolDescriptorInt8(refRgbas[i]!), i * DEFAULT_SET_SYMBOL_DIM);
    }

    // Re-render each symbol in Common/Uncommon/Rare/Mythic colors on a tan card type-bar background in parallel
    const rarityColors = ['#111111', '#9aa9b8', '#d4a63a', '#e05a1e'];
    const tasks: Array<{ expectedIdx: number; coloredSvg: string }> = [];
    for (let i = 0; i < setNames.length; i++) {
      for (const color of rarityColors) {
        tasks.push({
          expectedIdx: i,
          coloredSvg: svgs[setNames[i]!]!
            .replace(
              '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">',
              '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><rect width="64" height="64" fill="#dcd3c2"/>',
            )
            .replace(/fill="#000"/g, `fill="${color}" stroke="#111" stroke-width="2"`),
        });
      }
    }

    const raws = await Promise.all(
      tasks.map((t) =>
        sharp(Buffer.from(t.coloredSvg), { density: 72 })
          .ensureAlpha()
          .resize(32, 32)
          .raw()
          .toBuffer(),
      ),
    );

    let correct = 0;
    for (let tIdx = 0; tIdx < tasks.length; tIdx++) {
      const raw = raws[tIdx]!;
      const query = computeSetSymbolDescriptor({
        data: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
        width: 32,
        height: 32,
      });

      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let j = 0; j < setNames.length; j++) {
        const score = cosineSimilarityFloatVsInt8(
          query,
          db,
          j * DEFAULT_SET_SYMBOL_DIM,
          DEFAULT_SET_SYMBOL_DIM,
        );
        if (score > bestScore) {
          bestScore = score;
          bestIdx = j;
        }
      }
      if (bestIdx === tasks[tIdx]!.expectedIdx) correct++;
    }

    expect(correct).toBe(tasks.length);
  });

  it('achieves >= 99.5% Top-1 self-retrieval across 200 synthetic cards under lighting, tint, contrast, and shift perturbations', () => {
    const N = 200;
    const dbVectors = new Int8Array(N * DEFAULT_ART_VECTOR_DIM);
    const originals: RgbaImageData[] = [];

    for (let i = 0; i < N; i++) {
      const card = makeSyntheticCardRgba(i + 1, 64, 90);
      originals.push(card);
      dbVectors.set(computeDualCardDescriptorInt8(card), i * DEFAULT_ART_VECTOR_DIM);
    }

    let correct = 0;
    for (let i = 0; i < N; i++) {
      const perturbed = perturbCardLighting(originals[i]!, i);
      const query = computeDualCardDescriptor(perturbed);

      let bestIdx = -1;
      let bestScore = -Infinity;
      for (let j = 0; j < N; j++) {
        const score = cosineSimilarityFloatVsInt8(
          query,
          dbVectors,
          j * DEFAULT_ART_VECTOR_DIM,
          DEFAULT_ART_VECTOR_DIM,
        );
        if (score > bestScore) {
          bestScore = score;
          bestIdx = j;
        }
      }
      if (bestIdx === i) correct++;
    }

    const accuracy = correct / N;
    expect(accuracy).toBeGreaterThanOrEqual(0.995);
  });

  it('builds incremental scanner shards end-to-end and reuses cached vectors on subsequent runs', async () => {
    const workDir = await makeTempDir('r99-scanner-p1-');
    const outDir = path.join(workDir, 'out');
    const cacheDir = path.join(workDir, 'cache');

    // Create 2 real PNG card buffers and 1 SVG set icon in memory
    const cardPngs = new Map<string, Buffer>();
    for (let i = 1; i <= 2; i++) {
      const synth = makeSyntheticCardRgba(i * 17, 64, 90);
      const png = await sharp(Buffer.from(synth.data), {
        raw: { width: synth.width, height: synth.height, channels: 4 },
      })
        .png()
        .toBuffer();
      cardPngs.set(`https://cards.scryfall.io/normal/front/card-${i}.png`, png);
    }
    const setSvg =
      '<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg"><circle cx="32" cy="32" r="24" fill="#000"/></svg>';

    const fetchCalls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input);
      fetchCalls.push(url);
      if (url === 'https://api.scryfall.com/sets') {
        return new Response(
          JSON.stringify({
            data: [{ code: 'cmm', name: 'Commander Masters', icon_svg_uri: 'https://svgs.scryfall.io/sets/cmm.svg' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://svgs.scryfall.io/sets/cmm.svg') {
        return new Response(setSvg, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      const png = cardPngs.get(url);
      if (png) {
        return new Response(new Uint8Array(png), { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Not found', { status: 404 });
    }) as unknown as typeof fetch;

    const card1: ScryfallPrintingRaw = {
      id: '00000000-0000-4000-8000-000000000101',
      oracle_id: '20000000-0000-4000-8000-000000000101',
      name: 'Arcane Signet',
      layout: 'normal',
      set: 'cmm',
      set_name: 'Commander Masters',
      collector_number: '367',
      illustration_id: 'art-signet-1',
      frame: '2015',
      border_color: 'black',
      released_at: '2023-08-04',
      games: ['paper'],
      legalities: { commander: 'legal' },
      prices: { usd: '0.85' },
      image_uris: { normal: 'https://cards.scryfall.io/normal/front/card-1.png' },
    };

    const card2: ScryfallPrintingRaw = {
      id: '00000000-0000-4000-8000-000000000102',
      oracle_id: '20000000-0000-4000-8000-000000000102',
      name: 'Command Tower',
      layout: 'normal',
      set: 'cmm',
      set_name: 'Commander Masters',
      collector_number: '420',
      illustration_id: 'art-tower-1',
      frame: '2015',
      border_color: 'black',
      released_at: '2023-08-04',
      games: ['paper'],
      legalities: { commander: 'legal' },
      prices: { usd: '0.35' },
      image_uris: { normal: 'https://cards.scryfall.io/normal/front/card-2.png' },
    };

    // Run 1: embed card1 + cmm set symbol
    const m1 = await buildScannerIndex({
      outputDir: outDir,
      cacheDir,
      cardsOverride: [card1],
      fetchImpl: mockFetch,
    });
    expect(isValidScannerManifest(m1)).toBe(true);
    expect(m1.counts).toEqual({ oracles: 1, printings: 1, artworks: 1, setSymbols: 1 });
    expect(existsSync(path.join(outDir, 'scanner-printings.bin'))).toBe(true);
    expect(existsSync(path.join(outDir, 'scanner-art-vectors.bin'))).toBe(true);
    expect(existsSync(path.join(outDir, 'scanner-set-symbols.bin'))).toBe(true);

    // Run 2: add card2 -> card1 & cmm set symbol MUST come from incremental cache (0 re-fetches!)
    fetchCalls.length = 0;
    const m2 = await buildScannerIndex({
      outputDir: outDir,
      cacheDir,
      cardsOverride: [card1, card2],
      fetchImpl: mockFetch,
    });
    expect(m2.counts).toEqual({ oracles: 2, printings: 2, artworks: 2, setSymbols: 1 });
    expect(fetchCalls).toEqual(['https://cards.scryfall.io/normal/front/card-2.png']);

    // Verify written binaries decode back cleanly
    const decodedArt = decodeArtVectorsBinary(
      await readFile(path.join(outDir, 'scanner-art-vectors.bin')),
    );
    expect(decodedArt.oracleIdx.length).toBe(2);
    expect(decodedArt.vectorDim).toBe(DEFAULT_ART_VECTOR_DIM);

    // Verify vector disk cache invalidates cleanly on modelId change
    const cacheFile = path.join(cacheDir, 'test-vec-cache.bin');
    await writeVectorDiskCache(cacheFile, {
      modelId: 'model-a',
      vectorDim: 4,
      entries: new Map([['k1', quantizeUnitVectorToInt8([1, 0, 0, 0])]]),
    });
    const hit = await readVectorDiskCache(cacheFile, 'model-a', 4);
    expect(hit.entries.size).toBe(1);
    const miss = await readVectorDiskCache(cacheFile, 'model-b', 4);
    expect(miss.entries.size).toBe(0);
    const dimMiss = await readVectorDiskCache(cacheFile, 'model-a', 8);
    expect(dimMiss.entries.size).toBe(0);
    const missingFile = await readVectorDiskCache(path.join(cacheDir, 'does-not-exist.bin'), 'model-a', 4);
    expect(missingFile.entries.size).toBe(0);

    // Unchanged rebuild preserves generatedAt; skipEmbeddings completes with zero fetches
    fetchCalls.length = 0;
    const m3 = await buildScannerIndex({
      outputDir: outDir,
      cacheDir,
      cardsOverride: [card1, card2],
      fetchImpl: mockFetch,
    });
    expect(m3.version).toBe(m2.version);
    expect(m3.generatedAt).toBe(m2.generatedAt);
    expect(fetchCalls).toEqual([]);

    const skipOut = path.join(workDir, 'skip-out');
    const mSkip = await buildScannerIndex({
      outputDir: skipOut,
      cacheDir: path.join(workDir, 'skip-cache'),
      cardsOverride: [card1, card2],
      limitPrintings: 1,
      skipEmbeddings: true,
      fetchImpl: mockFetch,
    });
    expect(mSkip.counts.printings).toBe(1);
    expect(fetchCalls).toEqual([]);

    // Verify deterministic projection maps 512-dim -> 128-dim consistently
    const raw512 = Float32Array.from({ length: 512 }, (_, i) => Math.sin(i * 0.1));
    const pA = projectVectorDeterministic(raw512, 128);
    const pB = projectVectorDeterministic(raw512, 128);
    expect(pA.length).toBe(128);
    expect(Array.from(pA)).toEqual(Array.from(pB));
  });
});
