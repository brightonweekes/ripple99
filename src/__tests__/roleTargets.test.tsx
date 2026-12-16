import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  cloudDeckToSavedDeck,
  isUntouchedStarterDeck,
  savedDeckToCloudDeck,
} from '../cloud/syncEngine.js';
import { sanitizeDeckPayloadForCloud } from '../cloud/validation.js';
import { DeckWorkspace } from '../components/DeckWorkspace.js';
import { computeBiggestDeckGap } from '../components/HomeLandingView.js';
import { MtgCardDatabase } from '../db/cardDb.js';
import {
  duplicateSavedDeckRecord,
  hydrateSavedRecordToDraft,
  saveDeckToDb,
} from '../db/deckDb.js';
import {
  computeDeckAnalytics,
  hasCustomRoleTargets,
  resolveDeckRoleTargets,
  ROLE_TARGETS,
  sanitizeRoleTargetOverrides,
  setRoleTargetOverride,
  type DeckAnalyticsReport,
} from '../deck/deckAnalytics.js';
import { buildDeckSnapshotSummary } from '../deck/deckCardExporter.js';
import type { CompactCard } from '../types/card.js';
import type { DeckDraft, RoleTargetKey } from '../types/deck.js';

function makeCard(overrides: Partial<CompactCard> = {}): CompactCard {
  const id = overrides.id ?? 'card-1';
  return {
    id,
    oracleId: overrides.oracleId ?? `oracle-${id}`,
    name: overrides.name ?? 'Test Card',
    manaCost: overrides.manaCost ?? '{2}',
    cmc: overrides.cmc ?? 2,
    typeLine: overrides.typeLine ?? 'Artifact',
    oracleText: overrides.oracleText ?? '',
    colors: overrides.colors ?? [],
    colorIdentity: overrides.colorIdentity ?? [],
    keywords: overrides.keywords ?? [],
    edhrecRank: overrides.edhrecRank ?? 100,
    priceUsd: overrides.priceUsd ?? 1.5,
    imageNormal: overrides.imageNormal ?? '',
    imageSmall: overrides.imageSmall ?? '',
    layout: overrides.layout ?? 'normal',
    isCommanderEligible: overrides.isCommanderEligible ?? false,
    roles: overrides.roles ?? [],
    themes: overrides.themes ?? [],
    ...overrides,
  };
}

function makeDraft(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: overrides.id ?? 'deck-role-test',
    name: overrides.name ?? 'Role Target Test Deck',
    commanders: overrides.commanders ?? [],
    mainboard: overrides.mainboard ?? {},
    sideboard: overrides.sideboard ?? {},
    lockSearchToCommanderIdentity: overrides.lockSearchToCommanderIdentity ?? true,
    ...(overrides.roleTargets !== undefined ? { roleTargets: overrides.roleTargets } : {}),
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-01T00:00:00.000Z',
  };
}

describe('Commander Role Targets — resolution & sanitization', () => {
  it('preserves exact default thresholds when no overrides are provided', () => {
    const resolved = resolveDeckRoleTargets();
    expect(resolved).toHaveLength(ROLE_TARGETS.length);
    for (let i = 0; i < ROLE_TARGETS.length; i++) {
      expect(resolved[i]).toEqual({
        ...ROLE_TARGETS[i]!,
        defaultRecommended: ROLE_TARGETS[i]!.recommended,
        isCustom: false,
      });
    }
    expect(hasCustomRoleTargets(undefined)).toBe(false);
    expect(hasCustomRoleTargets({})).toBe(false);
  });

  it('applies single-target overrides, supports 0 opt-out, clamps bounds, and prunes defaults', () => {
    const sanitized = sanitizeRoleTargetOverrides({
      lands: 38.4,
      ramp: 10, // equals default -> pruned
      tutor: 0, // opt-out
      wipe: -4, // clamps to 0
      draw: 150, // clamps to 99
      bogus: 12, // unknown key -> ignored
    });

    expect(sanitized).toEqual({
      lands: 38,
      tutor: 0,
      wipe: 0,
      draw: 99,
    });
    expect(hasCustomRoleTargets(sanitized)).toBe(true);

    const resolved = resolveDeckRoleTargets(sanitized);
    const byRole = new Map(resolved.map((r) => [r.role, r]));

    // Lands default is 34..38 (rec 36, upper buffer +2) -> custom 38 yields min 38, rec 38, max 40
    expect(byRole.get('lands')).toMatchObject({
      targetMin: 38,
      recommended: 38,
      targetMax: 40,
      defaultRecommended: 36,
      isCustom: true,
    });

    // Ramp was pruned back to default
    expect(byRole.get('ramp')).toMatchObject({
      targetMin: 8,
      recommended: 10,
      targetMax: 12,
      defaultRecommended: 10,
      isCustom: false,
    });

    // Tutor 0 opt-out
    expect(byRole.get('tutor')).toMatchObject({
      targetMin: 0,
      recommended: 0,
      targetMax: 0,
      defaultRecommended: 2,
      isCustom: true,
    });

    // Setting the last custom role back to default returns undefined
    let next = setRoleTargetOverride(undefined, 'lands', 39);
    expect(next).toEqual({ lands: 39 });
    next = setRoleTargetOverride(next, 'lands', 36);
    expect(next).toBeUndefined();
  });
});

describe('Commander Role Targets — persistence, duplication & cloud sync', () => {
  it('saves, hydrates, clears on reset, and duplicates roleTargets in IndexedDB', async () => {
    const db = new MtgCardDatabase(`ripple99-role-targets-${Date.now()}-${Math.random()}`);
    try {
      const cmd = makeCard({ id: 'cmd-1', name: 'Muldrotha', isCommanderEligible: true });
      const draft = makeDraft({
        id: 'deck-db-1',
        commanders: [cmd],
        roleTargets: { lands: 40, tutor: 0 },
      });

      const saved = await saveDeckToDb(draft, db);
      expect(saved.roleTargets).toEqual({ lands: 40, tutor: 0 });

      const hydrated = hydrateSavedRecordToDraft(saved, { 'cmd-1': cmd });
      expect(hydrated.roleTargets).toEqual({ lands: 40, tutor: 0 });

      // Duplicate preserves role targets
      const dup = await duplicateSavedDeckRecord('deck-db-1', 'Muldrotha Copy', db);
      expect(dup).not.toBeNull();
      expect(dup!.roleTargets).toEqual({ lands: 40, tutor: 0 });

      // Resetting roleTargets on the draft removes it from IndexedDB rather than retaining stale overrides
      const resetDraft: DeckDraft = { ...hydrated };
      delete resetDraft.roleTargets;
      const savedReset = await saveDeckToDb(resetDraft, db);
      expect(savedReset.roleTargets).toBeUndefined();
    } finally {
      await db.delete();
    }
  });

  it('sanitizes and round-trips roleTargets through cloud validation, sync conversion, and firestore.rules', () => {
    const sanitized = sanitizeDeckPayloadForCloud({
      name: 'Cloud Role Deck',
      mainboard: { 'oracle-sol': 1 },
      roleTargets: {
        lands: 32,
        tutor: 0,
        ramp: 10, // matches default -> pruned
        ...({ invalidRole: 5 } as Record<string, number>),
      },
    });
    expect(sanitized.roleTargets).toEqual({ lands: 32, tutor: 0 });

    const allDefaultSanitized = sanitizeDeckPayloadForCloud({
      name: 'Default Role Deck',
      mainboard: { 'oracle-sol': 1 },
      roleTargets: { lands: 36, ramp: 10 },
    });
    expect('roleTargets' in allDefaultSanitized).toBe(false);

    const cmd = makeCard({ id: 'cmd-1', oracleId: 'oracle-cmd-1', isCommanderEligible: true });
    const localRecord = {
      id: 'deck-sync-1',
      name: 'Synced Targets',
      commanderIds: ['cmd-1'],
      mainboard: {},
      sideboard: {},
      lockSearchToCommanderIdentity: true,
      roleTargets: { lands: 31, wipe: 0 },
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const cloud = savedDeckToCloudDeck(localRecord, 'uid-1', 'tester', { 'cmd-1': cmd });
    expect(cloud.roleTargets).toEqual({ lands: 31, wipe: 0 });

    const pulled = cloudDeckToSavedDeck(cloud, { 'oracle-cmd-1': cmd });
    expect(pulled.roleTargets).toEqual({ lands: 31, wipe: 0 });

    // Starter deck with custom role targets is no longer considered untouched
    expect(
      isUntouchedStarterDeck({
        id: 'starter-1',
        name: 'Untitled Commander Deck',
        commanderIds: [],
        mainboard: {},
        sideboard: {},
        roleTargets: { lands: 40 },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    ).toBe(false);

    // Firestore security rules allowlist and validate optional roleTargets
    const rulesText = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rulesText).toContain("'roleTargets'");
    expect(rulesText).toContain('function isValidRoleTargets(value)');
    expect(rulesText).toContain('isValidRoleTargets(data.roleTargets)');
  });
});

describe('Commander Role Targets — Home gap & PNG snapshot propagation', () => {
  function makeAnalytics(roleCounts: Partial<Record<RoleTargetKey, number>>): DeckAnalyticsReport {
    const base = computeDeckAnalytics(makeDraft());
    return {
      ...base,
      totalCount: 80,
      roleCounts: {
        lands: roleCounts.lands ?? 36,
        ramp: roleCounts.ramp ?? 10,
        draw: roleCounts.draw ?? 10,
        removal: roleCounts.removal ?? 8,
        wipe: roleCounts.wipe ?? 3,
        tutor: roleCounts.tutor ?? 2,
        recursion: roleCounts.recursion ?? 3,
        protection: roleCounts.protection ?? 3,
      },
    };
  }

  it('respects custom role targets and 0 opt-outs in Home computeBiggestDeckGap', () => {
    const cmd = makeCard({ id: 'cmd', isCommanderEligible: true });

    // Deck with 0 wipes and 30 lands would normally flag wipe + land gaps,
    // but custom targets wipe: 0 and lands: 30 clear both gaps -> Find Synergies
    const customDeck = makeDraft({
      commanders: [cmd],
      roleTargets: { wipe: 0, lands: 30 },
    });
    const gap = computeBiggestDeckGap(
      customDeck,
      makeAnalytics({ lands: 30, wipe: 0, draw: 8, ramp: 8, removal: 6 }),
    );
    expect(gap).toEqual({
      kind: 'synergy',
      remainingSlots: 20,
      label: 'Find Synergies (20 slots left) →',
    });

    // Raising ramp target to 14 flags ramp deficit when deck has 10 ramp
    const rampHeavyDeck = makeDraft({
      commanders: [cmd],
      roleTargets: { ramp: 14 },
    });
    const rampGap = computeBiggestDeckGap(rampHeavyDeck, makeAnalytics({ ramp: 10 }));
    expect(rampGap).toEqual({
      kind: 'role',
      role: 'ramp',
      deficit: 4,
      label: 'Fix Biggest Gap: +4 Ramp →',
    });
  });

  it('uses custom deck role targets and handles 0 opt-out in buildDeckSnapshotSummary', () => {
    const deck = makeDraft({
      roleTargets: { lands: 30, wipe: 0 },
    });
    const analytics = makeAnalytics({ lands: 30, wipe: 0, ramp: 10, draw: 10, removal: 8 });
    const summary = buildDeckSnapshotSummary(deck, analytics);

    const landsGauge = summary.roleGauges.find((g) => g.role === 'lands');
    expect(landsGauge).toMatchObject({
      count: 30,
      recommended: 30,
      targetMin: 30,
      pct: 100,
      status: 'healthy',
    });

    const wipesGauge = summary.roleGauges.find((g) => g.role === 'wipe');
    expect(wipesGauge).toMatchObject({
      count: 0,
      recommended: 0,
      targetMin: 0,
      targetMax: 0,
      pct: 0,
      status: 'healthy',
    });
  });
});

describe('DeckWorkspace — Commander Role Targets rendering', () => {
  function renderWorkspaceHtml(deck: DeckDraft, includeEditHandlers = true): string {
    const analytics = computeDeckAnalytics(deck);
    return renderToStaticMarkup(
      <DeckWorkspace
        deck={deck}
        analytics={analytics}
        totalDeckPriceUsd={0}
        combinedColorIdentity={[]}
        onRenameDeck={vi.fn()}
        onRemoveCommander={vi.fn()}
        onToggleIdentityLock={vi.fn()}
        onMatchSynergy={vi.fn()}
        onFindPartner={vi.fn()}
        onAddCard={vi.fn()}
        onRemoveOneCard={vi.fn()}
        onDeleteCard={vi.fn()}
        onMoveToSideboard={vi.fn()}
        onMoveToMainboard={vi.fn()}
        onAddToSideboard={vi.fn()}
        onRemoveOneSideboard={vi.fn()}
        onDeleteSideboard={vi.fn()}
        onMoveIllegalToSideboard={vi.fn()}
        onQuickFilterRole={vi.fn()}
        onSetRoleTarget={includeEditHandlers ? vi.fn() : undefined}
        onResetRoleTargets={includeEditHandlers ? vi.fn() : undefined}
        onOpenDeckManager={vi.fn()}
        onChooseCommander={vi.fn()}
        onInspectCard={vi.fn()}
      />,
    );
  }

  it('renders defaults cleanly with Edit trigger and omits Custom badge when untouched', () => {
    const html = renderWorkspaceHtml(makeDraft());
    expect(html).toContain('Commander Role Targets');
    expect(html).toContain('Edit Commander Role Targets');
    expect(html).toContain('0/36');
    expect(html).toContain('0/10');
    expect(html).not.toContain('>Custom<');
  });

  it('renders overridden targets and Off state for 0-target roles without a Custom badge', () => {
    const html = renderWorkspaceHtml(
      makeDraft({
        roleTargets: { lands: 39, tutor: 0 },
      }),
    );
    expect(html).not.toContain('>Custom<');
    expect(html).toContain('0/39');
    expect(html).toContain('>Off<');
    expect(html).toContain('custom target: 39');
    expect(html).toContain('custom target: 0');
  });
});
