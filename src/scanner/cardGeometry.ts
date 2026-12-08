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
 * brightness inside the guide ROI in `< 2 ms`.
 */
export function assessFrameQuality(
  image: RgbaImageData,
  roi?: GuideRect,
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS,
): FrameQualityMetrics {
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
  const lum = new Float32Array(sampleW * sampleH);
  const isGlare = new Uint8Array(sampleW * sampleH);

  let lumSum = 0;
  let glarePixels = 0;
  const totalSamples = sampleW * sampleH;

  for (let sy = 0; sy < sampleH; sy++) {
    const py = Math.min(image.height - 1, y0 + Math.floor(((sy + 0.5) * roiH) / sampleH));
    for (let sx = 0; sx < sampleW; sx++) {
      const px = Math.min(image.width - 1, x0 + Math.floor(((sx + 0.5) * roiW) / sampleW));
      const idx = (py * image.width + px) * 4;
      const r = image.data[idx]!;
      const g = image.data[idx + 1]!;
      const b = image.data[idx + 2]!;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const sIdx = sy * sampleW + sx;
      lum[sIdx] = y;
      lumSum += y;

      // Specular glare = near-clipped white luminance AND low chroma saturation
      const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
      const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
      if (y >= 246 && maxC - minC < 24) {
        isGlare[sIdx] = 1;
        glarePixels++;
      }
    }
  }

  const meanLuminance = totalSamples > 0 ? lumSum / totalSamples : 0;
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

  const isTooDark = meanLuminance < thresholds.minMeanLuminance;
  const isBlurry = sharpness < thresholds.minSharpness;
  const hasHeavyGlare = glareRatio > thresholds.maxGlareRatio;

  let hint: FrameQualityMetrics['hint'] = 'ok';
  if (isTooDark) hint = 'more-light';
  else if (isBlurry) hint = 'hold-steady';
  else if (hasHeavyGlare) hint = 'reduce-glare';

  return {
    sharpness,
    glareRatio,
    meanLuminance,
    isBlurry,
    hasHeavyGlare,
    isTooDark,
    hint,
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

/**
 * Detects the 4 outer corners of an MTG card located near the viewfinder guide box using
 * directional Sobel edge-band RANSAC line fitting.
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
  const chR = new Float32Array(workN);
  const chG = new Float32Array(workN);
  const chB = new Float32Array(workN);
  for (let y = 0; y < workH; y++) {
    const py = Math.min(image.height - 1, sy0 + Math.floor(((y + 0.5) * searchH) / workH));
    const rowOff = y * workW;
    for (let x = 0; x < workW; x++) {
      const px = Math.min(image.width - 1, sx0 + Math.floor(((x + 0.5) * searchW) / workW));
      const idx = (py * image.width + px) * 4;
      chR[rowOff + x] = image.data[idx]!;
      chG[rowOff + x] = image.data[idx + 1]!;
      chB[rowOff + x] = image.data[idx + 2]!;
    }
  }

  // Light 3x3 Gaussian blur per channel to suppress sensor noise before multi-channel Sobel
  const blurChannel = (srcCh: Float32Array): Float32Array => {
    const dst = new Float32Array(workN);
    for (let y = 1; y < workH - 1; y++) {
      const row = y * workW;
      for (let x = 1; x < workW - 1; x++) {
        dst[row + x] =
          (srcCh[row - workW + x - 1]! +
            2 * srcCh[row - workW + x]! +
            srcCh[row - workW + x + 1]! +
            2 * srcCh[row + x - 1]! +
            4 * srcCh[row + x]! +
            2 * srcCh[row + x + 1]! +
            srcCh[row + workW + x - 1]! +
            2 * srcCh[row + workW + x]! +
            srcCh[row + workW + x + 1]!) *
          0.0625;
      }
    }
    return dst;
  };

  const bR = blurChannel(chR);
  const bG = blurChannel(chG);
  const bB = blurChannel(chB);

  // Multi-channel directional Sobel magnitudes (`max(|dR|, |dG|, |dB|)`)
  const absGx = new Float32Array(workN);
  const absGy = new Float32Array(workN);
  let maxGrad = 0;

  for (let y = 2; y < workH - 2; y++) {
    const row = y * workW;
    const rowUp = row - workW;
    const rowDn = row + workW;
    for (let x = 2; x < workW - 2; x++) {
      const gxR = Math.abs(
        -bR[rowUp + x - 1]! +
          bR[rowUp + x + 1]! -
          2 * bR[row + x - 1]! +
          2 * bR[row + x + 1]! -
          bR[rowDn + x - 1]! +
          bR[rowDn + x + 1]!,
      );
      const gxG = Math.abs(
        -bG[rowUp + x - 1]! +
          bG[rowUp + x + 1]! -
          2 * bG[row + x - 1]! +
          2 * bG[row + x + 1]! -
          bG[rowDn + x - 1]! +
          bG[rowDn + x + 1]!,
      );
      const gxB = Math.abs(
        -bB[rowUp + x - 1]! +
          bB[rowUp + x + 1]! -
          2 * bB[row + x - 1]! +
          2 * bB[row + x + 1]! -
          bB[rowDn + x - 1]! +
          bB[rowDn + x + 1]!,
      );

      const gyR = Math.abs(
        -bR[rowUp + x - 1]! -
          2 * bR[rowUp + x]! -
          bR[rowUp + x + 1]! +
          bR[rowDn + x - 1]! +
          2 * bR[rowDn + x]! +
          bR[rowDn + x + 1]!,
      );
      const gyG = Math.abs(
        -bG[rowUp + x - 1]! -
          2 * bG[rowUp + x]! -
          bG[rowUp + x + 1]! +
          bG[rowDn + x - 1]! +
          2 * bG[rowDn + x]! +
          bG[rowDn + x + 1]!,
      );
      const gyB = Math.abs(
        -bB[rowUp + x - 1]! -
          2 * bB[rowUp + x]! -
          bB[rowUp + x + 1]! +
          bB[rowDn + x - 1]! +
          2 * bB[rowDn + x]! +
          bB[rowDn + x + 1]!,
      );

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

  // Scan outer-to-inner along columns to find the outermost strong horizontal edges (top & bottom card borders)
  for (let x = colStart; x <= colEnd; x += 2) {
    // Top edge: first strong horizontal gradient moving downward from outer search boundary
    let bestTopY = -1;
    let bestTopG = topThresh;
    for (let y = 2; y <= topSearchEnd; y++) {
      const idx = y * workW + x;
      const ay = absGy[idx]!;
      if (ay > bestTopG && ay > absGx[idx]! * 1.1) {
        // Walk to local peak within next 3 pixels
        let peakY = y;
        let peakG = ay;
        for (let dy = 1; dy <= 3 && y + dy <= topSearchEnd; dy++) {
          const gNext = absGy[(y + dy) * workW + x]!;
          if (gNext > peakG) {
            peakG = gNext;
            peakY = y + dy;
          }
        }
        bestTopY = peakY;
        bestTopG = peakG;
        break;
      }
    }
    if (bestTopY >= 0) topPts.push({ x, y: bestTopY, weight: Math.min(4, bestTopG / topThresh) });

    // Bottom edge: first strong horizontal gradient moving upward from bottom boundary
    let bestBotY = -1;
    let bestBotG = botThresh;
    for (let y = workH - 3; y >= botSearchStart; y--) {
      const idx = y * workW + x;
      const ay = absGy[idx]!;
      if (ay > bestBotG && ay > absGx[idx]! * 1.1) {
        let peakY = y;
        let peakG = ay;
        for (let dy = 1; dy <= 3 && y - dy >= botSearchStart; dy++) {
          const gNext = absGy[(y - dy) * workW + x]!;
          if (gNext > peakG) {
            peakG = gNext;
            peakY = y - dy;
          }
        }
        bestBotY = peakY;
        bestBotG = peakG;
        break;
      }
    }
    if (bestBotY >= 0) bottomPts.push({ x, y: bestBotY, weight: Math.min(4, bestBotG / botThresh) });
  }

  // Scan outer-to-inner along rows for left & right vertical borders
  for (let y = rowStart; y <= rowEnd; y += 2) {
    const row = y * workW;
    let bestLeftX = -1;
    let bestLeftG = leftThresh;
    for (let x = 2; x <= leftSearchEnd; x++) {
      const ax = absGx[row + x]!;
      if (ax > bestLeftG && ax > absGy[row + x]! * 1.1) {
        let peakX = x;
        let peakG = ax;
        for (let dx = 1; dx <= 3 && x + dx <= leftSearchEnd; dx++) {
          const gNext = absGx[row + x + dx]!;
          if (gNext > peakG) {
            peakG = gNext;
            peakX = x + dx;
          }
        }
        bestLeftX = peakX;
        bestLeftG = peakG;
        break;
      }
    }
    if (bestLeftX >= 0) leftPts.push({ x: bestLeftX, y, weight: Math.min(4, bestLeftG / leftThresh) });

    let bestRightX = -1;
    let bestRightG = rightThresh;
    for (let x = workW - 3; x >= rightSearchStart; x--) {
      const ax = absGx[row + x]!;
      if (ax > bestRightG && ax > absGy[row + x]! * 1.1) {
        let peakX = x;
        let peakG = ax;
        for (let dx = 1; dx <= 3 && x - dx >= rightSearchStart; dx++) {
          const gNext = absGx[row + x - dx]!;
          if (gNext > peakG) {
            peakG = gNext;
            peakX = x - dx;
          }
        }
        bestRightX = peakX;
        bestRightG = peakG;
        break;
      }
    }
    if (bestRightX >= 0) rightPts.push({ x: bestRightX, y, weight: Math.min(4, bestRightG / rightThresh) });
  }

  const topLine = fitRobustLine(topPts, false);
  const bottomLine = fitRobustLine(bottomPts, false);
  const leftLine = fitRobustLine(leftPts, true);
  const rightLine = fitRobustLine(rightPts, true);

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

  // Validate convexity, bounds, aspect ratio, and area relative to guide box
  if (!isConvexClockwise(candidate)) return fallback;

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
    (topLine.inliers / Math.max(1, topLine.totalSamples) +
      bottomLine.inliers / Math.max(1, bottomLine.totalSamples) +
      leftLine.inliers / Math.max(1, leftLine.totalSamples) +
      rightLine.inliers / Math.max(1, rightLine.totalSamples)) /
    4;
  const aspectBonus = Math.max(0, 1 - Math.abs(aspect - MTG_CARD_ASPECT_RATIO) / 0.2);
  candidate.score = Math.min(1, Math.max(0, inlierScore * 0.75 + aspectBonus * 0.25));

  return candidate;
}

/**
 * Solves an 8x8 linear system `A * x = b` via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem8(A: Float64Array, b: Float64Array): Float64Array | null {
  const n = 8;
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      M[r * (n + 1) + c] = A[r * n + c]!;
    }
    M[r * (n + 1) + n] = b[r]!;
  }

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotVal = Math.abs(M[col * (n + 1) + col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r * (n + 1) + col]!);
      if (v > pivotVal) {
        pivotVal = v;
        pivotRow = r;
      }
    }
    if (pivotVal < 1e-12) return null;

    if (pivotRow !== col) {
      for (let c = col; c <= n; c++) {
        const tmp = M[col * (n + 1) + c]!;
        M[col * (n + 1) + c] = M[pivotRow * (n + 1) + c]!;
        M[pivotRow * (n + 1) + c] = tmp;
      }
    }

    const diag = M[col * (n + 1) + col]!;
    for (let c = col; c <= n; c++) {
      M[col * (n + 1) + c] = M[col * (n + 1) + c]! / diag;
    }

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r * (n + 1) + col]!;
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r * (n + 1) + c] = M[r * (n + 1) + c]! - factor * M[col * (n + 1) + c]!;
      }
    }
  }

  const x = new Float64Array(n);
  for (let r = 0; r < n; r++) {
    x[r] = M[r * (n + 1) + n]!;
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
  const A = new Float64Array(64);
  const b = new Float64Array(8);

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
 */
export function warpCardPerspective(
  src: RgbaImageData,
  quad: CardQuad,
  outWidth = CANONICAL_WARP_WIDTH,
  outHeight = CANONICAL_WARP_HEIGHT,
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
  const out = new Uint8Array(outWidth * outHeight * 4);
  if (!H) {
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
      const invDen = Math.abs(den) > 1e-10 ? 1 / den : 1;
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

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const dstIdx = rowOut + u * 4;

      out[dstIdx] = Math.round(
        srcData[i00]! * w00 + srcData[i10]! * w10 + srcData[i01]! * w01 + srcData[i11]! * w11,
      );
      out[dstIdx + 1] = Math.round(
        srcData[i00 + 1]! * w00 +
          srcData[i10 + 1]! * w10 +
          srcData[i01 + 1]! * w01 +
          srcData[i11 + 1]! * w11,
      );
      out[dstIdx + 2] = Math.round(
        srcData[i00 + 2]! * w00 +
          srcData[i10 + 2]! * w10 +
          srcData[i01 + 2]! * w01 +
          srcData[i11 + 2]! * w11,
      );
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
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * Normalizes illumination and color temperature on a rectified MTG card image:
 *   1. MTG-Color-Preserving Neutral-Pixel White Balance (estimates lamp color temperature
 *      from low-saturation neutral regions like text boxes & borders so Mono-Red/Blue/Green
 *      cards retain authentic mana colors while neutralizing 2700K tungsten / 6500K LED casts)
 *   2. Adaptive Exposure Gamma + Specular Highlight Roll-Off (lifts dim-lamp shadows &
 *      compresses blown-out sleeve glare hotspots)
 *   3. Adaptive Tiled CLAHE on luminance `Y` with smooth bilinear inter-tile blending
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

  for (let i = 0; i < n; i++) {
    const off = i * 4;
    const r = data[off]!;
    const g = data[off + 1]!;
    const b = data[off + 2]!;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    lumTotal += lum;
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
  const useNeutral = neutCount >= Math.max(64, n * 0.03);
  const wbCount = useNeutral ? neutCount : validCount;
  if (wbCount > 32) {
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
  const rawMeanLum = n > 0 ? lumTotal / n : 128;
  let gamma = 1.0;
  if (rawMeanLum < 100) {
    gamma = Math.max(0.62, 1 - ((100 - rawMeanLum) / 100) * 0.42);
  } else if (rawMeanLum > 175) {
    gamma = Math.min(1.22, 1 + ((rawMeanLum - 175) / 80) * 0.22);
  }
  const gammaLut = new Float32Array(256);
  for (let v = 0; v < 256; v++) {
    let mapped = gamma === 1 ? v : Math.pow(v / 255, gamma) * 255;
    // Soft-knee specular highlight compression above 228 so sleeve glare doesn't clip harshly
    if (mapped > 228) {
      mapped = 228 + (mapped - 228) * 0.55;
    }
    gammaLut[v] = mapped;
  }

  // Adaptive CLAHE blend strength: gentler on clean daylight/studio scans (matches Scryfall
  // distribution closely for neural vision!), stronger on dim/hazed frames to recover detail.
  const strength =
    options.claheStrength !== undefined
      ? Math.min(1, Math.max(0, options.claheStrength))
      : rawMeanLum < 92 || rawMeanLum > 175
        ? 0.72
        : 0.48;

  // Convert white-balanced RGB -> Y (luminance byte), Cb, Cr
  const yBuf = new Uint8Array(n);
  const cbBuf = new Float32Array(n);
  const crBuf = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const off = i * 4;
    const r = Math.min(255, data[off]! * rGain);
    const g = Math.min(255, data[off + 1]! * gGain);
    const b = Math.min(255, data[off + 2]! * bGain);
    const yRaw = clampByte(0.299 * r + 0.587 * g + 0.114 * b);
    yBuf[i] = clampByte(gammaLut[yRaw]!);
    cbBuf[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
    crBuf[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
  }

  // 2. Build clipped CDF lookup tables for each tile (tiles x tiles x 256)
  const tileW = width / tiles;
  const tileH = height / tiles;
  const luts = new Uint8Array(tiles * tiles * 256);
  const hist = new Uint32Array(256);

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

      // Clip histogram and redistribute excess uniformly
      const clipCap = Math.max(1, Math.round((tilePixels / 256) * clipMultiplier));
      let excess = 0;
      for (let b = 0; b < 256; b++) {
        const count = hist[b]!;
        if (count > clipCap) {
          excess += count - clipCap;
          hist[b] = clipCap;
        }
      }
      const addEach = Math.floor(excess / 256);
      const remainder = excess - addEach * 256;
      for (let b = 0; b < 256; b++) {
        hist[b] = hist[b]! + addEach + (b < remainder ? 1 : 0);
      }

      // Build normalized CDF LUT [0..255]
      let cdf = 0;
      let cdfMin = -1;
      for (let b = 0; b < 256; b++) {
        cdf += hist[b]!;
        if (cdfMin < 0 && cdf > 0) cdfMin = cdf;
        const denom = Math.max(1, tilePixels - Math.max(0, cdfMin));
        const mapped = Math.round(((cdf - Math.max(0, cdfMin)) / denom) * 255);
        luts[lutOff + b] = clampByte(mapped);
      }
    }
  }

  // 3. Bilinearly interpolate CLAHE LUTs across tile centers and reconstruct RGBA
  const out = new Uint8Array(n * 4);
  for (let y = 0; y < height; y++) {
    const gy = (y + 0.5) / tileH - 0.5;
    const ty0 = Math.max(0, Math.min(tiles - 1, Math.floor(gy)));
    const ty1 = Math.min(tiles - 1, ty0 + 1);
    const wy = ty0 === ty1 ? 0 : Math.min(1, Math.max(0, gy - ty0));
    const row = y * width;

    for (let x = 0; x < width; x++) {
      const gx = (x + 0.5) / tileW - 0.5;
      const tx0 = Math.max(0, Math.min(tiles - 1, Math.floor(gx)));
      const tx1 = Math.min(tiles - 1, tx0 + 1);
      const wx = tx0 === tx1 ? 0 : Math.min(1, Math.max(0, gx - tx0));

      const idx = row + x;
      const yOrig = yBuf[idx]!;
      const y00 = luts[(ty0 * tiles + tx0) * 256 + yOrig]!;
      const y10 = luts[(ty0 * tiles + tx1) * 256 + yOrig]!;
      const y01 = luts[(ty1 * tiles + tx0) * 256 + yOrig]!;
      const y11 = luts[(ty1 * tiles + tx1) * 256 + yOrig]!;

      const yClahe =
        (y00 * (1 - wx) + y10 * wx) * (1 - wy) + (y01 * (1 - wx) + y11 * wx) * wy;
      const yFinal = yOrig * (1 - strength) + yClahe * strength;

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
