// Data over sound with ggwave (FSK + error correction, wasm bundled in the JS).
// One frame = one sound burst. ggwave carries at most 140 bytes per burst, so sound uses small chunks:
// 84 bytes -> 112 base64 chars + header "ES1|xxxxxxxx|99999|99999|" (25) = 137.
import factory from 'ggwave';

export const SOUND_CHUNK = 84;
const PROTOCOL = 'GGWAVE_PROTOCOL_AUDIBLE_FASTEST';
const VOLUME = 25; // 0-100

let loaded: Promise<any> | undefined;
const load = () => (loaded ??= factory({ print: () => {}, printErr: () => {} })); // silence its printf logging
const instances = new Map<number, number>();

async function setup(sampleRate: number) {
  const g = await load();
  if (!instances.has(sampleRate)) {
    const p = g.getDefaultParameters();
    p.sampleRateInp = sampleRate;
    p.sampleRateOut = sampleRate;
    instances.set(sampleRate, g.init(p));
  }
  return { g, inst: instances.get(sampleRate)! };
}

/** Returns text -> mono float samples at `sampleRate`. */
export async function soundTx(sampleRate: number) {
  const { g, inst } = await setup(sampleRate);
  return (text: string) => {
    const v: Int8Array = g.encode(inst, text, g.ProtocolId[PROTOCOL], VOLUME); // view into wasm memory: copy it
    return new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  };
}

/** Play one burst. `done` resolves when it ends; `src.stop()` cuts it short. */
export function playWave(ctx: AudioContext, wave: Float32Array) {
  const buf = ctx.createBuffer(1, wave.length, ctx.sampleRate);
  buf.copyToChannel(wave, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  const done = new Promise<void>((r) => (src.onended = () => r()));
  src.start();
  return { src, done };
}

/**
 * Listen on the mic and call onText for every decoded burst. Returns a function that stops listening.
 * Call it from a click: the AudioContext is created before the first await, as browsers require.
 */
export async function listen(onText: (text: string) => void, onLevel?: (rms: number) => void) {
  const ctx = new AudioContext();
  let stream: MediaStream | undefined;
  try {
    // Raw audio: echo cancellation and noise suppression would eat the tones.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    const hear = await soundRx(ctx.sampleRate);
    const proc = ctx.createScriptProcessor(1024, 1, 1); // ponytail: deprecated but universal; AudioWorklet if it ever goes
    proc.onaudioprocess = (e) => {
      const samples = e.inputBuffer.getChannelData(0);
      onLevel?.(Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length));
      const text = hear(samples);
      if (text) onText(text);
    };
    ctx.createMediaStreamSource(stream).connect(proc);
    proc.connect(ctx.destination); // a ScriptProcessor only runs while connected to the output
    await ctx.resume();
    return () => {
      proc.onaudioprocess = null;
      stream!.getTracks().forEach((t) => t.stop());
      ctx.close();
    };
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    ctx.close();
    throw e;
  }
}

/** Returns a feeder: give it mic samples, it returns a decoded frame when a burst completes. */
export async function soundRx(sampleRate: number) {
  const { g, inst } = await setup(sampleRate);
  const dec = new TextDecoder();
  return (samples: Float32Array): string | null => {
    const r: Int8Array = g.decode(inst, new Int8Array(samples.slice().buffer));
    return r.length ? dec.decode(r) : null;
  };
}
