// Round-trip checks, no camera or mic: split a buffer into frames, receive them shuffled with repeats, rebuild.
// Then the same through sound: frames -> ggwave audio -> decoder -> file.
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { encode, Receiver, CHUNK, readAck, toB45, fromB45 } from '../src/lib/frames.ts';
import QRCode from 'qrcode';
import { SOUND_CHUNK, soundTx, soundRx } from '../src/lib/sound.ts';
import { missingCode, readCode, MAX_CODE_MISSING } from '../src/lib/words.ts';

const longName = 'a|b ' + 'x'.repeat(150) + '.bin'; // pipes and a long name must survive

for (const chunk of [CHUNK, SOUND_CHUNK]) {
  for (const size of [0, 1, 600, 5000]) {
    const bytes = crypto.getRandomValues(new Uint8Array(size));
    const { frames } = await encode(bytes, longName, 'application/x-test', chunk, chunk === CHUNK);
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
  // Base45 (RFC 9285 examples), every byte value, odd lengths; junk is refused.
  assert.equal(toB45(new TextEncoder().encode('AB')), 'BB8');
  assert.equal(toB45(new TextEncoder().encode('Hello!!')), '%69 VD92EX0');
  const all = Uint8Array.from({ length: 513 }, (_, k) => (k * 151) & 255);
  for (const len of [0, 1, 2, 3, 512, 513]) assert.deepEqual(fromB45(toB45(all.subarray(0, len))), all.subarray(0, len));
  assert.deepEqual(fromB45(toB45(new Uint8Array([255, 255]))), new Uint8Array([255, 255]));
  for (const bad of ['A', 'GGW', 'abc', 'ZZ']) assert.throws(() => fromB45(bad), /base45/, bad);

  // A full QR frame, with a big frame number, stays a version 20 code in alphanumeric mode.
  const { frames, extra } = await encode(randomBytes(CHUNK * 3), 'q', '');
  for (const f of [frames[0], extra(123456)]) {
    const q = QRCode.create(f, { errorCorrectionLevel: 'L' });
    assert.ok(q.version <= 20, `QR version ${q.version}`);
    assert.deepEqual(q.segments.map((x: { mode: { id: string } }) => x.mode.id), ['Alphanumeric']);
  }
  // Old (Base64) frames are still read.
  const old = await encode(randomBytes(3000), 'old.bin', '', 600, false);
  const ro = new Receiver();
  for (const f of old.frames) ro.add(f);
  assert.ok(ro.done);
}

{
  // Fountain: miss some plain chunks (or all of them), then mixed frames fill the gaps; count how many it took.
  // block: chunks per mixing block (small ones split these test files into several blocks, the last one short).
  // es2: rewrite the frames into the old ES2 form (whole-file mixing), which receivers still read.
  const trial = async (size: number, chunk: number, keep: number, seed: number, block?: number, es2 = false) => {
    const bytes = randomBytes(size);
    const enc = await encode(bytes, 'f.bin', '', chunk, chunk === CHUNK, block);
    const toEs2 = (f: string) => f.replace(/^ES3:(\w+):(\d+):(\d+):\d+:/, 'ES2:$1:$2:$3:');
    const frames = es2 ? enc.frames.map(toEs2) : enc.frames;
    const extra = es2 ? (i: number) => toEs2(enc.extra(i)) : enc.extra;
    const n = frames.length;
    const r = new Receiver();
    let rnd = seed;
    const lucky = (p: number) => ((rnd = (rnd * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) < p;
    for (const f of frames) if (lucky(keep)) r.add(f);
    const missing = n - r.chunks.size;
    let mixed = 0;
    for (let i = n; !r.done; i++) {
      assert.ok(i < n * 20 + 50, `stuck: n ${n}, missing ${missing}, rank ${r.rank}`);
      if (!lucky(Math.max(keep, 0.7))) continue; // the camera misses mixed frames too
      r.add(extra(i));
      mixed++;
    }
    const out = new Uint8Array(await (await r.file()).arrayBuffer());
    assert.deepEqual(out, new Uint8Array(bytes), `fountain round trip: size ${size}, keep ${keep}`);
    return { n, missing, mixed };
  };
  const worst: string[] = [];
  const cases: [number, number, number, number?, boolean?][] = [
    [1200, CHUNK, 0.5],
    [40_000, CHUNK, 0.7],
    [40_000, CHUNK, 0.95],
    [40_000, CHUNK, 0],
    [3000, SOUND_CHUNK, 0.6],
    [40_000, CHUNK, 0.7, 16], // 4 blocks, the last of 3 chunks
    [40_000, CHUNK, 0, 16],
    [40_000, CHUNK, 0.5, 1], // blocks of one chunk: mixed frames are plain chunks again
    [40_000, CHUNK, 0.7, 999_999, true], // old ES2 frames, whole-file mixing
  ];
  for (const [size, chunk, keep, block, es2] of cases) {
    let extraSum = 0, missSum = 0, n = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const t = await trial(size, chunk, keep, seed, block, es2);
      extraSum += t.mixed - t.missing;
      missSum += t.missing;
      n = t.n;
    }
    worst.push(`n ${n} keep ${keep}${block ? ` block ${block}` : ''}${es2 ? ' ES2' : ''}: ${(missSum / 20).toFixed(1)} missed, ${(extraSum / 20).toFixed(1)} extra mixed frames caught`);
  }
  console.log('fountain ok:\n  ' + worst.join('\n  '));

  // Big file, nothing but mixed frames (a phone that started late): decoding must stay quick.
  const t0 = performance.now();
  const big = await trial(600_000, CHUNK, 0, 7);
  console.log(`fountain big: ${big.n} chunks from ${big.mixed} mixed frames, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
}

{
  // Compression: text gets gzipped and comes back identical; random bytes are sent as they are.
  const text = new TextEncoder().encode('the quick brown fox jumps over the lazy dog\n'.repeat(400));
  const zipped = await encode(text, 'fox.txt', 'text/plain');
  assert.ok(zipped.packed && zipped.packed < text.length / 10, `text compresses (${zipped.packed} of ${text.length})`);
  const rz = new Receiver();
  for (const f of zipped.frames) rz.add(f);
  assert.equal(rz.meta?.z, zipped.packed);
  assert.deepEqual(new Uint8Array(await (await rz.file()).arrayBuffer()), text);

  const noise = crypto.getRandomValues(new Uint8Array(4000));
  assert.equal((await encode(noise, 'n', '')).packed, undefined, 'random bytes are not gzipped');

  // A zip bomb (meta claims a small size, the body expands to much more) is refused, not unpacked.
  const big = new Uint8Array(5_000_000);
  const bomb = (await encode(big, 'bomb', '')).frames.map((f) => f); // 5 MB of zeros, gzipped to a few KB
  const rb = new Receiver();
  for (const f of bomb) rb.add(f);
  (rb.meta as { size: number }).size = 1000; // a sender lying about the size
  await assert.rejects(rb.file(), /Checksum/);
}

{
  const r = new Receiver();
  for (const f of (await encode(crypto.getRandomValues(new Uint8Array(2000)), 'x', '')).frames) r.add(f);
  r.chunks.set(r.n - 1, new Uint8Array([1])); // corrupt the last chunk
  await assert.rejects(r.file(), /Checksum/);
}

{
  // Acks: report exactly what the receiver has (within the window), fit one burst, ignore other files.
  for (const n of [1, 7, 700, 3000]) {
    const { frames } = await encode(randomBytes(n * CHUNK - 200), 'f', ''); // random: won't gzip
    assert.equal(frames.length, n);
    const r = new Receiver();
    const kept = frames.filter((_, k) => k !== 2 && k % 3 !== 1); // a gap at 1 or 2, then scattered gaps
    for (const f of kept) r.add(f);
    const ack = r.ack();
    assert.ok(ack.length <= 140, `ack fits one burst (n=${n}, ${ack.length} chars)`);
    const have = new Set(readAck(ack, r.id, n));
    const start = Number(ack.split('|')[2]);
    for (let k = 0; k < n; k++) {
      if (k < start + 720) assert.equal(have.has(k), r.chunks.has(k), `ack bit ${k} (n=${n})`);
      else assert.equal(have.has(k), false, 'nothing claimed past the window');
    }
    assert.equal(readAck(ack, 'other-id', n), null);
  }
  const all = new Receiver();
  for (const f of (await encode(new Uint8Array(1500), 'f', '')).frames) all.add(f);
  assert.equal(readAck(all.ack(), all.id, all.n)!.length, all.n, 'a complete receiver acks everything');
}

{
  // Word codes: missing chunks -> words -> back, by full word or 3-letter prefix; wrong file and junk rejected.
  for (const n of [5, 256, 257, 3000]) {
    const missing = [0, n - 1, Math.floor(n / 2)].filter((k, i, a) => a.indexOf(k) === i).sort((a, b) => a - b);
    const code = missingCode('a7f00000', n, (k) => !missing.includes(k))!;
    assert.equal(code.split('-').length, 1 + missing.length * (n <= 256 ? 1 : 2), code);
    assert.deepEqual(readCode(code, 'a7f00000', n), missing);
    assert.deepEqual(readCode(code.split('-').map((w) => w.slice(0, 3).toUpperCase()).join(' '), 'a7f00000', n), missing);
    assert.equal(typeof readCode(code, 'b8000000', n), 'string', 'other file rejected');
  }
  assert.equal(missingCode('a7', 20, () => true), null, 'nothing missing: no code');
  assert.equal(missingCode('a7', 20, (k) => k < 20 - MAX_CODE_MISSING - 1), null, 'too many missing: no code');
  assert.equal(typeof readCode('coyote-zzz', 'a7', 20), 'string');
}

{
  const rate = 48000;
  const bytes = new TextEncoder().encode('hello over sound '.repeat(8));
  const { frames } = await encode(bytes, 'hi.txt', 'text/plain', SOUND_CHUNK, false);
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
