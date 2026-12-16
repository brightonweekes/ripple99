import type { CSSProperties } from 'react';
import { formatRippleThemeLabel } from '../search/rippleEngine.js';
import { deriveArtCropImageUrl, type CompactCard } from '../types/card.js';
import {
  FEATURED_DECK_BADGE_META,
  formatFeaturedDeckSource,
  type FeaturedDeckBadge,
  type FeaturedDeckRecord,
} from '../types/featuredDeck.js';
import { ColorIdentityBadges } from './ManaSymbol.js';

const BADGE_TONE_CLASSES: Readonly<Record<string, string>> = {
  emerald: 'border-emerald-400/35 bg-emerald-950/80 text-emerald-200',
  sky: 'border-sky-400/35 bg-sky-950/80 text-sky-200',
  violet: 'border-violet-400/35 bg-violet-950/80 text-violet-200',
  amber: 'border-amber-400/35 bg-amber-950/80 text-amber-200',
  rose: 'border-rose-400/35 bg-rose-950/80 text-rose-200',
  indigo: 'border-indigo-400/35 bg-indigo-950/80 text-indigo-200',
};

export function FeaturedDeckBadgePill({ badge }: { badge: FeaturedDeckBadge }) {
  const meta = FEATURED_DECK_BADGE_META[badge];
  const toneClass = BADGE_TONE_CLASSES[meta.tone] ?? BADGE_TONE_CLASSES.violet;
  return (
    <span
      title={meta.description}
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[10px] font-semibold tracking-wide backdrop-blur-sm ${toneClass}`}
    >
      {meta.label}
    </span>
  );
}

function formatDeckPrice(priceUsd: number | null): string {
  if (typeof priceUsd !== 'number' || !Number.isFinite(priceUsd) || priceUsd <= 0) {
    return '—';
  }
  return `~$${Math.round(priceUsd).toLocaleString()}`;
}

const ART_MASK_STYLE: CSSProperties = {
  maskImage: 'linear-gradient(to bottom, black 40%, transparent 92%)',
  WebkitMaskImage: 'linear-gradient(to bottom, black 40%, transparent 92%)',
};

export interface FeaturedDeckCardProps {
  deck: FeaturedDeckRecord;
  commanders: readonly CompactCard[];
  onSelect: (deck: FeaturedDeckRecord) => void;
}

export function FeaturedDeckCard({ deck, commanders, onSelect }: FeaturedDeckCardProps) {
  const leadCommander = commanders[0];
  const partnerCommander = commanders[1];
  const leadArtUrl = leadCommander
    ? leadCommander.artCrop || deriveArtCropImageUrl(leadCommander.imageNormal)
    : '';
  const partnerArtUrl = partnerCommander
    ? partnerCommander.artCrop ||
      partnerCommander.imageSmall ||
      deriveArtCropImageUrl(partnerCommander.imageNormal)
    : '';

  const commanderLabel =
    commanders.length > 0
      ? commanders.map((c) => c.name).join(' & ')
      : 'Commander Deck';

  const visibleBadges = deck.badges.slice(0, 2);
  const visibleThemes = deck.themes.slice(0, 2);
  const sourceLabel = formatFeaturedDeckSource(deck);

  return (
    <button
      type="button"
      onClick={() => onSelect(deck)}
      data-testid={`featured-deck-card-${deck.id}`}
      className="group flex flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 text-left shadow-lg shadow-black/45 transition-[transform,background-color,border-color,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-slate-600/90 hover:bg-slate-900 hover:shadow-2xl hover:shadow-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/70"
    >
      {/* Commander Art-Crop Header */}
      <div className="relative h-40 w-full overflow-hidden">
        {leadArtUrl ? (
          <div
            style={ART_MASK_STYLE}
            className="pointer-events-none absolute inset-0 overflow-hidden"
          >
            <img
              src={leadArtUrl}
              alt={commanderLabel}
              loading="lazy"
              className="h-full w-full object-cover object-top will-change-transform transition-transform duration-500 group-hover:scale-[1.04]"
            />
          </div>
        ) : (
          <div className="h-full w-full bg-gradient-to-br from-slate-800 via-slate-900 to-transparent" />
        )}

        {/* Top-only subtle scrim for badge legibility over bright card art */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-slate-950/35 to-transparent"
        />

        {/* Subtle Plain-English Badges (Max 2) */}
        {visibleBadges.length > 0 && (
          <div className="absolute left-3 top-3 flex flex-wrap gap-1.5">
            {visibleBadges.map((badge) => (
              <FeaturedDeckBadgePill key={badge} badge={badge} />
            ))}
          </div>
        )}

        {/* Partner / Background Secondary Portrait */}
        {partnerArtUrl && partnerCommander && (
          <div className="absolute bottom-3 right-3 h-10 w-10 overflow-hidden rounded-xl border border-slate-200/30 bg-slate-950 shadow-lg">
            <img
              src={partnerArtUrl}
              alt={partnerCommander.name}
              loading="lazy"
              className="h-full w-full object-cover object-top"
            />
          </div>
        )}

        {/* Color Identity anchored clean on bottom-left of art */}
        <div className="absolute bottom-3 left-3.5">
          <ColorIdentityBadges colors={deck.colorIdentity} size="xs" />
        </div>
      </div>

      {/* Card Body */}
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="space-y-1">
          <h3 className="line-clamp-1 text-base font-bold tracking-tight text-slate-100 transition group-hover:text-amber-200">
            {deck.name}
          </h3>
          <p className="line-clamp-1 text-xs font-medium text-slate-400">{commanderLabel}</p>
        </div>

        {/* Concise Theme Pills */}
        {visibleThemes.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {visibleThemes.map((themeId) => (
              <span
                key={themeId}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-0.5 text-[11px] font-medium text-slate-300"
              >
                {formatRippleThemeLabel(themeId)}
              </span>
            ))}
          </div>
        )}

        {/* Quiet Metadata Footer */}
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-slate-800/80 pt-3 text-[11px] text-slate-400">
          <span className="font-mono font-semibold text-slate-200">
            {formatDeckPrice(deck.estimatedPriceUsd)}
          </span>
          <span className="truncate text-slate-400">{sourceLabel}</span>
        </div>
      </div>
    </button>
  );
}
