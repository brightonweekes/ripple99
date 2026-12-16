import type { FeaturedDeckSource } from '../../src/types/featuredDeck.js';

export interface RawDeckCardEntry {
  name: string;
  oracleId?: string;
  quantity: number;
}

export interface RawFeaturedDeckCandidate {
  id: string;
  name: string;
  author: string;
  source: FeaturedDeckSource;
  sourceUrl?: string;
  publishedAt: string;
  updatedAt: string;
  commanders: RawDeckCardEntry[];
  mainboard: RawDeckCardEntry[];
  rawDescription?: string;
  popularityHint?: number;
}

export interface SourceFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  paceMs?: number;
  log?: (msg: string) => void;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PACE_MS = 220;
const USER_AGENT = 'Ripple99/1.0 (+https://ripple99.pages.dev)';

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJsonWithTimeout<T>(
  url: string,
  options: {
    fetchImpl: typeof fetch;
    timeoutMs: number;
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const resp = await options.fetchImpl(url, {
      method: options.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        ...(options.headers ?? {}),
      },
      body: options.body,
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    return (await resp.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. Archidekt Public Search + Deck API Adapter
// ---------------------------------------------------------------------------

interface ArchidektSearchResultItem {
  id?: number;
  name?: string;
  updatedAt?: string;
  createdAt?: string;
  viewCount?: number;
  size?: number;
  owner?: { username?: string };
}

interface ArchidektSearchResponse {
  results?: ArchidektSearchResultItem[];
}

interface ArchidektDeckCard {
  quantity?: number;
  categories?: string[];
  card?: {
    oracleCard?: {
      name?: string;
      uid?: string;
    };
  };
}

interface ArchidektDeckDetailResponse {
  id?: number;
  name?: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  viewCount?: number;
  owner?: { username?: string };
  cards?: ArchidektDeckCard[];
}

function isExcludedArchidektCategory(categories: readonly string[]): boolean {
  for (const rawCat of categories) {
    const lower = rawCat.toLowerCase();
    if (
      lower === 'maybeboard' ||
      lower === 'sideboard' ||
      lower === 'considering' ||
      lower === 'tokens'
    ) {
      return true;
    }
  }
  return false;
}

function isCommanderArchidektCategory(categories: readonly string[]): boolean {
  return categories.some((c) => c.toLowerCase() === 'commander');
}

function isArchidektPreconMirror(detail: ArchidektDeckDetailResponse): boolean {
  const owner = detail.owner?.username?.trim().toLowerCase() ?? '';
  if (owner.includes('precon') || owner === 'archidekt' || owner === 'wotc') {
    return true;
  }
  const name = detail.name?.trim().toLowerCase() ?? '';
  if (name.includes('commander deck') || name.includes('collector\'s edition')) {
    return true;
  }
  return false;
}

function parseArchidektDeckDetail(
  detail: ArchidektDeckDetailResponse,
): RawFeaturedDeckCandidate | null {
  if (!detail.id || !detail.name || !Array.isArray(detail.cards)) return null;
  if (isArchidektPreconMirror(detail)) return null;

  const commanders: RawDeckCardEntry[] = [];
  const mainboard: RawDeckCardEntry[] = [];

  for (const item of detail.cards) {
    const qty = Math.max(0, Math.floor(item.quantity ?? 0));
    const cardName = item.card?.oracleCard?.name?.trim();
    if (qty <= 0 || !cardName) continue;

    const categories = Array.isArray(item.categories) ? item.categories : [];
    if (isExcludedArchidektCategory(categories)) continue;

    const entry: RawDeckCardEntry = {
      name: cardName,
      ...(item.card?.oracleCard?.uid ? { oracleId: item.card.oracleCard.uid } : {}),
      quantity: qty,
    };

    if (isCommanderArchidektCategory(categories)) {
      commanders.push({ ...entry, quantity: 1 });
    } else {
      mainboard.push(entry);
    }
  }

  if (commanders.length === 0 || mainboard.length < 40) return null;

  const now = new Date().toISOString();
  const views = Math.max(0, detail.viewCount ?? 0);
  const popularityHint = Math.min(15, Math.round(Math.log10(views + 10) * 3.8));

  return {
    id: `archidekt-${detail.id}`,
    name: detail.name.trim(),
    author: detail.owner?.username?.trim() || 'Archidekt Builder',
    source: 'archidekt',
    sourceUrl: `https://archidekt.com/decks/${detail.id}`,
    publishedAt: detail.createdAt || detail.updatedAt || now,
    updatedAt: detail.updatedAt || detail.createdAt || now,
    commanders,
    mainboard,
    rawDescription: typeof detail.description === 'string' ? detail.description : undefined,
    popularityHint,
  };
}

export async function fetchArchidektCandidates(
  options: SourceFetchOptions = {},
): Promise<RawFeaturedDeckCandidate[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const paceMs = options.paceMs ?? DEFAULT_PACE_MS;
  const log = options.log ?? (() => {});

  // Combine recently updated creative brews, popular lists, budget brews, and cEDH/high-power lists
  const searchUrls = [
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-updatedAt&pageSize=35&page=1',
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-updatedAt&pageSize=35&page=2',
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-updatedAt&pageSize=35&page=3',
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-viewCount&pageSize=35&page=1',
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-viewCount&pageSize=35&page=2',
    'https://archidekt.com/api/decks/v3/?formats=3&orderBy=-viewCount&pageSize=35&page=3',
    'https://archidekt.com/api/decks/v3/?formats=3&name=budget&orderBy=-viewCount&pageSize=30&page=1',
    'https://archidekt.com/api/decks/v3/?formats=3&name=cEDH&orderBy=-viewCount&pageSize=30&page=1',
  ];

  const candidateIds = new Set<number>();
  for (const url of searchUrls) {
    try {
      const data = await fetchJsonWithTimeout<ArchidektSearchResponse>(url, {
        fetchImpl,
        timeoutMs,
      });
      const results = Array.isArray(data.results) ? data.results : [];
      for (const item of results) {
        const owner = item.owner?.username?.trim().toLowerCase() ?? '';
        const nameLower = item.name?.trim().toLowerCase() ?? '';
        if (
          owner.includes('precon') ||
          owner === 'archidekt' ||
          nameLower.includes('commander deck') ||
          nameLower.includes("collector's edition")
        ) {
          continue;
        }
        if (typeof item.id === 'number' && (!item.size || (item.size >= 98 && item.size <= 102))) {
          candidateIds.add(item.id);
        }
      }
    } catch (err: unknown) {
      log(`Archidekt search slice skipped (${url}): ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(paceMs);
  }

  const idsToFetch = Array.from(candidateIds).slice(0, 180);
  const candidates: RawFeaturedDeckCandidate[] = [];

  for (const deckId of idsToFetch) {
    try {
      const detail = await fetchJsonWithTimeout<ArchidektDeckDetailResponse>(
        `https://archidekt.com/api/decks/${deckId}/`,
        { fetchImpl, timeoutMs },
      );
      const parsed = parseArchidektDeckDetail(detail);
      if (parsed) {
        candidates.push(parsed);
      }
    } catch {
      // Skip individual failed deck fetches quietly
    }
    await sleep(paceMs);
  }

  log(`Archidekt: fetched ${candidates.length} raw candidates from ${idsToFetch.length} deck IDs.`);
  return candidates;
}

// ---------------------------------------------------------------------------
// 2. EDHTop16 Public GraphQL API Adapter (High-Power / Tournament Lists)
// ---------------------------------------------------------------------------

interface EdhTop16EntryNode {
  player?: { name?: string };
  standing?: number;
  decklist?: string | null;
  maindeck?: Array<{ name?: string; id?: string }>;
  commander?: { name?: string };
  tournament?: {
    name?: string;
    tournamentDate?: string;
    size?: number;
  };
}

interface EdhTop16CommanderNode {
  name?: string;
  entries?: {
    edges?: Array<{ node?: EdhTop16EntryNode }>;
  };
}

interface EdhTop16GraphQlResponse {
  data?: {
    commanders?: {
      edges?: Array<{ node?: EdhTop16CommanderNode }>;
    };
  };
}

const EDHTOP16_QUERY = `
query TopRecentDecks {
  commanders(first: 20, sortBy: POPULARITY, timePeriod: THREE_MONTHS) {
    edges {
      node {
        name
        entries(first: 2, sortBy: TOP) {
          edges {
            node {
              standing
              decklist
              player { name }
              tournament {
                name
                tournamentDate
                size
              }
              maindeck {
                name
              }
            }
          }
        }
      }
    }
  }
}
`;

export function parseEdhTop16CommanderNames(rawName: string): string[] {
  return rawName
    .split(/\s*\/\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .slice(0, 2);
}

export async function fetchEdhTop16Candidates(
  options: SourceFetchOptions = {},
): Promise<RawFeaturedDeckCandidate[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const log = options.log ?? (() => {});

  try {
    const resp = await fetchJsonWithTimeout<EdhTop16GraphQlResponse>(
      'https://edhtop16.com/api/graphql',
      {
        fetchImpl,
        timeoutMs,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: EDHTOP16_QUERY }),
      },
    );

    const commanderEdges = resp.data?.commanders?.edges ?? [];
    const candidates: RawFeaturedDeckCandidate[] = [];
    const seenIds = new Set<string>();

    for (const cmdEdge of commanderEdges) {
      const cmdNode = cmdEdge?.node;
      if (!cmdNode?.name) continue;
      const commanderNames = parseEdhTop16CommanderNames(cmdNode.name);
      if (commanderNames.length === 0) continue;

      const entryEdges = cmdNode.entries?.edges ?? [];
      for (const entryEdge of entryEdges) {
        const node = entryEdge?.node;
        const maindeck = node?.maindeck;
        if (!node || !Array.isArray(maindeck) || maindeck.length < 90) continue;

        const cmdNameSet = new Set(commanderNames.map((n) => n.toLowerCase()));
        const mainCounts = new Map<string, number>();

        for (const card of maindeck) {
          const cardName = card?.name?.trim();
          if (!cardName) continue;
          if (cmdNameSet.has(cardName.toLowerCase())) continue;
          mainCounts.set(cardName, (mainCounts.get(cardName) ?? 0) + 1);
        }

        const tournamentName = node.tournament?.name?.trim() || 'Tournament Top Cut';
        const standingLabel =
          typeof node.standing === 'number' && node.standing > 0
            ? `#${node.standing}`
            : 'Top Cut';
        const playerName = node.player?.name?.trim() || 'Tournament Pilot';
        const rawDate = node.tournament?.tournamentDate || new Date().toISOString();
        const isoDate = Number.isFinite(Date.parse(rawDate))
          ? new Date(rawDate).toISOString()
          : new Date().toISOString();

        const slug = `${cmdNode.name}-${playerName}-${standingLabel}`
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 64);
        const id = `edhtop16-${slug}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        const shortCmd = commanderNames
          .map((n) => n.split(',')[0]!.trim())
          .join(' & ');

        candidates.push({
          id,
          name: `${shortCmd} (${standingLabel})`,
          author: playerName,
          source: 'edhtop16',
          sourceUrl:
            typeof node.decklist === 'string' && /^https?:\/\//i.test(node.decklist)
              ? node.decklist
              : `https://edhtop16.com/commander/${encodeURIComponent(cmdNode.name)}`,
          publishedAt: isoDate,
          updatedAt: isoDate,
          commanders: commanderNames.map((name) => ({ name, quantity: 1 })),
          mainboard: Array.from(mainCounts.entries()).map(([name, quantity]) => ({
            name,
            quantity,
          })),
          rawDescription: `${standingLabel} finish at ${tournamentName}${
            node.tournament?.size ? ` (${node.tournament.size} players)` : ''
          }.`,
          popularityHint:
            typeof node.standing === 'number' && node.standing <= 4
              ? 14
              : 11,
        });
      }
    }

    log(`EDHTop16: fetched ${candidates.length} raw tournament candidates.`);
    return candidates;
  } catch (err: unknown) {
    log(`EDHTop16 source skipped: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// 3. MTGJSON Official Wizards Commander Precons Adapter (Starter-Friendly)
// ---------------------------------------------------------------------------

interface MtgJsonDeckListItem {
  code?: string;
  fileName?: string;
  name?: string;
  releaseDate?: string;
  type?: string;
}

interface MtgJsonDeckListResponse {
  data?: MtgJsonDeckListItem[];
}

interface MtgJsonDeckCard {
  name?: string;
  count?: number;
  identifiers?: {
    scryfallOracleId?: string;
  };
}

interface MtgJsonDeckFileResponse {
  data?: {
    name?: string;
    code?: string;
    releaseDate?: string;
    commander?: MtgJsonDeckCard[];
    mainBoard?: MtgJsonDeckCard[];
  };
}

export async function fetchMtgJsonPreconCandidates(
  options: SourceFetchOptions = {},
): Promise<RawFeaturedDeckCandidate[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const paceMs = options.paceMs ?? DEFAULT_PACE_MS;
  const log = options.log ?? (() => {});

  try {
    const listResp = await fetchJsonWithTimeout<MtgJsonDeckListResponse>(
      'https://mtgjson.com/api/v5/DeckList.json',
      { fetchImpl, timeoutMs },
    );

    const allDecks = Array.isArray(listResp.data) ? listResp.data : [];
    const commanderPrecons = allDecks
      .filter(
        (d) =>
          typeof d.fileName === 'string' &&
          typeof d.name === 'string' &&
          typeof d.type === 'string' &&
          d.type.toLowerCase().includes('commander deck') &&
          !d.name.toLowerCase().includes("collector's edition"),
      )
      .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? ''))
      .slice(0, 36);

    const candidates: RawFeaturedDeckCandidate[] = [];

    for (const item of commanderPrecons) {
      if (!item.fileName) continue;
      try {
        const deckResp = await fetchJsonWithTimeout<MtgJsonDeckFileResponse>(
          `https://mtgjson.com/api/v5/decks/${encodeURIComponent(item.fileName)}.json`,
          { fetchImpl, timeoutMs },
        );
        const deckData = deckResp.data;
        if (!deckData || !Array.isArray(deckData.commander) || !Array.isArray(deckData.mainBoard)) {
          continue;
        }

        const commanders: RawDeckCardEntry[] = deckData.commander
          .filter((c) => Boolean(c.name))
          .slice(0, 2)
          .map((c) => ({
            name: c.name!.trim(),
            ...(c.identifiers?.scryfallOracleId
              ? { oracleId: c.identifiers.scryfallOracleId }
              : {}),
            quantity: 1,
          }));

        if (commanders.length === 0) continue;

        const mainboard: RawDeckCardEntry[] = deckData.mainBoard
          .filter((c) => Boolean(c.name) && (c.count ?? 1) > 0)
          .map((c) => ({
            name: c.name!.trim(),
            ...(c.identifiers?.scryfallOracleId
              ? { oracleId: c.identifiers.scryfallOracleId }
              : {}),
            quantity: Math.max(1, Math.floor(c.count ?? 1)),
          }));

        const isoDate =
          deckData.releaseDate && Number.isFinite(Date.parse(deckData.releaseDate))
            ? new Date(deckData.releaseDate).toISOString()
            : new Date().toISOString();

        const slug = item.fileName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '');

        candidates.push({
          id: `precon-${slug}`,
          name: (deckData.name || item.name || 'Commander Precon').trim(),
          author: 'Wizards of the Coast',
          source: 'precon',
          publishedAt: isoDate,
          updatedAt: isoDate,
          commanders,
          mainboard,
          popularityHint: 12,
        });
      } catch {
        // Skip individual precon fetch errors
      }
      await sleep(paceMs);
    }

    log(`MTGJSON Precons: fetched ${candidates.length} official Commander precons.`);
    return candidates;
  } catch (err: unknown) {
    log(`MTGJSON Precons source skipped: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
