import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, describe, expect, it } from 'vitest';
import { LegalFooter } from '../../src/components/LegalFooter.js';
import { THEME_METADATA } from '../../src/config/searchConfig.js';
import {
  hasAppLaunchIntent,
  parseAppLaunchIntent,
} from '../../src/search/deepLinkIntent.js';
import type { CompactCard } from '../../src/types/card.js';
import {
  assignCommanderSlugs,
  CLOUDFLARE_PAGES_FILE_LIMIT,
  escapeHtml,
  generateSeoPages,
  loadCatalogForSeo,
  safeJsonLd,
  SITE_ORIGIN,
  slugifyText,
} from '../lib/seo-builder.js';

describe('Stage 4 Programmatic SEO & Deep-Link System', () => {
  const tempDirs: string[] = [];
  let cachedCatalog: ReturnType<typeof loadCatalogForSeo> | null = null;
  const getCatalog = () => {
    if (!cachedCatalog) {
      cachedCatalog = loadCatalogForSeo(process.cwd());
    }
    return cachedCatalog;
  };

  afterAll(() => {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses deep-link launch parameters cleanly and rejects invalid inputs', () => {
    expect(hasAppLaunchIntent(parseAppLaunchIntent(''))).toBe(false);
    expect(hasAppLaunchIntent(parseAppLaunchIntent('   '))).toBe(false);
    // Mode alone does not constitute a launch intent without a commander/theme/budget/tool
    expect(hasAppLaunchIntent(parseAppLaunchIntent('?mode=enablers'))).toBe(false);

    const cmdIntent = parseAppLaunchIntent(
      '?commander=1234-uuid&mode=hidden-gems&budget=5',
    );
    expect(hasAppLaunchIntent(cmdIntent)).toBe(true);
    expect(cmdIntent).toEqual({
      commanderQuery: '1234-uuid',
      rippleMode: 'hidden-gems',
      themeInput: null,
      maxPriceUsd: 5,
      tool: null,
    });

    const themeIntent = parseAppLaunchIntent('?theme=aristocrats&budget=2.456');
    expect(themeIntent).toEqual({
      commanderQuery: null,
      rippleMode: null,
      themeInput: 'aristocrats',
      maxPriceUsd: 2.46,
      tool: null,
    });

    // Tool aliases & case-insensitivity
    expect(parseAppLaunchIntent('?tool=SWAPS&budget=-10')).toEqual({
      commanderQuery: null,
      rippleMode: null,
      themeInput: null,
      maxPriceUsd: null,
      tool: 'budget-swaps',
    });
    expect(parseAppLaunchIntent('?tool=partner-finder').tool).toBe('partner');
    expect(parseAppLaunchIntent('?tool=ripple-synergy').tool).toBe('ripple');
    expect(parseAppLaunchIntent('?commander=Atraxa&mode=PAYOFFS').rippleMode).toBe('payoffs');

    // Budget bounds: <= 0 or > 10000 rejected; 10000 accepted
    expect(parseAppLaunchIntent('?budget=0').maxPriceUsd).toBeNull();
    expect(parseAppLaunchIntent('?budget=10000').maxPriceUsd).toBe(10000);
    expect(parseAppLaunchIntent('?budget=10000.01').maxPriceUsd).toBeNull();

    const badMode = parseAppLaunchIntent('?commander=Atraxa&mode=bogus&budget=notanumber');
    expect(badMode.rippleMode).toBeNull();
    expect(badMode.maxPriceUsd).toBeNull();

    expect(parseAppLaunchIntent('?tool=audit').tool).toBeNull();
    expect(parseAppLaunchIntent('?tool=deck-auditor').tool).toBeNull();
  });

  it('produces unique URL-safe slugs across the full catalog, handles collisions, and escapes HTML/JSON-LD', () => {
    const { cards, manifest } = getCatalog();
    const commanders = cards.filter((c) => c.isCommanderEligible);
    const slugs = assignCommanderSlugs(commanders);
    expect(commanders.length).toBe(manifest.commanderCount);
    expect(slugs.size).toBe(commanders.length);
    expect(new Set(slugs.values()).size).toBe(commanders.length);

    // Full production catalog projected SEO output must stay comfortably under Cloudflare Pages file cap
    const projectedTotalFiles =
      commanders.length + THEME_METADATA.length * 2 + 3 + 4 + 4 + 1;
    expect(projectedTotalFiles).toBeLessThan(CLOUDFLARE_PAGES_FILE_LIMIT / 2);

    // Forced slug collision: primary -<shortId> and secondary -<counter> fallback
    const baseCmd = commanders[0]!;
    const colliding: CompactCard[] = [
      { ...baseCmd, id: 'aaaa1111-0000-0000-0000-000000000001', name: 'Twin Legend' },
      { ...baseCmd, id: 'bbbb2222-0000-0000-0000-000000000002', name: 'Twin Legend' },
      { ...baseCmd, id: 'bbbb2222-0000-0000-0000-000000000003', name: 'Twin Legend' },
    ];
    const collisionSlugs = assignCommanderSlugs(colliding);
    expect(new Set(collisionSlugs.values()).size).toBe(3);
    expect(collisionSlugs.get(colliding[0]!.id)).toBe('twin-legend');
    expect(collisionSlugs.get(colliding[1]!.id)).toBe('twin-legend-bbbb22');
    expect(collisionSlugs.get(colliding[2]!.id)).toBe('twin-legend-bbbb22-2');

    expect(slugifyText("Atraxa, Praetors' Voice")).toBe('atraxa-praetors-voice');
    expect(slugifyText('Meren of Clan Nel Toth')).toBe('meren-of-clan-nel-toth');
    expect(slugifyText('Esika, God of the Tree // The Prismatic Bridge')).toBe(
      'esika-god-of-the-tree',
    );
    expect(slugifyText('Séfris & Friends')).toBe('sefris-and-friends');
    expect(slugifyText('!!!')).toBe('card');

    expect(escapeHtml('<script>alert("x")</script> & \'test\'')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;test&#39;',
    );
    expect(safeJsonLd({ name: '</script><script>evil()' })).not.toContain('</script>');

    expect(() => loadCatalogForSeo(path.join(tmpdir(), 'ripple99-missing-catalog-dir'))).toThrow();
  });

  it('generates Commander, Theme, Budget <= $2, Tool, Hub pages and XML sitemaps accurately', () => {
    const { cards, manifest } = getCatalog();

    // Build a compact, representative real-catalog slice so we test every HTML template,
    // recommendation section, budget filter, hub page, and XML sitemap in <100 ms
    // without writing and deleting ~3,850 files on disk.
    const selectedById = new Map<string, CompactCard>();
    const addCard = (c: CompactCard | undefined) => {
      if (c && !selectedById.has(c.id)) selectedById.set(c.id, c);
    };

    const meren = cards.find((c) => c.name === 'Meren of Clan Nel Toth' && c.isCommanderEligible);
    const colorlessCmd = cards.find(
      (c) => c.isCommanderEligible && c.colorIdentity.length === 0 && c.imageNormal,
    );
    const partnerCmd = cards.find(
      (c) => c.isCommanderEligible && c.partnerType === 'partner',
    );
    const bgAristocratsCmds = cards
      .filter(
        (c) =>
          c.isCommanderEligible &&
          c.id !== meren?.id &&
          c.colorIdentity.includes('B') &&
          c.colorIdentity.includes('G') &&
          c.themes.includes('aristocrats'),
      )
      .slice(0, 3);

    addCard(meren);
    addCard(colorlessCmd);
    addCard(partnerCmd);
    for (const c of bgAristocratsCmds) addCard(c);

    // Add a synthetic no-image commander to exercise missing og:image / summary twitter:card
    if (meren) {
      addCard({
        ...meren,
        id: '00000000-0000-4000-8000-000000000999',
        oracleId: '00000000-0000-4000-8000-000000000998',
        name: 'No Image Legend',
        imageNormal: '',
        imageSmall: '',
      });
    }

    // Add representative real non-commanders: aristocrats, hidden gems, <= $2 staples, > $2 cards, off-color cards
    const bgNonCmds = cards
      .filter(
        (c) =>
          !c.isCommanderEligible &&
          c.colorIdentity.every((col) => col === 'B' || col === 'G') &&
          c.themes.includes('aristocrats'),
      )
      .slice(0, 90);
    const bgHiddenGems = cards
      .filter(
        (c) =>
          !c.isCommanderEligible &&
          c.colorIdentity.every((col) => col === 'B' || col === 'G') &&
          c.edhrecRank !== null &&
          c.edhrecRank >= 2200 &&
          c.edhrecRank <= 14000 &&
          c.priceUsd !== null &&
          c.priceUsd <= 5,
      )
      .slice(0, 60);
    const offColorStaples = cards
      .filter(
        (c) =>
          !c.isCommanderEligible &&
          c.colorIdentity.length === 1 &&
          c.colorIdentity[0] === 'W',
      )
      .slice(0, 20);

    for (const c of [...bgNonCmds, ...bgHiddenGems, ...offColorStaples]) addCard(c);

    const subsetCards = Array.from(selectedById.values());
    const subsetCommanderCount = subsetCards.filter((c) => c.isCommanderEligible).length;

    const outDir = mkdtempSync(path.join(tmpdir(), 'ripple99-seo-test-'));
    tempDirs.push(outDir);

    const stats = generateSeoPages({
      cards: subsetCards,
      manifest: { ...manifest, totalCards: subsetCards.length, commanderCount: subsetCommanderCount },
      outDir,
    });
    expect(stats.commanderPages).toBe(subsetCommanderCount);
    expect(stats.themePages).toBe(THEME_METADATA.length);
    expect(stats.budgetPages).toBe(THEME_METADATA.length);
    expect(stats.toolPages).toBe(3);
    expect(stats.hubPages).toBe(4);
    expect(stats.sitemapFiles).toBe(4);
    expect(stats.totalGeneratedFiles).toBeLessThan(CLOUDFLARE_PAGES_FILE_LIMIT / 2);

    // Check shared CSS & Meren Commander Page
    const cssPath = path.join(outDir, 'seo.css');
    expect(existsSync(cssPath)).toBe(true);
    expect(statSync(cssPath).size).toBeGreaterThan(500);

    const merenHtml = readFileSync(
      path.join(outDir, 'commander', 'meren-of-clan-nel-toth', 'index.html'),
      'utf8',
    );
    expect(merenHtml).toContain(
      `<link rel="canonical" href="${SITE_ORIGIN}/commander/meren-of-clan-nel-toth/" />`,
    );
    expect(merenHtml).toContain('Meren of Clan Nel Toth');
    expect(merenHtml).toContain('Starters (Enablers &amp; Fuel)');
    expect(merenHtml).toContain('Payoffs (Triggers, Multipliers &amp; Rewards)');
    expect(merenHtml).toContain('Hidden Gems (&le; $5.00 Sleepers)');
    expect(merenHtml).toContain('/?commander=');
    expect(merenHtml).toContain('property="og:image"');
    // Off-color mono-W cards must never leak into BG Meren's recommendations
    for (const whiteCard of offColorStaples.slice(0, 5)) {
      expect(merenHtml).not.toContain(`>${escapeHtml(whiteCard.name)}<`);
    }

    // Colorless commander renders Colorless pill & label
    if (colorlessCmd) {
      const colorlessSlug = slugifyText(colorlessCmd.name);
      const colorlessHtml = readFileSync(
        path.join(outDir, 'commander', colorlessSlug, 'index.html'),
        'utf8',
      );
      expect(colorlessHtml).toContain('Colorless');
      expect(colorlessHtml).toContain('ci-pill ci-C');
    }

    // Missing imageNormal commander omits og:image and uses summary twitter card
    const noImgHtml = readFileSync(
      path.join(outDir, 'commander', 'no-image-legend', 'index.html'),
      'utf8',
    );
    expect(noImgHtml).not.toContain('property="og:image"');
    expect(noImgHtml).toContain('name="twitter:card" content="summary"');

    // Check Theme & Budget <= $2 Pages (zero Precon routes shipped right now)
    expect(existsSync(path.join(outDir, 'precon'))).toBe(false);
    const themeHtml = readFileSync(
      path.join(outDir, 'theme', 'aristocrats', 'index.html'),
      'utf8',
    );
    expect(themeHtml).toContain('/?theme=aristocrats');
    expect(themeHtml).toContain('/budget/aristocrats/');

    const budgetHtml = readFileSync(
      path.join(outDir, 'budget', 'aristocrats', 'index.html'),
      'utf8',
    );
    expect(budgetHtml).toContain('Budget Aristocrats Commander Cards (&le; $2.00)');
    expect(budgetHtml).toContain('/?theme=aristocrats&amp;budget=2');

    // Every price badge inside the Budget <= $2 card grid must be <= $2.00
    const priceMatches = Array.from(
      budgetHtml.matchAll(/<article class="card">[\s\S]*?<span class="badge badge-emerald">\$(\d+\.\d{2})<\/span>/g),
    );
    expect(priceMatches.length).toBeGreaterThan(0);
    for (const match of priceMatches) {
      expect(Number(match[1])).toBeLessThanOrEqual(2.0);
    }

    // Check Hub pages, Tools & Sitemaps
    expect(existsSync(path.join(outDir, 'tools', 'deck-auditor'))).toBe(false);
    const swapsToolHtml = readFileSync(
      path.join(outDir, 'tools', 'budget-swaps', 'index.html'),
      'utf8',
    );
    expect(swapsToolHtml).toContain('/?tool=budget-swaps');

    const cmdHubHtml = readFileSync(path.join(outDir, 'commander', 'index.html'), 'utf8');
    expect(cmdHubHtml).toContain('/commander/meren-of-clan-nel-toth/');
    expect(existsSync(path.join(outDir, 'theme', 'index.html'))).toBe(true);
    expect(existsSync(path.join(outDir, 'budget', 'index.html'))).toBe(true);
    expect(existsSync(path.join(outDir, 'tools', 'index.html'))).toBe(true);

    const sitemapIndex = readFileSync(path.join(outDir, 'sitemap.xml'), 'utf8');
    expect(sitemapIndex).toContain(`${SITE_ORIGIN}/sitemap-commanders.xml`);
    expect(sitemapIndex).toContain(`${SITE_ORIGIN}/sitemap-themes.xml`);
    expect(sitemapIndex).toContain(`${SITE_ORIGIN}/sitemap-core.xml`);

    const commandersXml = readFileSync(
      path.join(outDir, 'sitemap-commanders.xml'),
      'utf8',
    );
    const locCount = (commandersXml.match(/<loc>/g) ?? []).length;
    expect(locCount).toBe(stats.commanderPages);

    const coreXml = readFileSync(path.join(outDir, 'sitemap-core.xml'), 'utf8');
    expect(coreXml).toContain(`${SITE_ORIGIN}/commander/`);
    expect(coreXml).toContain(`${SITE_ORIGIN}/tools/budget-swaps/`);

    const themesXml = readFileSync(path.join(outDir, 'sitemap-themes.xml'), 'utf8');
    expect(themesXml).toContain(`${SITE_ORIGIN}/theme/aristocrats/`);
    expect(themesXml).toContain(`${SITE_ORIGIN}/budget/aristocrats/`);
  });

  it('configures robots.txt, sw.js path-scoped root shell cache, and footer SEO links safely', () => {
    const robots = readFileSync(
      path.resolve(process.cwd(), 'public', 'robots.txt'),
      'utf8',
    );
    expect(robots).toContain(`Sitemap: ${SITE_ORIGIN}/sitemap.xml`);

    const swSource = readFileSync(
      path.resolve(process.cwd(), 'public', 'sw.js'),
      'utf8',
    );
    expect(swSource).toContain("const isRootShell = url.pathname === '/' || url.pathname === '/index.html'");
    expect(swSource).toContain("await cache.put(isRootShell ? '/' : request, response.clone())");

    const footerHtml = renderToStaticMarkup(<LegalFooter />);
    expect(footerHtml).toContain('/commander/');
    expect(footerHtml).toContain('/theme/');
    expect(footerHtml).toContain('/budget/');
    expect(footerHtml).toContain('/tools/');
  });
});
