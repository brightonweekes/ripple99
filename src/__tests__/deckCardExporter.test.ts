import { describe, expect, it, vi } from 'vitest';
import { computeDeckAnalytics } from '../deck/deckAnalytics.js';
import {
  buildDeckSnapshotSummary,
  buildSnapshotFilename,
  calculateDeckPriceUsd,
  DEFAULT_SNAPSHOT_ORIGIN,
  downloadDeckSnapshotPng,
  renderDeckSnapshotCanvas,
  SNAPSHOT_CANVAS_HEIGHT,
  SNAPSHOT_CANVAS_WIDTH,
  SNAPSHOT_FOOTER_TEXT,
  SNAPSHOT_QR_BADGE_SIZE,
  SNAPSHOT_QR_BADGE_X,
  SNAPSHOT_QR_BADGE_Y,
} from '../deck/deckCardExporter.js';
import type { CompactCard, FunctionalRole, ManaColor } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';

function makeCard(
  overrides: Partial<CompactCard> & { id: string; name: string },
): CompactCard {
  return {
    oracleId: `oracle-${overrides.id}`,
    manaCost: '{2}',
    cmc: 2,
    typeLine: 'Artifact',
    oracleText: '',
    colors: [],
    colorIdentity: [],
    keywords: [],
    edhrecRank: 100,
    priceUsd: 1.5,
    imageNormal: '',
    imageSmall: '',
    layout: 'normal',
    isCommanderEligible: false,
    roles: [],
    themes: [],
    ...overrides,
  };
}

function makeDeck(overrides: Partial<DeckDraft> = {}): DeckDraft {
  return {
    id: 'deck-test-1',
    name: 'Test Commander Deck',
    commanders: [],
    mainboard: {},
    sideboard: {},
    lockSearchToCommanderIdentity: true,
    createdAt: '2026-11-15T00:00:00.000Z',
    updatedAt: '2026-11-15T00:00:00.000Z',
    ...overrides,
  };
}

function createFakeCanvas2D() {
  const fillTextCalls: string[] = [];
  const gradientStub = { addColorStop: vi.fn() };
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'top',
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn(),
    createLinearGradient: vi.fn(() => gradientStub),
    createRadialGradient: vi.fn(() => gradientStub),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillText: vi.fn((text: string) => {
      fillTextCalls.push(text);
    }),
  };

  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: vi.fn(() => ctx),
  } as unknown as HTMLCanvasElement;

  return { fakeCanvas, ctx, fillTextCalls };
}

describe('deckCardExporter', () => {
  it('builds a clean summary for an empty deck', () => {
    const emptyDeck = makeDeck({ name: '' });
    const analytics = computeDeckAnalytics(emptyDeck);
    const summary = buildDeckSnapshotSummary(emptyDeck, analytics, 0);

    expect(summary.title).toBe('Untitled Commander Deck');
    expect(summary.commanderNames).toEqual([]);
    expect(summary.commanderDisplay).toBe('No Commander Selected');
    expect(summary.colorIdentity).toEqual([]);
    expect(summary.totalCount).toBe(0);
    expect(summary.legalBadge).toEqual({
      isLegal: false,
      label: 'Needs Commander',
      tone: 'warning',
    });
    expect(summary.formattedAvgMv).toBe('0.00');
    expect(summary.formattedPrice).toBe('$0.00');
    expect(summary.cmcBuckets).toHaveLength(8);
    expect(summary.cmcBuckets.every((b) => b.total === 0)).toBe(true);
    expect(summary.roleGauges.map((g) => g.label)).toEqual([
      'Lands',
      'Ramp',
      'Draw',
      'Removal',
      'Wipes',
    ]);
    expect(summary.roleGauges.every((g) => g.count === 0 && g.status === 'deficit')).toBe(true);
    expect(summary.topThemes).toEqual([]);
    expect(summary.filename).toBe('ripple99-commander-deck.png');
    expect(summary.footerText).toBe(SNAPSHOT_FOOTER_TEXT);
  });

  it('supports partner commanders, WUBRG color identity order, and THEME_BY_ID label mapping', () => {
    const thrasios = makeCard({
      id: 'cmd-thrasios',
      name: 'Thrasios, Triton Hero',
      manaCost: '{G}{U}',
      cmc: 2,
      typeLine: 'Legendary Creature — Merfolk Wizard',
      colors: ['G', 'U'],
      colorIdentity: ['G', 'U'],
      isCommanderEligible: true,
      partnerType: 'partner',
      themes: ['ramp', 'lands-matter'],
      priceUsd: 18.25,
    });
    const tymna = makeCard({
      id: 'cmd-tymna',
      name: 'Tymna the Weaver',
      manaCost: '{1}{W}{B}',
      cmc: 3,
      typeLine: 'Legendary Creature — Human Cleric',
      colors: ['W', 'B'],
      colorIdentity: ['W', 'B'],
      isCommanderEligible: true,
      partnerType: 'partner',
      themes: ['draw-payoff', 'combat-damage-trigger'],
      priceUsd: 31.75,
    });
    const rhystic = makeCard({
      id: 'card-rhystic',
      name: 'Rhystic Study',
      manaCost: '{2}{U}',
      cmc: 3,
      typeLine: 'Enchantment',
      colors: ['U'],
      colorIdentity: ['U'],
      roles: ['draw'],
      themes: ['draw-payoff'],
      priceUsd: 40.0,
    });

    const deck = makeDeck({
      name: 'TnT Midrange Value',
      commanders: [thrasios, tymna],
      mainboard: {
        [rhystic.id]: { card: rhystic, quantity: 1 },
      },
      synergyThemes: ['plus-one-counters', 'draw-payoff', 'lands-matter'],
    });

    const analytics = computeDeckAnalytics(deck);
    const summary = buildDeckSnapshotSummary(deck, analytics);

    expect(summary.commanderNames).toEqual(['Thrasios, Triton Hero', 'Tymna the Weaver']);
    expect(summary.commanderDisplay).toBe('Thrasios, Triton Hero + Tymna the Weaver');
    expect(summary.colorIdentity).toEqual(['W', 'U', 'B', 'G']);
    expect(summary.totalPriceUsd).toBe(90);
    expect(summary.formattedPrice).toBe('$90.00');
    expect(summary.topThemes).toEqual([
      { id: 'plus-one-counters', label: '+1/+1 Counters' },
      { id: 'draw-payoff', label: 'Draw Payoff' },
      { id: 'lands-matter', label: 'Lands Matter' },
    ]);
    expect(summary.filename).toBe('ripple99-tnt-midrange-value.png');
  });

  it('flags legal 100-card decks, over-100 decks, and off-color / copy-limit illegal decks', () => {
    const cmd = makeCard({
      id: 'cmd-krenko',
      name: 'Krenko, Mob Boss',
      manaCost: '{2}{R}{R}',
      cmc: 4,
      typeLine: 'Legendary Creature — Goblin Warrior',
      colors: ['R'],
      colorIdentity: ['R'],
      isCommanderEligible: true,
      themes: ['tokens'],
    });
    const mountain = makeCard({
      id: 'basic-mountain',
      name: 'Mountain',
      manaCost: '',
      cmc: 0,
      typeLine: 'Basic Land — Mountain',
      colorIdentity: ['R'],
      maxCopies: null,
    });

    const buildCards = (count: number, extra: Record<string, DeckCardEntry> = {}): DeckDraft => {
      const mainboard: Record<string, DeckCardEntry> = {
        [mountain.id]: { card: mountain, quantity: 36 },
        ...extra,
      };
      let current = 36 + Object.values(extra).reduce((sum, e) => sum + e.quantity, 0);
      let idx = 0;
      while (current < count) {
        idx += 1;
        const roles: FunctionalRole[] =
          idx <= 10 ? ['ramp'] : idx <= 20 ? ['draw'] : idx <= 28 ? ['removal'] : idx <= 31 ? ['wipe'] : [];
        const card = makeCard({
          id: `goblin-${idx}`,
          name: `Goblin Raider ${idx}`,
          manaCost: '{1}{R}',
          cmc: 2,
          typeLine: 'Creature — Goblin',
          colors: ['R'],
          colorIdentity: ['R'],
          roles,
        });
        mainboard[card.id] = { card, quantity: 1 };
        current += 1;
      }
      return makeDeck({
        name: 'Krenko Legal 100',
        commanders: [cmd],
        mainboard,
      });
    };

    const legalDeck = buildCards(99);
    const legalSummary = buildDeckSnapshotSummary(legalDeck, computeDeckAnalytics(legalDeck), 125.5);
    expect(legalSummary.totalCount).toBe(100);
    expect(legalSummary.legalBadge).toEqual({
      isLegal: true,
      label: 'Commander Legal',
      tone: 'legal',
    });
    expect(legalSummary.roleGauges.every((g) => g.status === 'healthy')).toBe(true);

    const overDeck = buildCards(103);
    const overSummary = buildDeckSnapshotSummary(overDeck, computeDeckAnalytics(overDeck), 130);
    expect(overSummary.totalCount).toBe(104);
    expect(overSummary.legalBadge).toEqual({
      isLegal: false,
      label: 'Over 100 (104/100)',
      tone: 'error',
    });

    const offColorCard = makeCard({
      id: 'off-color-counterspell',
      name: 'Counterspell',
      manaCost: '{U}{U}',
      cmc: 2,
      typeLine: 'Instant',
      colors: ['U'],
      colorIdentity: ['U'],
      roles: ['removal'],
    });
    const offColorDeck = buildCards(99, {
      [offColorCard.id]: { card: offColorCard, quantity: 1 },
    });
    const offColorSummary = buildDeckSnapshotSummary(offColorDeck, computeDeckAnalytics(offColorDeck));
    expect(offColorSummary.legalBadge).toEqual({
      isLegal: false,
      label: 'Color Identity Error',
      tone: 'error',
    });

    // Copy-limit error & Incomplete (X/100) badges, surplus role gauge, auto-derived themes, and invalid price clamping
    const copyViolationCard = makeCard({
      id: 'dup-bolt',
      name: 'Lightning Bolt',
      colors: ['R'],
      colorIdentity: ['R'],
      roles: ['removal'],
    });
    const copyLimitDeck = buildCards(99, {
      [copyViolationCard.id]: { card: copyViolationCard, quantity: 2 },
    });
    expect(buildDeckSnapshotSummary(copyLimitDeck, computeDeckAnalytics(copyLimitDeck)).legalBadge).toEqual({
      isLegal: false,
      label: 'Copy Limit Error',
      tone: 'error',
    });

    const incompleteDeck = makeDeck({
      name: 'Work In Progress',
      commanders: [cmd],
      mainboard: {
        [mountain.id]: { card: mountain, quantity: 5 },
      },
    });
    const incompleteSummary = buildDeckSnapshotSummary(incompleteDeck, computeDeckAnalytics(incompleteDeck), -50);
    expect(incompleteSummary.legalBadge).toEqual({
      isLegal: false,
      label: 'Incomplete (6/100)',
      tone: 'warning',
    });
    expect(incompleteSummary.totalPriceUsd).toBe(0); // negative price clamped to 0
    // Auto-derived top themes when deck.synergyThemes is empty (commander tokens theme weighs 3x)
    expect(incompleteSummary.topThemes.map((t) => t.id)).toContain('tokens');
    // NaN price falls back to calculateDeckPriceUsd
    expect(buildDeckSnapshotSummary(incompleteDeck, computeDeckAnalytics(incompleteDeck), Number.NaN).totalPriceUsd).toBe(
      calculateDeckPriceUsd(incompleteDeck),
    );
    // Surplus role gauge when exceeding targetMax (e.g. >40 lands)
    const landHeavyDeck = makeDeck({
      commanders: [cmd],
      mainboard: { [mountain.id]: { card: mountain, quantity: 55 } },
    });
    const landGauge = buildDeckSnapshotSummary(landHeavyDeck, computeDeckAnalytics(landHeavyDeck)).roleGauges.find(
      (g) => g.role === 'lands',
    );
    expect(landGauge?.status).toBe('surplus');
    expect(landGauge?.pct).toBe(100);
  });

  it('sanitizes long, accented, and punctuation-heavy deck names into safe .png filenames', () => {
    expect(buildSnapshotFilename("Atraxa's +1/+1 Superfriends!! 🚀🔥")).toBe(
      'ripple99-atraxa-s-1-1-superfriends.png',
    );
    expect(buildSnapshotFilename('Café Brûlée — Esper Control')).toBe(
      'ripple99-cafe-brulee-esper-control.png',
    );
    expect(buildSnapshotFilename('   🚀🔥✨   ')).toBe('ripple99-commander-deck.png');

    const longTitle = `${'very-long-commander-deck-name-'.repeat(5)}end`;
    const filename = buildSnapshotFilename(longTitle);
    expect(filename.startsWith('ripple99-')).toBe(true);
    expect(filename.endsWith('.png')).toBe(true);
    expect(filename).not.toMatch(/-\.png$/);
    expect(filename.length).toBeLessThanOrEqual('ripple99-'.length + 64 + '.png'.length);
  });

  it('calculates deck USD price excluding sideboard and null card prices', () => {
    const cmd = makeCard({ id: 'c1', name: 'Cmd', priceUsd: 10.25, isCommanderEligible: true });
    const sol = makeCard({ id: 'm1', name: 'Sol Ring', priceUsd: 2.1 });
    const free = makeCard({ id: 'm2', name: 'Token Card', priceUsd: null });
    const sb = makeCard({ id: 's1', name: 'Expensive Bench', priceUsd: 99.99 });

    const deck = makeDeck({
      commanders: [cmd],
      mainboard: {
        [sol.id]: { card: sol, quantity: 2 },
        [free.id]: { card: free, quantity: 3 },
      },
      sideboard: {
        [sb.id]: { card: sb, quantity: 1 },
      },
    });

    expect(calculateDeckPriceUsd(deck)).toBe(14.45);
  });

  it('renders a 1200x675 canvas with mana circle fallback when SVG Image loading is unavailable', async () => {
    const cmd = makeCard({
      id: 'cmd-1',
      name: 'Veyran, Voice of Duality',
      manaCost: '{1}{U}{R}',
      cmc: 3,
      typeLine: 'Legendary Creature — Efreet Wizard',
      colors: ['U', 'R'] as ManaColor[],
      colorIdentity: ['U', 'R'] as ManaColor[],
      isCommanderEligible: true,
      themes: ['magecraft', 'spellslinger'],
    });
    const bolt = makeCard({
      id: 'bolt',
      name: 'Lightning Bolt',
      manaCost: '{R}',
      cmc: 1,
      typeLine: 'Instant',
      colors: ['R'],
      colorIdentity: ['R'],
      roles: ['removal'],
    });

    const deck = makeDeck({
      name: 'Veyran Spellslinger',
      commanders: [cmd],
      mainboard: { [bolt.id]: { card: bolt, quantity: 1 } },
    });
    const analytics = computeDeckAnalytics(deck);
    const { fakeCanvas, ctx, fillTextCalls } = createFakeCanvas2D();

    const result = await renderDeckSnapshotCanvas(deck, analytics, 12.34, fakeCanvas);
    expect(result.canvas.width).toBe(SNAPSHOT_CANVAS_WIDTH);
    expect(result.canvas.height).toBe(SNAPSHOT_CANVAS_HEIGHT);
    expect(ctx.fillRect).toHaveBeenCalled();
    expect(fillTextCalls).toContain('Veyran Spellslinger');
    expect(fillTextCalls).toContain(SNAPSHOT_FOOTER_TEXT);
    // Fallback color circles drew 'U' and 'R' cleanly without Image global
    expect(fillTextCalls).toContain('U');
    expect(fillTextCalls).toContain('R');
    expect(result.summary.qr.included).toBe(true);
    expect(result.summary.qr.version).toBeGreaterThanOrEqual(1);
  });

  it('embeds scannable integer-scaled online/unlisted QR badges and falls back to Ripple99 homepage QR for private decks', async () => {
    const assertBadgeQrGeometry = (
      fillRectCalls: unknown[][],
      expectedModulePx: number,
    ) => {
      const qrRects = fillRectCalls
        .map((call) => call as [number, number, number, number])
        .filter(
          ([x, y, w, h]) =>
            x >= SNAPSHOT_QR_BADGE_X &&
            y >= SNAPSHOT_QR_BADGE_Y &&
            x + w <= SNAPSHOT_QR_BADGE_X + SNAPSHOT_QR_BADGE_SIZE &&
            y + h <= SNAPSHOT_QR_BADGE_Y + SNAPSHOT_QR_BADGE_SIZE,
        );

      expect(qrRects.length).toBeGreaterThan(20);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxRight = Number.NEGATIVE_INFINITY;
      let maxBottom = Number.NEGATIVE_INFINITY;

      for (const [x, y, w, h] of qrRects) {
        expect(Number.isInteger(x)).toBe(true);
        expect(Number.isInteger(y)).toBe(true);
        expect(Number.isInteger(w)).toBe(true);
        expect(Number.isInteger(h)).toBe(true);
        expect(h).toBe(expectedModulePx);
        expect(expectedModulePx).toBeGreaterThanOrEqual(2);
        expect(w % expectedModulePx).toBe(0);
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxRight = Math.max(maxRight, x + w);
        maxBottom = Math.max(maxBottom, y + h);
      }

      const requiredQuietPx = expectedModulePx * 4;
      expect(minX - SNAPSHOT_QR_BADGE_X).toBeGreaterThanOrEqual(requiredQuietPx);
      expect(SNAPSHOT_QR_BADGE_X + SNAPSHOT_QR_BADGE_SIZE - maxRight).toBeGreaterThanOrEqual(
        requiredQuietPx,
      );
      expect(minY - SNAPSHOT_QR_BADGE_Y).toBeGreaterThanOrEqual(requiredQuietPx);
      expect(SNAPSHOT_QR_BADGE_Y + SNAPSHOT_QR_BADGE_SIZE - maxBottom).toBeGreaterThanOrEqual(
        requiredQuietPx,
      );
    };

    const cmd = makeCard({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Atraxa, Praetors Voice',
      isCommanderEligible: true,
      colorIdentity: ['W', 'U', 'B', 'G'],
    });
    const solRing = makeCard({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Sol Ring',
    });
    const privateDeck = makeDeck({
      name: 'Atraxa QR Test',
      commanders: [cmd],
      mainboard: { [solRing.id]: { card: solRing, quantity: 1 } },
    });
    const smallAnalytics = computeDeckAnalytics(privateDeck);

    // Without explicit shareUrl (private/local deck), PNG embeds Ripple99 homepage QR (V2-M, 3 px/module)
    const defaultCanvas = createFakeCanvas2D();
    const defaultResult = await renderDeckSnapshotCanvas(
      privateDeck,
      smallAnalytics,
      25,
      defaultCanvas.fakeCanvas,
    );
    expect(defaultResult.summary.qr).toEqual({
      shareUrl: DEFAULT_SNAPSHOT_ORIGIN,
      included: true,
      isFallback: true,
      label: 'Scan for Ripple99',
      modulePx: 3,
      version: 2,
      size: 25,
      ecLevel: 'M',
    });
    expect(defaultCanvas.fillTextCalls).toContain('Scan for Ripple99');
    assertBadgeQrGeometry(defaultCanvas.ctx.fillRect.mock.calls, 3);

    // 118-byte ?deck= URL overflows V6-M (106 B) -> drops to V6-L (134 B) to stay scannable at 2 px/module
    const mediumCustomUrl = `https://ripple99.pages.dev/?deck=${'x'.repeat(88)}`;
    const mediumSummary = buildDeckSnapshotSummary(privateDeck, smallAnalytics, 25, {
      shareUrl: mediumCustomUrl,
    });
    expect(mediumSummary.qr).toEqual({
      shareUrl: mediumCustomUrl,
      included: true,
      isFallback: false,
      label: 'Scan to Open',
      modulePx: 2,
      version: 6,
      size: 41,
      ecLevel: 'L',
    });

    // Short ?deck= cloud link uses Medium EC, integer module scaling, and "Scan to Open"
    const cloudCanvas = createFakeCanvas2D();
    const cloudResult = await renderDeckSnapshotCanvas(
      privateDeck,
      smallAnalytics,
      25,
      cloudCanvas.fakeCanvas,
      { shareUrl: 'https://ripple99.pages.dev/?deck=abc' },
    );
    expect(cloudResult.summary.qr).toEqual({
      shareUrl: 'https://ripple99.pages.dev/?deck=abc',
      included: true,
      isFallback: false,
      label: 'Scan to Open',
      modulePx: 2,
      version: 3,
      size: 29,
      ecLevel: 'M',
    });
    expect(cloudCanvas.fillTextCalls).toContain('Scan to Open');
    assertBadgeQrGeometry(cloudCanvas.ctx.fillRect.mock.calls, 2);

    // Oversized custom share URL also gracefully falls back to Ripple99 homepage QR
    const oversizedUrl = `https://ripple99.pages.dev/?deck=${'a'.repeat(3000)}`;
    const oversizedCanvas = createFakeCanvas2D();
    const oversizedResult = await renderDeckSnapshotCanvas(
      privateDeck,
      smallAnalytics,
      25,
      oversizedCanvas.fakeCanvas,
      { shareUrl: oversizedUrl },
    );
    expect(oversizedResult.summary.qr).toEqual({
      shareUrl: DEFAULT_SNAPSHOT_ORIGIN,
      included: true,
      isFallback: true,
      label: 'Scan for Ripple99',
      modulePx: 3,
      version: 2,
      size: 25,
      ecLevel: 'M',
    });
    expect(oversizedCanvas.fillTextCalls).toContain('Scan for Ripple99');
    assertBadgeQrGeometry(oversizedCanvas.ctx.fillRect.mock.calls, 3);

    // Explicit empty shareUrl skips QR badge entirely
    const emptyCanvas = createFakeCanvas2D();
    const emptyResult = await renderDeckSnapshotCanvas(
      privateDeck,
      smallAnalytics,
      25,
      emptyCanvas.fakeCanvas,
      { shareUrl: '' },
    );
    expect(emptyResult.summary.qr).toEqual({
      shareUrl: '',
      included: false,
      isFallback: false,
      label: null,
      modulePx: null,
      version: null,
      size: null,
      ecLevel: null,
    });
    expect(emptyCanvas.ctx.fillRect.mock.calls.length).toBeLessThan(
      cloudCanvas.ctx.fillRect.mock.calls.length,
    );

    // Supports passing SnapshotExportOptions directly as 4th argument when document creates canvas
    const autoCanvas = createFakeCanvas2D();
    vi.stubGlobal('document', {
      createElement: vi.fn(() => autoCanvas.fakeCanvas),
    });
    try {
      const directOptionsResult = await renderDeckSnapshotCanvas(privateDeck, smallAnalytics, 25, {
        shareUrl: 'https://ripple99.pages.dev/?deck=direct-opt',
      });
      expect(directOptionsResult.summary.qr.included).toBe(true);
      expect(directOptionsResult.summary.qr.isFallback).toBe(false);
      expect(directOptionsResult.summary.qr.shareUrl).toBe(
        'https://ripple99.pages.dev/?deck=direct-opt',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('handles canvas error paths, colorless fallback, and downloadDeckSnapshotPng (toBlob & toDataURL)', async () => {
    const colorlessCmd = makeCard({
      id: 'koz',
      name: 'Kozilek, Butcher of Truth',
      colorIdentity: [],
      isCommanderEligible: true,
    });
    const deck = makeDeck({
      name: 'A Very Long Colorless Eldrazi Deck Name That Should Truncate Cleanly On Canvas Header',
      commanders: [colorlessCmd],
    });
    const analytics = computeDeckAnalytics(deck);

    // Missing document without targetCanvas throws
    await expect(renderDeckSnapshotCanvas(deck, analytics, 10)).rejects.toThrow();

    // Canvas returning null 2D context throws
    const nullCtxCanvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;
    await expect(renderDeckSnapshotCanvas(deck, analytics, 10, nullCtxCanvas)).rejects.toThrow();

    // Colorless commander draws 'C' fallback circle
    const colorlessCanvas = createFakeCanvas2D();
    await renderDeckSnapshotCanvas(deck, analytics, 10, colorlessCanvas.fakeCanvas);
    expect(colorlessCanvas.fillTextCalls).toContain('C');

    // downloadDeckSnapshotPng: toBlob + createObjectURL/revokeObjectURL path and toDataURL fallback
    const clicked: Array<{ href: string; download: string }> = [];
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn();
    let useBlob = true;
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL });
    vi.stubGlobal('window', {
      setTimeout: (fn: () => void) => {
        fn();
        return 0;
      },
    });
    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => {
        if (tag === 'a') {
          return {
            href: '',
            download: '',
            click(this: { href: string; download: string }) {
              clicked.push({ href: this.href, download: this.download });
            },
          };
        }
        const { fakeCanvas } = createFakeCanvas2D();
        return Object.assign(fakeCanvas, {
          toBlob: (cb: (b: Blob | null) => void) =>
            cb(useBlob ? new Blob(['png'], { type: 'image/png' }) : null),
          toDataURL: () => 'data:image/png;base64,AAAA',
        });
      }),
    });

    try {
      useBlob = true;
      const blobSummary = await downloadDeckSnapshotPng(deck, analytics, 10);
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
      expect(clicked.at(-1)).toEqual({ href: 'blob:mock-url', download: blobSummary.filename });

      useBlob = false;
      const dataUrlSummary = await downloadDeckSnapshotPng(deck, analytics, 10);
      expect(clicked.at(-1)).toEqual({
        href: 'data:image/png;base64,AAAA',
        download: dataUrlSummary.filename,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
