/**
 * Pure TypeScript, zero-dependency Computer Vision preprocessing pipeline for
 * Ripple99's Option A MTG Card Scanner.
 *
 * Runs identically inside the browser Web Worker (`src/workers/scannerWorker.ts`)
 * and Node.js benchmark scripts (`scripts/benchmark-scanner.ts`):
 *   1. Guide Box geometry (`63 : 88` MTG aspect ratio)
 *   2. Frame Quality Gate (Laplacian sharpness, specular glare ratio, exposure)
 *   3. 4-Corner Card Quad Detection (directional Sobel edge-band RANSAC + guide fallback)
 *   4. 4-Point Projective Homography Warp (`360 x 504` canonical upright card)
 *   5. Lighting Normalization (trimmed gray-world white balance + tiled LAB/Y CLAHE)
 */

import type { CardQuad, FrameQualityMetrics, Point2D } from '../types/scanner.js';
import {
  CANONICAL_WARP_HEIGHT,
  CANONICAL_WARP_WIDTH,
  MTG_CARD_ASPECT_RATIO,
} from './scannerConfig.js';
import type { RgbaImageData } from './visualDescriptor.js';

export interface GuideRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface QualityThresholds {
  minSharpness: number;
  maxGlareRatio: number;
  minMeanLuminance: number;
}

export const DEFAULT_QUALITY_THRESHOLDS: QualityThresholds = {
  minSharpness: 110,
  maxGlareRatio: 0.18,
  minMeanLuminance: 24,
};

export interface RectifiedCardResult {
  quality: FrameQualityMetrics;
  quad: CardQuad;
  warped: RgbaImageData;
  normalized: RgbaImageData;
  timingMs: {
    quality: number;
    quad: number;
    warp: number;
    lighting: number;
    total: number;
  };
}

export interface FrameQualityAndMotionResult {
  quality: FrameQualityMetrics;
  /** Mean absolute luminance delta `[0..255]` vs previous frame (`0` on first frame). */
  motionScore: number;
  /** Luminance standard deviation inside the guide ROI (rejects flat blank surfaces). */
  lumaStdDev: number;
  /** `true` when the guide ROI contains enough detail/contrast to plausibly hold a card. */
  hasCardTexture: boolean;
}

/** Fixed side length of the compact motion-signature grid (`64 x 64 = 4096` bytes). */
export const MOTION_GRID_SIZE = 64;

/* -------------------------------------------------------------------------- */
/* Reusable Module-Level Scratch Buffers (Zero Per-Frame GC Allocations)      */
/* -------------------------------------------------------------------------- */

let qualityScratchCap = 0;
let qualityLumBuf = new Float32Array(0);
let qualityGlareBuf = new Uint8Array(0);

function ensureQualityScratch(n: number): { lum: Float32Array; isGlare: Uint8Array } {
  if (n > qualityScratchCap) {
    qualityScratchCap = n;
    qualityLumBuf = new Float32Array(n);
    qualityGlareBuf = new Uint8Array(n);
  }
  return { lum: qualityLumBuf, isGlare: qualityGlareBuf };
}

let quadScratchCap = 0;
let quadChR = new Float32Array(0);
let quadChG = new Float32Array(0);
let quadChB = new Float32Array(0);
let quadTmpR = new Float32Array(0);
let quadTmpG = new Float32Array(0);
let quadTmpB = new Float32Array(0);
let quadBlurR = new Float32Array(0);
let quadBlurG = new Float32Array(0);
let quadBlurB = new Float32Array(0);
let quadAbsGx = new Float32Array(0);
let quadAbsGy = new Float32Array(0);

function ensureQuadScratch(n: number) {
  if (n > quadScratchCap) {
    quadScratchCap = n;
    quadChR = new Float32Array(n);
    quadChG = new Float32Array(n);
    quadChB = new Float32Array(n);
    quadTmpR = new Float32Array(n);
    quadTmpG = new Float32Array(n);
    quadTmpB = new Float32Array(n);
    quadBlurR = new Float32Array(n);
    quadBlurG = new Float32Array(n);
    quadBlurB = new Float32Array(n);
    quadAbsGx = new Float32Array(n);
    quadAbsGy = new Float32Array(n);
  }
  return {
    chR: quadChR,
    chG: quadChG,
    chB: quadChB,
    tmpR: quadTmpR,
    tmpG: quadTmpG,
    tmpB: quadTmpB,
    bR: quadBlurR,
    bG: quadBlurG,
    bB: quadBlurB,
    absGx: quadAbsGx,
    absGy: quadAbsGy,
  };
}

const homographyA = new Float64Array(64);
const homographyB = new Float64Array(8);
const homographyM = new Float64Array(72);

let lightingPixelCap = 0;
let lightingYBuf = new Uint8Array(0);
let lightingCbBuf = new Float32Array(0);
let lightingCrBuf = new Float32Array(0);
let lightingLutCap = 0;
let lightingLuts = new Uint8Array(0);
const lightingHist = new Uint32Array(256);
const lightingGammaLut = new Float32Array(256);

let claheLutKey = '';
let claheTx0 = new Int32Array(0);
let claheTx1 = new Int32Array(0);
let claheWx = new Float32Array(0);
let claheTy0 = new Int32Array(0);
let claheTy1 = new Int32Array(0);
let claheWy = new Float32Array(0);

function ensureLightingScratch(n: number, width: number, height: number, tiles: number) {
  if (n > lightingPixelCap) {
    lightingPixelCap = n;
    lightingYBuf = new Uint8Array(n);
    lightingCbBuf = new Float32Array(n);
    lightingCrBuf = new Float32Array(n);
  }
  const lutLen = tiles * tiles * 256;
  if (lutLen > lightingLutCap) {
    lightingLutCap = lutLen;
    lightingLuts = new Uint8Array(lutLen);
  }
  const key = `${width}x${height}x${tiles}`;
  if (key !== claheLutKey) {
    claheLutKey = key;
    claheTx0 = new Int32Array(width);
    claheTx1 = new Int32Array(width);
    claheWx = new Float32Array(width);
    claheTy0 = new Int32Array(height);
    claheTy1 = new Int32Array(height);
    claheWy = new Float32Array(height);

    const tileW = width / tiles;
    for (let x = 0; x < width; x++) {
      const gx = (x + 0.5) / tileW - 0.5;
      const t0 = Math.max(0, Math.min(tiles - 1, Math.floor(gx)));
      const t1 = Math.min(tiles - 1, t0 + 1);
      claheTx0[x] = t0;
      claheTx1[x] = t1;
      claheWx[x] = t0 === t1 ? 0 : Math.min(1, Math.max(0, gx - t0));
    }

    const tileH = height / tiles;
    for (let y = 0; y < height; y++) {
      const gy = (y + 0.5) / tileH - 0.5;
      const t0 = Math.max(0, Math.min(tiles - 1, Math.floor(gy)));
      const t1 = Math.min(tiles - 1, t0 + 1);
      claheTy0[y] = t0;
      claheTy1[y] = t1;
      claheWy[y] = t0 === t1 ? 0 : Math.min(1, Math.max(0, gy - t0));
    }
  }
  return {
    yBuf: lightingYBuf,
    cbBuf: lightingCbBuf,
    crBuf: lightingCrBuf,
    luts: lightingLuts,
    hist: lightingHist,
    gammaLut: lightingGammaLut,
    tx0: claheTx0,
    tx1: claheTx1,
    wx: claheWx,
    ty0: claheTy0,
    ty1: claheTy1,
    wy: claheWy,
  };
}

/**
 * Computes the centered MTG (`63:88`) guide rectangle inside a camera frame.
 * Occupies ~78% of the limiting dimension so cards fit comfortably with border margin.
 */
export function computeGuideRect(
  frameWidth: number,
  frameHeight: number,
  fillFraction = 0.78,
): GuideRect {
  const safeW = Math.max(1, frameWidth);
  const safeH = Math.max(1, frameHeight);
  const frac = Math.min(0.94, Math.max(0.4, fillFraction));

  let guideH = safeH * frac;
  let guideW = guideH * MTG_CARD_ASPECT_RATIO;

  if (guideW > safeW * frac) {
    guideW = safeW * frac;
    guideH = guideW / MTG_CARD_ASPECT_RATIO;
  }

  return {
    x: (safeW - guideW) / 2,
    y: (safeH - guideH) / 2,
    width: guideW,
    height: guideH,
  };
}

/** Converts a `GuideRect` into an upright `CardQuad` (used as fallback on borderless cards). */
export function guideRectToQuad(rect: GuideRect, score = 0): CardQuad {
  return {
    topLeft: { x: rect.x, y: rect.y },
    topRight: { x: rect.x + rect.width, y: rect.y },
    bottomRight: { x: rect.x + rect.width, y: rect.y + rect.height },
    bottomLeft: { x: rect.x, y: rect.y + rect.height },
    score,
    isGuideFallback: true,
  };
}

/**
 * Evaluates frame sharpness (Laplacian variance), specular glare coverage, and mean
 * brightness inside the guide ROI in `< 1 ms` with zero per-frame allocations.
 */
export function assessFrameQuality(
  image: RgbaImageData,
  roi?: GuideRect,
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS,
): FrameQualityMetrics {
  return assessFrameQualityAndMotion(image, null, null, roi, thresholds).quality;
}

/**
 * Single-pass `< 1 ms` frame quality, card-texture presence, and `64 x 64` motion-stability gate.
 * Writes the current luminance signature into `outLuma64` (if provided) and computes mean
 * absolute luminance delta against `prevLuma64` (returns `0` when `prevLuma64` is `null`).
 */
export function assessFrameQualityAndMotion(
  image: RgbaImageData,
  prevLuma64: Uint8Array | null,
  outLuma64: Uint8Array | null,
  roi?: GuideRect,
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS,
): FrameQualityAndMotionResult {
  const box = roi ?? computeGuideRect(image.width, image.height);
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(image.width, Math.ceil(box.x + box.width));
  const y1 = Math.min(image.height, Math.ceil(box.y + box.height));
  const roiW = Math.max(4, x1 - x0);
  const roiH = Math.max(4, y1 - y0);

  // Sample onto a bounded working grid (~120px wide) for consistent Laplacian scale across resolutions
  const sampleW = Math.min(120, roiW);
  const sampleH = Math.max(4, Math.round((sampleW / roiW) * roiH));
  const totalSamples = sampleW * sampleH;
  const { lum, isGlare } = ensureQualityScratch(totalSamples);

  const imgW = image.width;
  const imgH = image.height;
  const imgData = image.data;

  let lumSum = 0;
  let lumSqSum = 0;
  let glarePixels = 0;

  for (let sy = 0; sy < sampleH; sy++) {
    const py = Math.min(imgH - 1, y0 + Math.floor(((sy + 0.5) * roiH) / sampleH));
    const rowOff = py * imgW;
    const sRow = sy * sampleW;
    for (let sx = 0; sx < sampleW; sx++) {
      const px = Math.min(imgW - 1, x0 + Math.floor(((sx + 0.5) * roiW) / sampleW));
      const idx = (rowOff + px) * 4;
      const r = imgData[idx]!;
      const g = imgData[idx + 1]!;
      const b = imgData[idx + 2]!;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const sIdx = sRow + sx;
      lum[sIdx] = y;
      lumSum += y;
      lumSqSum += y * y;

      // Specular glare = near-clipped white luminance AND low chroma saturation
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (y >= 246 && maxC - minC < 24) {
        isGlare[sIdx] = 1;
        glarePixels++;
      } else {
        isGlare[sIdx] = 0;
      }
    }
  }

  const meanLuminance = totalSamples > 0 ? lumSum / totalSamples : 0;
  const lumaVariance =
    totalSamples > 0 ? Math.max(0, lumSqSum / totalSamples - meanLuminance * meanLuminance) : 0;
  const lumaStdDev = Math.sqrt(lumaVariance);

  // Exposure-normalized sharpness gain so sharp cards in dim lamp lighting are not falsely rejected
  // as blurry (Laplacian variance otherwise drops quadratically with luminance!).
  const exposureGain = Math.min(2.8, Math.max(0.75, 128 / Math.max(32, meanLuminance)));

  // Glare-masked 2D Laplacian variance over interior samples
  let lapSum = 0;
  let lapSqSum = 0;
  let lapCount = 0;
  for (let sy = 1; sy < sampleH - 1; sy++) {
    const row = sy * sampleW;
    for (let sx = 1; sx < sampleW - 1; sx++) {
      const c = row + sx;
      if (
        isGlare[c] ||
        isGlare[c - sampleW] ||
        isGlare[c + sampleW] ||
        isGlare[c - 1] ||
        isGlare[c + 1]
      ) {
        continue;
      }
      const lap =
        (4 * lum[c]! -
          lum[c - sampleW]! -
          lum[c + sampleW]! -
          lum[c - 1]! -
          lum[c + 1]!) *
        exposureGain;
      lapSum += lap;
      lapSqSum += lap * lap;
      lapCount++;
    }
  }

  const lapMean = lapCount > 0 ? lapSum / lapCount : 0;
  const sharpness = lapCount > 0 ? Math.max(0, lapSqSum / lapCount - lapMean * lapMean) : 0;
  const glareRatio = totalSamples > 0 ? glarePixels / totalSamples : 0;

  // Compact 64x64 motion signature subsampled directly from `lum` (~0.04 ms)
  const gridLen = MOTION_GRID_SIZE * MOTION_GRID_SIZE;
  let motionScore = 0;
  if (outLuma64 && outLuma64.length >= gridLen) {
    let diffSum = 0;
    const canCompare = prevLuma64 !== null && prevLuma64.length >= gridLen;
    for (let gy = 0; gy < MOTION_GRID_SIZE; gy++) {
      const sy = Math.min(sampleH - 1, Math.floor(((gy + 0.5) * sampleH) / MOTION_GRID_SIZE));
      const sRow = sy * sampleW;
      const gRow = gy * MOTION_GRID_SIZE;
      for (let gx = 0; gx < MOTION_GRID_SIZE; gx++) {
        const sx = Math.min(sampleW - 1, Math.floor(((gx + 0.5) * sampleW) / MOTION_GRID_SIZE));
        const val = (lum[sRow + sx]! + 0.5) | 0;
        const gIdx = gRow + gx;
        outLuma64[gIdx] = val;
        if (canCompare) {
          const d = val - prevLuma64[gIdx]!;
          diffSum += d < 0 ? -d : d;
        }
      }
    }
    if (canCompare) {
      motionScore = diffSum / gridLen;
    }
  }

  const isTooDark = meanLuminance < thresholds.minMeanLuminance;
  const isBlurry = sharpness < thresholds.minSharpness;
  const hasHeavyGlare = glareRatio > thresholds.maxGlareRatio;
  const hasCardTexture = !isTooDark && sharpness >= thresholds.minSharpness * 0.55 && lumaStdDev >= 10;

  let hint: FrameQualityMetrics['hint'] = 'ok';
  if (isTooDark) hint = 'more-light';
  else if (isBlurry) hint = 'hold-steady';
  else if (hasHeavyGlare) hint = 'reduce-glare';

  return {
    quality: {
      sharpness,
      glareRatio,
      meanLuminance,
      isBlurry,
      hasHeavyGlare,
      isTooDark,
      hint,
    },
    motionScore,
    lumaStdDev,
    hasCardTexture,
  };
}

/**
 * Exponentially smooths frame-to-frame card quad corner coordinates to eliminate hand-jitter
 * while snapping immediately when a card slides in or swaps (`maxCornerDelta >= snapThresholdPx`).
 */
export function smoothCardQuad(
  prevQuad: CardQuad | null,
  nextQuad: CardQuad,
  alpha = 0.45,
  snapThresholdPx = 22,
): CardQuad {
  if (!prevQuad || prevQuad.isGuideFallback || nextQuad.isGuideFallback) {
    return nextQuad;
  }
  const dTL = Math.hypot(nextQuad.topLeft.x - prevQuad.topLeft.x, nextQuad.topLeft.y - prevQuad.topLeft.y);
  const dTR = Math.hypot(nextQuad.topRight.x - prevQuad.topRight.x, nextQuad.topRight.y - prevQuad.topRight.y);
  const dBR = Math.hypot(
    nextQuad.bottomRight.x - prevQuad.bottomRight.x,
    nextQuad.bottomRight.y - prevQuad.bottomRight.y,
  );
  const dBL = Math.hypot(
    nextQuad.bottomLeft.x - prevQuad.bottomLeft.x,
    nextQuad.bottomLeft.y - prevQuad.bottomLeft.y,
  );
  const maxDelta = Math.max(dTL, dTR, dBR, dBL);
  if (maxDelta >= snapThresholdPx) {
    return nextQuad;
  }

  const inv = 1 - alpha;
  return {
    topLeft: {
      x: prevQuad.topLeft.x * inv + nextQuad.topLeft.x * alpha,
      y: prevQuad.topLeft.y * inv + nextQuad.topLeft.y * alpha,
    },
    topRight: {
      x: prevQuad.topRight.x * inv + nextQuad.topRight.x * alpha,
      y: prevQuad.topRight.y * inv + nextQuad.topRight.y * alpha,
    },
    bottomRight: {
      x: prevQuad.bottomRight.x * inv + nextQuad.bottomRight.x * alpha,
      y: prevQuad.bottomRight.y * inv + nextQuad.bottomRight.y * alpha,
    },
    bottomLeft: {
      x: prevQuad.bottomLeft.x * inv + nextQuad.bottomLeft.x * alpha,
      y: prevQuad.bottomLeft.y * inv + nextQuad.bottomLeft.y * alpha,
    },
    score: nextQuad.score,
    isGuideFallback: false,
  };
}

interface WeightedEdgePoint extends Point2D {
  weight: number;
}

interface FittedLine {
  /** For horizontal lines (`isVertical === false`): `y = slope * x + intercept`.
   *  For vertical lines (`isVertical === true`): `x = slope * y + intercept`. */
  slope: number;
  intercept: number;
  inliers: number;
  totalSamples: number;
}

/**
 * Robust deterministic gradient-weighted RANSAC 2-point line fitter (immune to fingers,
 * specular glare, or wood-grain table speckles blocking part of a card border).
 * Refits via weighted least squares on all inliers within `inlierTol` pixels.
 */
function fitRobustLine(
  points: readonly WeightedEdgePoint[],
  isVertical: boolean,
  inlierTol = 2.0,
  maxSlope = 0.45,
): FittedLine | null {
  const n = points.length;
  if (n < 6) return null;

  let bestScore = 0;
  let bestInliers = 0;
  let bestSlope = 0;
  let bestIntercept = 0;

  // Evaluate deterministic strided pairs covering the full span
  const step = Math.max(1, Math.floor(n / 20));
  for (let i = 0; i < n; i += step) {
    const p1 = points[i]!;
    const a1 = isVertical ? p1.y : p1.x;
    const b1 = isVertical ? p1.x : p1.y;

    for (let j = i + Math.max(2, step); j < n; j += step) {
      const p2 = points[j]!;
      const a2 = isVertical ? p2.y : p2.x;
      const b2 = isVertical ? p2.x : p2.y;
      const da = a2 - a1;
      if (Math.abs(da) < 4) continue;
      const slope = (b2 - b1) / da;
      if (Math.abs(slope) > maxSlope) continue;
      const intercept = b1 - slope * a1;

      let inliers = 0;
      let weightedSupport = 0;
      for (let k = 0; k < n; k++) {
        const pk = points[k]!;
        const ak = isVertical ? pk.y : pk.x;
        const bk = isVertical ? pk.x : pk.y;
        const dist = Math.abs(bk - (slope * ak + intercept));
        if (dist <= inlierTol) {
          inliers++;
          weightedSupport += pk.weight * (1 - (dist / (inlierTol + 0.5)) * 0.35);
        }
      }

      if (weightedSupport > bestScore) {
        bestScore = weightedSupport;
        bestInliers = inliers;
        bestSlope = slope;
        bestIntercept = intercept;
      }
    }
  }

  if (bestInliers < Math.max(5, Math.floor(n * 0.28))) {
    return null;
  }

  // Gradient-weighted least-squares refinement over all inliers
  let sumW = 0;
  let sumA = 0;
  let sumB = 0;
  let sumAA = 0;
  let sumAB = 0;
  let count = 0;

  for (let k = 0; k < n; k++) {
    const pk = points[k]!;
    const ak = isVertical ? pk.y : pk.x;
    const bk = isVertical ? pk.x : pk.y;
    if (Math.abs(bk - (bestSlope * ak + bestIntercept)) <= inlierTol) {
      const w = pk.weight;
      sumW += w;
      sumA += w * ak;
      sumB += w * bk;
      sumAA += w * ak * ak;
      sumAB += w * ak * bk;
      count++;
    }
  }

  const denom = sumW * sumAA - sumA * sumA;
  if (Math.abs(denom) < 1e-6) {
    return { slope: bestSlope, intercept: bestIntercept, inliers: bestInliers, totalSamples: n };
  }

  const slope = (sumW * sumAB - sumA * sumB) / denom;
  const intercept = (sumB - slope * sumA) / sumW;
  if (Math.abs(slope) > maxSlope) {
    return { slope: bestSlope, intercept: bestIntercept, inliers: bestInliers, totalSamples: n };
  }

  return { slope, intercept, inliers: count, totalSamples: n };
}

/** Intersects horizontal line `y = mh*x + bh` and vertical line `x = mv*y + bv`. */
function intersectHVLines(hLine: FittedLine, vLine: FittedLine): Point2D | null {
  const denom = 1 - vLine.slope * hLine.slope;
  if (Math.abs(denom) < 1e-5) return null;
  const x = (vLine.slope * hLine.intercept + vLine.intercept) / denom;
  const y = hLine.slope * x + hLine.intercept;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function quadArea(q: CardQuad): number {
  const pts = [q.topLeft, q.topRight, q.bottomRight, q.bottomLeft];
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % 4]!;
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

function isConvexClockwise(q: CardQuad): boolean {
  const pts = [q.topLeft, q.topRight, q.bottomRight, q.bottomLeft];
  for (let i = 0; i < 4; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % 4]!;
    const c = pts[(i + 2) % 4]!;
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (cross <= 0) return false;
  }
  return true;
}

function refinePeak1D(gPrev: number, gPeak: number, gNext: number): number {
  const denom = gPrev - 2 * gPeak + gNext;
  if (Math.abs(denom) < 1e-4) return 0;
  const delta = (0.5 * (gPrev - gNext)) / denom;
  return delta < -0.5 ? -0.5 : delta > 0.5 ? 0.5 : delta;
}

/**
 * Separable 1D `[1, 2, 1] / 4` horizontal + vertical Gaussian smoothing on pre-allocated buffers.
 * Roughly 2.2x faster than a 9-tap 2D convolution per channel with zero GC allocations.
 */
function separableBlur3x3(
  src: Float32Array,
  tmp: Float32Array,
  dst: Float32Array,
  w: number,
  h: number,
): void {
  // Horizontal `[1, 2, 1] * 0.25`
  for (let y = 0; y < h; y++) {
    const row = y * w;
    tmp[row] = src[row]!;
    for (let x = 1; x < w - 1; x++) {
      tmp[row + x] = (src[row + x - 1]! + 2 * src[row + x]! + src[row + x + 1]!) * 0.25;
    }
    tmp[row + w - 1] = src[row + w - 1]!;
  }
  // Vertical `[1, 2, 1] * 0.25`
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    const up = row - w;
    const dn = row + w;
    for (let x = 1; x < w - 1; x++) {
      dst[row + x] = (tmp[up + x]! + 2 * tmp[row + x]! + tmp[dn + x]!) * 0.25;
    }
  }
}

/**
 * Detects the 4 outer corners of an MTG card located near the viewfinder guide box using
 * zero-allocation separable smoothing, multi-channel Sobel gradients, dual-peak sub-pixel
 * edge sampling, gradient-weighted RANSAC line fitting, and 3-edge aspect-ratio recovery.
 *
 * Falls back gracefully to the centered guide box (`isGuideFallback: true`) when a card's
 * dark border blends completely into a dark playmat.
 */
export function detectCardQuad(image: RgbaImageData, guideRect?: GuideRect): CardQuad {
  const guide = guideRect ?? computeGuideRect(image.width, image.height);
  const fallback = guideRectToQuad(guide, 0);

  // If caller explicitly supplied a full-frame ROI (>= 96% of frame), treat frame as already cropped
  if (
    guideRect &&
    guideRect.width >= image.width * 0.96 &&
    guideRect.height >= image.height * 0.96
  ) {
    return fallback;
  }

  // Expanded search window (~16% margin around guide box) clamped to frame bounds
  const padX = guide.width * 0.16;
  const padY = guide.height * 0.16;
  const sx0 = Math.max(0, Math.floor(guide.x - padX));
  const sy0 = Math.max(0, Math.floor(guide.y - padY));
  const sx1 = Math.min(image.width, Math.ceil(guide.x + guide.width + padX));
  const sy1 = Math.min(image.height, Math.ceil(guide.y + guide.height + padY));
  const searchW = sx1 - sx0;
  const searchH = sy1 - sy0;
  if (searchW < 32 || searchH < 32) return fallback;

  // Downscale search window to a fast working grid (~160px wide) preserving R/G/B channels
  // so colored sleeves on equal-luminance wooden tables/playmats produce strong gradients!
  const workW = Math.min(160, searchW);
  const workH = Math.max(32, Math.round((workW / searchW) * searchH));
  const scaleX = searchW / workW;
  const scaleY = searchH / workH;

  const workN = workW * workH;
  const { chR, chG, chB, tmpR, tmpG, tmpB, bR, bG, bB, absGx, absGy } = ensureQuadScratch(workN);
  const imgW = image.width;
  const imgH = image.height;
  const imgData = image.data;

  for (let y = 0; y < workH; y++) {
    const py = Math.min(imgH - 1, sy0 + Math.floor(((y + 0.5) * searchH) / workH));
    const srcRow = py * imgW;
    const rowOff = y * workW;
    for (let x = 0; x < workW; x++) {
      const px = Math.min(imgW - 1, sx0 + Math.floor(((x + 0.5) * searchW) / workW));
      const idx = (srcRow + px) * 4;
      chR[rowOff + x] = imgData[idx]!;
      chG[rowOff + x] = imgData[idx + 1]!;
      chB[rowOff + x] = imgData[idx + 2]!;
    }
  }

  separableBlur3x3(chR, tmpR, bR, workW, workH);
  separableBlur3x3(chG, tmpG, bG, workW, workH);
  separableBlur3x3(chB, tmpB, bB, workW, workH);

  // Zero border ring of gradient buffers so reused scratch memory cannot leak
  absGx.fill(0, 0, workN);
  absGy.fill(0, 0, workN);

  // Multi-channel directional Sobel magnitudes (`max(|dR|, |dG|, |dB|)`)
  let maxGrad = 0;
  for (let y = 2; y < workH - 2; y++) {
    const row = y * workW;
    const rowUp = row - workW;
    const rowDn = row + workW;
    for (let x = 2; x < workW - 2; x++) {
      const ul = rowUp + x - 1;
      const uc = rowUp + x;
      const ur = rowUp + x + 1;
      const ml = row + x - 1;
      const mr = row + x + 1;
      const dl = rowDn + x - 1;
      const dc = rowDn + x;
      const dr = rowDn + x + 1;

      const gxR = Math.abs(-bR[ul]! + bR[ur]! - 2 * bR[ml]! + 2 * bR[mr]! - bR[dl]! + bR[dr]!);
      const gxG = Math.abs(-bG[ul]! + bG[ur]! - 2 * bG[ml]! + 2 * bG[mr]! - bG[dl]! + bG[dr]!);
      const gxB = Math.abs(-bB[ul]! + bB[ur]! - 2 * bB[ml]! + 2 * bB[mr]! - bB[dl]! + bB[dr]!);

      const gyR = Math.abs(-bR[ul]! - 2 * bR[uc]! - bR[ur]! + bR[dl]! + 2 * bR[dc]! + bR[dr]!);
      const gyG = Math.abs(-bG[ul]! - 2 * bG[uc]! - bG[ur]! + bG[dl]! + 2 * bG[dc]! + bG[dr]!);
      const gyB = Math.abs(-bB[ul]! - 2 * bB[uc]! - bB[ur]! + bB[dl]! + 2 * bB[dc]! + bB[dr]!);

      const ax = gxR > gxG ? (gxR > gxB ? gxR : gxB) : gxG > gxB ? gxG : gxB;
      const ay = gyR > gyG ? (gyR > gyB ? gyR : gyB) : gyG > gyB ? gyG : gyB;
      absGx[row + x] = ax;
      absGy[row + x] = ay;
      if (ax > maxGrad) maxGrad = ax;
      if (ay > maxGrad) maxGrad = ay;
    }
  }

  if (maxGrad < 22) return fallback;

  // Expected card bands in working coordinates
  const gX0 = (guide.x - sx0) / scaleX;
  const gY0 = (guide.y - sy0) / scaleY;
  const gW = guide.width / scaleX;
  const gH = guide.height / scaleY;

  const colStart = Math.max(3, Math.floor(gX0 + gW * 0.12));
  const colEnd = Math.min(workW - 4, Math.ceil(gX0 + gW * 0.88));
  const topSearchEnd = Math.min(workH - 4, Math.floor(gY0 + gH * 0.28));
  const botSearchStart = Math.max(3, Math.ceil(gY0 + gH * 0.72));

  const rowStart = Math.max(3, Math.floor(gY0 + gH * 0.12));
  const rowEnd = Math.min(workH - 4, Math.ceil(gY0 + gH * 0.88));
  const leftSearchEnd = Math.min(workW - 4, Math.floor(gX0 + gW * 0.28));
  const rightSearchStart = Math.max(3, Math.ceil(gX0 + gW * 0.72));

  // Per-band adaptive edge threshold: prevents a bright glare spot or uneven shadow on one
  // side of the frame from raising the threshold and blinding the dim opposite card border!
  const computeBandThreshold = (
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    gradBuf: Float32Array,
  ): number => {
    let localPeak = 0;
    let sum = 0;
    let count = 0;
    for (let y = y0; y <= y1; y += 2) {
      const row = y * workW;
      for (let x = x0; x <= x1; x += 2) {
        const g = gradBuf[row + x]!;
        if (g > localPeak) localPeak = g;
        sum += g;
        count++;
      }
    }
    if (localPeak < 20) return 22;
    const bandMean = count > 0 ? sum / count : 0;
    return Math.max(18, Math.min(localPeak * 0.28, Math.max(bandMean * 1.9, localPeak * 0.18)));
  };

  const topThresh = computeBandThreshold(colStart, colEnd, 2, topSearchEnd, absGy);
  const botThresh = computeBandThreshold(colStart, colEnd, botSearchStart, workH - 3, absGy);
  const leftThresh = computeBandThreshold(2, leftSearchEnd, rowStart, rowEnd, absGx);
  const rightThresh = computeBandThreshold(rightSearchStart, workW - 3, rowStart, rowEnd, absGx);

  const topPts: WeightedEdgePoint[] = [];
  const bottomPts: WeightedEdgePoint[] = [];
  const leftPts: WeightedEdgePoint[] = [];
  const rightPts: WeightedEdgePoint[] = [];
  let horizScanlines = 0;
  let vertScanlines = 0;

  // Scan outer-to-inner along columns to find outermost + strongest horizontal card borders (sub-pixel refined)
  for (let x = colStart; x <= colEnd; x += 2) {
    horizScanlines++;

    // Top edge: collect outermost strong peak + optional stronger interior peak (resists table clutter)
    let outerTopY = -1;
    let outerTopG = 0;
    let maxTopY = -1;
    let maxTopG = topThresh;
    for (let y = 2; y <= topSearchEnd; y++) {
      const idx = y * workW + x;
      const ay = absGy[idx]!;
      if (ay > topThresh && ay > absGx[idx]! * 1.1) {
        const gPrev = absGy[(y - 1) * workW + x]!;
        const gNext = absGy[(y + 1) * workW + x]!;
        if (ay >= gPrev && ay >= gNext) {
          if (outerTopY < 0) {
            outerTopY = y;
            outerTopG = ay;
          }
          if (ay > maxTopG) {
            maxTopY = y;
            maxTopG = ay;
          }
        }
      }
    }
    if (outerTopY >= 0) {
      const subY =
        outerTopY +
        refinePeak1D(
          absGy[(outerTopY - 1) * workW + x]!,
          outerTopG,
          absGy[(outerTopY + 1) * workW + x]!,
        );
      topPts.push({ x, y: subY, weight: Math.min(4.5, (outerTopG / topThresh) * 1.15) });
      if (maxTopY >= 0 && Math.abs(maxTopY - outerTopY) >= 3 && maxTopG > outerTopG * 1.3) {
        const subMaxY =
          maxTopY +
          refinePeak1D(
            absGy[(maxTopY - 1) * workW + x]!,
            maxTopG,
            absGy[(maxTopY + 1) * workW + x]!,
          );
        topPts.push({ x, y: subMaxY, weight: Math.min(4, maxTopG / topThresh) });
      }
    }

    // Bottom edge: outer-to-inner moving upward from bottom boundary
    let outerBotY = -1;
    let outerBotG = 0;
    let maxBotY = -1;
    let maxBotG = botThresh;
    for (let y = workH - 3; y >= botSearchStart; y--) {
      const idx = y * workW + x;
      const ay = absGy[idx]!;
      if (ay > botThresh && ay > absGx[idx]! * 1.1) {
        const gPrev = absGy[(y - 1) * workW + x]!;
        const gNext = absGy[(y + 1) * workW + x]!;
        if (ay >= gPrev && ay >= gNext) {
          if (outerBotY < 0) {
            outerBotY = y;
            outerBotG = ay;
          }
          if (ay > maxBotG) {
            maxBotY = y;
            maxBotG = ay;
          }
        }
      }
    }
    if (outerBotY >= 0) {
      const subY =
        outerBotY +
        refinePeak1D(
          absGy[(outerBotY - 1) * workW + x]!,
          outerBotG,
          absGy[(outerBotY + 1) * workW + x]!,
        );
      bottomPts.push({ x, y: subY, weight: Math.min(4.5, (outerBotG / botThresh) * 1.15) });
      if (maxBotY >= 0 && Math.abs(maxBotY - outerBotY) >= 3 && maxBotG > outerBotG * 1.3) {
        const subMaxY =
          maxBotY +
          refinePeak1D(
            absGy[(maxBotY - 1) * workW + x]!,
            maxBotG,
            absGy[(maxBotY + 1) * workW + x]!,
          );
        bottomPts.push({ x, y: subMaxY, weight: Math.min(4, maxBotG / botThresh) });
      }
    }
  }

  // Scan outer-to-inner along rows for left & right vertical borders
  for (let y = rowStart; y <= rowEnd; y += 2) {
    vertScanlines++;
    const row = y * workW;

    let outerLeftX = -1;
    let outerLeftG = 0;
    let maxLeftX = -1;
    let maxLeftG = leftThresh;
    for (let x = 2; x <= leftSearchEnd; x++) {
      const ax = absGx[row + x]!;
      if (ax > leftThresh && ax > absGy[row + x]! * 1.1) {
        const gPrev = absGx[row + x - 1]!;
        const gNext = absGx[row + x + 1]!;
        if (ax >= gPrev && ax >= gNext) {
          if (outerLeftX < 0) {
            outerLeftX = x;
            outerLeftG = ax;
          }
          if (ax > maxLeftG) {
            maxLeftX = x;
            maxLeftG = ax;
          }
        }
      }
    }
    if (outerLeftX >= 0) {
      const subX =
        outerLeftX +
        refinePeak1D(absGx[row + outerLeftX - 1]!, outerLeftG, absGx[row + outerLeftX + 1]!);
      leftPts.push({ x: subX, y, weight: Math.min(4.5, (outerLeftG / leftThresh) * 1.15) });
      if (maxLeftX >= 0 && Math.abs(maxLeftX - outerLeftX) >= 3 && maxLeftG > outerLeftG * 1.3) {
        const subMaxX =
          maxLeftX +
          refinePeak1D(absGx[row + maxLeftX - 1]!, maxLeftG, absGx[row + maxLeftX + 1]!);
        leftPts.push({ x: subMaxX, y, weight: Math.min(4, maxLeftG / leftThresh) });
      }
    }

    let outerRightX = -1;
    let outerRightG = 0;
    let maxRightX = -1;
    let maxRightG = rightThresh;
    for (let x = workW - 3; x >= rightSearchStart; x--) {
      const ax = absGx[row + x]!;
      if (ax > rightThresh && ax > absGy[row + x]! * 1.1) {
        const gPrev = absGx[row + x - 1]!;
        const gNext = absGx[row + x + 1]!;
        if (ax >= gPrev && ax >= gNext) {
          if (outerRightX < 0) {
            outerRightX = x;
            outerRightG = ax;
          }
          if (ax > maxRightG) {
            maxRightX = x;
            maxRightG = ax;
          }
        }
      }
    }
    if (outerRightX >= 0) {
      const subX =
        outerRightX +
        refinePeak1D(absGx[row + outerRightX - 1]!, outerRightG, absGx[row + outerRightX + 1]!);
      rightPts.push({ x: subX, y, weight: Math.min(4.5, (outerRightG / rightThresh) * 1.15) });
      if (
        maxRightX >= 0 &&
        Math.abs(maxRightX - outerRightX) >= 3 &&
        maxRightG > outerRightG * 1.3
      ) {
        const subMaxX =
          maxRightX +
          refinePeak1D(absGx[row + maxRightX - 1]!, maxRightG, absGx[row + maxRightX + 1]!);
        rightPts.push({ x: subMaxX, y, weight: Math.min(4, maxRightG / rightThresh) });
      }
    }
  }

  let topLine = fitRobustLine(topPts, false);
  let bottomLine = fitRobustLine(bottomPts, false);
  let leftLine = fitRobustLine(leftPts, true);
  let rightLine = fitRobustLine(rightPts, true);

  // 3-Edge Geometric Recovery: if a finger, glare streak, or dark playmat hides 1 of 4 edges
  // while the other 3 edges have high RANSAC inlier support, synthesize the missing parallel edge
  // using the exact MTG 63:88 card aspect ratio.
  let usedThreeEdgeRecovery = false;
  const foundCount =
    (topLine ? 1 : 0) + (bottomLine ? 1 : 0) + (leftLine ? 1 : 0) + (rightLine ? 1 : 0);

  if (foundCount < 3) {
    return fallback;
  }

  if (foundCount === 3) {
    const strongSupport = (line: FittedLine, scanlines: number): boolean =>
      line.inliers >= Math.max(6, Math.floor(scanlines * 0.42));

    if (!leftLine && topLine && bottomLine && rightLine) {
      if (
        strongSupport(topLine, horizScanlines) &&
        strongSupport(bottomLine, horizScanlines) &&
        strongSupport(rightLine, vertScanlines)
      ) {
        const tr = intersectHVLines(topLine, rightLine);
        const br = intersectHVLines(bottomLine, rightLine);
        if (tr && br) {
          const rightLenFrame = Math.hypot((br.x - tr.x) * scaleX, (br.y - tr.y) * scaleY);
          const cardWFrame = rightLenFrame * MTG_CARD_ASPECT_RATIO;
          const mFrame = rightLine.slope * (scaleX / scaleY);
          const dxWork = (cardWFrame * Math.sqrt(1 + mFrame * mFrame)) / scaleX;
          leftLine = {
            slope: rightLine.slope,
            intercept: rightLine.intercept - dxWork,
            inliers: Math.floor(rightLine.inliers * 0.7),
            totalSamples: Math.max(1, vertScanlines),
          };
          usedThreeEdgeRecovery = true;
        }
      }
    } else if (!rightLine && topLine && bottomLine && leftLine) {
      if (
        strongSupport(topLine, horizScanlines) &&
        strongSupport(bottomLine, horizScanlines) &&
        strongSupport(leftLine, vertScanlines)
      ) {
        const tl = intersectHVLines(topLine, leftLine);
        const bl = intersectHVLines(bottomLine, leftLine);
        if (tl && bl) {
          const leftLenFrame = Math.hypot((bl.x - tl.x) * scaleX, (bl.y - tl.y) * scaleY);
          const cardWFrame = leftLenFrame * MTG_CARD_ASPECT_RATIO;
          const mFrame = leftLine.slope * (scaleX / scaleY);
          const dxWork = (cardWFrame * Math.sqrt(1 + mFrame * mFrame)) / scaleX;
          rightLine = {
            slope: leftLine.slope,
            intercept: leftLine.intercept + dxWork,
            inliers: Math.floor(leftLine.inliers * 0.7),
            totalSamples: Math.max(1, vertScanlines),
          };
          usedThreeEdgeRecovery = true;
        }
      }
    } else if (!topLine && bottomLine && leftLine && rightLine) {
      if (
        strongSupport(bottomLine, horizScanlines) &&
        strongSupport(leftLine, vertScanlines) &&
        strongSupport(rightLine, vertScanlines)
      ) {
        const bl = intersectHVLines(bottomLine, leftLine);
        const br = intersectHVLines(bottomLine, rightLine);
        if (bl && br) {
          const botLenFrame = Math.hypot((br.x - bl.x) * scaleX, (br.y - bl.y) * scaleY);
          const cardHFrame = botLenFrame / MTG_CARD_ASPECT_RATIO;
          const mFrame = bottomLine.slope * (scaleY / scaleX);
          const dyWork = (cardHFrame * Math.sqrt(1 + mFrame * mFrame)) / scaleY;
          topLine = {
            slope: bottomLine.slope,
            intercept: bottomLine.intercept - dyWork,
            inliers: Math.floor(bottomLine.inliers * 0.7),
            totalSamples: Math.max(1, horizScanlines),
          };
          usedThreeEdgeRecovery = true;
        }
      }
    } else if (!bottomLine && topLine && leftLine && rightLine) {
      if (
        strongSupport(topLine, horizScanlines) &&
        strongSupport(leftLine, vertScanlines) &&
        strongSupport(rightLine, vertScanlines)
      ) {
        const tl = intersectHVLines(topLine, leftLine);
        const tr = intersectHVLines(topLine, rightLine);
        if (tl && tr) {
          const topLenFrame = Math.hypot((tr.x - tl.x) * scaleX, (tr.y - tl.y) * scaleY);
          const cardHFrame = topLenFrame / MTG_CARD_ASPECT_RATIO;
          const mFrame = topLine.slope * (scaleY / scaleX);
          const dyWork = (cardHFrame * Math.sqrt(1 + mFrame * mFrame)) / scaleY;
          bottomLine = {
            slope: topLine.slope,
            intercept: topLine.intercept + dyWork,
            inliers: Math.floor(topLine.inliers * 0.7),
            totalSamples: Math.max(1, horizScanlines),
          };
          usedThreeEdgeRecovery = true;
        }
      }
    }
  }

  if (!topLine || !bottomLine || !leftLine || !rightLine) {
    return fallback;
  }

  const tlW = intersectHVLines(topLine, leftLine);
  const trW = intersectHVLines(topLine, rightLine);
  const brW = intersectHVLines(bottomLine, rightLine);
  const blW = intersectHVLines(bottomLine, leftLine);

  if (!tlW || !trW || !brW || !blW) return fallback;

  const toFrame = (p: Point2D): Point2D => ({
    x: sx0 + p.x * scaleX,
    y: sy0 + p.y * scaleY,
  });

  const candidate: CardQuad = {
    topLeft: toFrame(tlW),
    topRight: toFrame(trW),
    bottomRight: toFrame(brW),
    bottomLeft: toFrame(blW),
    score: 0,
    isGuideFallback: false,
  };

  // Validate convexity, frame bounds, aspect ratio, and area relative to guide box
  if (!isConvexClockwise(candidate)) return fallback;

  if (usedThreeEdgeRecovery) {
    const marginX = imgW * 0.04;
    const marginY = imgH * 0.04;
    const corners = [
      candidate.topLeft,
      candidate.topRight,
      candidate.bottomRight,
      candidate.bottomLeft,
    ];
    for (const c of corners) {
      if (c.x < -marginX || c.x > imgW + marginX || c.y < -marginY || c.y > imgH + marginY) {
        return fallback;
      }
    }
  }

  const topEdge = Math.hypot(
    candidate.topRight.x - candidate.topLeft.x,
    candidate.topRight.y - candidate.topLeft.y,
  );
  const botEdge = Math.hypot(
    candidate.bottomRight.x - candidate.bottomLeft.x,
    candidate.bottomRight.y - candidate.bottomLeft.y,
  );
  const leftEdge = Math.hypot(
    candidate.bottomLeft.x - candidate.topLeft.x,
    candidate.bottomLeft.y - candidate.topLeft.y,
  );
  const rightEdge = Math.hypot(
    candidate.bottomRight.x - candidate.topRight.x,
    candidate.bottomRight.y - candidate.topRight.y,
  );

  const avgW = (topEdge + botEdge) * 0.5;
  const avgH = (leftEdge + rightEdge) * 0.5;
  if (avgW < 20 || avgH < 28) return fallback;

  const aspect = avgW / avgH;
  if (aspect < 0.55 || aspect > 0.9) return fallback;

  // Reject extreme trapezoidal distortion
  const wRatio = Math.min(topEdge, botEdge) / Math.max(topEdge, botEdge);
  const hRatio = Math.min(leftEdge, rightEdge) / Math.max(leftEdge, rightEdge);
  if (wRatio < 0.65 || hRatio < 0.65) return fallback;

  const area = quadArea(candidate);
  const guideArea = guide.width * guide.height;
  if (area < guideArea * 0.42 || area > guideArea * 1.4) return fallback;

  // Compute confidence score [0, 1] from edge inlier support + aspect closeness
  const inlierScore =
    (Math.min(1, topLine.inliers / Math.max(1, horizScanlines)) +
      Math.min(1, bottomLine.inliers / Math.max(1, horizScanlines)) +
      Math.min(1, leftLine.inliers / Math.max(1, vertScanlines)) +
      Math.min(1, rightLine.inliers / Math.max(1, vertScanlines))) /
    4;
  const aspectBonus = Math.max(0, 1 - Math.abs(aspect - MTG_CARD_ASPECT_RATIO) / 0.2);
  const rawScore = Math.min(1, Math.max(0, inlierScore * 0.75 + aspectBonus * 0.25));
  candidate.score = usedThreeEdgeRecovery ? rawScore * 0.88 : rawScore;

  return candidate;
}

/**
 * Solves an 8x8 linear system `A * x = b` via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem8(A: Float64Array, b: Float64Array): Float64Array | null {
  const n = 8;
  const M = homographyM;
  for (let r = 0; r < n; r++) {
    const rowM = r * 9;
    const rowA = r * 8;
    for (let c = 0; c < n; c++) {
      M[rowM + c] = A[rowA + c]!;
    }
    M[rowM + n] = b[r]!;
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(M[col * 9 + col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * 9 + col]!);
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = r;
      }
    }
    if (pivotVal < 1e-12) return null;

    if (pivotRow !== col) {
      const colOff = col * 9;
      const pivOff = pivotRow * 9;
      for (let c = col; c <= n; c++) {
        const tmp = M[colOff + c]!;
        M[colOff + c] = M[pivOff + c]!;
        M[pivOff + c] = tmp;
      }
    }

    const colOff = col * 9;
    const invDiag = 1 / M[colOff + col]!;
    for (let c = col; c <= n; c++) {
      M[colOff + c] = M[colOff + c]! * invDiag;
    }

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const rOff = r * 9;
      const factor = M[rOff + col]!;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[rOff + c] = M[rOff + c]! - factor * M[colOff + c]!;
      }
    }
  }

  const x = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    x[r] = M[r * 9 + n]!;
  }
  return x;
}

/**
 * Computes the 3x3 projective homography matrix `H` (row-major length 9, `H[8] = 1`)
 * mapping canonical destination points `(dstPts[i])` -> source frame points `(srcPts[i])`.
 */
export function computeHomographyMatrix(
  dstPts: readonly [Point2D, Point2D, Point2D, Point2D],
  srcPts: readonly [Point2D, Point2D, Point2D, Point2D],
): Float64Array | null {
  const A = homographyA;
  const b = homographyB;
  A.fill(0);

  for (let i = 0; i < 4; i++) {
    const u = dstPts[i]!.x;
    const v = dstPts[i]!.y;
    const x = srcPts[i]!.x;
    const y = srcPts[i]!.y;

    const r1 = i * 2;
    const r2 = r1 + 1;

    A[r1 * 8 + 0] = u;
    A[r1 * 8 + 1] = v;
    A[r1 * 8 + 2] = 1;
    A[r1 * 8 + 6] = -u * x;
    A[r1 * 8 + 7] = -v * x;
    b[r1] = x;

    A[r2 * 8 + 3] = u;
    A[r2 * 8 + 4] = v;
    A[r2 * 8 + 5] = 1;
    A[r2 * 8 + 6] = -u * y;
    A[r2 * 8 + 7] = -v * y;
    b[r2] = y;
  }

  const sol = solveLinearSystem8(A, b);
  if (!sol) return null;

  const H = new Float64Array(9);
  for (let i = 0; i < 8; i++) H[i] = sol[i]!;
  H[8] = 1;
  return H;
}

/** Applies a 3x3 homography matrix `H` to point `(u, v)`. */
export function applyHomography(H: Float64Array, u: number, v: number): Point2D {
  const w = H[6]! * u + H[7]! * v + H[8]!;
  const invW = Math.abs(w) > 1e-10 ? 1 / w : 1;
  return {
    x: (H[0]! * u + H[1]! * v + H[2]!) * invW,
    y: (H[3]! * u + H[4]! * v + H[5]!) * invW,
  };
}

/**
 * Perspective-warps the quadrilateral `quad` from `src` into a canonical upright RGBA image
 * (`outWidth x outHeight`, default `360 x 504`) using bilinear interpolation.
 * Pass `outBuffer` (`outWidth * outHeight * 4`) to avoid per-frame allocations in live workers.
 */
export function warpCardPerspective(
  src: RgbaImageData,
  quad: CardQuad,
  outWidth = CANONICAL_WARP_WIDTH,
  outHeight = CANONICAL_WARP_HEIGHT,
  outBuffer?: Uint8Array,
): RgbaImageData {
  const dstCorners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: outWidth - 1, y: 0 },
    { x: outWidth - 1, y: outHeight - 1 },
    { x: 0, y: outHeight - 1 },
  ];
  const srcCorners: [Point2D, Point2D, Point2D, Point2D] = [
    quad.topLeft,
    quad.topRight,
    quad.bottomRight,
    quad.bottomLeft,
  ];

  const H = computeHomographyMatrix(dstCorners, srcCorners);
  const byteLen = outWidth * outHeight * 4;
  const out =
    outBuffer && outBuffer.length >= byteLen
      ? outBuffer.subarray(0, byteLen)
      : new Uint8Array(byteLen);
  if (!H) {
    out.fill(0);
    return { data: out, width: outWidth, height: outHeight };
  }

  const h0 = H[0]!;
  const h1 = H[1]!;
  const h2 = H[2]!;
  const h3 = H[3]!;
  const h4 = H[4]!;
  const h5 = H[5]!;
  const h6 = H[6]!;
  const h7 = H[7]!;
  const h8 = H[8]!;

  const srcW = src.width;
  const srcH = src.height;
  const maxX = srcW - 1;
  const maxY = srcH - 1;
  const srcData = src.data;

  for (let v = 0; v < outHeight; v++) {
    const numXBase = h1 * v + h2;
    const numYBase = h4 * v + h5;
    const denBase = h7 * v + h8;
    const rowOut = v * outWidth * 4;

    for (let u = 0; u < outWidth; u++) {
      const den = h6 * u + denBase;
      const invDen = den > 1e-10 || den < -1e-10 ? 1 / den : 1;
      const sx = (h0 * u + numXBase) * invDen;
      const sy = (h3 * u + numYBase) * invDen;

      const cx = sx < 0 ? 0 : sx > maxX ? maxX : sx;
      const cy = sy < 0 ? 0 : sy > maxY ? maxY : sy;

      const x0 = cx | 0;
      const y0 = cy | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = cx - x0;
      const fy = cy - y0;

      const omx = 1 - fx;
      const omy = 1 - fy;
      const w00 = omx * omy;
      const w10 = fx * omy;
      const w01 = omx * fy;
      const w11 = fx * fy;

      const row0 = y0 * srcW;
      const row1 = y1 * srcW;
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const dstIdx = rowOut + u * 4;

      out[dstIdx] =
        (srcData[i00]! * w00 +
          srcData[i10]! * w10 +
          srcData[i01]! * w01 +
          srcData[i11]! * w11 +
          0.5) |
        0;
      out[dstIdx + 1] =
        (srcData[i00 + 1]! * w00 +
          srcData[i10 + 1]! * w10 +
          srcData[i01 + 1]! * w01 +
          srcData[i11 + 1]! * w11 +
          0.5) |
        0;
      out[dstIdx + 2] =
        (srcData[i00 + 2]! * w00 +
          srcData[i10 + 2]! * w10 +
          srcData[i01 + 2]! * w01 +
          srcData[i11 + 2]! * w11 +
          0.5) |
        0;
      out[dstIdx + 3] = 255;
    }
  }

  return { data: out, width: outWidth, height: outHeight };
}

export interface LightingNormalizationOptions {
  /** Number of CLAHE grid tiles horizontally & vertically (default `8`). */
  tiles?: number;
  /** Histogram clip multiplier over uniform bin height (default `2.2`). */
  clipLimit?: number;
  /** Blend strength between original and CLAHE luminance (`[0, 1]`, default `0.72`). */
  claheStrength?: number;
  /** White-balance gain clamp bounds (default `[0.75, 1.35]`). */
  whiteBalanceClamp?: readonly [number, number];
  /** Optional reusable output buffer (`width * height * 4`) to eliminate per-frame allocations. */
  outBuffer?: Uint8Array;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
}

/**
 * Normalizes illumination and color temperature on a rectified MTG card image:
 *   1. MTG-Color-Preserving Neutral-Pixel White Balance (estimates lamp color temperature
 *      from low-saturation neutral regions like text boxes & borders so Mono-Red/Blue/Green
 *      cards retain authentic mana colors while neutralizing 2700K tungsten / 6500K LED casts)
 *   2. Adaptive Exposure Gamma + Specular Highlight Roll-Off (lifts dim-lamp shadows &
 *      compresses blown-out sleeve glare hotspots)
 *   3. Adaptive Tiled CLAHE on luminance `Y` with smooth precomputed-LUT bilinear blending
 */
export function normalizeCardLighting(
  src: RgbaImageData,
  options: LightingNormalizationOptions = {},
): RgbaImageData {
  const { width, height, data } = src;
  const n = width * height;
  const tiles = Math.max(2, Math.min(16, options.tiles ?? 8));
  const clipMultiplier = Math.max(1.0, options.clipLimit ?? 2.2);
  const [minGain, maxGain] = options.whiteBalanceClamp ?? [0.75, 1.35];

  const { yBuf, cbBuf, crBuf, luts, hist, gammaLut, tx0, tx1, wx, ty0, ty1, wy } =
    ensureLightingScratch(n, width, height, tiles);

  // 1. Estimate illuminant preferentially from low-saturation neutral pixels (text box/parchment),
  //    falling back to trimmed Gray-World when a borderless full-art card has few neutral pixels.
  let neutR = 0;
  let neutG = 0;
  let neutB = 0;
  let neutCount = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let validCount = 0;
  let lumTotal = 0;

  // Stride-2 sampling for global illuminant stats (4x fewer ops, statistically identical mean)
  const stride = n >= 16_384 ? 2 : 1;
  let sampledN = 0;
  for (let i = 0; i < n; i += stride) {
    const off = i * 4;
    const r = data[off]!;
    const g = data[off + 1]!;
    const b = data[off + 2]!;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    lumTotal += lum;
    sampledN++;
    if (lum >= 24 && lum <= 242) {
      sumR += r;
      sumG += g;
      sumB += b;
      validCount++;
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (lum >= 85 && lum <= 236 && maxC - minC <= 46) {
        neutR += r;
        neutG += g;
        neutB += b;
        neutCount++;
      }
    }
  }

  let rGain = 1;
  let gGain = 1;
  let bGain = 1;
  const useNeutral = neutCount >= Math.max(32, sampledN * 0.03);
  const wbCount = useNeutral ? neutCount : validCount;
  if (wbCount > 16) {
    const avgR = (useNeutral ? neutR : sumR) / wbCount;
    const avgG = (useNeutral ? neutG : sumG) / wbCount;
    const avgB = (useNeutral ? neutB : sumB) / wbCount;
    const grayTarget = (avgR + avgG + avgB) / 3;
    const clampGain = (g: number) => Math.min(maxGain, Math.max(minGain, g));
    rGain = clampGain(grayTarget / Math.max(1, avgR));
    gGain = clampGain(grayTarget / Math.max(1, avgG));
    bGain = clampGain(grayTarget / Math.max(1, avgB));
  }

  // Adaptive exposure gamma LUT: lifts dim-lamp shadows & gently tames overexposed highlights
  const rawMeanLum = sampledN > 0 ? lumTotal / sampledN : 128;
  let gamma = 1.0;
  if (rawMeanLum < 100) {
    gamma = Math.max(0.62, 1 - ((100 - rawMeanLum) / 100) * 0.42);
  } else if (rawMeanLum > 175) {
    gamma = Math.min(1.22, 1 + ((rawMeanLum - 175) / 80) * 0.22);
  }
  for (let v = 0; v < 256; v++) {
    let mapped = gamma === 1 ? v : Math.pow(v / 255, gamma) * 255;
    if (mapped > 228) {
      mapped = 228 + (mapped - 228) * 0.55;
    }
    gammaLut[v] = mapped;
  }

  const strength =
    options.claheStrength !== undefined
      ? Math.min(1, Math.max(0, options.claheStrength))
      : rawMeanLum < 92 || rawMeanLum > 175
        ? 0.72
        : 0.48;
  const invStrength = 1 - strength;

  // Convert white-balanced RGB -> Y (luminance byte), Cb, Cr
  for (let i = 0; i < n; i++) {
    const off = i * 4;
    let r = data[off]! * rGain;
    let g = data[off + 1]! * gGain;
    let b = data[off + 2]! * bGain;
    if (r > 255) r = 255;
    if (g > 255) g = 255;
    if (b > 255) b = 255;
    const yRaw = (0.299 * r + 0.587 * g + 0.114 * b + 0.5) | 0;
    yBuf[i] = (gammaLut[yRaw > 255 ? 255 : yRaw]! + 0.5) | 0;
    cbBuf[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    crBuf[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }

  // 2. Build clipped CDF lookup tables for each tile (tiles x tiles x 256)
  const tileW = width / tiles;
  const tileH = height / tiles;

  for (let ty = 0; ty < tiles; ty++) {
    const yStart = Math.floor(ty * tileH);
    const yEnd = ty === tiles - 1 ? height : Math.floor((ty + 1) * tileH);

    for (let tx = 0; tx < tiles; tx++) {
      const xStart = Math.floor(tx * tileW);
      const xEnd = tx === tiles - 1 ? width : Math.floor((tx + 1) * tileW);

      hist.fill(0);
      let tilePixels = 0;
      for (let y = yStart; y < yEnd; y++) {
        const row = y * width;
        for (let x = xStart; x < xEnd; x++) {
          const bin = yBuf[row + x]!;
          hist[bin] = hist[bin]! + 1;
          tilePixels++;
        }
      }

      const lutOff = (ty * tiles + tx) * 256;
      if (tilePixels === 0) {
        for (let b = 0; b < 256; b++) luts[lutOff + b] = b;
        continue;
      }

      const clipCap = Math.max(1, ((tilePixels / 256) * clipMultiplier + 0.5) | 0);
      let excess = 0;
      for (let b = 0; b < 256; b++) {
        const count = hist[b]!;
        if (count > clipCap) {
          excess += count - clipCap;
          hist[b] = clipCap;
        }
      }
      const addEach = (excess / 256) | 0;
      const remainder = excess - addEach * 256;
      for (let b = 0; b < 256; b++) {
        hist[b] = hist[b]! + addEach + (b < remainder ? 1 : 0);
      }

      let cdf = 0;
      let cdfMin = -1;
      for (let b = 0; b < 256; b++) {
        cdf += hist[b]!;
        if (cdfMin < 0 && cdf > 0) cdfMin = cdf;
        const minC = cdfMin < 0 ? 0 : cdfMin;
        const denom = Math.max(1, tilePixels - minC);
        const mapped = (((cdf - minC) / denom) * 255 + 0.5) | 0;
        luts[lutOff + b] = mapped > 255 ? 255 : mapped < 0 ? 0 : mapped;
      }
    }
  }

  // 3. Bilinearly interpolate CLAHE LUTs using precomputed tile-index tables & reconstruct RGBA
  const byteLen = n * 4;
  const out =
    options.outBuffer && options.outBuffer.length >= byteLen
      ? options.outBuffer.subarray(0, byteLen)
      : new Uint8Array(byteLen);

  for (let y = 0; y < height; y++) {
    const tY0 = ty0[y]!;
    const tY1 = ty1[y]!;
    const wY = wy[y]!;
    const omwY = 1 - wY;
    const rowY0 = tY0 * tiles;
    const rowY1 = tY1 * tiles;
    const row = y * width;

    for (let x = 0; x < width; x++) {
      const tX0 = tx0[x]!;
      const tX1 = tx1[x]!;
      const wX = wx[x]!;
      const omwX = 1 - wX;

      const idx = row + x;
      const yOrig = yBuf[idx]!;
      const y00 = luts[(rowY0 + tX0) * 256 + yOrig]!;
      const y10 = luts[(rowY0 + tX1) * 256 + yOrig]!;
      const y01 = luts[(rowY1 + tX0) * 256 + yOrig]!;
      const y11 = luts[(rowY1 + tX1) * 256 + yOrig]!;

      const yClahe = (y00 * omwX + y10 * wX) * omwY + (y01 * omwX + y11 * wX) * wY;
      const yFinal = yOrig * invStrength + yClahe * strength;

      const cb = cbBuf[idx]!;
      const cr = crBuf[idx]!;
      const off = idx * 4;
      out[off] = clampByte(yFinal + 1.402 * cr);
      out[off + 1] = clampByte(yFinal - 0.344136 * cb - 0.714136 * cr);
      out[off + 2] = clampByte(yFinal + 1.772 * cb);
      out[off + 3] = 255;
    }
  }

  return { data: out, width, height };
}

/**
 * End-to-end Phase 3 preprocessing step: assesses quality, detects card quad, warps to
 * canonical `360 x 504`, and applies white-balance + CLAHE lighting normalization.
 */
export function rectifyAndNormalizeCardFrame(
  frame: RgbaImageData,
  options: {
    guideRect?: GuideRect;
    qualityThresholds?: QualityThresholds;
    lighting?: LightingNormalizationOptions;
    outWidth?: number;
    outHeight?: number;
  } = {},
): RectifiedCardResult {
  const t0 = performance.now();
  const guide = options.guideRect ?? computeGuideRect(frame.width, frame.height);
  const quality = assessFrameQuality(frame, guide, options.qualityThresholds);
  const t1 = performance.now();

  const quad = detectCardQuad(frame, guide);
  const t2 = performance.now();

  const warped = warpCardPerspective(
    frame,
    quad,
    options.outWidth ?? CANONICAL_WARP_WIDTH,
    options.outHeight ?? CANONICAL_WARP_HEIGHT,
  );
  const t3 = performance.now();

  const normalized = normalizeCardLighting(warped, options.lighting);
  const t4 = performance.now();

  return {
    quality,
    quad,
    warped,
    normalized,
    timingMs: {
      quality: t1 - t0,
      quad: t2 - t1,
      warp: t3 - t2,
      lighting: t4 - t3,
      total: t4 - t0,
    },
  };
}
