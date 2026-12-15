// Round-trip checks, no camera or mic: split a buffer into frames, receive them shuffled with repeats, rebuild.
// Then the same through sound: frames -> ggwave audio -> decoder -> file.
import assert from 'node:assert/strict';
import { encode, Receiver, CHUNK } from '../src/lib/frames.ts';
import { SOUND_CHUNK, soundTx, soundRx } from '../src/lib/sound.ts';

const longName = 'a|b ' + 'x'.repeat(150) + '.bin'; // pipes and a long name must survive

for (const chunk of [CHUNK, SOUND_CHUNK]) {
  for (const size of [0, 1, 600, 5000]) {
    const bytes = crypto.getRandomValues(new Uint8Array(size));
    const frames = await encode(bytes, longName, 'application/x-test', chunk);
    if (chunk === SOUND_CHUNK) assert.ok(frames.every((f) => f.length <= 140), 'sound frames fit one ggwave burst');

    const stranger = new Receiver();
    stranger.add('ES1|deadbeef|0|9|AAAA');
    stranger.add('junk');
    assert.equal(stranger.add(frames[0]), false, 'frames from another file are ignored');

    const r = new Receiver();
    for (const f of [...frames, ...frames].sort(() => Math.random() - 0.5)) r.add(f);
    assert.ok(r.done, `done: chunk ${chunk}, size ${size}`);
    assert.equal(r.meta?.size, size);
    const file = await r.file();
    assert.equal(file.name, longName);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  }
}

{
  const r = new Receiver();
  for (const f of await encode(new Uint8Array(2000), 'x', '')) r.add(f);
  r.chunks.set(r.n - 1, new Uint8Array([1])); // corrupt the last chunk
  await assert.rejects(r.file(), /Checksum/);
}

{
  const rate = 48000;
  const bytes = new TextEncoder().encode('hello over sound '.repeat(8));
  const frames = await encode(bytes, 'hi.txt', 'text/plain', SOUND_CHUNK);
  const tx = await soundTx(rate);
  const rx = await soundRx(rate);
  const r = new Receiver();
  let seconds = 0;
  for (const f of frames) {
    const wave = tx(f);
    seconds += wave.length / rate;
    // trailing silence so the decoder sees the end; whole 1024-sample blocks like a ScriptProcessor delivers
    const padded = new Float32Array(Math.ceil((wave.length + rate / 2) / 1024) * 1024);
    padded.set(wave);
    for (let o = 0; o < padded.length; o += 1024) {
      const heard = rx(padded.subarray(o, o + 1024));
      if (heard) r.add(heard);
    }
  }
  assert.ok(r.done, `sound loopback got ${r.chunks.size}/${r.n} frames`);
  assert.deepEqual(new Uint8Array(await (await r.file()).arrayBuffer()), bytes);
  console.log(`sound loopback ok: ${bytes.length} B in ${frames.length} bursts, ${seconds.toFixed(1)} s of audio (${(bytes.length / seconds).toFixed(1)} B/s)`);
}

console.log('check ok');
