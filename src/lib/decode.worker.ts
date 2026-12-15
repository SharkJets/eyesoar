// One QR decoder, off the main thread. The scan page runs a few of these, so frames decode in parallel on several cores
// (ZXing is CPU-bound: one decode at a time on the main thread capped the scanner at ~12 frames a second).
// ZXing wasm served from this site. Android's built-in BarcodeDetector was tried and dropped: ~314 ms a decode on a
// phone where ZXing took ~24 ms, and it may serve one frame at a time however many workers ask.
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

type Detector = { detect(src: ImageBitmap): Promise<{ rawValue: string; cornerPoints: { x: number; y: number }[] }[]> };

async function make(): Promise<{ detector: Detector; engine: string }> {
  const { BarcodeDetector, prepareZXingModule } = await import('barcode-detector/ponyfill');
  prepareZXingModule({ overrides: { locateFile: (p: string, prefix: string) => (p.endsWith('.wasm') ? wasmUrl : prefix + p) } });
  return { detector: new BarcodeDetector({ formats: ['qr_code'] }), engine: 'zxing' };
}

let ready: ReturnType<typeof make> | undefined;

self.onmessage = async (e: MessageEvent<ImageBitmap>) => {
  const bitmap = e.data;
  try {
    const { detector, engine } = await (ready ??= make());
    const t0 = performance.now();
    const codes = await detector.detect(bitmap);
    // corners are in camera pixels: the page uses them to work out pixels per QR module
    const corners = codes.map((c) => c.cornerPoints.flatMap((p) => [p.x, p.y]));
    postMessage({ engine, ms: performance.now() - t0, texts: codes.map((c) => c.rawValue), corners });
  } catch (err) {
    postMessage({ error: String((err as Error)?.message ?? err) });
  } finally {
    bitmap.close();
  }
};
