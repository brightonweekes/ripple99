import { useEffect, useRef } from 'react';
import pathToExileArt from '../assets/home-backdrop-path-to-exile.webp';

/** Maximum vertical travel as a fraction of viewport height (kept below the 32% art overshoot). */
export const HOME_PARALLAX_MAX_TRAVEL_RATIO = 0.28;
/** Initial scroll-to-backdrop parallax ratio (16% of foreground scroll speed). */
export const HOME_PARALLAX_SPEED = 0.16;
/** Frame-rate-independent exponential damping constant (lower = more silky lag behind scroll). */
export const HOME_PARALLAX_DAMPING = 3.8;
export const HOME_PARALLAX_BASE_SCALE = 1.02;
export const HOME_PARALLAX_SCALE_RANGE = 0.045;

export interface ParallaxTarget {
  offsetPx: number;
  progress: number;
  scale: number;
}

/**
 * Computes a bounded, softly-saturating parallax target offset so the backdrop glides much
 * more slowly than foreground content and never hits a hard edge or reveals gaps even on
 * very tall pages.
 */
export function computeParallaxTarget(
  scrollY: number,
  viewportHeight: number,
  maxTravelRatio = HOME_PARALLAX_MAX_TRAVEL_RATIO,
  parallaxSpeed = HOME_PARALLAX_SPEED,
): ParallaxTarget {
  const safeScrollY = Number.isFinite(scrollY) ? Math.max(0, scrollY) : 0;
  const safeVh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;
  const maxTravelPx = Math.max(0, safeVh * maxTravelRatio);
  const rawOffset = safeScrollY * parallaxSpeed;
  const offsetPx =
    maxTravelPx > 0 ? maxTravelPx * (1 - Math.exp(-rawOffset / maxTravelPx)) : 0;
  const progress = maxTravelPx > 0 ? offsetPx / maxTravelPx : 0;
  const scale = HOME_PARALLAX_BASE_SCALE + progress * HOME_PARALLAX_SCALE_RANGE;

  return { offsetPx, progress, scale };
}

/**
 * Advances a damped value toward `target` using frame-rate-independent exponential smoothing.
 */
export function stepDampedValue(
  current: number,
  target: number,
  dtSec: number,
  damping = HOME_PARALLAX_DAMPING,
): number {
  const safeDt = Math.min(0.05, Math.max(0.001, Number.isFinite(dtSec) ? dtSec : 0.016));
  const alpha = 1 - Math.exp(-damping * safeDt);
  return current + (target - current) * alpha;
}

/**
 * Full-viewport atmospheric backdrop for the Home screen featuring Todd Lockwood's
 * *Path to Exile* rendered through Ripple99's dark translucent art wash with silky,
 * inertia-lagged GPU-composited parallax on scroll.
 */
export function HomeParallaxBackdrop() {
  const artLayerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const layerEl = artLayerRef.current;
    if (!layerEl) return;

    const motionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const applyTransform = (offsetPx: number, scale: number) => {
      layerEl.style.transform = `translate3d(0, ${(-offsetPx).toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    };

    const initial = motionQuery?.matches
      ? { offsetPx: 0, progress: 0, scale: HOME_PARALLAX_BASE_SCALE }
      : computeParallaxTarget(window.scrollY, window.innerHeight);

    let currentOffset = initial.offsetPx;
    let currentScale = initial.scale;
    let targetOffset = initial.offsetPx;
    let targetScale = initial.scale;
    let rafId: number | null = null;
    let lastTimestamp = 0;

    applyTransform(currentOffset, currentScale);

    const stopLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastTimestamp = 0;
    };

    const tick = (now: number) => {
      const dtSec = lastTimestamp > 0 ? (now - lastTimestamp) / 1000 : 1 / 60;
      lastTimestamp = now;

      currentOffset = stepDampedValue(currentOffset, targetOffset, dtSec);
      currentScale = stepDampedValue(currentScale, targetScale, dtSec);

      const offsetSettled = Math.abs(targetOffset - currentOffset) < 0.08;
      const scaleSettled = Math.abs(targetScale - currentScale) < 0.0001;

      if (offsetSettled && scaleSettled) {
        currentOffset = targetOffset;
        currentScale = targetScale;
        applyTransform(currentOffset, currentScale);
        stopLoop();
        return;
      }

      applyTransform(currentOffset, currentScale);
      rafId = window.requestAnimationFrame(tick);
    };

    const scheduleUpdate = () => {
      if (motionQuery?.matches) {
        stopLoop();
        currentOffset = 0;
        currentScale = HOME_PARALLAX_BASE_SCALE;
        targetOffset = 0;
        targetScale = HOME_PARALLAX_BASE_SCALE;
        applyTransform(currentOffset, currentScale);
        return;
      }

      const next = computeParallaxTarget(window.scrollY, window.innerHeight);
      targetOffset = next.offsetPx;
      targetScale = next.scale;

      if (rafId === null) {
        lastTimestamp = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate, { passive: true });
    motionQuery?.addEventListener?.('change', scheduleUpdate);

    return () => {
      stopLoop();
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
      motionQuery?.removeEventListener?.('change', scheduleUpdate);
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      data-testid="home-parallax-backdrop"
      className="pointer-events-none fixed inset-0 z-0 select-none overflow-hidden bg-slate-950"
    >
      {/* Oversized GPU-composited artwork layer (32% vertical overshoot absorbs parallax cleanly) */}
      <div
        ref={artLayerRef}
        data-testid="home-parallax-art-layer"
        className="absolute -left-[2%] top-0 h-[132%] w-[104%] will-change-transform"
        style={{
          transformOrigin: '50% 35%',
          transform: `translate3d(0, 0, 0) scale(${HOME_PARALLAX_BASE_SCALE})`,
        }}
      >
        <img
          src={pathToExileArt}
          alt=""
          loading="eager"
          decoding="async"
          className="h-full w-full object-cover object-[54%_22%] opacity-[0.30] saturate-[0.92] contrast-[1.06] blur-[0.5px] sm:opacity-[0.34]"
        />
      </div>

      {/* Radial spotlight & perimeter vignette for effortless hero contrast */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(ellipse 80% 58% at 52% 24%, rgba(2, 6, 23, 0.32) 0%, rgba(2, 6, 23, 0.66) 64%, rgba(2, 6, 23, 0.94) 100%)',
        }}
      />

      {/* Vertical translucent slate wash matching Ripple99's dark art backdrops */}
      <div className="absolute inset-0 bg-gradient-to-b from-slate-950/75 via-slate-950/32 to-slate-950/90" />

      {/* Subtle warm golden harmonic mist echoing the artwork's rim light */}
      <div
        className="absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 60% 24%, rgba(245, 158, 11, 0.07), transparent 46%)',
        }}
      />
    </div>
  );
}
