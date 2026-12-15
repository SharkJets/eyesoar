// Receiver benchmark, no camera: the sender's stream (one plain pass, then mixed frames) through a lossy channel into
// a Receiver. Deterministic (seeded), so runs compare. Reports frames needed past n and the receiver's own time,
// which on a phone is main-thread time. `pnpm benchmark [MB ...] [--blocks=256,1024,whole]` (default 6 10 25, 1024).
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { encode, Receiver, BLOCK, CHUNK } from '../src/lib/frames.ts';

const args = process.argv.slice(2);
const sizes = args.map(Number).filter(Boolean);
const blocks = (args.find((a) => a.startsWith('--blocks='))?.slice(9).split(',') ?? [String(BLOCK)]).map((b) =>
  b === 'whole' ? 999_999 : Number(b),
);

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Channel = { name: string; drop: (i: number, r: () => number) => boolean; join?: number; dup?: number };
const channels: Channel[] = [
  ...[0, 0.1, 0.25, 0.4, 0.6].map((p) => ({ name: `${p * 100}% loss`, drop: (_: number, r: () => number) => r() < p })),
  // bursts: 40 frames lost in every 200 (a hand moving, autofocus hunting)
  { name: 'bursts 20%', drop: (i: number) => i % 200 < 40 },
  { name: 'joins at 50%', drop: () => false, join: 0.5 },
  { name: '10% loss + repeats', drop: (_: number, r: () => number) => r() < 0.1, dup: 0.5 },
];

for (const mb of sizes.length ? sizes : [6, 10, 25]) {
  const bytes = new Uint8Array(randomBytes(mb * 1_000_000));
  for (const block of blocks) {
  const enc = await encode(bytes, 'b.bin', '', CHUNK, true, block);
  console.log(`\n${mb} MB, ${enc.n} chunks, ${block >= enc.n ? 'whole-file mixing' : `blocks of ${block}`}`);
  for (const ch of channels) {
    const r = rng(1);
    const rx = new Receiver();
    let sent = 0;
    let slowest = 0;
    for (let i = Math.floor((ch.join ?? 0) * enc.n); !rx.done; i++) {
      sent++;
      if (ch.drop(i, r)) continue;
      const text = i < enc.n ? enc.frames[enc.order[i]] : enc.extra(i);
      for (let k = r() < (ch.dup ?? 0) ? 2 : 1; k > 0; k--) {
        const t = performance.now();
        rx.add(text);
        slowest = Math.max(slowest, performance.now() - t);
      }
      assert.ok(sent < enc.n * 10, 'never finishes');
    }
    const t = performance.now();
    const file = await rx.file();
    const build = performance.now() - t;
    assert.ok(file, 'file rebuilt and checked');
    console.log(
      `  ${ch.name.padEnd(20)} sent ${sent} (${((100 * (sent - enc.n)) / enc.n).toFixed(1)}% over n) · ` +
        `mixed overhead ${rx.plain + rx.mixed - enc.n} · receiver ${Math.round(rx.work)} ms (slowest frame ${slowest.toFixed(1)} ms) · rebuild ${Math.round(build)} ms`,
    );
  }
  }
}
