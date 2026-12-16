import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  convertCloudDeckToFeaturedDeck,
  mergeFeaturedDeckPools,
  PUBLIC_CLOUD_DECKS_TTL_MS,
  readCachedPublicCloudDecks,
  readCachedStaticFeaturedDecks,
  saveCachedPublicCloudDecks,
  syncStaticFeaturedDecks,
} from '../db/featuredDecksDb.js';
import type { CompactCard, FunctionalRole, ManaColor } from '../types/card.js';
import type { CloudDeckRecord } from '../types/cloud.js';
import type { FeaturedDeckRecord, FeaturedDecksFeed } from '../types/featuredDeck.js';

function makeCard(overrides: Partial<CompactCard> & { id: string; name: string }): CompactCard {
  const { id, name, ...rest } = overrides;
  return {
    id,
    oracleId: rest.oracleId ?? `oracle-${id}`,
    name,
    manaCost: rest.manaCost ?? '{2}',
    cmc: rest.cmc ?? 2,
    typeLine: rest.typeLine ?? 'Creature — Elf',
    oracleText: rest.oracleText ?? '',
    colors: rest.colors ?? [],
    colorIdentity: rest.colorIdentity ?? [],
    keywords: rest.keywords ?? [],
    edhrecRank: rest.edhrecRank ?? 300,
    priceUsd: rest.priceUsd ?? 1.0,
    imageNormal: rest.imageNormal ?? 'https://cards.scryfall.io/normal/front/a/b/abc.jpg',
    imageSmall: rest.imageSmall ?? 'https://cards.scryfall.io/small/front/a/b/abc.jpg',
    layout: rest.layout ?? 'normal',
    isCommanderEligible: rest.isCommanderEligible ?? false,
    roles: rest.roles ?? [],
    themes: rest.themes ?? [],
    ...rest,
  };
}

function makeSampleFeaturedDeck(
  id: string,
  source: FeaturedDeckRecord['source'] = 'archidekt',
): FeaturedDeckRecord {
  return {
    id,
    name: `Deck ${id}`,
    author: source === 'ripple99' ? '@builder' : 'Builder',
    source,
    publishedAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    commanderIds: ['cmd-1'],
    mainboard: { 'land-1': 99 },
    colorIdentity: ['G'],
    badges: source === 'ripple99' ? ['community'] : ['synergy'],
    themes: ['tokens'],
    summary: 'Sample summary.',
    estimatedPriceUsd: 80,
    avgCmc: 2.9,
    roleSummary: { lands: 36, ramp: 10, draw: 10, removal: 8, wipe: 3 },
    qualityScore: 84,
  };
}

function makeValidCloudDeckAndCards(): {
  cloudDeck: CloudDeckRecord;
  resolvedById: Record<string, CompactCard>;
} {
  const cmd = makeCard({
    id: 'cmd-g',
    oracleId: 'oracle-cmd-g',
    name: 'Selvala, Heart of the Wilds',
    colors: ['G'],
    colorIdentity: ['G'],
    isCommanderEligible: true,
    themes: ['ramp', 'counters'],
    priceUsd: 8,
  });
  const forest = makeCard({
    id: 'land-forest',
    oracleId: 'oracle-forest',
    name: 'Forest',
    cmc: 0,
    typeLine: 'Basic Land — Forest',
    colorIdentity: ['G'],
    maxCopies: null,
    priceUsd: 0.1,
  });

  const resolvedById: Record<string, CompactCard> = {
    'oracle-cmd-g': cmd,
    'cmd-g': cmd,
    'oracle-forest': forest,
    'land-forest': forest,
  };
  const mainboard: Record<string, number> = { 'oracle-forest': 36 };

  for (let i = 1; i <= 63; i++) {
    const roles: FunctionalRole[] = [];
    if (i <= 10) roles.push('ramp');
    else if (i <= 20) roles.push('draw');
    else if (i <= 28) roles.push('removal');
    else if (i <= 31) roles.push('wipe');
    const c = makeCard({
      id: `g-card-${i}`,
      oracleId: `oracle-g-${i}`,
      name: `Green Card ${i}`,
      colors: ['G'] as ManaColor[],
      colorIdentity: ['G'] as ManaColor[],
      roles,
      themes: ['counters'],
      priceUsd: 0.8,
    });
    resolvedById[c.oracleId] = c;
    resolvedById[c.id] = c;
    mainboard[c.oracleId] = 1;
  }

  const cloudDeck: CloudDeckRecord = {
    id: 'cloud-deck-1',
    ownerUid: 'uid-1',
    ownerHandle: 'forestmage',
    name: 'Selvala Big Mana',
    description: 'Tap Selvala for huge mana and draw through the whole deck cleanly.',
    commanderOracleIds: ['oracle-cmd-g'],
    colorIdentity: ['G'],
    mainboard,
    sideboard: {},
    synergyThemes: ['counters'],
    cardCount: 100,
    lockSearchToCommanderIdentity: true,
    visibility: 'public',
    sharedWithUids: [],
    revision: 2,
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    deletedAt: null,
  };

  return { cloudDeck, resolvedById };
}

describe('featuredDecksDb — offline cache, TTL & public cloud merge', () => {
  it('caches static feed in IndexedDB and falls back cleanly when offline', async () => {
    const db = new MtgCardDatabase(`test-featured-offline-${Math.random()}`);
    const sampleFeed: FeaturedDecksFeed = {
      version: 'v123',
      generatedAt: '2026-12-15T04:00:00.000Z',
      decks: [makeSampleFeaturedDeck('arch-1')],
    };

    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => sampleFeed,
    });

    const first = await syncStaticFeaturedDecks({ db, fetchImpl: okFetch });
    expect(first.fromCache).toBe(false);
    expect(first.feed.decks).toHaveLength(1);

    const cached = await readCachedStaticFeaturedDecks(db);
    expect(cached?.version).toBe('v123');

    // Simulate offline failure -> must return cached feed seamlessly
    const failingFetch = vi.fn().mockRejectedValue(new Error('Network offline'));
    const second = await syncStaticFeaturedDecks({ db, fetchImpl: failingFetch });
    expect(second.fromCache).toBe(true);
    expect(second.feed.version).toBe('v123');
    expect(second.feed.decks).toHaveLength(1);

    await db.delete();
  });

  it('enforces 30-minute TTL for cached public cloud decks', async () => {
    const db = new MtgCardDatabase(`test-featured-ttl-${Math.random()}`);
    const { cloudDeck } = makeValidCloudDeckAndCards();

    await saveCachedPublicCloudDecks([cloudDeck], db);
    const now = Date.now();
    const fresh = await readCachedPublicCloudDecks(db, now + 5 * 60 * 1000);
    expect(fresh?.isFresh).toBe(true);
    expect(fresh?.decks).toHaveLength(1);

    const stale = await readCachedPublicCloudDecks(
      db,
      now + PUBLIC_CLOUD_DECKS_TTL_MS + 10_000,
    );
    expect(stale?.isFresh).toBe(false);
    expect(stale?.decks).toHaveLength(1);

    await db.delete();
  });

  it('validates complete 100-card public cloud decks and rejects incomplete drafts', () => {
    const { cloudDeck, resolvedById } = makeValidCloudDeckAndCards();

    const converted = convertCloudDeckToFeaturedDeck(cloudDeck, resolvedById);
    expect(converted).not.toBeNull();
    expect(converted!.source).toBe('ripple99');
    expect(converted!.author).toBe('@forestmage');
    expect(converted!.badges).toContain('community');
    expect(converted!.badges.length).toBeLessThanOrEqual(2);

    // Work-in-progress (<100 cards) must be rejected from Home
    const wipDeck: CloudDeckRecord = {
      ...cloudDeck,
      mainboard: { 'oracle-forest': 30 },
      cardCount: 31,
    };
    expect(convertCloudDeckToFeaturedDeck(wipDeck, resolvedById)).toBeNull();

    // Non-public deck must be rejected
    expect(
      convertCloudDeckToFeaturedDeck({ ...cloudDeck, visibility: 'private' }, resolvedById),
    ).toBeNull();
  });

  it('blends Ripple99 community decks evenly into the static feed', () => {
    const staticDecks = Array.from({ length: 8 }, (_, i) =>
      makeSampleFeaturedDeck(`ext-${i + 1}`, 'archidekt'),
    );
    const commDecks = [
      makeSampleFeaturedDeck('comm-1', 'ripple99'),
      makeSampleFeaturedDeck('comm-2', 'ripple99'),
    ];

    const merged = mergeFeaturedDeckPools(staticDecks, commDecks);
    expect(merged).toHaveLength(10);
    expect(merged[0]!.id).toBe('ext-1');
    expect(merged[1]!.id).toBe('comm-1');
    expect(merged[5]!.id).toBe('comm-2');
  });
});
