import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hydrateCompactCard,
  type CompactCard,
  type SerializedCompactCard,
} from '../src/types/card.js';
import type {
  FeaturedDeckRecord,
  FeaturedDecksFeed,
} from '../src/types/featuredDeck.js';
import {
  buildCatalogCardResolver,
  buildValidatedFeaturedDeck,
  curateFeaturedDecksFeed,
} from './lib/featured-deck-builder.js';
import {
  fetchArchidektCandidates,
  fetchEdhTop16Candidates,
  fetchMtgJsonPreconCandidates,
  type RawFeaturedDeckCandidate,
} from './lib/featured-deck-sources.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ROOT_DIR = resolve(__dirname, '..');
const CARDS_PATH = resolve(ROOT_DIR, 'public/data/cards.min.json');
const OUTPUT_PATH = resolve(ROOT_DIR, 'public/data/featured-decks.json');

function loadLocalCatalog(): CompactCard[] {
  if (!existsSync(CARDS_PATH)) {
    throw new Error(
      `Card catalog not found at ${CARDS_PATH}. Run "npm run build:cards" first.`,
    );
  }
  const raw = JSON.parse(readFileSync(CARDS_PATH, 'utf-8')) as SerializedCompactCard[];
  return raw.map(hydrateCompactCard);
}

function loadExistingFeed(): FeaturedDeckRecord[] {
  if (!existsSync(OUTPUT_PATH)) return [];
  try {
    const parsed = JSON.parse(readFileSync(OUTPUT_PATH, 'utf-8')) as Partial<FeaturedDecksFeed>;
    return Array.isArray(parsed.decks) ? parsed.decks : [];
  } catch {
    return [];
  }
}

async function main() {
  const startTime = Date.now();
  console.log('🌊 Ripple99 Featured Decks Pipeline — Starting...');

  const cards = loadLocalCatalog();
  const resolver = buildCatalogCardResolver(cards);
  console.log(`📚 Loaded ${cards.length.toLocaleString()} local Commander cards.`);

  const log = (msg: string) => console.log(`  • ${msg}`);

  const [archidektRes, edhTop16Res, preconRes] = await Promise.allSettled([
    fetchArchidektCandidates({ log }),
    fetchEdhTop16Candidates({ log }),
    fetchMtgJsonPreconCandidates({ log }),
  ]);

  const rawCandidates: RawFeaturedDeckCandidate[] = [];
  if (archidektRes.status === 'fulfilled') rawCandidates.push(...archidektRes.value);
  if (edhTop16Res.status === 'fulfilled') rawCandidates.push(...edhTop16Res.value);
  if (preconRes.status === 'fulfilled') rawCandidates.push(...preconRes.value);

  const freshlyValidated: FeaturedDeckRecord[] = [];
  let rejectedCount = 0;

  for (const candidate of rawCandidates) {
    const built = buildValidatedFeaturedDeck(candidate, resolver);
    if (built) {
      freshlyValidated.push(built);
    } else {
      rejectedCount += 1;
    }
  }

  console.log(
    `✅ Validated ${freshlyValidated.length} fresh decks (${rejectedCount} filtered by 100-card legality & health gates).`,
  );

  const TARGET_POOL_SIZE = 96;

  // Preserve previously published valid decks as backfill if any source hiccupped or fresh count < 96
  const existingDecks = loadExistingFeed();
  const freshIds = new Set(freshlyValidated.map((d) => d.id));
  const activeSources = new Set(freshlyValidated.map((d) => d.source));
  const missingSourceFallbacks = existingDecks.filter(
    (d) => !activeSources.has(d.source) && !freshIds.has(d.id),
  );

  let combined = [...freshlyValidated, ...missingSourceFallbacks];
  let feed = curateFeaturedDecksFeed(combined, {
    targetPoolSize: TARGET_POOL_SIZE,
    maxPerCommander: 2,
  });

  if (feed.decks.length < TARGET_POOL_SIZE && existingDecks.length > 0) {
    const usedIds = new Set(combined.map((d) => d.id));
    const backfill = existingDecks.filter((d) => !usedIds.has(d.id));
    if (backfill.length > 0) {
      combined = [...combined, ...backfill];
      feed = curateFeaturedDecksFeed(combined, {
        targetPoolSize: TARGET_POOL_SIZE,
        maxPerCommander: 2,
      });
    }
  }

  if (feed.decks.length === 0) {
    throw new Error('No valid featured decks could be produced from any source or cache.');
  }

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  const serialized = JSON.stringify(feed);
  writeFileSync(OUTPUT_PATH, serialized, 'utf-8');

  const sizeKb = (Buffer.byteLength(serialized, 'utf-8') / 1024).toFixed(1);
  const bySource = feed.decks.reduce<Record<string, number>>((acc, d) => {
    acc[d.source] = (acc[d.source] ?? 0) + 1;
    return acc;
  }, {});

  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(
    `✨ Wrote ${feed.decks.length} curated decks (${sizeKb} KB, v${feed.version}) to public/data/featured-decks.json in ${elapsedSec}s`,
  );
  console.log(`   Source mix:`, bySource);
}

main().catch((err) => {
  console.error('❌ Featured decks build failed:', err);
  process.exit(1);
});
