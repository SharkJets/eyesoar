// Builds QR codes for the send page off the main thread: text in, module matrix out (1 = dark). At 4×2 codes and
// 20 updates a second that's 160 codes a second, ~4 ms each, too much for the thread that also has to draw them.
import QRCode from 'qrcode';

self.onmessage = (e: MessageEvent<{ i: number; text: string }[]>) => {
  const out = e.data.map(({ i, text }) => {
    const m = QRCode.create(text, { errorCorrectionLevel: 'L' }).modules;
    return { i, size: m.size, data: m.data as Uint8Array };
  });
  postMessage(out, out.map((o) => o.data.buffer as ArrayBuffer));
};
