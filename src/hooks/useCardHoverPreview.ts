import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import type { CompactCard } from '../types/card.js';

/** Delay before showing the hover card preview so quick cursor movement never flickers. */
export const CARD_HOVER_SHOW_DELAY_MS = 220;

/** Brief fade-out duration when the mouse leaves a hovered card. */
export const CARD_HOVER_FADE_OUT_MS = 110;

/** Scryfall normal card dimensions: 488 x 680 (~63:88 MTG ratio). */
const CARD_ASPECT_RATIO = 488 / 680;
const VIEWPORT_MARGIN_PX = 12;
const ANCHOR_GAP_PX = 14;
const DFC_FACE_GAP_PX = 8;
const SINGLE_CARD_MAX_WIDTH_PX = 308;
const DUAL_CARD_MAX_WIDTH_PX = 276;
const CARD_MAX_HEIGHT_PX = 430;

export interface AnchorRectLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
  width: number;
  height: number;
}

export interface ViewportSizeLike {
  width: number;
  height: number;
}

export interface CardHoverPreviewPosition {
  left: number;
  top: number;
  cardWidth: number;
  cardHeight: number;
  totalWidth: number;
  showBackFace: boolean;
  side: 'right' | 'left';
}

export interface ActiveCardHoverPreview {
  card: CompactCard;
  position: CardHoverPreviewPosition;
  closing: boolean;
}

export interface CardHoverTriggerProps {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: (event: PointerEvent<HTMLElement>) => void;
  onPointerDown: () => void;
}

export interface UseCardHoverPreviewOptions {
  /** Whether hover preview is active (default true). Setting false immediately hides any open preview. */
  enabled?: boolean;
  /** Delay in milliseconds before fading the preview into view. */
  showDelayMs?: number;
  /** Optional key whose change immediately dismisses an active preview (e.g. deck id or group mode). */
  resetKey?: string;
}

export function cardHasBackFaceImage(card: CompactCard): boolean {
  return Boolean(
    Array.isArray(card.faces) && card.faces.length > 1 && card.faces[1]?.imageNormal,
  );
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Computes a viewport-clamped floating position beside the hovered card row so the preview
 * stays completely legible inside the screen and avoids obscuring the hovered card itself.
 */
export function computeCardHoverPreviewPosition(
  anchorRect: AnchorRectLike,
  viewport: ViewportSizeLike,
  hasBackFace: boolean,
): CardHoverPreviewPosition {
  const usableHeight = Math.max(200, viewport.height - VIEWPORT_MARGIN_PX * 2);
  const maxCardHeight = Math.min(CARD_MAX_HEIGHT_PX, usableHeight);
  const usableWidth = Math.max(180, viewport.width - VIEWPORT_MARGIN_PX * 2);

  const singleWidth = Math.min(
    usableWidth,
    Math.max(180, Math.min(SINGLE_CARD_MAX_WIDTH_PX, Math.round(maxCardHeight * CARD_ASPECT_RATIO))),
  );
  const singleHeight = Math.round(singleWidth / CARD_ASPECT_RATIO);

  const rightSpace = viewport.width - VIEWPORT_MARGIN_PX - (anchorRect.right + ANCHOR_GAP_PX);
  const leftSpace = anchorRect.left - ANCHOR_GAP_PX - VIEWPORT_MARGIN_PX;

  let cardWidth = singleWidth;
  let cardHeight = singleHeight;
  let totalWidth = singleWidth;
  let showBackFace = false;

  if (hasBackFace) {
    const dualCardWidth = Math.min(DUAL_CARD_MAX_WIDTH_PX, singleWidth);
    const dualTotalWidth = dualCardWidth * 2 + DFC_FACE_GAP_PX;
    if (rightSpace >= dualTotalWidth || leftSpace >= dualTotalWidth) {
      showBackFace = true;
      cardWidth = dualCardWidth;
      cardHeight = Math.round(dualCardWidth / CARD_ASPECT_RATIO);
      totalWidth = dualTotalWidth;
    }
  }

  let side: 'right' | 'left';
  let rawLeft: number;
  if (rightSpace >= totalWidth) {
    side = 'right';
    rawLeft = anchorRect.right + ANCHOR_GAP_PX;
  } else if (leftSpace >= totalWidth) {
    side = 'left';
    rawLeft = anchorRect.left - ANCHOR_GAP_PX - totalWidth;
  } else if (rightSpace >= leftSpace) {
    side = 'right';
    rawLeft = anchorRect.right + ANCHOR_GAP_PX;
  } else {
    side = 'left';
    rawLeft = anchorRect.left - ANCHOR_GAP_PX - totalWidth;
  }

  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewport.width - VIEWPORT_MARGIN_PX - totalWidth);
  const left = clamp(rawLeft, VIEWPORT_MARGIN_PX, maxLeft);

  const overlapsHorizontally = left < anchorRect.right && left + totalWidth > anchorRect.left;
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewport.height - VIEWPORT_MARGIN_PX - cardHeight);

  let rawTop = anchorRect.top + anchorRect.height / 2 - cardHeight / 2;
  if (overlapsHorizontally) {
    const spaceAbove = anchorRect.top - ANCHOR_GAP_PX - VIEWPORT_MARGIN_PX;
    const spaceBelow = viewport.height - VIEWPORT_MARGIN_PX - (anchorRect.bottom + ANCHOR_GAP_PX);
    if (spaceBelow >= cardHeight || spaceBelow >= spaceAbove) {
      rawTop = anchorRect.bottom + ANCHOR_GAP_PX;
    } else {
      rawTop = anchorRect.top - ANCHOR_GAP_PX - cardHeight;
    }
  }

  const top = clamp(rawTop, VIEWPORT_MARGIN_PX, maxTop);

  return {
    left: Math.round(left),
    top: Math.round(top),
    cardWidth: Math.round(cardWidth),
    cardHeight: Math.round(cardHeight),
    totalWidth: Math.round(totalWidth),
    showBackFace,
    side,
  };
}

function isMousePointer(event: PointerEvent<HTMLElement>): boolean {
  // Allow 'mouse' (and empty string for synthetic DOM events), ignore 'touch' and 'pen'.
  return !event.pointerType || event.pointerType === 'mouse';
}

export function useCardHoverPreview({
  enabled = true,
  showDelayMs = CARD_HOVER_SHOW_DELAY_MS,
  resetKey,
}: UseCardHoverPreviewOptions = {}) {
  const [preview, setPreview] = useState<ActiveCardHoverPreview | null>(null);
  const showTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const pendingCardIdRef = useRef<string | null>(null);
  const activeCardIdRef = useRef<string | null>(null);
  const pendingScrollCleanupRef = useRef<(() => void) | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const clearPendingScrollListener = useCallback(() => {
    if (pendingScrollCleanupRef.current) {
      pendingScrollCleanupRef.current();
      pendingScrollCleanupRef.current = null;
    }
  }, []);

  const clearShowTimer = useCallback(() => {
    if (showTimerRef.current !== null) {
      window.clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
    pendingCardIdRef.current = null;
    clearPendingScrollListener();
  }, [clearPendingScrollListener]);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearShowTimer();
    clearHideTimer();
    activeCardIdRef.current = null;
    setPreview(null);
  }, [clearHideTimer, clearShowTimer]);

  useEffect(() => {
    if (!enabled) {
      dismiss();
    }
  }, [enabled, dismiss]);

  useEffect(() => {
    if (resetKey !== undefined) {
      dismiss();
    }
  }, [resetKey, dismiss]);

  useEffect(() => {
    if (!preview) return;
    const handleDismiss = () => dismiss();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismiss();
      }
    };

    // Capture scroll events from any scrollable container (including modal bodies)
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('blur', handleDismiss);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('blur', handleDismiss);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [preview, dismiss]);

  useEffect(() => {
    return () => {
      clearShowTimer();
      clearHideTimer();
    };
  }, [clearHideTimer, clearShowTimer]);

  const scheduleShow = useCallback(
    (card: CompactCard, anchorEl: HTMLElement) => {
      if (!enabledRef.current || typeof window === 'undefined') return;

      clearShowTimer();

      // Re-entering the same card while it is fading out cancels the fade-out smoothly.
      if (activeCardIdRef.current === card.id) {
        clearHideTimer();
        setPreview((prev) => (prev && prev.card.id === card.id ? { ...prev, closing: false } : prev));
        return;
      }

      pendingCardIdRef.current = card.id;
      const cancelPendingOnScroll = () => clearShowTimer();
      window.addEventListener('scroll', cancelPendingOnScroll, { capture: true, passive: true });
      pendingScrollCleanupRef.current = () => {
        window.removeEventListener('scroll', cancelPendingOnScroll, true);
      };

      showTimerRef.current = window.setTimeout(() => {
        showTimerRef.current = null;
        clearPendingScrollListener();
        if (!enabledRef.current || pendingCardIdRef.current !== card.id || !anchorEl.isConnected) {
          return;
        }
        pendingCardIdRef.current = null;
        clearHideTimer();

        const rect = anchorEl.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;

        const position = computeCardHoverPreviewPosition(
          rect,
          { width: window.innerWidth, height: window.innerHeight },
          cardHasBackFaceImage(card),
        );
        activeCardIdRef.current = card.id;
        setPreview({
          card,
          position,
          closing: false,
        });
      }, showDelayMs);
    },
    [clearHideTimer, clearPendingScrollListener, clearShowTimer, showDelayMs],
  );

  const scheduleHide = useCallback(
    (cardId: string) => {
      if (pendingCardIdRef.current === cardId) {
        clearShowTimer();
      }
      if (activeCardIdRef.current !== cardId) return;

      clearHideTimer();
      setPreview((prev) => (prev && prev.card.id === cardId ? { ...prev, closing: true } : prev));
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (activeCardIdRef.current === cardId) {
          activeCardIdRef.current = null;
          setPreview((prev) => (prev && prev.card.id === cardId ? null : prev));
        }
      }, CARD_HOVER_FADE_OUT_MS);
    },
    [clearHideTimer, clearShowTimer],
  );

  const getHoverProps = useCallback(
    (card: CompactCard): CardHoverTriggerProps => ({
      onPointerEnter: (event) => {
        if (!isMousePointer(event)) return;
        scheduleShow(card, event.currentTarget);
      },
      onPointerLeave: (event) => {
        if (!isMousePointer(event)) return;
        scheduleHide(card.id);
      },
      onPointerDown: dismiss,
    }),
    [dismiss, scheduleHide, scheduleShow],
  );

  return {
    preview,
    getHoverProps,
    dismiss,
  };
}
