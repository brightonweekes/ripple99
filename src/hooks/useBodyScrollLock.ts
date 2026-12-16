import { useEffect } from 'react';

let activeScrollLocks = 0;
let savedHtmlOverflow = '';
let savedBodyOverflow = '';
let savedHtmlOverscroll = '';
let savedBodyOverscroll = '';
let savedBodyPaddingRight = '';

/**
 * Locks scrolling on the root document (`html` and `body`) using a reference counter
 * so stacked submenus (e.g. CardDetailModal over FeaturedDeckModal) keep the main page
 * locked until the last open submenu closes.
 */
export function acquireBodyScrollLock(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  if (activeScrollLocks === 0) {
    const html = document.documentElement;
    const body = document.body;

    savedHtmlOverflow = html.style.overflow;
    savedBodyOverflow = body.style.overflow;
    savedHtmlOverscroll = html.style.overscrollBehavior;
    savedBodyOverscroll = body.style.overscrollBehavior;
    savedBodyPaddingRight = body.style.paddingRight;

    const beforeClientWidth = html.clientWidth;

    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';

    const widthDelta = html.clientWidth - beforeClientWidth;
    if (widthDelta > 0) {
      const existingPaddingPx =
        Number.parseFloat(window.getComputedStyle(body).paddingRight) || 0;
      body.style.paddingRight = `${existingPaddingPx + widthDelta}px`;
    }
  }

  activeScrollLocks += 1;
}

/**
 * Releases one body scroll lock and restores the previous root scroll styles once
 * no locked submenus remain open.
 */
export function releaseBodyScrollLock(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (activeScrollLocks <= 0) {
    activeScrollLocks = 0;
    return;
  }

  activeScrollLocks -= 1;

  if (activeScrollLocks === 0) {
    const html = document.documentElement;
    const body = document.body;

    html.style.overflow = savedHtmlOverflow;
    body.style.overflow = savedBodyOverflow;
    html.style.overscrollBehavior = savedHtmlOverscroll;
    body.style.overscrollBehavior = savedBodyOverscroll;
    body.style.paddingRight = savedBodyPaddingRight;
  }
}

/** Returns the number of active submenu body scroll locks (useful for diagnostics/tests). */
export function getActiveBodyScrollLockCount(): number {
  return activeScrollLocks;
}

/**
 * React hook that disables main-page scrolling while `locked` is true.
 * Safe for stacked modals/drawers and SSR.
 */
export function useBodyScrollLock(locked: boolean): void {
  useEffect(() => {
    if (!locked) return;
    acquireBodyScrollLock();
    return () => {
      releaseBodyScrollLock();
    };
  }, [locked]);
}
