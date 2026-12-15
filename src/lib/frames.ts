// Frame text, two forms:
//   QR codes: ES3:<FILE ID>:<chunk index>:<chunk count>:<block size>:<base45 chunk>. Every character is in the QR
//     alphanumeric set, 5.5 bits each, so a version 20 code carries 800 bytes instead of 600 as Base64 (which forces
//     8-bit byte mode). Mixed frames mix chunks within one block (see mixOf).
//   Sound:    ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>. A burst is limited in characters, not bits,
//     and Base64 is fewer characters a byte (4/3 against Base45's 3/2). Mixed frames mix across the whole file.
// The receiver reads both, and the older ES2:<FILE ID>:<i>:<n>:<base45> (whole-file mixing).
// The chunks split one stream: [meta length: u16][meta JSON {name, type, size, sha, z?}][body].
// The body is the file, gzipped when that makes it at least 10% smaller (meta.z = gzipped length);
// size and sha are always of the original file.
// Putting the meta in the stream keeps every frame the same size, whatever the chunk size
// (QR codes take 800-byte chunks; sound bursts top out at 140 characters).
export const MAGIC = 'ES1';
export const MAGIC45 = 'ES3';
export const CHUNK = 800; // bytes per QR frame: a version 20 code (ECC L), with a 6-digit frame number
/** Chunks per block for mixed QR frames (~1.6 MB). Bigger blocks waste fewer frames on finished blocks; smaller ones
 *  are cheaper to solve. Solving cost grows with block size squared, not file size. `pnpm benchmark` compares sizes. */
export const BLOCK = 2048;

// Base45 (RFC 9285): 2 bytes -> 3 characters, a last odd byte -> 2.
const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
export function toB45(b: Uint8Array) {
  let s = '';
  for (let k = 0; k < b.length; k += 2) {
    let x = k + 1 < b.length ? b[k] * 256 + b[k + 1] : b[k];
    s += B45[x % 45];
    x = Math.floor(x / 45);
    s += B45[x % 45];
    if (k + 1 < b.length) s += B45[Math.floor(x / 45)];
  }
  return s;
}
export function fromB45(s: string) {
  if (s.length % 3 === 1) throw new Error('bad base45');
  const out = new Uint8Array(Math.floor(s.length / 3) * 2 + (s.length % 3 ? 1 : 0));
  const v = (c: string) => {
    const x = B45.indexOf(c);
    if (x < 0) throw new Error('bad base45');
    return x;
  };
  let o = 0;
  for (let k = 0; k < s.length; k += 3) {
    if (k + 2 < s.length) {
      const x = v(s[k]) + v(s[k + 1]) * 45 + v(s[k + 2]) * 2025;
      if (x > 65535) throw new Error('bad base45');
      out[o++] = x >> 8;
      out[o++] = x & 255;
    } else {
      const x = v(s[k]) + v(s[k + 1]) * 45;
      if (x > 255) throw new Error('bad base45');
      out[o++] = x;
    }
  }
  return out;
}

/** A frame's header in any form, or null. The payload is decoded later, only if the frame is new.
 *  block: chunks per mixing block, 0 for whole-file mixing (ES1, ES2). */
function parseFrame(text: string): { id: string; k: number; n: number; block: number; payload: () => Uint8Array } | null {
  let m: RegExpMatchArray | null;
  if ((m = text.match(/^ES3:([0-9A-F]{8}):(\d{1,10}):(\d{1,10}):(\d{1,6}):/))) {
    const rest = text.slice(m[0].length);
    return { id: m[1].toLowerCase(), k: Number(m[2]), n: Number(m[3]), block: Number(m[4]), payload: () => fromB45(rest) };
  }
  if ((m = text.match(/^ES2:([0-9A-F]{8}):(\d{1,10}):(\d{1,10}):/))) {
    const rest = text.slice(m[0].length);
    return { id: m[1].toLowerCase(), k: Number(m[2]), n: Number(m[3]), block: 0, payload: () => fromB45(rest) };
  }
  if ((m = text.match(/^ES1\|([0-9a-f]{8})\|(\d{1,10})\|(\d{1,10})\|/))) {
    const rest = text.slice(m[0].length);
    return { id: m[1], k: Number(m[2]), n: Number(m[3]), block: 0, payload: () => fromB64(rest) };
  }
  return null;
}

export type Meta = { name: string; type: string; size: number; sha: string; z?: number };
export type Encoded = {
  /** Transfer id (8 hex digits: SHA-256 of the file's hash, chunk size and frame form) and chunk count. */
  id: string;
  n: number;
  /** The plain chunks, frame 0 to n-1. */
  frames: string[];
  /** The order to send the plain chunks in: interleaved across blocks (one from each block in turn), so a phone that
   *  joins late or loses a stretch of frames misses a little of every block, not all of a few (mixed frames cycle
   *  through every block, and those for blocks the phone already has are wasted). */
  order: number[];
  /** Mixed ("fountain") frame i, for any i >= n: the XOR of a random set of chunks, picked by mixOf. */
  extra: (i: number) => string;
  /** gzipped body length, when compressed */
  packed?: number;
};

// Fountain frames. After one pass of the plain chunks, the sender sends endless mixed frames, each the XOR of a random
// set of chunks. The receiver solves for the chunks it missed (GF(2) elimination, below), so nearly every mixed frame
// fills a gap whichever chunks were missed, and nothing has to come round again.
// Blocks: the chunks are split into blocks of `block` chunks, and mixed frame i mixes only within block (i - n) mod
// (block count), so the sender cycles through the blocks. The receiver solves each block on its own: whole-file mixing
// made each frame cost (rows held) × (file's chunk count), which on a 25 MB file under loss took minutes.
// ponytail: at most 256 chunks a mix (128 on average); for big files with few chunks missing, many mixes miss them all (still far
// shorter than a loop). Raise it, or switch to a degree distribution (LT/RaptorQ), if that tail matters.
const MAX_MIX = 256;

// The n chunks split into ceil(n / block) blocks of equal size (the first n % count one chunk bigger), so no short
// last block finishes early and wastes its turns.
const split = (n: number, block: number) => {
  const count = Math.ceil(n / block);
  return { count, q: Math.floor(n / count), rem: n % count };
};
const range = (b: number, n: number, block: number) => {
  const { q, rem } = split(n, block);
  return { b, base: b * q + Math.min(b, rem), size: q + (b < rem ? 1 : 0) };
};

/** Which block mixed frame i (i >= n) belongs to, and that block's first chunk and chunk count. */
export function blockOf(i: number, n: number, block: number) {
  return range((i - n) % split(n, block).count, n, block);
}

/** The block that chunk k is in. */
function chunkBlock(k: number, n: number, block: number) {
  const { q, rem } = split(n, block);
  return range(k < rem * (q + 1) ? Math.floor(k / (q + 1)) : rem + Math.floor((k - rem * (q + 1)) / q), n, block);
}

/** The chunks mixed into frame i (i >= n), as indices within its block: the same on both sides, from the file id and
 *  i. block = n mixes across the whole file. */
export function mixOf(id: string, i: number, n: number, block = n): number[] {
  const { size } = blockOf(i, n, block);
  let s = (parseInt(id, 16) ^ Math.imul(i, 0x9e3779b9)) >>> 0;
  const rnd = () => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // a random count, 1 to min(n, MAX_MIX): a fixed count can't solve everything (an even count always mixes an even number)
  const d = 1 + Math.floor(rnd() * Math.min(size, MAX_MIX));
  const cols = new Set<number>();
  while (cols.size < d) cols.add(Math.floor(rnd() * size));
  return [...cols];
}

/** a ^= b, over b's length (a shorter b, the last chunk, counts as zero-padded). 4 bytes at a time when aligned. */
const xor = (a: Uint8Array, b: Uint8Array) => {
  let k = 0;
  if (!(a.byteOffset & 3) && !(b.byteOffset & 3)) {
    const n4 = b.length >> 2;
    const a32 = new Uint32Array(a.buffer, a.byteOffset, n4);
    const b32 = new Uint32Array(b.buffer, b.byteOffset, n4);
    for (; k < n4; k++) a32[k] ^= b32[k];
    k *= 4;
  }
  for (; k < b.length; k++) a[k] ^= b[k];
};

// Column sets as bitsets
const lowest = (w: Uint32Array) => {
  for (let k = 0; k < w.length; k++) if (w[k]) return k * 32 + 31 - Math.clz32(w[k] & -w[k]);
  return -1;
};
const only = (w: Uint32Array, c: number) => w.every((x, k) => x === (k === c >> 5 ? (1 << (c & 31)) >>> 0 : 0));
const has = (w: Uint32Array, c: number) => (w[c >> 5] >>> (c & 31)) & 1;
const bits = (w: Uint32Array) => {
  const out: number[] = [];
  for (let k = 0; k < w.length; k++) for (let x = w[k]; x; x &= x - 1) out.push(k * 32 + 31 - Math.clz32(x & -x));
  return out;
};

const toB64 = (b: Uint8Array) => {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function sha256(bytes: Uint8Array) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...h].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

// Native gzip (CompressionStream: Chrome 80+, Safari 16.4+, Firefox 113+, Node 18+).
async function gzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
}

/** Gunzip, refusing to produce more than `limit` bytes (a tiny malicious body could expand to gigabytes). */
async function gunzip(bytes: Uint8Array, limit: number): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') throw new Error("This browser can't unzip the file");
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) throw new Error('too big');
      parts.push(value);
    }
  } catch {
    reader.cancel().catch(() => {});
    throw new Error('Checksum mismatch');
  }
  return concat(parts);
}

/** Split a file into frames: QR form (Base45, block mixing) by default, sound form (Base64) with b45 false. */
export async function encode(file: Uint8Array, name: string, type: string, chunk = CHUNK, b45 = true, block = BLOCK): Promise<Encoded> {
  const sha = await sha256(file);
  const zipped = await gzip(file);
  const packed = zipped && zipped.length < file.length * 0.9 ? zipped.length : undefined; // photos, zips, video: no gain
  const meta = new TextEncoder().encode(JSON.stringify({ name, type, size: file.length, sha, z: packed } satisfies Meta));
  const head = new Uint8Array(2);
  new DataView(head.buffer).setUint16(0, meta.length);
  const stream = concat([head, meta, packed ? zipped! : file]);
  // Transfer id: the file's hash with the chunk size and frame form folded in, so the same file sent with other
  // settings is a different transfer, which the receiver keeps apart like any other file.
  const id = (await sha256(new TextEncoder().encode(`${sha}:${chunk}:${b45 ? `${MAGIC45}:${block}` : MAGIC}`))).slice(0, 8);
  const n = Math.ceil(stream.length / chunk);
  const parts = Array.from({ length: n }, (_, i) => stream.subarray(i * chunk, (i + 1) * chunk));
  const frame = (i: number, p: Uint8Array) =>
    b45 ? `${MAGIC45}:${id.toUpperCase()}:${i}:${n}:${block}:${toB45(p)}` : `${MAGIC}|${id}|${i}|${n}|${toB64(p)}`;
  const frames = parts.map((p, i) => frame(i, p));
  const mixBlock = b45 ? block : n;
  const order: number[] = [];
  const { count } = split(n, mixBlock);
  for (let j = 0; order.length < n; j++)
    for (let b = 0; b < count; b++) {
      const r = range(b, n, mixBlock);
      if (j < r.size) order.push(r.base + j);
    }
  const extra = (i: number) => {
    const data = new Uint8Array(chunk);
    const { base } = blockOf(i, n, mixBlock);
    for (const c of mixOf(id, i, n, mixBlock)) xor(data, parts[base + c]);
    return frame(i, data);
  };
  return { id, n, frames, order, extra, packed };
}

// Acks (two-way mode): the receiver beeps back EA1|<file id>|<start>|<base64 bitmap>.
// 720 bits = 90 bytes = 120 base64 chars; with the header that's at most 139, under ggwave's 140 per burst.
export const ACK_MAGIC = 'EA1';
const ACK_BITS = 720;

/** Chunk indices an ack says the receiver has, or null if it isn't an ack for this file. */
export function readAck(text: string, id: string, n: number): number[] | null {
  const [magic, ackId, s, b64] = text.split('|');
  const start = Number(s);
  if (magic !== ACK_MAGIC || ackId !== id || b64 === undefined || !Number.isInteger(start) || start < 0) return null;
  let bits: Uint8Array;
  try {
    bits = fromB64(b64);
  } catch {
    return null;
  }
  const have: number[] = [];
  for (let k = 0; k < Math.min(start, n); k++) have.push(k);
  for (let k = 0; k < bits.length * 8 && start + k < n; k++) if ((bits[k >> 3] >> (k & 7)) & 1) have.push(start + k);
  return have;
}

export class Receiver {
  id = '';
  n = 0;
  chunks = new Map<number, Uint8Array>();
  #meta?: Meta;
  /** Bytes of the stream before the file starts (length + meta JSON); known once meta is. */
  headLen = 0;

  /** Mixed frames not solved yet, per block, by pivot (columns and pivots are chunk indices within the block), kept
   *  fully reduced: a row holds its pivot, no other row's pivot, and no known chunk. So solving is spread over the
   *  transfer: each frame costs at most one pass over its block's rows, and a row is solved as soon as it comes down to
   *  its pivot (a back-substitution saved for the end froze phones for seconds). */
  #blocks = new Map<number, Map<number, { cols: Uint32Array; data: Uint8Array }>>();
  #held = 0; // rows in all blocks
  #block = 0; // chunks per block: from the frames, or n for whole-file mixing
  #used = new Set<number>(); // mixed frames already taken in
  #size = 0; // chunk size, from the first mixed frame

  #chunkBytes = 0; // running totals, so progress doesn't walk every chunk on every frame
  #maxLen = 0;
  /** For the speed summary: plain chunks taken from plain frames, and time spent taking frames in. */
  plain = 0;
  work = 0;

  /** Chunks known plus mixed frames held: the receiver is done when this reaches n. */
  get rank() {
    return this.chunks.size + this.#held;
  }

  /** Mixed frames taken in (each one either held or used to solve chunks). */
  get mixed() {
    return this.#used.size;
  }

  /** Bytes received so far, counting held mixed frames as a chunk each. */
  get received() {
    return this.#chunkBytes + this.#held * this.#size;
  }

  #put(k: number, data: Uint8Array) {
    this.chunks.set(k, data);
    this.#chunkBytes += data.length;
    this.#maxLen = Math.max(this.#maxLen, data.length);
  }

  /** Feed one scanned or heard frame. Returns true if it told the receiver something new. */
  add(text: string): boolean {
    const t0 = performance.now();
    try {
      return this.#add(text);
    } finally {
      this.work += performance.now() - t0;
    }
  }

  #add(text: string): boolean {
    const f = parseFrame(text);
    if (!f || f.n < 1 || f.k > 2 ** 31) return false;
    const { id, k, n } = f;
    const block = f.block || n;
    if (this.id && (id !== this.id || n !== this.n || block !== this.#block)) return false; // another file: ignore until reset
    if (block < 1) return false;
    if (this.chunks.has(k) || this.#used.has(k)) return false; // a repeat: skip decoding the payload
    if (k >= n && this.done) return false;
    let data: Uint8Array;
    try {
      data = f.payload();
    } catch {
      return false; // bad base45 / base64
    }
    if (k >= n && (n < 2 || (this.#size && data.length !== this.#size))) return false;
    this.id = id;
    this.n = n;
    this.#block = block;
    if (k < n) {
      this.plain++;
      this.#known(k, data);
      return true;
    }
    this.#size = data.length;
    this.#used.add(k);
    const before = this.rank;
    const { b, base, size } = blockOf(k, n, block);
    const cols = new Uint32Array(Math.ceil(size / 32));
    for (const c of mixOf(id, k, n, block)) {
      const known = this.chunks.get(base + c);
      if (known) xor(data, known);
      else cols[c >> 5] |= 1 << (c & 31);
    }
    this.#insert(b, cols, data);
    return this.rank > before;
  }

  #rowsOf(b: number) {
    let rows = this.#blocks.get(b);
    if (!rows) this.#blocks.set(b, (rows = new Map()));
    return rows;
  }

  /** Take in a row of block b's unknown chunks: reduce it by the held rows, then make its pivot vanish from them. */
  #insert(b: number, cols: Uint32Array, data: Uint8Array) {
    const rows = this.#rowsOf(b);
    const { base } = range(b, this.n, this.#block);
    for (const p of bits(cols)) {
      const row = rows.get(p);
      if (!row) continue;
      for (let w = 0; w < cols.length; w++) cols[w] ^= row.cols[w]; // clears p, adds only chunks no row pivots on
      xor(data, row.data);
    }
    const q = lowest(cols);
    if (q < 0) return; // nothing new in it
    if (only(cols, q)) return this.#known(base + q, data);
    const touched: number[] = [];
    for (const [p, row] of rows) {
      if (!has(row.cols, q)) continue;
      for (let w = 0; w < cols.length; w++) row.cols[w] ^= cols[w];
      xor(row.data, data);
      touched.push(p);
    }
    rows.set(q, { cols, data });
    this.#held++;
    for (const p of touched) {
      const row = rows.get(p)!;
      if (only(row.cols, p)) {
        rows.delete(p);
        this.#held--;
        this.#put(base + p, row.data); // no other row holds p (it's a pivot), so nothing else to update
      }
    }
  }

  /** A chunk is known (a plain frame, or solved): take it out of the held rows. */
  #known(k: number, data: Uint8Array) {
    if (this.chunks.has(k)) return;
    this.#put(k, data);
    const { b, base } = chunkBlock(k, this.n, this.#block);
    const rows = this.#blocks.get(b);
    if (!rows) return; // nothing held in this block
    const c = k - base;
    const own = rows.get(c);
    if (own) {
      rows.delete(c);
      this.#held--;
    }
    for (const [p, row] of [...rows]) {
      if (!has(row.cols, c)) continue;
      row.cols[c >> 5] &= ~(1 << (c & 31));
      xor(row.data, data);
      if (only(row.cols, p)) {
        rows.delete(p);
        this.#held--;
        this.#put(base + p, row.data);
      }
    }
    if (own) {
      // the row that pivoted on c still ties its other chunks together: keep that as a new row
      own.cols[c >> 5] &= ~(1 << (c & 31));
      xor(own.data, data);
      this.#insert(b, own.cols, own.data);
    }
  }

  /** The file's name, type, size and hash, once the leading chunks that hold it have arrived. */
  get meta(): Meta | undefined {
    if (this.#meta) return this.#meta;
    const prefix: Uint8Array[] = [];
    for (let k = 0; this.chunks.has(k); k++) prefix.push(this.chunks.get(k)!);
    const head = concat(prefix);
    if (head.length < 2) return;
    const len = new DataView(head.buffer).getUint16(0);
    if (head.length < 2 + len) return;
    try {
      const meta = JSON.parse(new TextDecoder().decode(head.subarray(2, 2 + len)));
      const ok = typeof meta.name === 'string' && typeof meta.sha === 'string' && Number.isInteger(meta.size);
      if (ok && (meta.z === undefined || Number.isInteger(meta.z))) {
        this.#meta = meta;
        this.headLen = 2 + len;
      }
    } catch {
      /* corrupt meta: stays undefined, file() will fail */
    }
    return this.#meta;
  }

  /** Rough total size before the meta arrives: chunk count × largest chunk seen. */
  get approxSize() {
    return this.n * Math.max(this.#maxLen, this.#size);
  }

  get done() {
    return this.n > 0 && this.chunks.size === this.n && !!this.meta;
  }

  /** What we have, for the sender: every chunk before `start`, then a bitmap of the next ACK_BITS. Fits one sound burst. */
  ack(): string {
    let start = 0;
    while (start < this.n && this.chunks.has(start)) start++;
    const bits = new Uint8Array(Math.ceil(Math.min(ACK_BITS, this.n - start) / 8));
    for (let k = 0; k < bits.length * 8; k++) if (this.chunks.has(start + k)) bits[k >> 3] |= 1 << (k & 7);
    return `${ACK_MAGIC}|${this.id}|${start}|${toB64(bits)}`;
  }

  /** Rebuild the file (unzipping if it was sent gzipped) and check its size and SHA-256. Throws if they don't match. */
  async file(): Promise<File> {
    const meta = this.meta;
    if (!meta) throw new Error('Missing file details');
    const stream = concat(Array.from({ length: this.n }, (_, k) => this.chunks.get(k)!));
    const len = new DataView(stream.buffer).getUint16(0);
    // a last chunk solved from mixed frames comes zero-padded to the chunk size: cut the body to its stated length
    let bytes = stream.slice(2 + len, 2 + len + (meta.z ?? meta.size));
    if (meta.z !== undefined) {
      if (bytes.length !== meta.z) throw new Error('Checksum mismatch');
      bytes = await gunzip(bytes, meta.size);
    }
    if (bytes.length !== meta.size || (await sha256(bytes)) !== meta.sha) throw new Error('Checksum mismatch');
    return new File([bytes], meta.name, { type: meta.type || 'application/octet-stream' });
  }
}
