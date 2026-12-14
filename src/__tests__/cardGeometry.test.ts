import { describe, expect, it, vi } from 'vitest';
import {
  CameraStreamController,
  classifyCameraError,
  type MediaDevicesLike,
} from '../hooks/useCardScanner.js';
import {
  applyHomography,
  assessFrameQuality,
  assessFrameQualityAndMotion,
  computeGuideRect,
  computeHomographyMatrix,
  detectCardQuad,
  normalizeCardLighting,
  rectifyAndNormalizeCardFrame,
  warpCardPerspective,
} from '../scanner/cardGeometry.js';
import {
  CANONICAL_WARP_HEIGHT,
  CANONICAL_WARP_WIDTH,
  MTG_CARD_ASPECT_RATIO,
} from '../scanner/scannerConfig.js';
import {
  computeDualCardDescriptor,
  type RgbaImageData,
} from '../scanner/visualDescriptor.js';
import type { CardQuad, Point2D } from '../types/scanner.js';

/** Renders a crisp high-contrast synthetic MTG-like card image with colored quadrant markers. */
function renderTestCard(width = 180, height = 252): RgbaImageData {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const yn = y / height;
    for (let x = 0; x < width; x++) {
      const xn = x / width;
      const isBorder = xn < 0.055 || xn > 0.945 || yn < 0.045 || yn > 0.955;
      let r = 20;
      let g = 22;
      let b = 26;

      if (!isBorder) {
        // Light parchment frame with distinct colored regions and crisp internal edges
        r = 210;
        g = 198;
        b = 178;

        // Art box (upper half) with distinct geometric features
        if (xn > 0.1 && xn < 0.9 && yn > 0.12 && yn < 0.54) {
          const checker = ((Math.floor(xn * 12) + Math.floor(yn * 16)) & 1) === 0;
          r = checker ? 45 : 195;
          g = checker ? 110 : 75;
          b = checker ? 185 : 55;
        }
        // Title bar text stripes
        if (xn > 0.1 && xn < 0.72 && yn > 0.065 && yn < 0.105 && Math.floor(xn * 55) % 2 === 0) {
          r = 25;
          g = 25;
          b = 25;
        }
        // Bottom text box horizontal lines
        if (xn > 0.1 && xn < 0.9 && yn > 0.6 && yn < 0.88 && Math.floor(yn * 48) % 2 === 0) {
          r = 50;
          g = 48;
          b = 45;
        }
      }

      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Projects a canonical card onto a larger tabletop frame inside an arbitrary tilted quadrilateral. */
function projectCardOntoTable(
  card: RgbaImageData,
  frameW: number,
  frameH: number,
  targetQuad: CardQuad,
  bgColor: readonly [number, number, number] = [215, 210, 200],
): RgbaImageData {
  const data = new Uint8Array(frameW * frameH * 4);
  for (let i = 0; i < frameW * frameH; i++) {
    data[i * 4] = bgColor[0];
    data[i * 4 + 1] = bgColor[1];
    data[i * 4 + 2] = bgColor[2];
    data[i * 4 + 3] = 255;
  }

  // Inverse homography: table pixel -> card pixel
  const tableCorners: [Point2D, Point2D, Point2D, Point2D] = [
    targetQuad.topLeft,
    targetQuad.topRight,
    targetQuad.bottomRight,
    targetQuad.bottomLeft,
  ];
  const cardCorners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: card.width - 1, y: 0 },
    { x: card.width - 1, y: card.height - 1 },
    { x: 0, y: card.height - 1 },
  ];
  const H = computeHomographyMatrix(tableCorners, cardCorners)!;
  const h0 = H[0]!, h1 = H[1]!, h2 = H[2]!;
  const h3 = H[3]!, h4 = H[4]!, h5 = H[5]!;
  const h6 = H[6]!, h7 = H[7]!, h8 = H[8]!;
  const maxX = card.width - 1;
  const maxY = card.height - 1;

  for (let y = 0; y < frameH; y++) {
    const rowOff = y * frameW;
    for (let x = 0; x < frameW; x++) {
      const denom = h6 * x + h7 * y + h8;
      if (denom === 0) continue;
      const mx = (h0 * x + h1 * y + h2) / denom;
      const my = (h3 * x + h4 * y + h5) / denom;
      if (mx >= 0 && mx <= maxX && my >= 0 && my <= maxY) {
        const sx = Math.round(mx);
        const sy = Math.round(my);
        const srcIdx = (sy * card.width + sx) * 4;
        const dstIdx = (rowOff + x) * 4;
        data[dstIdx] = card.data[srcIdx]!;
        data[dstIdx + 1] = card.data[srcIdx + 1]!;
        data[dstIdx + 2] = card.data[srcIdx + 2]!;
        data[dstIdx + 3] = 255;
      }
    }
  }

  return { data, width: frameW, height: frameH };
}

/** Fast separable 1D-H + 1D-V box blur to simulate out-of-focus / motion-blurred frames. */
function boxBlur(src: RgbaImageData, radius = 3): RgbaImageData {
  const { width, height } = src;
  const tmp = new Uint8Array(src.data.length);
  const out = new Uint8Array(src.data.length);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, count = 0;
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width - 1, x + radius);
      for (let nx = x0; nx <= x1; nx++) {
        const i = (row + nx) * 4;
        r += src.data[i]!;
        g += src.data[i + 1]!;
        b += src.data[i + 2]!;
        count++;
      }
      const o = (row + x) * 4;
      tmp[o] = Math.round(r / count);
      tmp[o + 1] = Math.round(g / count);
      tmp[o + 2] = Math.round(b / count);
      tmp[o + 3] = 255;
    }
  }

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height - 1, y + radius);
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, count = 0;
      for (let ny = y0; ny <= y1; ny++) {
        const i = (ny * width + x) * 4;
        r += tmp[i]!;
        g += tmp[i + 1]!;
        b += tmp[i + 2]!;
        count++;
      }
      const o = (y * width + x) * 4;
      out[o] = Math.round(r / count);
      out[o + 1] = Math.round(g / count);
      out[o + 2] = Math.round(b / count);
      out[o + 3] = 255;
    }
  }
  return { data: out, width, height };
}

function dotFloat(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

describe('Phase 3 — Computer Vision Geometry, Lighting Normalization & Camera Controller', () => {
  it('computes centered MTG 63:88 guide rects accurately for both portrait and landscape frames', () => {
    const portrait = computeGuideRect(720, 1280);
    expect(portrait.width / portrait.height).toBeCloseTo(MTG_CARD_ASPECT_RATIO, 3);
    expect(portrait.x).toBeGreaterThan(0);
    expect(portrait.y).toBeGreaterThan(0);

    const landscape = computeGuideRect(1280, 720);
    expect(landscape.width / landscape.height).toBeCloseTo(MTG_CARD_ASPECT_RATIO, 3);
    expect(landscape.height).toBeCloseTo(720 * 0.78, 1);

    // Clamping fillFraction & degenerate zero dimensions (clamps cleanly to positive rect)
    const zeroGuide = computeGuideRect(0, 0);
    expect(zeroGuide.width).toBeGreaterThan(0);
    expect(zeroGuide.height).toBeGreaterThan(0);
    expect(computeGuideRect(1280, 720, 0.1).height).toBeCloseTo(720 * 0.4, 1);
    expect(computeGuideRect(1280, 720, 2.0).height).toBeCloseTo(720 * 0.94, 1);

    // Collinear corners return null homography cleanly
    expect(
      computeHomographyMatrix(
        [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }, { x: 3, y: 0 }],
        [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }],
      ),
    ).toBeNull();
  });

  it('un-warps a synthetically tilted and perspective-foreshortened card with < 1.5 px corner accuracy', () => {
    const dst: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0, y: 0 },
      { x: CANONICAL_WARP_WIDTH - 1, y: 0 },
      { x: CANONICAL_WARP_WIDTH - 1, y: CANONICAL_WARP_HEIGHT - 1 },
      { x: 0, y: CANONICAL_WARP_HEIGHT - 1 },
    ];
    const tiltedQuad: CardQuad = {
      topLeft: { x: 148, y: 82 },
      topRight: { x: 432, y: 98 },
      bottomRight: { x: 454, y: 492 },
      bottomLeft: { x: 126, y: 478 },
      score: 1,
      isGuideFallback: false,
    };
    const src: [Point2D, Point2D, Point2D, Point2D] = [
      tiltedQuad.topLeft,
      tiltedQuad.topRight,
      tiltedQuad.bottomRight,
      tiltedQuad.bottomLeft,
    ];

    const H = computeHomographyMatrix(dst, src);
    expect(H).not.toBeNull();

    // Every canonical corner maps to its exact source corner (< 0.01 px error)
    for (let i = 0; i < 4; i++) {
      const mapped = applyHomography(H!, dst[i]!.x, dst[i]!.y);
      expect(Math.hypot(mapped.x - src[i]!.x, mapped.y - src[i]!.y)).toBeLessThan(0.01);
    }

    // Round-trip warp of a synthetic card projected onto a tilted quad recovers > 0.97 descriptor similarity
    const originalCard = renderTestCard(180, 252);
    const tabletop = projectCardOntoTable(originalCard, 600, 600, tiltedQuad);
    const unwarped = warpCardPerspective(tabletop, tiltedQuad, 180, 252);

    const origVec = computeDualCardDescriptor(originalCard);
    const unwarpedVec = computeDualCardDescriptor(unwarped);
    expect(dotFloat(origVec, unwarpedVec)).toBeGreaterThan(0.97);
  });

  it('detects 4 card corners on a tilted card over a contrasting table and falls back cleanly on uniform dark scenes', () => {
    const frameW = 360;
    const frameH = 480;
    const guide = computeGuideRect(frameW, frameH);
    const trueQuad: CardQuad = {
      topLeft: { x: guide.x + 9, y: guide.y + 6 },
      topRight: { x: guide.x + guide.width - 5, y: guide.y + 14 },
      bottomRight: { x: guide.x + guide.width - 10, y: guide.y + guide.height - 5 },
      bottomLeft: { x: guide.x + 3, y: guide.y + guide.height - 10 },
      score: 1,
      isGuideFallback: false,
    };

    const card = renderTestCard(180, 252);
    const scene = projectCardOntoTable(card, frameW, frameH, trueQuad, [220, 216, 208]);

    const detected = detectCardQuad(scene, guide);
    expect(detected.isGuideFallback).toBe(false);
    expect(detected.score).toBeGreaterThan(0.6);

    const maxCornerErr = Math.max(
      Math.hypot(detected.topLeft.x - trueQuad.topLeft.x, detected.topLeft.y - trueQuad.topLeft.y),
      Math.hypot(detected.topRight.x - trueQuad.topRight.x, detected.topRight.y - trueQuad.topRight.y),
      Math.hypot(
        detected.bottomRight.x - trueQuad.bottomRight.x,
        detected.bottomRight.y - trueQuad.bottomRight.y,
      ),
      Math.hypot(
        detected.bottomLeft.x - trueQuad.bottomLeft.x,
        detected.bottomLeft.y - trueQuad.bottomLeft.y,
      ),
    );
    expect(maxCornerErr).toBeLessThan(guide.width * 0.05);

    // Uniform black frame (borderless black-on-black) & tiny <32px frame fall back cleanly to guide box
    const pitchBlack: RgbaImageData = {
      data: new Uint8Array(frameW * frameH * 4).fill(10),
      width: frameW,
      height: frameH,
    };
    const fallback = detectCardQuad(pitchBlack, guide);
    expect(fallback.isGuideFallback).toBe(true);
    expect(fallback.topLeft.x).toBeCloseTo(guide.x, 2);

    const tinyFallback = detectCardQuad({ data: new Uint8Array(16 * 16 * 4), width: 16, height: 16 });
    expect(tinyFallback.isGuideFallback).toBe(true);
  });

  it('distinguishes sharp, blurry, glared, underexposed, flat, and moving frames via quality gate', () => {
    const sharpCard = renderTestCard(120, 168);
    const roi = { x: 0, y: 0, width: 120, height: 168 };
    const sharpQuality = assessFrameQuality(sharpCard, roi);
    expect(sharpQuality.isBlurry).toBe(false);
    expect(sharpQuality.hasHeavyGlare).toBe(false);
    expect(sharpQuality.isTooDark).toBe(false);
    expect(sharpQuality.hint).toBe('ok');

    // Static vs shifted motion score + flat surface hasCardTexture === false
    const lumaA = new Uint8Array(64 * 64);
    const lumaB = new Uint8Array(64 * 64);
    const staticQ = assessFrameQualityAndMotion(sharpCard, null, lumaA, roi);
    const sameQ = assessFrameQualityAndMotion(sharpCard, lumaA, lumaB, roi);
    expect(sameQ.motionScore).toBe(0);
    expect(staticQ.hasCardTexture).toBe(true);

    const flatBright: RgbaImageData = {
      data: new Uint8Array(120 * 168 * 4).fill(180),
      width: 120,
      height: 168,
    };
    const flatQ = assessFrameQualityAndMotion(flatBright, lumaA, lumaB, roi);
    expect(flatQ.hasCardTexture).toBe(false);
    expect(flatQ.motionScore).toBeGreaterThan(0);

    // Blurred frame (2-pass separable box blur approximates real out-of-focus camera blur)
    const blurred = boxBlur(boxBlur(sharpCard, 3), 3);
    const blurQuality = assessFrameQuality(blurred, roi);
    expect(blurQuality.sharpness).toBeLessThan(sharpQuality.sharpness * 0.1);
    expect(blurQuality.isBlurry).toBe(true);
    expect(blurQuality.hint).toBe('hold-steady');

    // Heavy specular white glare covering 35% of the card
    const glaredData = new Uint8Array(sharpCard.data);
    for (let y = 0; y < Math.floor(168 * 0.35); y++) {
      for (let x = 0; x < 120; x++) {
        const i = (y * 120 + x) * 4;
        glaredData[i] = 254;
        glaredData[i + 1] = 254;
        glaredData[i + 2] = 254;
      }
    }
    const glareQuality = assessFrameQuality({ data: glaredData, width: 120, height: 168 }, roi);
    expect(glareQuality.hasHeavyGlare).toBe(true);
    expect(glareQuality.hint).toBe('reduce-glare');

    // Underexposed dark frame
    const darkData = new Uint8Array(sharpCard.data.length);
    for (let i = 0; i < darkData.length; i += 4) {
      darkData[i] = Math.round(sharpCard.data[i]! * 0.12);
      darkData[i + 1] = Math.round(sharpCard.data[i + 1]! * 0.12);
      darkData[i + 2] = Math.round(sharpCard.data[i + 2]! * 0.12);
      darkData[i + 3] = 255;
    }
    const darkQuality = assessFrameQuality({ data: darkData, width: 120, height: 168 }, roi);
    expect(darkQuality.isTooDark).toBe(true);
    expect(darkQuality.hint).toBe('more-light');
  });

  it('normalizes dim warm-tinted and bright cool-tinted cards via Gray-World + CLAHE fast and accurately', () => {
    const base = renderTestCard(CANONICAL_WARP_WIDTH, CANONICAL_WARP_HEIGHT);

    // Dim warm incandescent tint (2700K) at canonical 360x504 for perf guardrail
    const warmDim = new Uint8Array(base.data.length);
    for (let i = 0; i < base.data.length; i += 4) {
      warmDim[i] = Math.min(255, Math.round(base.data[i]! * 0.58 + 18));
      warmDim[i + 1] = Math.min(255, Math.round(base.data[i + 1]! * 0.48 + 8));
      warmDim[i + 2] = Math.min(255, Math.round(base.data[i + 2]! * 0.34));
      warmDim[i + 3] = 255;
    }

    // Warm V8 JIT once on small frame before measuring canonical 360x504 latency under parallel test load
    normalizeCardLighting(renderTestCard(60, 84));
    const t0 = performance.now();
    const normWarm = normalizeCardLighting({
      data: warmDim,
      width: CANONICAL_WARP_WIDTH,
      height: CANONICAL_WARP_HEIGHT,
    });
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(120);
    expect(normWarm.width).toBe(CANONICAL_WARP_WIDTH);
    expect(normWarm.height).toBe(CANONICAL_WARP_HEIGHT);

    // Compare normalized warm vs cool at matching 180x252 resolution for descriptor similarity
    const smallBase = renderTestCard(180, 252);
    const smallWarm = new Uint8Array(smallBase.data.length);
    const coolBright = new Uint8Array(smallBase.data.length);
    for (let i = 0; i < smallBase.data.length; i += 4) {
      smallWarm[i] = Math.min(255, Math.round(smallBase.data[i]! * 0.58 + 18));
      smallWarm[i + 1] = Math.min(255, Math.round(smallBase.data[i + 1]! * 0.48 + 8));
      smallWarm[i + 2] = Math.min(255, Math.round(smallBase.data[i + 2]! * 0.34));
      smallWarm[i + 3] = 255;

      coolBright[i] = Math.min(255, Math.round(smallBase.data[i]! * 0.85 + 24));
      coolBright[i + 1] = Math.min(255, Math.round(smallBase.data[i + 1]! * 0.98 + 26));
      coolBright[i + 2] = Math.min(255, Math.round(smallBase.data[i + 2]! * 1.12 + 34));
      coolBright[i + 3] = 255;
    }
    const normWarmSmall = normalizeCardLighting({ data: smallWarm, width: 180, height: 252 });
    const normCool = normalizeCardLighting({ data: coolBright, width: 180, height: 252 });

    // Normalized warm and cool cards share high descriptor similarity
    const simNormalized = dotFloat(
      computeDualCardDescriptor(normWarmSmall),
      computeDualCardDescriptor(normCool),
    );
    expect(simNormalized).toBeGreaterThan(0.95);

    // Full end-to-end rectifyAndNormalizeCardFrame returns all timing & outputs cleanly
    const full = rectifyAndNormalizeCardFrame(smallBase);
    expect(full.warped.width).toBe(CANONICAL_WARP_WIDTH);
    expect(full.normalized.height).toBe(CANONICAL_WARP_HEIGHT);
    expect(full.timingMs.total).toBeGreaterThanOrEqual(0);
  });

  it('manages browser camera permissions, rear camera selection, torch toggle, switching, and track cleanup safely', async () => {
    expect(classifyCameraError(Object.assign(new Error('nope'), { name: 'NotAllowedError' })).state).toBe('denied');
    expect(classifyCameraError(Object.assign(new Error('sec'), { name: 'SecurityError' })).state).toBe('denied');
    expect(classifyCameraError(Object.assign(new Error('missing'), { name: 'NotFoundError' })).state).toBe('unavailable');
    expect(classifyCameraError(Object.assign(new Error('over'), { name: 'OverconstrainedError' })).state).toBe('unavailable');
    expect(classifyCameraError(Object.assign(new Error('busy'), { name: 'NotReadableError' })).state).toBe('error');
    expect(classifyCameraError('unknown failure').state).toBe('error');

    // Unavailable browser environment + switchCamera/setTorch guards when inactive
    const noCam = new CameraStreamController(() => null);
    expect(await noCam.start()).toBe(false);
    expect(noCam.getSnapshot().state).toBe('unavailable');
    expect(await noCam.switchCamera()).toBe(false);
    expect(await noCam.setTorch(true)).toBe(false);

    // Permission denied
    const deniedDevices: MediaDevicesLike = {
      getUserMedia: vi.fn(async () => {
        throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
      }),
    };
    const deniedCtrl = new CameraStreamController(() => deniedDevices);
    expect(await deniedCtrl.start()).toBe(false);
    expect(deniedCtrl.getSnapshot().state).toBe('denied');

    // Active rear camera with torch + 2 devices
    const stopMock = vi.fn();
    const applyConstraintsMock = vi.fn(async () => {});
    const makeFakeStream = (deviceId: string) =>
      ({
        getTracks: () => [{ stop: stopMock }],
        getVideoTracks: () => [
          {
            stop: stopMock,
            getSettings: () => ({ deviceId, width: 1920, height: 1080 }),
            getCapabilities: () => ({ torch: true, focusMode: ['continuous'] }),
            applyConstraints: applyConstraintsMock,
          },
        ],
      }) as unknown as MediaStream;

    const getUserMediaMock = vi.fn(async (constraints: MediaStreamConstraints) => {
      const video = constraints.video as MediaTrackConstraints;
      const requestedId =
        typeof video.deviceId === 'object' && video.deviceId && 'exact' in video.deviceId
          ? String(video.deviceId.exact)
          : 'rear-cam-1';
      return makeFakeStream(requestedId);
    });

    const mockDevices: MediaDevicesLike = {
      getUserMedia: getUserMediaMock,
      enumerateDevices: vi.fn(
        async () =>
          [
            { kind: 'videoinput', deviceId: 'rear-cam-1', label: 'Back Camera' },
            { kind: 'videoinput', deviceId: 'front-cam-2', label: 'Front Camera' },
            { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic' },
          ] as MediaDeviceInfo[],
      ),
    };

    const ctrl = new CameraStreamController(() => mockDevices);
    expect(ctrl.getSnapshot().state).toBe('idle');
    expect(getUserMediaMock).not.toHaveBeenCalled();

    const started = await ctrl.start();
    expect(started).toBe(true);
    expect(ctrl.getSnapshot().state).toBe('active');
    expect(ctrl.getSnapshot().torchSupported).toBe(true);
    expect(ctrl.getSnapshot().devices).toHaveLength(2);
    expect(ctrl.getSnapshot().activeDeviceId).toBe('rear-cam-1');

    // Toggle torch ON
    expect(await ctrl.setTorch(true)).toBe(true);
    expect(ctrl.getSnapshot().torchEnabled).toBe(true);

    // Switch to second camera (stops previous stream tracks cleanly!)
    expect(await ctrl.switchCamera()).toBe(true);
    expect(ctrl.getSnapshot().activeDeviceId).toBe('front-cam-2');
    expect(stopMock).toHaveBeenCalledTimes(1);

    // Stop camera releases all tracks immediately
    ctrl.stop();
    expect(ctrl.getSnapshot().state).toBe('idle');
    expect(ctrl.getSnapshot().stream).toBeNull();
    expect(stopMock).toHaveBeenCalledTimes(2);
  });
});
