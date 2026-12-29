// Phone-camera barcode reading. Android's built-in reader (BarcodeDetector, the one its camera app uses) goes first
// where the browser has it; ZXing (WebAssembly) covers iPhone and whatever the built-in one misses. ZXing reads UPC/EAN
// (with comic add-ons), ITF-14, Code 128/39, QR and Data Matrix. The .wasm file ships with the app (no CDN).
import { readBarcodes, setZXingModuleOverrides, type ReaderOptions } from "zxing-wasm/reader";
import wasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";

setZXingModuleOverrides({
  locateFile: (path: string, prefix: string) => (path.endsWith(".wasm") ? wasmUrl : prefix + path),
});

const OPTIONS: ReaderOptions = {
  formats: ["EAN-13", "EAN-8", "UPC-A", "UPC-E", "ITF", "Code128", "Code39", "QRCode", "DataMatrix"],
  tryHarder: true,
  tryInvert: true,
  tryRotate: true,
  eanAddOnSymbol: "Read",
  maxNumberOfSymbols: 1,
};

export interface CameraRead {
  text: string;
  format: string;
}

export async function decodeImageData(img: ImageData): Promise<CameraRead | null> {
  const results = await readBarcodes(img, OPTIONS);
  const hit = results.find((r) => r.isValid && r.text);
  return hit ? { text: hit.text, format: String(hit.format) } : null;
}

/**
 * Loads the decoder ahead of the first scan so it isn't slow. Throws when it can't load. It needs
 * 'wasm-unsafe-eval' in the site's Content-Security-Policy (web/vercel.json and web/public/_headers).
 */
export async function warmUp(): Promise<void> {
  await readBarcodes(new ImageData(8, 8), { ...OPTIONS, formats: ["EAN-13"] });
}

// BarcodeDetector isn't in TypeScript's DOM types yet.
interface NativeCode { rawValue: string; format: string; boundingBox: { x: number; y: number; width: number; height: number } }
interface NativeDetector { detect: (source: HTMLVideoElement) => Promise<NativeCode[]> }
interface NativeDetectorClass { new (o: { formats: string[] }): NativeDetector; getSupportedFormats: () => Promise<string[]> }

const NATIVE_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e", "itf", "code_128", "code_39", "qr_code", "data_matrix"];

/** The phone's own barcode reader, or null when the browser has none (iPhone) or it can't read product barcodes. */
async function nativeDetector(): Promise<NativeDetector | null> {
  try {
    const Detector = (globalThis as { BarcodeDetector?: NativeDetectorClass }).BarcodeDetector;
    if (!Detector) return null;
    const supported = await Detector.getSupportedFormats();
    const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
    return formats.includes("ean_13") ? new Detector({ formats }) : null;
  } catch {
    return null;
  }
}

/** The part of the frame the person sees: the page crops the video to fill the viewfinder (object-fit: cover). */
function visibleRect(video: HTMLVideoElement) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.max(video.clientWidth / vw, video.clientHeight / vh);
  const w = scale > 0 ? Math.min(vw, video.clientWidth / scale) : vw;
  const h = scale > 0 ? Math.min(vh, video.clientHeight / scale) : vh;
  return { x: (vw - w) / 2, y: (vh - h) / 2, w, h };
}

/** With several codes in view, the one closest to the aiming line; codes outside the viewfinder don't count. */
function aimedAt(codes: NativeCode[], video: HTMLVideoElement): NativeCode | null {
  const r = visibleRect(video);
  let best: NativeCode | null = null;
  let bestDist = Infinity;
  for (const c of codes) {
    if (!c.rawValue) continue;
    const dx = c.boundingBox.x + c.boundingBox.width / 2 - (r.x + r.w / 2);
    const dy = c.boundingBox.y + c.boundingBox.height / 2 - (r.y + r.h / 2);
    if (Math.abs(dx) > r.w / 2 || Math.abs(dy) > r.h / 2) continue;
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist) { best = c; bestDist = dist; }
  }
  return best;
}

export interface CameraSession {
  stop: () => void;
  torch: (on: boolean) => Promise<boolean>;
  /** A JPEG of the current frame, for "snap the card". */
  snapshot: () => Promise<Blob | null>;
  hasTorch: boolean;
  /** Zooms in 2×, for small codes: phones can't focus up close, so hold back and zoom. */
  zoom: (on: boolean) => Promise<boolean>;
  hasZoom: boolean;
}

/**
 * Starts the rear camera in `video` and calls `onRead` for each barcode found, up to about 8 times a second. The
 * phone's own reader looks first; ZXing then tries the aiming box, and on every third pass the whole viewfinder.
 */
export async function startCamera(video: HTMLVideoElement, onRead: (r: CameraRead) => void): Promise<CameraSession> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  video.srcObject = stream;
  video.setAttribute("playsinline", "true");
  video.muted = true;
  await video.play();

  const track = stream.getVideoTracks()[0];
  type Caps = MediaTrackCapabilities & { torch?: boolean; focusMode?: string[]; zoom?: { min: number; max: number } };
  const caps = (track.getCapabilities?.() ?? {}) as Caps;
  const minZoom = caps.zoom?.min ?? 1;
  const closeUp = Math.min(caps.zoom?.max ?? 1, Math.max(1, minZoom) * 2);
  // Each applyConstraints call replaces the one before, so always send every setting: otherwise the torch drops focus.
  const settings: Record<string, unknown> = {};
  if (caps.focusMode?.includes("continuous")) settings.focusMode = "continuous";
  const apply = async (change: Record<string, unknown>): Promise<boolean> => {
    const next = { ...settings, ...change };
    try {
      await track.applyConstraints({ advanced: [next as MediaTrackConstraintSet] });
      Object.assign(settings, change);
      return true;
    } catch {
      return false;
    }
  };
  if (settings.focusMode) void apply({});
  let native = await nativeDetector();
  let nativeErrors = 0;

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  let stopped = false;
  let pass = 0;
  let timer = 0;

  const tick = async () => {
    if (stopped) return;
    if (video.videoWidth && video.videoHeight) {
      let hit: CameraRead | null = null;
      if (native) {
        try {
          const code = aimedAt(await native.detect(video), video);
          if (code) hit = { text: code.rawValue, format: code.format };
          nativeErrors = 0;
        } catch {
          // A single frame can fail; a reader that keeps failing is dropped and ZXing carries on alone.
          if (++nativeErrors >= 5) native = null;
        }
      }
      if (!hit && !stopped) {
        const full = pass++ % 3 === 2;
        const r = visibleRect(video);
        // The aiming box: the middle 80% across and 50% down of what's on screen.
        const sw = Math.max(1, Math.round(full ? r.w : r.w * 0.8));
        const sh = Math.max(1, Math.round(full ? r.h : r.h * 0.5));
        const sx = Math.round(r.x + (r.w - sw) / 2);
        const sy = Math.round(r.y + (r.h - sh) / 2);
        canvas.width = sw;
        canvas.height = sh;
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
        try {
          hit = await decodeImageData(ctx.getImageData(0, 0, sw, sh));
        } catch {
          // A frame the decoder can't handle: try the next one.
        }
      }
      if (hit && !stopped) onRead(hit);
    }
    if (!stopped) timer = window.setTimeout(tick, 120);
  };
  timer = window.setTimeout(tick, 50);

  return {
    hasTorch: !!caps.torch,
    stop: () => {
      stopped = true;
      window.clearTimeout(timer);
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
    },
    torch: (on: boolean) => apply({ torch: on }),
    hasZoom: closeUp > Math.max(1, minZoom),
    zoom: (on: boolean) => apply({ zoom: on ? closeUp : Math.max(1, minZoom) }),
    snapshot: async () => {
      const c = document.createElement("canvas");
      const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
      c.width = Math.round(video.videoWidth * scale);
      c.height = Math.round(video.videoHeight * scale);
      c.getContext("2d")!.drawImage(video, 0, 0, c.width, c.height);
      return await new Promise((res) => c.toBlob((b) => res(b), "image/jpeg", 0.85));
    },
  };
}

/** A short beep and a buzz (where phones allow it) when a code is read. */
export function feedback(ok = true) {
  try {
    navigator.vibrate?.(ok ? 40 : [60, 60, 60]);
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ac = new Ctx();
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.frequency.value = ok ? 1400 : 300;
    g.gain.value = 0.06;
    o.connect(g).connect(ac.destination);
    o.start();
    o.stop(ac.currentTime + (ok ? 0.08 : 0.2));
    o.onended = () => ac.close();
  } catch {
    // Sound is a nicety.
  }
}
