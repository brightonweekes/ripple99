import { createHash } from 'node:crypto';
import type { CompactCard } from '../../src/types/card.js';
import type { DeckCardEntry } from '../../src/types/deck.js';
import {
  evaluateFeaturedDeckCandidate,
  type FeaturedDeckRecord,
  type FeaturedDecksFeed,
} from '../../src/types/featuredDeck.js';
import type { RawDeckCardEntry, RawFeaturedDeckCandidate } from './featured-deck-sources.js';

export interface CatalogCardResolver {
  byId: Map<string, CompactCard>;
  byOracleId: Map<string, CompactCard>;
  byNameLower: Map<string, CompactCard>;
  byFrontFaceLower: Map<string, CompactCard>;
}

/**
 * Builds fast lookup maps for resolving raw external decklist entries against `cards.min.json`,
 * supporting exact card IDs, Scryfall oracleIds, full names, and MDFC/split front-face names.
 */
export function buildCatalogCardResolver(cards: readonly CompactCard[]): CatalogCardResolver {
  const byId = new Map<string, CompactCard>();
  const byOracleId = new Map<string, CompactCard>();
  const byNameLower = new Map<string, CompactCard>();
  const byFrontFaceLower = new Map<string, CompactCard>();

  for (const card of cards) {
    byId.set(card.id, card);
    if (card.oracleId && !byOracleId.has(card.oracleId)) {
      byOracleId.set(card.oracleId, card);
    }
    const lower = card.name.trim().toLowerCase();
    if (!byNameLower.has(lower)) {
      byNameLower.set(lower, card);
    }
    const splitIdx = lower.indexOf(' // ');
    if (splitIdx > 0) {
      const front = lower.slice(0, splitIdx).trim();
      if (front && !byFrontFaceLower.has(front)) {
        byFrontFaceLower.set(front, card);
      }
    }
  }

  return { byId, byOracleId, byNameLower, byFrontFaceLower };
}

export function resolveRawDeckCard(
  entry: RawDeckCardEntry,
  resolver: CatalogCardResolver,
): CompactCard | null {
  if (entry.oracleId) {
    const byOracle = resolver.byOracleId.get(entry.oracleId);
    if (byOracle) return byOracle;
  }

  const normalized = entry.name.trim().toLowerCase();
  if (!normalized) return null;

  const exact = resolver.byNameLower.get(normalized);
  if (exact) return exact;

  const frontFace = resolver.byFrontFaceLower.get(normalized);
  if (frontFace) return frontFace;

  const splitIdx = normalized.indexOf(' // ');
  if (splitIdx > 0) {
    const front = normalized.slice(0, splitIdx).trim();
    const byFront = resolver.byNameLower.get(front) ?? resolver.byFrontFaceLower.get(front);
    if (byFront) return byFront;
  }

  return null;
}

/**
 * Resolves and validates a single raw external candidate against the local Commander catalog.
 */
export function buildValidatedFeaturedDeck(
  candidate: RawFeaturedDeckCandidate,
  resolver: CatalogCardResolver,
): FeaturedDeckRecord | null {
  const commanders: CompactCard[] = [];
  const commanderIds = new Set<string>();

  for (const rawCmd of candidate.commanders) {
    const card = resolveRawDeckCard(rawCmd, resolver);
    if (!card || !card.isCommanderEligible) return null;
    if (commanderIds.has(card.id)) continue;
    commanderIds.add(card.id);
    commanders.push(card);
  }

  if (commanders.length < 1 || commanders.length > 2) return null;

  const mainboardMap = new Map<string, DeckCardEntry>();
  const mainboardCounts: Record<string, number> = {};

  for (const rawCard of candidate.mainboard) {
    if (rawCard.quantity <= 0) continue;
    const card = resolveRawDeckCard(rawCard, resolver);
    if (!card) return null; // Never publish decks with unresolved/missing cards
    if (commanderIds.has(card.id)) continue;

    const prev = mainboardMap.get(card.id);
    const nextQty = (prev?.quantity ?? 0) + rawCard.quantity;
    mainboardMap.set(card.id, { card, quantity: nextQty });
    mainboardCounts[card.id] = nextQty;
  }

  const evaluation = evaluateFeaturedDeckCandidate({
    name: candidate.name,
    author: candidate.author,
    source: candidate.source,
    commanders,
    mainboardEntries: Array.from(mainboardMap.values()),
    rawDescription: candidate.rawDescription,
    popularityHint: candidate.popularityHint,
    updatedAt: candidate.updatedAt,
  });

  if (!evaluation.valid) return null;

  return {
    id: candidate.id,
    name: candidate.name.trim(),
    author: candidate.author.trim(),
    source: candidate.source,
    ...(candidate.sourceUrl ? { sourceUrl: candidate.sourceUrl } : {}),
    publishedAt: candidate.publishedAt,
    updatedAt: candidate.updatedAt,
    commanderIds: commanders.map((c) => c.id),
    mainboard: mainboardCounts,
    colorIdentity: evaluation.colorIdentity,
    badges: evaluation.badges,
    themes: evaluation.themes,
    summary: evaluation.summary,
    estimatedPriceUsd: evaluation.estimatedPriceUsd,
    avgCmc: evaluation.analytics.averageCmc,
    roleSummary: evaluation.roleSummary,
    qualityScore: evaluation.qualityScore,
  };
}

export interface CurateFeaturedDecksOptions {
  targetPoolSize?: number;
  maxPerCommander?: number;
  generatedAt?: string;
}

/**
 * Deduplicates by deck ID and commander, balances across sources (fresh Archidekt brews,
 * high-power EDHTop16 lists, official Precons), and orders the top fold so both newcomers
 * and veterans immediately see diverse, high-quality decks.
 */
export function curateFeaturedDecksFeed(
  validatedDecks: readonly FeaturedDeckRecord[],
  options: CurateFeaturedDecksOptions = {},
): FeaturedDecksFeed {
  const targetPoolSize = options.targetPoolSize ?? 54;
  const maxPerCommander = options.maxPerCommander ?? 2;
  const generatedAt = options.generatedAt ?? new Date().toISOString();

  // Deduplicate by ID (keep highest qualityScore / newest)
  const byId = new Map<string, FeaturedDeckRecord>();
  for (const deck of validatedDecks) {
    const existing = byId.get(deck.id);
    if (
      !existing ||
      deck.qualityScore > existing.qualityScore ||
      (deck.qualityScore === existing.qualityScore &&
        deck.updatedAt.localeCompare(existing.updatedAt) > 0)
    ) {
      byId.set(deck.id, deck);
    }
  }

  const sortByRank = (list: FeaturedDeckRecord[]) =>
    list.sort(
      (a, b) =>
        b.qualityScore - a.qualityScore ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    );

  const highPowerPool = sortByRank(
    Array.from(byId.values()).filter(
      (d) => d.source === 'edhtop16' || d.badges.includes('high-power'),
    ),
  );
  const highPowerIds = new Set(highPowerPool.map((d) => d.id));
  const archidektPool = sortByRank(
    Array.from(byId.values()).filter(
      (d) => d.source === 'archidekt' && !highPowerIds.has(d.id),
    ),
  );
  const preconPool = sortByRank(
    Array.from(byId.values()).filter((d) => d.source === 'precon'),
  );
  const otherPool = sortByRank(
    Array.from(byId.values()).filter(
      (d) =>
        d.source !== 'archidekt' &&
        d.source !== 'edhtop16' &&
        d.source !== 'precon' &&
        !highPowerIds.has(d.id),
    ),
  );

  const commanderCounts = new Map<string, number>();
  const pickedIds = new Set<string>();
  const selected: FeaturedDeckRecord[] = [];

  const commanderKey = (deck: FeaturedDeckRecord): string =>
    [...deck.commanderIds].sort().join('+');

  const canTake = (deck: FeaturedDeckRecord): boolean => {
    if (pickedIds.has(deck.id)) return false;
    const key = commanderKey(deck);
    return (commanderCounts.get(key) ?? 0) < maxPerCommander;
  };

  const take = (deck: FeaturedDeckRecord): void => {
    pickedIds.add(deck.id);
    const key = commanderKey(deck);
    commanderCounts.set(key, (commanderCounts.get(key) ?? 0) + 1);
    selected.push(deck);
  };

  const pullNext = (pool: FeaturedDeckRecord[]): FeaturedDeckRecord | null => {
    while (pool.length > 0) {
      const next = pool.shift()!;
      if (canTake(next)) return next;
    }
    return null;
  };

  // Interleave in balanced rhythm (2 Archidekt brews -> 1 Precon -> 1 High Power) for immediate
  // variety across beginners, budget builders, synergy brewers, and veterans in the first 12 cards.
  const rhythm: Array<FeaturedDeckRecord[]> = [
    archidektPool,
    archidektPool,
    preconPool,
    highPowerPool,
  ];
  let cursor = 0;
  let stalledRounds = 0;

  while (selected.length < targetPoolSize && stalledRounds < rhythm.length) {
    const bucket = rhythm[cursor % rhythm.length]!;
    cursor += 1;
    const next = pullNext(bucket);
    if (next) {
      take(next);
      stalledRounds = 0;
    } else {
      stalledRounds += 1;
    }
  }

  // Fill any remaining slots from leftover pools
  for (const leftover of [archidektPool, highPowerPool, preconPool, otherPool]) {
    while (selected.length < targetPoolSize) {
      const next = pullNext(leftover);
      if (!next) break;
      take(next);
    }
  }

  const hash = createHash('sha256')
    .update(JSON.stringify(selected.map((d) => [d.id, d.updatedAt, d.qualityScore])))
    .digest('hex')
    .slice(0, 16);

  return {
    version: hash,
    generatedAt,
    decks: selected,
  };
}
