import {
  getCombinedColorIdentity,
  getMaxAllowedCopies,
  isCardWithinColorIdentity,
} from '../search/commanderRules.js';
import type { CompactCard, FunctionalRole, ManaColor } from '../types/card.js';
import type {
  DeckDraft,
  DeckRoleTargetOverrides,
  RoleTargetKey,
} from '../types/deck.js';

export type ManaPoolColor = ManaColor | 'C';

export const MIN_ROLE_TARGET = 0;
export const MAX_ROLE_TARGET = 99;

export interface RoleTargetSpec {
  role: RoleTargetKey;
  label: string;
  targetMin: number;
  targetMax: number;
  recommended: number;
}

export interface ResolvedRoleTarget extends RoleTargetSpec {
  defaultRecommended: number;
  isCustom: boolean;
}

export const ROLE_TARGETS: ReadonlyArray<RoleTargetSpec> = [
  { role: 'lands', label: 'Lands', targetMin: 34, targetMax: 38, recommended: 36 },
  { role: 'ramp', label: 'Ramp', targetMin: 8, targetMax: 12, recommended: 10 },
  { role: 'draw', label: 'Card Draw', targetMin: 8, targetMax: 12, recommended: 10 },
  { role: 'removal', label: 'Targeted Removal', targetMin: 6, targetMax: 10, recommended: 8 },
  { role: 'wipe', label: 'Board Wipes', targetMin: 2, targetMax: 4, recommended: 3 },
  { role: 'tutor', label: 'Tutors', targetMin: 1, targetMax: 4, recommended: 2 },
  { role: 'recursion', label: 'Recursion', targetMin: 2, targetMax: 5, recommended: 3 },
  { role: 'protection', label: 'Protection', targetMin: 2, targetMax: 5, recommended: 3 },
] as const;

export const ROLE_TARGET_KEYS: readonly RoleTargetKey[] = ROLE_TARGETS.map((t) => t.role);

/**
 * Clamps a numeric role target to the valid integer range (`0..99`).
 */
export function clampRoleTargetValue(value: number): number {
  if (!Number.isFinite(value)) return MIN_ROLE_TARGET;
  return Math.min(MAX_ROLE_TARGET, Math.max(MIN_ROLE_TARGET, Math.round(value)));
}

/**
 * Normalizes a sparse per-deck role-target override map, keeping only valid known role keys
 * whose clamped integer value (`0..99`) differs from the built-in Commander default.
 * Returns `undefined` when no custom overrides remain.
 */
export function sanitizeRoleTargetOverrides(raw: unknown): DeckRoleTargetOverrides | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const source = raw as Record<string, unknown>;
  const out: DeckRoleTargetOverrides = {};
  let hasAny = false;

  for (const def of ROLE_TARGETS) {
    const val = source[def.role];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    const clamped = clampRoleTargetValue(val);
    if (clamped === def.recommended) continue;
    out[def.role] = clamped;
    hasAny = true;
  }

  return hasAny ? out : undefined;
}

/**
 * Updates a single role target in a sparse override map, pruning the key when it matches
 * the default and returning `undefined` once all roles are back at defaults.
 */
export function setRoleTargetOverride(
  current: DeckRoleTargetOverrides | undefined,
  role: RoleTargetKey,
  nextValue: number,
): DeckRoleTargetOverrides | undefined {
  const clamped = clampRoleTargetValue(nextValue);
  return sanitizeRoleTargetOverrides({
    ...(current ?? {}),
    [role]: clamped,
  });
}

/**
 * Returns true if the override map contains at least one non-default role target.
 */
export function hasCustomRoleTargets(overrides?: DeckRoleTargetOverrides): boolean {
  return sanitizeRoleTargetOverrides(overrides) !== undefined;
}

/**
 * Resolves effective per-deck role targets by merging built-in Commander defaults with
 * optional sparse deck overrides. Untouched roles preserve their exact default min/max range;
 * overridden roles use the user's single target as both `recommended` and `targetMin`.
 */
export function resolveDeckRoleTargets(
  overrides?: DeckRoleTargetOverrides,
): ResolvedRoleTarget[] {
  const sanitized = sanitizeRoleTargetOverrides(overrides);

  return ROLE_TARGETS.map((def) => {
    const custom = sanitized?.[def.role];
    if (custom === undefined) {
      return {
        ...def,
        defaultRecommended: def.recommended,
        isCustom: false,
      };
    }

    const upperBuffer = Math.max(0, def.targetMax - def.recommended);
    return {
      role: def.role,
      label: def.label,
      targetMin: custom,
      targetMax: custom === 0 ? 0 : Math.min(MAX_ROLE_TARGET, custom + upperBuffer),
      recommended: custom,
      defaultRecommended: def.recommended,
      isCustom: true,
    };
  });
}

export interface CmcBucket {
  label: '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7+';
  total: number;
  creatures: number;
  nonCreatures: number;
}

export type ColorDistribution = Record<ManaPoolColor, number>;

export interface DeckLegalityIssue {
  type: 'deck-size' | 'color-identity' | 'copy-limit' | 'missing-commander';
  severity: 'warning' | 'error';
  message: string;
  cardIds?: string[];
}

export interface DeckAnalyticsReport {
  commanderCount: number;
  mainboardCount: number;
  totalCount: number;
  sideboardCount: number;
  landCount: number;
  nonLandCount: number;
  cmcBuckets: CmcBucket[];
  averageCmc: number;
  averageCmcWithLands: number;
  pipCounts: ColorDistribution;
  sourceCounts: ColorDistribution;
  totalPips: number;
  totalSources: number;
  roleCounts: Record<FunctionalRole | 'lands', number>;
  typeCounts: Record<string, number>;
  illegalColorCardIds: string[];
  overCopyLimitCardIds: string[];
  issues: DeckLegalityIssue[];
  isCommanderLegal100: boolean;
}

const MANA_POOL_COLORS: readonly ManaPoolColor[] = ['W', 'U', 'B', 'R', 'G', 'C'];
const RE_MANA_TOKEN = /\{([^}]+)\}/g;
const RE_ADD_LINE = /\badd\b[^.\n]*/gi;

function createEmptyColorDist(): ColorDistribution {
  return { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
}

function getFrontFaceTypeLower(typeLine: string): string {
  const splitIdx = typeLine.indexOf(' // ');
  return (splitIdx >= 0 ? typeLine.slice(0, splitIdx) : typeLine).toLowerCase();
}

export function isPrimaryLandCard(card: CompactCard): boolean {
  return getFrontFaceTypeLower(card.typeLine).includes('land');
}

function isCreatureCard(card: CompactCard): boolean {
  return getFrontFaceTypeLower(card.typeLine).includes('creature');
}

function extractManaPips(manaCost: string, target: ColorDistribution, qty: number): number {
  if (!manaCost) return 0;
  let totalAdded = 0;
  RE_MANA_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = RE_MANA_TOKEN.exec(manaCost)) !== null) {
    const raw = match[1];
    if (!raw) continue;
    const parts = raw.toUpperCase().split('/');
    for (const part of parts) {
      if (part === 'W' || part === 'U' || part === 'B' || part === 'R' || part === 'G' || part === 'C') {
        target[part] += qty;
        totalAdded += qty;
      }
    }
  }
  return totalAdded;
}

export function detectProducedColors(
  card: CompactCard,
  allowedIdentity: readonly ManaColor[],
): Set<ManaPoolColor> {
  const produced = new Set<ManaPoolColor>();
  const typeLower = card.typeLine.toLowerCase();
  const isLand = typeLower.includes('land');
  const isRamp = card.roles.includes('ramp');

  if (!isLand && !isRamp) {
    return produced;
  }

  // Basic land subtypes implicitly tap for their corresponding mana color
  if (typeLower.includes('plains')) produced.add('W');
  if (typeLower.includes('island')) produced.add('U');
  if (typeLower.includes('swamp')) produced.add('B');
  if (typeLower.includes('mountain')) produced.add('R');
  if (typeLower.includes('forest')) produced.add('G');

  const oracleLower = card.oracleText.toLowerCase();

  // "Any color" producers / fetchlands
  const anyColorFallback: readonly ManaColor[] =
    allowedIdentity.length > 0 ? allowedIdentity : ['W', 'U', 'B', 'R', 'G'];

  if (
    oracleLower.includes('mana of any color') ||
    oracleLower.includes('mana of any type') ||
    oracleLower.includes('in any combination of colors') ||
    oracleLower.includes("commander's color identity") ||
    oracleLower.includes('basic land card')
  ) {
    for (const c of anyColorFallback) {
      produced.add(c);
    }
  }

  // Specific named basic fetch references ("search your library for a Plains or Island card")
  if (oracleLower.includes('search your library for')) {
    if (oracleLower.includes('plains')) produced.add('W');
    if (oracleLower.includes('island')) produced.add('U');
    if (oracleLower.includes('swamp')) produced.add('B');
    if (oracleLower.includes('mountain')) produced.add('R');
    if (oracleLower.includes('forest')) produced.add('G');
  }

  // Explicit "Add {X}" clauses
  RE_ADD_LINE.lastIndex = 0;
  let addMatch: RegExpExecArray | null;
  while ((addMatch = RE_ADD_LINE.exec(card.oracleText)) !== null) {
    const clause = addMatch[0];
    RE_MANA_TOKEN.lastIndex = 0;
    let symMatch: RegExpExecArray | null;
    while ((symMatch = RE_MANA_TOKEN.exec(clause)) !== null) {
      const sym = symMatch[1]?.toUpperCase();
      if (sym === 'W' || sym === 'U' || sym === 'B' || sym === 'R' || sym === 'G' || sym === 'C') {
        produced.add(sym);
      }
    }
  }

  return produced;
}

/**
 * Computes full Commander deck analytics across the Command Zone + 99 mainboard.
 * Cards in `deck.sideboard` ("Considering") are intentionally excluded from 100-card metrics.
 */
export function computeDeckAnalytics(deck: DeckDraft): DeckAnalyticsReport {
  const commanderCount = deck.commanders.length;
  const allowedIdentity = getCombinedColorIdentity(deck.commanders);

  const cmcBuckets: CmcBucket[] = [
    { label: '0', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '1', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '2', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '3', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '4', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '5', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '6', total: 0, creatures: 0, nonCreatures: 0 },
    { label: '7+', total: 0, creatures: 0, nonCreatures: 0 },
  ];

  const pipCounts = createEmptyColorDist();
  const sourceCounts = createEmptyColorDist();
  const roleCounts: Record<FunctionalRole | 'lands', number> = {
    lands: 0,
    ramp: 0,
    draw: 0,
    removal: 0,
    wipe: 0,
    tutor: 0,
    recursion: 0,
    protection: 0,
  };
  const typeCounts: Record<string, number> = {
    Commander: commanderCount,
    Creature: 0,
    Instant: 0,
    Sorcery: 0,
    Artifact: 0,
    Enchantment: 0,
    Planeswalker: 0,
    Land: 0,
    Battle: 0,
  };

  const illegalColorCardIds: string[] = [];
  const overCopyLimitCardIds: string[] = [];

  let mainboardCount = 0;
  let landCount = 0;
  let nonLandCount = 0;
  let nonLandCmcSum = 0;
  let allCardCmcSum = 0;
  let totalPips = 0;

  // Include commanders in pip demand and total CMC
  for (const cmd of deck.commanders) {
    allCardCmcSum += cmd.cmc;
    if (!isPrimaryLandCard(cmd)) {
      nonLandCmcSum += cmd.cmc;
    }
    totalPips += extractManaPips(cmd.manaCost, pipCounts, 1);
  }

  for (const entry of Object.values(deck.mainboard)) {
    const { card, quantity } = entry;
    if (quantity <= 0) continue;

    mainboardCount += quantity;
    allCardCmcSum += card.cmc * quantity;

    const frontType = getFrontFaceTypeLower(card.typeLine);
    const primaryIsLand = isPrimaryLandCard(card);

    if (primaryIsLand) {
      landCount += quantity;
      roleCounts.lands += quantity;
      typeCounts.Land = (typeCounts.Land ?? 0) + quantity;
    } else {
      nonLandCount += quantity;
      nonLandCmcSum += card.cmc * quantity;

      const bucketIdx = Math.min(7, Math.max(0, Math.floor(card.cmc)));
      const bucket = cmcBuckets[bucketIdx]!;
      bucket.total += quantity;
      if (isCreatureCard(card)) {
        bucket.creatures += quantity;
      } else {
        bucket.nonCreatures += quantity;
      }

      if (frontType.includes('creature')) typeCounts.Creature = (typeCounts.Creature ?? 0) + quantity;
      else if (frontType.includes('instant')) typeCounts.Instant = (typeCounts.Instant ?? 0) + quantity;
      else if (frontType.includes('sorcery')) typeCounts.Sorcery = (typeCounts.Sorcery ?? 0) + quantity;
      else if (frontType.includes('artifact')) typeCounts.Artifact = (typeCounts.Artifact ?? 0) + quantity;
      else if (frontType.includes('enchantment')) typeCounts.Enchantment = (typeCounts.Enchantment ?? 0) + quantity;
      else if (frontType.includes('planeswalker')) typeCounts.Planeswalker = (typeCounts.Planeswalker ?? 0) + quantity;
      else if (frontType.includes('battle')) typeCounts.Battle = (typeCounts.Battle ?? 0) + quantity;
    }

    totalPips += extractManaPips(card.manaCost, pipCounts, quantity);

    const produced = detectProducedColors(card, allowedIdentity);
    for (const col of produced) {
      sourceCounts[col] += quantity;
    }

    for (const role of card.roles) {
      roleCounts[role] += quantity;
    }

    if (commanderCount > 0 && !isCardWithinColorIdentity(card, allowedIdentity)) {
      illegalColorCardIds.push(card.id);
    }

    const maxAllowed = getMaxAllowedCopies(card);
    if (quantity > maxAllowed) {
      overCopyLimitCardIds.push(card.id);
    }
  }

  let sideboardCount = 0;
  for (const entry of Object.values(deck.sideboard)) {
    if (entry.quantity > 0) {
      sideboardCount += entry.quantity;
    }
  }

  let totalSources = 0;
  for (const c of MANA_POOL_COLORS) {
    totalSources += sourceCounts[c];
  }

  const totalCount = commanderCount + mainboardCount;
  const nonLandTotalWithCmd = nonLandCount + commanderCount;
  const averageCmc =
    nonLandTotalWithCmd > 0
      ? Math.round((nonLandCmcSum / nonLandTotalWithCmd) * 100) / 100
      : 0;
  const averageCmcWithLands =
    totalCount > 0 ? Math.round((allCardCmcSum / totalCount) * 100) / 100 : 0;

  const issues: DeckLegalityIssue[] = [];
  if (commanderCount === 0) {
    issues.push({
      type: 'missing-commander',
      severity: 'warning',
      message: 'No Commander selected in Command Zone yet.',
    });
  }
  if (totalCount !== 100) {
    issues.push({
      type: 'deck-size',
      severity: totalCount > 100 ? 'error' : 'warning',
      message:
        totalCount < 100
          ? `Deck needs ${100 - totalCount} more card${100 - totalCount === 1 ? '' : 's'} to reach 100.`
          : `Deck has ${totalCount - 100} card${totalCount - 100 === 1 ? '' : 's'} over the 100-card limit.`,
    });
  }
  if (illegalColorCardIds.length > 0) {
    issues.push({
      type: 'color-identity',
      severity: 'error',
      message: `${illegalColorCardIds.length} card${illegalColorCardIds.length === 1 ? ' is' : 's are'} outside your Commander color identity.`,
      cardIds: illegalColorCardIds,
    });
  }
  if (overCopyLimitCardIds.length > 0) {
    issues.push({
      type: 'copy-limit',
      severity: 'error',
      message: `${overCopyLimitCardIds.length} card${overCopyLimitCardIds.length === 1 ? ' exceeds' : 's exceed'} Commander copy limits.`,
      cardIds: overCopyLimitCardIds,
    });
  }

  const isCommanderLegal100 =
    commanderCount >= 1 &&
    commanderCount <= 2 &&
    totalCount === 100 &&
    illegalColorCardIds.length === 0 &&
    overCopyLimitCardIds.length === 0;

  return {
    commanderCount,
    mainboardCount,
    totalCount,
    sideboardCount,
    landCount,
    nonLandCount,
    cmcBuckets,
    averageCmc,
    averageCmcWithLands,
    pipCounts,
    sourceCounts,
    totalPips,
    totalSources,
    roleCounts,
    typeCounts,
    illegalColorCardIds,
    overCopyLimitCardIds,
    issues,
    isCommanderLegal100,
  };
}

const CORE_GAP_ROLES: readonly FunctionalRole[] = ['draw', 'ramp', 'removal', 'wipe'];

export type BiggestDeckGap =
  | { kind: 'commander'; label: string }
  | { kind: 'role'; role: FunctionalRole | 'lands'; deficit: number; label: string }
  | { kind: 'synergy'; remainingSlots: number; label: string };

/**
 * Identifies the single highest-priority next action for an in-progress deck.
 */
export function computeBiggestDeckGap(
  deck: DeckDraft,
  analytics: DeckAnalyticsReport,
): BiggestDeckGap | null {
  if (deck.commanders.length === 0) {
    return { kind: 'commander', label: 'Pick a Commander in Catalog →' };
  }

  const resolvedTargets = resolveDeckRoleTargets(deck.roleTargets);
  const targetByRole = new Map(resolvedTargets.map((t) => [t.role, t]));

  let topRole: FunctionalRole | null = null;
  let topRoleDeficit = 0;
  let topRoleLabel = '';

  for (const role of CORE_GAP_ROLES) {
    const target = targetByRole.get(role);
    if (!target) continue;
    const count = analytics.roleCounts[role] ?? 0;
    const deficit = target.targetMin - count;
    if (deficit > topRoleDeficit) {
      topRole = role;
      topRoleDeficit = deficit;
      topRoleLabel = role === 'removal' ? 'Removal' : target.label;
    }
  }

  if (topRole && topRoleDeficit > 0) {
    return {
      kind: 'role',
      role: topRole,
      deficit: topRoleDeficit,
      label: `Fix Biggest Gap: +${topRoleDeficit} ${topRoleLabel} →`,
    };
  }

  const landTargetMin = targetByRole.get('lands')?.targetMin ?? 34;
  const landDeficit = landTargetMin - (analytics.roleCounts.lands ?? 0);
  if (landDeficit > 0) {
    return {
      kind: 'role',
      role: 'lands',
      deficit: landDeficit,
      label: `Fix Biggest Gap: +${landDeficit} Lands →`,
    };
  }

  if (analytics.totalCount < 100) {
    const remainingSlots = 100 - analytics.totalCount;
    return {
      kind: 'synergy',
      remainingSlots,
      label: `Find Synergies (${remainingSlots} slots left) →`,
    };
  }

  return null;
}
