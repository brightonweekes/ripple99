import { useCallback, useEffect, useRef, useState } from 'react';
import {
  detectScannerCapabilities,
  type ScannerCapabilities,
} from '../scanner/scannerConfig.js';
import type { RgbaImageData } from '../scanner/visualDescriptor.js';

export type CameraPermissionState =
  | 'idle'
  | 'requesting'
  | 'active'
  | 'denied'
  | 'unavailable'
  | 'error';

export interface CameraDeviceSummary {
  deviceId: string;
  label: string;
}

export interface CameraControllerSnapshot {
  state: CameraPermissionState;
  errorMessage: string | null;
  stream: MediaStream | null;
  devices: CameraDeviceSummary[];
  activeDeviceId: string | null;
  torchSupported: boolean;
  torchEnabled: boolean;
  resolution: { width: number; height: number } | null;
}

export interface MediaDevicesLike {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  enumerateDevices?: () => Promise<MediaDeviceInfo[]>;
}

interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
}

interface ExtendedMediaTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
}

/**
 * Classifies a `getUserMedia()` error into a user-friendly permission state & message.
 */
export function classifyCameraError(err: unknown): {
  state: CameraPermissionState;
  message: string;
} {
  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err ?? '');

  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return {
      state: 'denied',
      message:
        'Camera permission was denied. Allow camera access in your browser site settings or upload a card photo instead.',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return {
      state: 'unavailable',
      message: 'No compatible camera was found on this device. You can still scan by uploading a photo.',
    };
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return {
      state: 'error',
      message:
        'Your camera is currently in use by another app or tab. Close the other camera app and try again.',
    };
  }
  return {
    state: 'error',
    message: msg || 'Unable to start the camera. You can still upload a card photo.',
  };
}

/**
 * Pure, DOM-free camera session controller encapsulating `getUserMedia`, rear-camera
 * preference, multi-camera switching, torch control, and guaranteed track teardown.
 */
export class CameraStreamController {
  private stream: MediaStream | null = null;
  private state: CameraPermissionState = 'idle';
  private errorMessage: string | null = null;
  private devices: CameraDeviceSummary[] = [];
  private activeDeviceId: string | null = null;
  private torchSupported = false;
  private torchEnabled = false;
  private resolution: { width: number; height: number } | null = null;
  private readonly listeners = new Set<(snap: CameraControllerSnapshot) => void>();

  constructor(
    private readonly getMediaDevices: () => MediaDevicesLike | null = () =>
      typeof globalThis.navigator !== 'undefined' && globalThis.navigator.mediaDevices
        ? globalThis.navigator.mediaDevices
        : null,
  ) {}

  subscribe(listener: (snap: CameraControllerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getSnapshot(): CameraControllerSnapshot {
    return {
      state: this.state,
      errorMessage: this.errorMessage,
      stream: this.stream,
      devices: [...this.devices],
      activeDeviceId: this.activeDeviceId,
      torchSupported: this.torchSupported,
      torchEnabled: this.torchEnabled,
      resolution: this.resolution ? { ...this.resolution } : null,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private stopActiveTracks(): void {
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore teardown failures on already-ended tracks
      }
    }
    this.stream = null;
    this.torchSupported = false;
    this.torchEnabled = false;
    this.resolution = null;
  }

  /**
   * Explicitly requests browser camera permission and opens a high-resolution rear video stream.
   * Never invoked automatically without explicit user intent.
   */
  async start(preferredDeviceId?: string): Promise<boolean> {
    const mediaDevices = this.getMediaDevices();
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
      this.stopActiveTracks();
      this.state = 'unavailable';
      this.errorMessage =
        'Camera capture is unavailable in this browser or requires HTTPS. Upload a card photo instead.';
      this.emit();
      return false;
    }

    this.stopActiveTracks();
    this.state = 'requesting';
    this.errorMessage = null;
    this.emit();

    const videoConstraints: MediaTrackConstraints = preferredDeviceId
      ? {
          deviceId: { exact: preferredDeviceId },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        }
      : {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        };

    try {
      const stream = await mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });

      this.stream = stream;
      const track = stream.getVideoTracks()[0];

      if (track) {
        const settings = typeof track.getSettings === 'function' ? track.getSettings() : undefined;
        this.activeDeviceId = settings?.deviceId ?? preferredDeviceId ?? null;
        if (settings?.width && settings?.height) {
          this.resolution = { width: settings.width, height: settings.height };
        }

        const caps =
          typeof track.getCapabilities === 'function'
            ? (track.getCapabilities() as ExtendedMediaTrackCapabilities)
            : undefined;
        this.torchSupported = Boolean(caps?.torch);
        this.torchEnabled = false;

        // Best-effort continuous autofocus for sharp text & collector numbers
        if (
          caps?.focusMode?.includes('continuous') &&
          typeof track.applyConstraints === 'function'
        ) {
          try {
            const focusConstraint: ExtendedMediaTrackConstraintSet = { focusMode: 'continuous' };
            await track.applyConstraints({ advanced: [focusConstraint] });
          } catch {
            // Non-fatal: browser handles default autofocus
          }
        }
      }

      // Enumerate all video cameras now that permission is granted
      if (typeof mediaDevices.enumerateDevices === 'function') {
        try {
          const allDevices = await mediaDevices.enumerateDevices();
          this.devices = allDevices
            .filter((d) => d.kind === 'videoinput' && Boolean(d.deviceId))
            .map((d, index) => ({
              deviceId: d.deviceId,
              label: d.label?.trim() || `Camera ${index + 1}`,
            }));
        } catch {
          // Non-fatal
        }
      }

      this.state = 'active';
      this.errorMessage = null;
      this.emit();
      return true;
    } catch (err) {
      this.stopActiveTracks();
      const classified = classifyCameraError(err);
      this.state = classified.state;
      this.errorMessage = classified.message;
      this.emit();
      return false;
    }
  }

  /** Switches to the next available camera device on multi-camera phones/desktops. */
  async switchCamera(): Promise<boolean> {
    if (this.devices.length < 2) return false;
    const currentIdx = this.devices.findIndex((d) => d.deviceId === this.activeDeviceId);
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % this.devices.length : 0;
    const nextDevice = this.devices[nextIdx];
    if (!nextDevice) return false;
    return this.start(nextDevice.deviceId);
  }

  /** Toggles the camera flashlight / torch on supported mobile devices. */
  async setTorch(enabled: boolean): Promise<boolean> {
    if (!this.stream || !this.torchSupported) return false;
    const track = this.stream.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return false;
    try {
      const torchConstraint: ExtendedMediaTrackConstraintSet = { torch: enabled };
      await track.applyConstraints({ advanced: [torchConstraint] });
      this.torchEnabled = enabled;
      this.emit();
      return true;
    } catch {
      return false;
    }
  }

  /** Stops all camera tracks immediately so the browser camera indicator turns off. */
  stop(): void {
    this.stopActiveTracks();
    this.state = 'idle';
    this.errorMessage = null;
    this.emit();
  }
}

/**
 * Returns `true` when the browser supports zero-copy GPU `ImageBitmap` capture transferred
 * to an `OffscreenCanvas` inside the Scanner Web Worker (eliminates main-thread `getImageData` stalls).
 */
export function canUseOffscreenBitmapCapture(): boolean {
  return (
    typeof globalThis.createImageBitmap === 'function' &&
    typeof globalThis.OffscreenCanvas === 'function'
  );
}

/**
 * Captures the current `<video>` frame into a bounded `RgbaImageData` buffer using a reusable
 * offscreen/2D canvas (capped at `maxLongEdge` px, default `640` for 2.25x faster readback).
 */
export function captureVideoFrameToRgba(
  video: HTMLVideoElement,
  scratchCanvas: HTMLCanvasElement,
  maxLongEdge = 640,
): RgbaImageData | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw <= 0 || vh <= 0) return null;

  const longEdge = Math.max(vw, vh);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));

  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }

  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  ctx.drawImage(video, 0, 0, width, height);
  const imgData = ctx.getImageData(0, 0, width, height);
  return {
    data: imgData.data,
    width: imgData.width,
    height: imgData.height,
  };
}

/**
 * Decodes a user-uploaded card photo (`File` or `Blob`) into a bounded `RgbaImageData` buffer
 * so desktop users without cameras (and benchmark uploads) run through the exact same CV pipeline.
 */
export async function decodeImageBlobToRgba(
  blob: Blob,
  maxLongEdge = 1280,
): Promise<RgbaImageData> {
  if (typeof globalThis.createImageBitmap === 'function' && typeof document !== 'undefined') {
    const bitmap = await createImageBitmap(blob);
    try {
      const longEdge = Math.max(bitmap.width, bitmap.height);
      const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas 2D context is unavailable.');
      ctx.drawImage(bitmap, 0, 0, width, height);
      const imgData = ctx.getImageData(0, 0, width, height);
      return { data: imgData.data, width: imgData.width, height: imgData.height };
    } finally {
      bitmap.close();
    }
  }
  throw new Error('Browser image decoding APIs are unavailable in this environment.');
}

export interface UseCardScannerCameraReturn extends CameraControllerSnapshot {
  capabilities: ScannerCapabilities;
  startCamera: (deviceId?: string) => Promise<boolean>;
  stopCamera: () => void;
  switchCamera: () => Promise<boolean>;
  toggleTorch: () => Promise<boolean>;
}

/**
 * React hook managing browser camera permission, live stream lifecycle, torch control,
 * camera switching, and guaranteed hardware cleanup on unmount.
 */
export function useCardScannerCamera(): UseCardScannerCameraReturn {
  const [capabilities] = useState<ScannerCapabilities>(() => detectScannerCapabilities());
  const controllerRef = useRef<CameraStreamController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new CameraStreamController();
  }

  const [snapshot, setSnapshot] = useState<CameraControllerSnapshot>(() =>
    controllerRef.current!.getSnapshot(),
  );

  useEffect(() => {
    const controller = controllerRef.current!;
    const unsub = controller.subscribe(setSnapshot);
    return () => {
      unsub();
      controller.stop();
    };
  }, []);

  const startCamera = useCallback(
    (deviceId?: string) => controllerRef.current!.start(deviceId),
    [],
  );

  const stopCamera = useCallback(() => {
    controllerRef.current!.stop();
  }, []);

  const switchCamera = useCallback(
    () => controllerRef.current!.switchCamera(),
    [],
  );

  const toggleTorch = useCallback(
    () => controllerRef.current!.setTorch(!controllerRef.current!.getSnapshot().torchEnabled),
    [],
  );

  return {
    ...snapshot,
    capabilities,
    startCamera,
    stopCamera,
    switchCamera,
    toggleTorch,
  };
}
