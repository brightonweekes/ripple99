import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ActiveCardHoverPreview } from '../hooks/useCardHoverPreview.js';
import type { CompactCard } from '../types/card.js';
import { ManaCostDisplay, OracleTextDisplay } from './ManaSymbol.js';

interface PreviewCardFaceProps {
  imageUrl: string;
  name: string;
  manaCost: string;
  typeLine: string;
  oracleText: string;
  width: number;
  height: number;
}

function PreviewCardFace({
  imageUrl,
  name,
  manaCost,
  typeLine,
  oracleText,
  width,
  height,
}: PreviewCardFaceProps) {
  const [imageError, setImageError] = useState(false);

  useEffect(() => {
    setImageError(false);
  }, [imageUrl]);

  const showFallbackText = !imageUrl || imageError;

  return (
    <div
      style={{ width, height }}
      className="mtg-card-corners relative overflow-hidden border border-slate-700/90 bg-slate-950 shadow-2xl shadow-black/80 ring-1 ring-white/10"
    >
      {showFallbackText ? (
        <div className="flex h-full flex-col gap-2 overflow-hidden bg-slate-950 p-3.5 text-left">
          <div className="flex items-start justify-between gap-2 border-b border-slate-800 pb-2">
            <span className="text-sm font-bold leading-tight text-slate-100">{name}</span>
            {manaCost && <ManaCostDisplay manaCost={manaCost} size="xs" />}
          </div>
          <div className="text-[11px] font-medium text-slate-400">{typeLine}</div>
          <div className="min-h-0 flex-1 overflow-hidden text-xs leading-relaxed text-slate-200">
            <OracleTextDisplay text={oracleText} />
          </div>
        </div>
      ) : (
        <>
          <div
            aria-hidden="true"
            className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs font-medium text-slate-500"
          >
            {name}
          </div>
          <img
            src={imageUrl}
            alt={name}
            decoding="async"
            onError={() => setImageError(true)}
            className="relative h-full w-full scale-[1.015] object-cover"
          />
        </>
      )}
    </div>
  );
}

export interface CardHoverPreviewSurfaceProps {
  preview: ActiveCardHoverPreview;
}

export function CardHoverPreviewSurface({ preview }: CardHoverPreviewSurfaceProps) {
  const { card, position, closing } = preview;
  const faces = Array.isArray(card.faces) ? card.faces : [];
  const frontFace = faces[0];
  const backFace = position.showBackFace ? faces[1] : undefined;

  const frontImage = frontFace?.imageNormal || card.imageNormal || card.imageSmall;
  const frontName = frontFace?.name || card.name;
  const frontManaCost = frontFace ? frontFace.manaCost : card.manaCost;
  const frontTypeLine = frontFace ? frontFace.typeLine : card.typeLine;
  const frontOracleText = frontFace ? frontFace.oracleText : card.oracleText;

  return (
    <div
      key={card.id}
      aria-hidden="true"
      data-testid="card-hover-preview"
      data-card-id={card.id}
      style={{
        left: `${position.left}px`,
        top: `${position.top}px`,
        width: `${position.totalWidth}px`,
      }}
      className={`pointer-events-none fixed z-[58] select-none ${
        closing
          ? 'opacity-0 scale-[0.98] transition-[opacity,transform] duration-100 ease-out motion-reduce:transition-none'
          : 'card-hover-preview-enter'
      }`}
    >
      <div className="flex items-start gap-2">
        <PreviewCardFace
          imageUrl={frontImage}
          name={frontName}
          manaCost={frontManaCost}
          typeLine={frontTypeLine}
          oracleText={frontOracleText}
          width={position.cardWidth}
          height={position.cardHeight}
        />

        {backFace?.imageNormal && (
          <PreviewCardFace
            imageUrl={backFace.imageNormal}
            name={backFace.name}
            manaCost={backFace.manaCost}
            typeLine={backFace.typeLine}
            oracleText={backFace.oracleText}
            width={position.cardWidth}
            height={position.cardHeight}
          />
        )}
      </div>
    </div>
  );
}

export interface CardHoverPreviewProps {
  preview: ActiveCardHoverPreview | null;
}

/**
 * Floating high-clarity card preview rendered in a document.body portal so it is never
 * clipped by scrollable modal panels or overflow-hidden deck group containers.
 */
export function CardHoverPreview({ preview }: CardHoverPreviewProps) {
  if (!preview || typeof document === 'undefined') return null;
  return createPortal(<CardHoverPreviewSurface preview={preview} />, document.body);
}

export type { ActiveCardHoverPreview, CompactCard };
