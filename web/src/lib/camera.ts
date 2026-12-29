// Phone-camera barcode reading with ZXing (WebAssembly), the same decoder on iPhone and Android. It reads UPC/EAN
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

export interface CameraSession {
  stop: () => void;
  torch: (on: boolean) => Promise<boolean>;
  /** A JPEG of the current frame, for "snap the card". */
  snapshot: () => Promise<Blob | null>;
  hasTorch: boolean;
}

/**
 * Starts the rear camera in `video` and calls `onRead` for each barcode found. Decodes the center of the frame
 * (where the aiming line is) about 8 times a second; every third pass uses the whole frame.
 */
export async function startCamera(video: HTMLVideoElement, onRead: (r: CameraRead) => void): Promise<CameraSession> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
  });
  video.srcObject = stream;
  video.setAttribute("playsinline", "true");
  video.muted = true;
  await video.play();

  const track = stream.getVideoTracks()[0];
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean; focusMode?: string[] };
  if (caps.focusMode?.includes("continuous")) {
    track.applyConstraints({ advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet] }).catch(() => {});
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  let stopped = false;
  let pass = 0;
  let timer = 0;

  const tick = async () => {
    if (stopped) return;
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (w && h) {
      const full = pass++ % 3 === 2;
      // Center band: the middle 80% across, 50% down, where people aim.
      const sx = full ? 0 : Math.round(w * 0.1);
      const sy = full ? 0 : Math.round(h * 0.25);
      const sw = full ? w : Math.round(w * 0.8);
      const sh = full ? h : Math.round(h * 0.5);
      canvas.width = sw;
      canvas.height = sh;
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
      try {
        const hit = await decodeImageData(ctx.getImageData(0, 0, sw, sh));
        if (hit && !stopped) onRead(hit);
      } catch {
        // A frame the decoder can't handle: try the next one.
      }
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
    torch: async (on: boolean) => {
      try {
        await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] });
        return true;
      } catch {
        return false;
      }
    },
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
