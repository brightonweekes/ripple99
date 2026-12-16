import {
  computeDeckAnalytics,
  type DeckAnalyticsReport,
} from '../deck/deckAnalytics.js';
import { getCombinedColorIdentity } from '../search/commanderRules.js';
import {
  extractRippleProfile,
  formatRippleThemeLabel,
} from '../search/rippleEngine.js';
import type { CompactCard, ManaColor } from './card.js';
import type { DeckCardEntry, DeckDraft } from './deck.js';

export type FeaturedDeckSource = 'archidekt' | 'edhtop16' | 'precon' | 'ripple99';

export type FeaturedDeckBadge =
  | 'starter-friendly'
  | 'budget'
  | 'synergy'
  | 'high-power'
  | 'precon'
  | 'community';

export interface FeaturedDeckRoleSummary {
  lands: number;
  ramp: number;
  draw: number;
  removal: number;
  wipe: number;
}

export interface FeaturedDeckRecord {
  id: string;
  name: string;
  author: string;
  source: FeaturedDeckSource;
  sourceUrl?: string;
  publishedAt: string;
  updatedAt: string;
  /** Catalog card IDs (or oracleIds for cloud decks, resolved cleanly via resolveCards). */
  commanderIds: string[];
  /** Catalog card IDs (or oracleIds) mapped to quantities; totals 100 including commanders. */
  mainboard: Record<string, number>;
  colorIdentity: ManaColor[];
  /** At most 2 concise plain-English badges surfaced on deck cards. */
  badges: FeaturedDeckBadge[];
  /** Top 2-3 canonical theme IDs derived from Method A / Ripple Engine. */
  themes: string[];
  /** Concise 1-sentence plain-English gameplan summary for newcomers and quick scanning. */
  summary: string;
  estimatedPriceUsd: number | null;
  avgCmc: number;
  roleSummary: FeaturedDeckRoleSummary;
  qualityScore: number;
}

export interface FeaturedDecksFeed {
  version: string;
  generatedAt: string;
  decks: FeaturedDeckRecord[];
}

export interface FeaturedDeckBadgeMeta {
  label: string;
  description: string;
  tone: 'emerald' | 'sky' | 'violet' | 'amber' | 'rose' | 'indigo';
}

export const FEATURED_DECK_BADGE_META: Readonly<
  Record<FeaturedDeckBadge, FeaturedDeckBadgeMeta>
> = {
  'starter-friendly': {
    label: 'Starter Friendly',
    description: 'Approachable gameplan with a smooth, easy-to-pilot mana curve',
    tone: 'emerald',
  },
  precon: {
    label: 'Precon',
    description: 'Official Wizards of the Coast Commander preconstructed deck',
    tone: 'sky',
  },
  budget: {
    label: 'Budget',
    description: 'Estimated deck cost under $100',
    tone: 'amber',
  },
  synergy: {
    label: 'Synergy',
    description: 'Focused mechanical engine built around tight card interactions',
    tone: 'violet',
  },
  'high-power': {
    label: 'High Power',
    description: 'Low-curve, heavily tuned or tournament-tested Commander list',
    tone: 'rose',
  },
  community: {
    label: 'Community',
    description: 'Public deck built and shared by a Ripple99 player',
    tone: 'indigo',
  },
};

export const BUDGET_DECK_MAX_USD = 100;
export const HIGH_POWER_MAX_AVG_CMC = 2.65;
export const HIGH_POWER_MIN_TUTORS = 3;

export interface FeaturedDeckEvaluation {
  valid: boolean;
  reason?: string;
  analytics: DeckAnalyticsReport;
  estimatedPriceUsd: number | null;
  colorIdentity: ManaColor[];
  themes: string[];
  summary: string;
  badges: FeaturedDeckBadge[];
  roleSummary: FeaturedDeckRoleSummary;
  qualityScore: number;
}

export interface EvaluateFeaturedDeckInput {
  name: string;
  author: string;
  source: FeaturedDeckSource;
  commanders: readonly CompactCard[];
  mainboardEntries: readonly DeckCardEntry[];
  rawDescription?: string;
  popularityHint?: number;
  updatedAt?: string;
}

/**
 * Formats concise source attribution displayed on cards and in the snapshot modal.
 */
export function formatFeaturedDeckSource(deck: Pick<FeaturedDeckRecord, 'source' | 'author'>): string {
  switch (deck.source) {
    case 'precon':
      return 'Official Precon';
    case 'edhtop16':
      return deck.author ? `${deck.author} · EDHTop16` : 'via EDHTop16';
    case 'archidekt':
      return deck.author ? `${deck.author} · Archidekt` : 'via Archidekt';
    case 'ripple99':
      if (!deck.author) return 'Ripple99 Community';
      return deck.author.startsWith('@') ? deck.author : `@${deck.author}`;
  }
}

/**
 * Computes total estimated USD price for a hydrated deck.
 */
export function estimateDeckPriceUsd(
  commanders: readonly CompactCard[],
  mainboardEntries: readonly DeckCardEntry[],
): number | null {
  let total = 0;
  let pricedCount = 0;
  let totalCards = 0;

  for (const cmd of commanders) {
    totalCards += 1;
    if (typeof cmd.priceUsd === 'number' && Number.isFinite(cmd.priceUsd)) {
      total += cmd.priceUsd;
      pricedCount += 1;
    }
  }

  for (const entry of mainboardEntries) {
    if (entry.quantity <= 0) continue;
    totalCards += entry.quantity;
    if (typeof entry.card.priceUsd === 'number' && Number.isFinite(entry.card.priceUsd)) {
      total += entry.card.priceUsd * entry.quantity;
      pricedCount += entry.quantity;
    }
  }

  if (totalCards === 0 || pricedCount < Math.floor(totalCards * 0.5)) {
    return null;
  }
  return Math.round(total);
}

/**
 * Extracts up to 3 top mechanical themes across the commander(s) and 99.
 */
export function extractDeckTopThemes(
  commanders: readonly CompactCard[],
  mainboardEntries: readonly DeckCardEntry[],
  limit = 3,
): string[] {
  const counts = new Map<string, number>();

  for (const cmd of commanders) {
    const profile = extractRippleProfile([cmd]);
    for (const theme of profile.defaultThemes) {
      counts.set(theme, (counts.get(theme) ?? 0) + 12);
    }
    for (const theme of cmd.themes) {
      counts.set(theme, (counts.get(theme) ?? 0) + 8);
    }
  }

  for (const entry of mainboardEntries) {
    if (entry.quantity <= 0) continue;
    for (const theme of entry.card.themes) {
      counts.set(theme, (counts.get(theme) ?? 0) + entry.quantity);
    }
  }

  return Array.from(counts.entries())
    .filter(([, score]) => score >= 6)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([theme]) => theme);
}

function sanitizeDescriptionExcerpt(raw?: string): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[#*_`>[\]()]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 24) return null;
  if (cleaned.length <= 160) return cleaned;
  const cut = cleaned.slice(0, 157);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 90 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/**
 * Produces a concise, plain-English gameplan summary suitable for newcomers and quick scanning.
 */
export function buildFeaturedDeckSummary(
  commanders: readonly CompactCard[],
  themes: readonly string[],
  source: FeaturedDeckSource,
  rawDescription?: string,
): string {
  const excerpt = sanitizeDescriptionExcerpt(rawDescription);
  if (excerpt && source === 'ripple99') {
    return excerpt;
  }

  const primaryCommander = commanders[0];
  const cmdLabel =
    commanders.length === 2
      ? `${commanders[0]!.name.split(',')[0]} & ${commanders[1]!.name.split(',')[0]}`
      : primaryCommander?.name.split(',')[0] ?? 'this Commander';

  const readableThemes = themes
    .slice(0, 2)
    .map((t) => formatRippleThemeLabel(t).toLowerCase());

  if (source === 'precon') {
    if (readableThemes.length >= 2) {
      return `Official ready-to-play Commander deck led by ${cmdLabel}, centered on ${readableThemes[0]} and ${readableThemes[1]}.`;
    }
    if (readableThemes.length === 1) {
      return `Official ready-to-play Commander deck led by ${cmdLabel}, built around ${readableThemes[0]} synergy.`;
    }
    return `Official ready-to-play Commander preconstructed deck led by ${cmdLabel}.`;
  }

  if (source === 'edhtop16') {
    if (readableThemes.length >= 1) {
      return `Tournament-tuned ${cmdLabel} list combining fast mana, tight interaction, and ${readableThemes[0]} lines.`;
    }
    return `Tournament-tuned high-power ${cmdLabel} deck built for fast, interactive games.`;
  }

  if (primaryCommander) {
    const profile = extractRippleProfile([...commanders]);
    if (profile.summarySentence && profile.summarySentence.length <= 165) {
      return profile.summarySentence;
    }
  }

  if (readableThemes.length >= 2) {
    return `Led by ${cmdLabel}, pairing ${readableThemes[0]} and ${readableThemes[1]} engines to take over the table.`;
  }
  if (readableThemes.length === 1) {
    return `Led by ${cmdLabel}, leaning into ${readableThemes[0]} synergies with balanced ramp and interaction.`;
  }
  return `Complete 100-card Commander list led by ${cmdLabel} with balanced ramp, card draw, and interaction.`;
}

/**
 * Assigns at most 2 subtle, plain-English badges to a validated deck.
 */
export function assignFeaturedDeckBadges(params: {
  source: FeaturedDeckSource;
  estimatedPriceUsd: number | null;
  analytics: DeckAnalyticsReport;
  themes: readonly string[];
}): FeaturedDeckBadge[] {
  const { source, estimatedPriceUsd, analytics, themes } = params;
  const badges: FeaturedDeckBadge[] = [];

  const pushBadge = (badge: FeaturedDeckBadge) => {
    if (badges.length < 2 && !badges.includes(badge)) {
      badges.push(badge);
    }
  };

  if (source === 'ripple99') {
    pushBadge('community');
  } else if (source === 'precon') {
    pushBadge('precon');
    pushBadge('starter-friendly');
    return badges;
  } else if (source === 'edhtop16') {
    pushBadge('high-power');
  }

  const isBudget =
    estimatedPriceUsd !== null && estimatedPriceUsd > 0 && estimatedPriceUsd <= BUDGET_DECK_MAX_USD;
  const isHighPower =
    source === 'edhtop16' ||
    (analytics.averageCmc > 0 &&
      analytics.averageCmc <= HIGH_POWER_MAX_AVG_CMC &&
      analytics.roleCounts.tutor >= HIGH_POWER_MIN_TUTORS);

  const isStarterFriendly =
    !isHighPower &&
    analytics.landCount >= 34 &&
    analytics.roleCounts.ramp >= 7 &&
    analytics.roleCounts.draw >= 6 &&
    analytics.averageCmc >= 2.6 &&
    analytics.averageCmc <= 3.7 &&
    (estimatedPriceUsd === null || estimatedPriceUsd <= 160);

  if (isHighPower && !badges.includes('high-power')) {
    pushBadge('high-power');
  }
  if (isBudget) {
    pushBadge('budget');
  }
  if (isStarterFriendly && !badges.includes('starter-friendly')) {
    pushBadge('starter-friendly');
  }
  if (themes.length >= 2 && badges.length < 2 && !isHighPower) {
    pushBadge('synergy');
  }
  if (badges.length === 0) {
    pushBadge('synergy');
  }

  return badges.slice(0, 2);
}

/**
 * Shared 100-card legality + deck-health quality gate used by both the nightly build
 * pipeline and the live Ripple99 public-deck merger.
 */
export function evaluateFeaturedDeckCandidate(
  input: EvaluateFeaturedDeckInput,
): FeaturedDeckEvaluation {
  const mainboardMap: Record<string, DeckCardEntry> = {};
  for (const entry of input.mainboardEntries) {
    if (entry.quantity <= 0) continue;
    const prev = mainboardMap[entry.card.id];
    mainboardMap[entry.card.id] = {
      card: entry.card,
      quantity: (prev?.quantity ?? 0) + entry.quantity,
    };
  }

  const now = input.updatedAt || new Date().toISOString();
  const draft: DeckDraft = {
    id: 'eval',
    name: input.name,
    commanders: [...input.commanders],
    mainboard: mainboardMap,
    sideboard: {},
    lockSearchToCommanderIdentity: true,
    createdAt: now,
    updatedAt: now,
  };

  const analytics = computeDeckAnalytics(draft);
  const colorIdentity = getCombinedColorIdentity(draft.commanders);
  const estimatedPriceUsd = estimateDeckPriceUsd(draft.commanders, Object.values(mainboardMap));
  const themes = extractDeckTopThemes(draft.commanders, Object.values(mainboardMap), 3);
  const roleSummary: FeaturedDeckRoleSummary = {
    lands: analytics.landCount,
    ramp: analytics.roleCounts.ramp,
    draw: analytics.roleCounts.draw,
    removal: analytics.roleCounts.removal,
    wipe: analytics.roleCounts.wipe,
  };

  const fail = (reason: string): FeaturedDeckEvaluation => ({
    valid: false,
    reason,
    analytics,
    estimatedPriceUsd,
    colorIdentity,
    themes,
    summary: '',
    badges: [],
    roleSummary,
    qualityScore: 0,
  });

  if (!analytics.isCommanderLegal100) {
    if (analytics.commanderCount < 1 || analytics.commanderCount > 2) {
      return fail('Deck must have 1 or 2 legal commanders.');
    }
    if (analytics.totalCount !== 100) {
      return fail(`Deck has ${analytics.totalCount} cards instead of 100.`);
    }
    if (analytics.illegalColorCardIds.length > 0) {
      return fail('Deck contains cards outside commander color identity.');
    }
    if (analytics.overCopyLimitCardIds.length > 0) {
      return fail('Deck violates Commander singleton copy limits.');
    }
    return fail('Deck failed Commander 100-card legality check.');
  }

  const isCedhNamed = /\bcedh\b|\bbracket\s*[45]\b|\bcompetitive\b/i.test(input.name);
  const minLands = input.source === 'edhtop16' || isCedhNamed ? 24 : 28;
  const maxLands = 46;
  if (analytics.landCount < minLands || analytics.landCount > maxLands) {
    return fail(`Land count ${analytics.landCount} outside healthy range (${minLands}-${maxLands}).`);
  }

  const interactionCount = analytics.roleCounts.removal + analytics.roleCounts.wipe;
  if (analytics.roleCounts.ramp < 3 || analytics.roleCounts.draw < 3 || interactionCount < 3) {
    return fail('Deck lacks minimum functional ramp, card draw, or interaction.');
  }

  const badges = assignFeaturedDeckBadges({
    source: input.source,
    estimatedPriceUsd,
    analytics,
    themes,
  });

  const summary = buildFeaturedDeckSummary(
    draft.commanders,
    themes,
    input.source,
    input.rawDescription,
  );

  // Composite quality score (0..100): deck health + theme coherence + freshness + popularity
  let healthScore = 0;
  if (analytics.landCount >= 33 && analytics.landCount <= 39) healthScore += 20;
  else if (analytics.landCount >= 27 && analytics.landCount <= 42) healthScore += 14;
  else healthScore += 8;

  healthScore += Math.min(15, analytics.roleCounts.ramp * 1.5);
  healthScore += Math.min(15, analytics.roleCounts.draw * 1.5);
  healthScore += Math.min(15, interactionCount * 1.5);
  healthScore += Math.min(10, themes.length * 3.5);

  const popularityBonus = Math.min(15, Math.max(0, input.popularityHint ?? 6));

  let freshnessBonus = 5;
  const updatedMs = Date.parse(now);
  if (Number.isFinite(updatedMs)) {
    const ageDays = Math.max(0, (Date.now() - updatedMs) / (1000 * 60 * 60 * 24));
    if (ageDays <= 14) freshnessBonus = 10;
    else if (ageDays <= 45) freshnessBonus = 8;
    else if (ageDays <= 120) freshnessBonus = 6;
    else freshnessBonus = 4;
  }

  const qualityScore = Math.round(
    Math.min(100, healthScore + popularityBonus + freshnessBonus),
  );

  return {
    valid: true,
    analytics,
    estimatedPriceUsd,
    colorIdentity,
    themes,
    summary,
    badges,
    roleSummary,
    qualityScore,
  };
}
