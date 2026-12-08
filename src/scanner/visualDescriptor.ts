/**
 * Deterministic, lighting-resilient visual feature extractors shared between the
 * offline scanner index builder (Node.js) and the live browser Web Worker.
 *
 * 1. `computeSetSymbolDescriptor` (64-dim color-invariant shape descriptor):
 *    Matches expansion set symbols regardless of rarity color (black Common,
 *    silver Uncommon, gold Rare, orange Mythic) using normalized Sobel edge
 *    orientation grids + foreground silhouette density.
 *
 * 2. `computeDualCardDescriptor` (128-dim full-card + art-box visual descriptor):
 *    Combines:
 *      - 64-dim Full-Card features (low-frequency DCT luminance + spatial opponent-color
 *        ratios + Sobel edge orientation histograms) -> captures frame treatment
 *        (borderless, retro, showcase, extended art) & overall layout.
 *      - 64-dim Art-Box features (cropped to standard MTG art window) -> captures
 *        illustration identity even when borders/titles are partially obscured.
 *    Used directly for zero-model local dev / CI self-retrieval verification and
 *    as a fast secondary signal alongside the Phase 4 ONNX neural vision encoder.
 */

import {
  DEFAULT_ART_VECTOR_DIM,
  DEFAULT_SET_SYMBOL_DIM,
  l2NormalizeInPlace,
  quantizeUnitVectorToInt8,
} from './scannerBinaryCodec.js';

export interface RgbaImageData {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
}

/** Standard MTG art-box fractional bounding box on a canonical upright card. */
export const MTG_ART_BOX_ROI = {
  x0: 0.08,
  y0: 0.115,
  x1: 0.92,
  y1: 0.545,
} as const;

function resampleRegionRgba(
  src: RgbaImageData,
  outW: number,
  outH: number,
  x0Frac: number,
  y0Frac: number,
  x1Frac: number,
  y1Frac: number,
): Uint8Array {
  const out = new Uint8Array(outW * outH * 4);
  const srcX0 = x0Frac * src.width;
  const srcY0 = y0Frac * src.height;
  const regionW = Math.max(1, (x1Frac - x0Frac) * src.width);
  const regionH = Math.max(1, (y1Frac - y0Frac) * src.height);

  for (let y = 0; y < outH; y++) {
    const sy = Math.min(src.height - 1, Math.max(0, srcY0 + ((y + 0.5) / outH) * regionH - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < outW; x++) {
      const sx = Math.min(src.width - 1, Math.max(0, srcX0 + ((x + 0.5) / outW) * regionW - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = sx - x0;

      const i00 = (y0 * src.width + x0) * 4;
      const i10 = (y0 * src.width + x1) * 4;
      const i01 = (y1 * src.width + x0) * 4;
      const i11 = (y1 * src.width + x1) * 4;
      const dstIdx = (y * outW + x) * 4;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      for (let c = 0; c < 4; c++) {
        out[dstIdx + c] = Math.round(
          src.data[i00 + c]! * w00 +
            src.data[i10 + c]! * w10 +
            src.data[i01 + c]! * w01 +
            src.data[i11 + c]! * w11,
        );
      }
    }
  }

  return out;
}

/**
 * Extracts a 64-dimensional lighting-resilient descriptor for a single card region:
 * - 24 dims: 2D DCT low-frequency luminance coefficients (skipping DC term for brightness invariance)
 * - 24 dims: 3x2 spatial grid of 4-bin unsigned Sobel edge orientation histograms (HOG)
 * - 16 dims: 2x4 spatial grid of zero-mean chromatic opponent channels (`R-G`, `B-Y`)
 *            (invariant to global brightness and white-balance shifts)
 */
function extractRegion64Descriptor(rgba32: Uint8Array, size: number): Float32Array {
  const n = size * size;
  const lum = new Float32Array(n);
  const rg = new Float32Array(n);
  const by = new Float32Array(n);

  let lumSum = 0;
  let rgSum = 0;
  let bySum = 0;

  for (let i = 0; i < n; i++) {
    const r = rgba32[i * 4]! / 255;
    const g = rgba32[i * 4 + 1]! / 255;
    const b = rgba32[i * 4 + 2]! / 255;
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const cRg = r - g;
    const cBy = 0.5 * (r + g) - b;
    lum[i] = y;
    rg[i] = cRg;
    by[i] = cBy;
    lumSum += y;
    rgSum += cRg;
    bySum += cBy;
  }

  const lumMean = lumSum / n;
  const rgMean = rgSum / n;
  const byMean = bySum / n;

  // Contrast-normalize luminance (zero mean, unit variance) for lighting invariance
  let lumVar = 0;
  for (let i = 0; i < n; i++) {
    const d = lum[i]! - lumMean;
    lum[i] = d;
    lumVar += d * d;
    rg[i] = rg[i]! - rgMean;
    by[i] = by[i]! - byMean;
  }
  const lumStd = Math.sqrt(lumVar / n) + 1e-4;
  for (let i = 0; i < n; i++) {
    lum[i] = lum[i]! / lumStd;
  }

  const out = new Float32Array(64);
  let cursor = 0;

  // 1. 24 low-frequency 2D DCT luminance coefficients (5x5 block excluding DC (0,0))
  const dctGrid = 5;
  const cosTable = new Float32Array(dctGrid * size);
  for (let k = 0; k < dctGrid; k++) {
    for (let x = 0; x < size; x++) {
      cosTable[k * size + x] = Math.cos(((2 * x + 1) * k * Math.PI) / (2 * size));
    }
  }

  const rowDct = new Float32Array(size * dctGrid);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let kx = 0; kx < dctGrid; kx++) {
      let acc = 0;
      const cosOff = kx * size;
      for (let x = 0; x < size; x++) {
        acc += lum[rowOff + x]! * cosTable[cosOff + x]!;
      }
      rowDct[y * dctGrid + kx] = acc;
    }
  }

  const dctBlock = new Float32Array(24);
  let dctIdx = 0;
  for (let ky = 0; ky < dctGrid; ky++) {
    const cosOff = ky * size;
    for (let kx = 0; kx < dctGrid; kx++) {
      if (kx === 0 && ky === 0) continue; // skip DC
      let acc = 0;
      for (let y = 0; y < size; y++) {
        acc += rowDct[y * dctGrid + kx]! * cosTable[cosOff + y]!;
      }
      dctBlock[dctIdx++] = acc;
    }
  }
  l2NormalizeInPlace(dctBlock);
  for (let i = 0; i < 24; i++) out[cursor++] = dctBlock[i]! * 1.15;

  // 2. 24-dim Sobel edge orientation grid (3 rows x 2 cols x 4 orientation bins)
  const hogBlock = new Float32Array(24);
  for (let y = 1; y < size - 1; y++) {
    const cellY = Math.min(2, Math.floor((y * 3) / size));
    for (let x = 1; x < size - 1; x++) {
      const cellX = Math.min(1, Math.floor((x * 2) / size));
      const gx =
        -lum[(y - 1) * size + (x - 1)]! +
        lum[(y - 1) * size + (x + 1)]! -
        2 * lum[y * size + (x - 1)]! +
        2 * lum[y * size + (x + 1)]! -
        lum[(y + 1) * size + (x - 1)]! +
        lum[(y + 1) * size + (x + 1)]!;
      const gy =
        -lum[(y - 1) * size + (x - 1)]! -
        2 * lum[(y - 1) * size + x]! -
        lum[(y - 1) * size + (x + 1)]! +
        lum[(y + 1) * size + (x - 1)]! +
        2 * lum[(y + 1) * size + x]! +
        lum[(y + 1) * size + (x + 1)]!;

      const mag = Math.hypot(gx, gy);
      if (mag < 1e-4) continue;
      let angle = Math.atan2(gy, gx);
      if (angle < 0) angle += Math.PI;
      const bin = Math.min(3, Math.floor((angle / Math.PI) * 4));
      const hogIdx = (cellY * 2 + cellX) * 4 + bin;
      hogBlock[hogIdx] = hogBlock[hogIdx]! + mag;
    }
  }
  l2NormalizeInPlace(hogBlock);
  for (let i = 0; i < 24; i++) out[cursor++] = hogBlock[i]! * 1.1;

  // 3. 16-dim spatial opponent color (4 rows x 2 cols x 2 channels: R-G, B-Y)
  const colorBlock = new Float32Array(16);
  const cellCounts = new Float32Array(8);
  for (let y = 0; y < size; y++) {
    const cy = Math.min(3, Math.floor((y * 4) / size));
    for (let x = 0; x < size; x++) {
      const cx = Math.min(1, Math.floor((x * 2) / size));
      const cell = cy * 2 + cx;
      const idx = y * size + x;
      colorBlock[cell * 2] = colorBlock[cell * 2]! + rg[idx]!;
      colorBlock[cell * 2 + 1] = colorBlock[cell * 2 + 1]! + by[idx]!;
      cellCounts[cell] = cellCounts[cell]! + 1;
    }
  }
  for (let c = 0; c < 8; c++) {
    const cnt = cellCounts[c]! || 1;
    colorBlock[c * 2] = colorBlock[c * 2]! / cnt;
    colorBlock[c * 2 + 1] = colorBlock[c * 2 + 1]! / cnt;
  }
  l2NormalizeInPlace(colorBlock);
  for (let i = 0; i < 16; i++) out[cursor++] = colorBlock[i]! * 0.9;

  return l2NormalizeInPlace(out);
}

/**
 * Computes a 128-dimensional L2-normalized dual-region descriptor for a rectified MTG card:
 * - `[0..63]`: Full-card region (captures frame style, borderless/retro/showcase treatment)
 * - `[64..127]`: Art-box region (captures illustration even under title/border glare)
 */
export function computeDualCardDescriptor(image: RgbaImageData): Float32Array {
  const full32 = resampleRegionRgba(image, 32, 32, 0.02, 0.02, 0.98, 0.98);
  const art32 = resampleRegionRgba(
    image,
    32,
    32,
    MTG_ART_BOX_ROI.x0,
    MTG_ART_BOX_ROI.y0,
    MTG_ART_BOX_ROI.x1,
    MTG_ART_BOX_ROI.y1,
  );

  const fullVec = extractRegion64Descriptor(full32, 32);
  const artVec = extractRegion64Descriptor(art32, 32);

  const combined = new Float32Array(DEFAULT_ART_VECTOR_DIM);
  combined.set(fullVec, 0);
  combined.set(artVec, 64);
  return l2NormalizeInPlace(combined);
}

/** Quantized `Int8Array(128)` variant of `computeDualCardDescriptor`. */
export function computeDualCardDescriptorInt8(image: RgbaImageData): Int8Array {
  return quantizeUnitVectorToInt8(computeDualCardDescriptor(image));
}

/**
 * Computes a 64-dimensional color-invariant shape descriptor for an MTG expansion set symbol.
 *
 * Works identically on:
 * - Rasterized transparent Scryfall SVGs (uses alpha silhouette when transparency is present)
 * - Cropped camera photos of physical cards (uses contrast-normalized luminance edges)
 *
 * Layout:
 * - 32 dims: 2x4 spatial grid x 4 unsigned Sobel edge orientation bins
 * - 16 dims: 4x4 spatial edge-energy density grid
 * - 16 dims: 4x4 low-frequency DCT shape coefficients (skipping DC)
 */
export function computeSetSymbolDescriptor(image: RgbaImageData): Float32Array {
  const size = 32;
  const rgba = resampleRegionRgba(image, size, size, 0, 0, 1, 1);
  const n = size * size;

  // Detect whether input is a transparent SVG raster (varying alpha channel)
  let minAlpha = 255;
  let maxAlpha = 0;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3]!;
    if (a < minAlpha) minAlpha = a;
    if (a > maxAlpha) maxAlpha = a;
  }
  const hasTransparency = maxAlpha - minAlpha > 32;

  const field = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    const val = hasTransparency
      ? rgba[i * 4 + 3]! / 255
      : (0.299 * rgba[i * 4]! + 0.587 * rgba[i * 4 + 1]! + 0.114 * rgba[i * 4 + 2]!) / 255;
    field[i] = val;
    mean += val;
  }
  mean /= n;

  // Zero-mean, unit-variance normalization makes black/silver/gold/mythic symbols comparable
  let variance = 0;
  for (let i = 0; i < n; i++) {
    const d = field[i]! - mean;
    field[i] = d;
    variance += d * d;
  }
  const std = Math.sqrt(variance / n) + 1e-4;
  for (let i = 0; i < n; i++) {
    field[i] = field[i]! / std;
  }

  const out = new Float32Array(DEFAULT_SET_SYMBOL_DIM);
  const hog = new Float32Array(32); // 2 rows x 4 cols x 4 orientation bins
  const energy = new Float32Array(16); // 4x4 spatial edge density

  for (let y = 1; y < size - 1; y++) {
    const hy = Math.min(1, Math.floor((y * 2) / size));
    const ey = Math.min(3, Math.floor((y * 4) / size));
    for (let x = 1; x < size - 1; x++) {
      const hx = Math.min(3, Math.floor((x * 4) / size));
      const ex = Math.min(3, Math.floor((x * 4) / size));

      const gx =
        -field[(y - 1) * size + (x - 1)]! +
        field[(y - 1) * size + (x + 1)]! -
        2 * field[y * size + (x - 1)]! +
        2 * field[y * size + (x + 1)]! -
        field[(y + 1) * size + (x - 1)]! +
        field[(y + 1) * size + (x + 1)]!;
      const gy =
        -field[(y - 1) * size + (x - 1)]! -
        2 * field[(y - 1) * size + x]! -
        field[(y - 1) * size + (x + 1)]! +
        field[(y + 1) * size + (x - 1)]! +
        2 * field[(y + 1) * size + x]! +
        field[(y + 1) * size + (x + 1)]!;

      const mag = Math.hypot(gx, gy);
      const eIdx = ey * 4 + ex;
      energy[eIdx] = energy[eIdx]! + mag;
      if (mag < 1e-4) continue;
      let angle = Math.atan2(gy, gx);
      if (angle < 0) angle += Math.PI;
      const bin = Math.min(3, Math.floor((angle / Math.PI) * 4));
      const hIdx = (hy * 4 + hx) * 4 + bin;
      hog[hIdx] = hog[hIdx]! + mag;
    }
  }

  l2NormalizeInPlace(hog);
  l2NormalizeInPlace(energy);

  // 16 low-frequency 2D DCT shape coefficients (4x4 grid, replacing DC with horizontal/vertical symmetry)
  const dctGrid = 4;
  const cosTable = new Float32Array(dctGrid * size);
  for (let k = 0; k < dctGrid; k++) {
    for (let x = 0; x < size; x++) {
      cosTable[k * size + x] = Math.cos(((2 * x + 1) * k * Math.PI) / (2 * size));
    }
  }

  const rowDct = new Float32Array(size * dctGrid);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let kx = 0; kx < dctGrid; kx++) {
      let acc = 0;
      const cosOff = kx * size;
      for (let x = 0; x < size; x++) {
        acc += Math.abs(field[rowOff + x]!) * cosTable[cosOff + x]!;
      }
      rowDct[y * dctGrid + kx] = acc;
    }
  }

  const dct = new Float32Array(16);
  for (let ky = 0; ky < dctGrid; ky++) {
    const cosOff = ky * size;
    for (let kx = 0; kx < dctGrid; kx++) {
      if (kx === 0 && ky === 0) continue;
      let acc = 0;
      for (let y = 0; y < size; y++) {
        acc += rowDct[y * dctGrid + kx]! * cosTable[cosOff + y]!;
      }
      dct[ky * dctGrid + kx] = acc;
    }
  }
  l2NormalizeInPlace(dct);

  out.set(hog, 0);
  out.set(energy, 32);
  out.set(dct, 48);
  return l2NormalizeInPlace(out);
}

/** Quantized `Int8Array(64)` variant of `computeSetSymbolDescriptor`. */
export function computeSetSymbolDescriptorInt8(image: RgbaImageData): Int8Array {
  return quantizeUnitVectorToInt8(computeSetSymbolDescriptor(image));
}
