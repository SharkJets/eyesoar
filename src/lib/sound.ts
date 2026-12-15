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

/** Returns a feeder: give it mic samples, it returns a decoded frame when a burst completes. */
export async function soundRx(sampleRate: number) {
  const { g, inst } = await setup(sampleRate);
  const dec = new TextDecoder();
  return (samples: Float32Array): string | null => {
    const r: Int8Array = g.decode(inst, new Int8Array(samples.slice().buffer));
    return r.length ? dec.decode(r) : null;
  };
}
