// Frame text: ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>
// The chunks split one stream: [meta length: u16][meta JSON {name, type, size, sha, z?}][body].
// The body is the file, gzipped when that makes it at least 10% smaller (meta.z = gzipped length);
// size and sha are always of the original file.
// Putting the meta in the stream keeps every frame the same size, whatever the chunk size
// (QR codes take 600-byte chunks; sound bursts top out at 140 characters).
export const MAGIC = 'ES1';
export const CHUNK = 600; // bytes per QR frame, keeps the QR code around version 20 (ECC L)

export type Meta = { name: string; type: string; size: number; sha: string; z?: number };
export type Encoded = {
  /** The plain chunks, frame 0 to n-1. */
  frames: string[];
  /** Mixed ("fountain") frame i, for any i >= n: the XOR of a random set of chunks, picked by mixOf(id, i, n). */
  extra: (i: number) => string;
  /** gzipped body length, when compressed */
  packed?: number;
};

// Fountain frames. After one pass of the plain chunks, the sender sends endless mixed frames, each the XOR of a random
// set of chunks. The receiver solves for the chunks it missed (GF(2) elimination, below), so nearly every mixed frame
// fills a gap whichever chunks were missed, and nothing has to come round again.
// ponytail: at most 256 chunks a mix (128 on average); for big files with few chunks missing, many mixes miss them all (still far
// shorter than a loop). Raise it, or switch to a degree distribution (LT/RaptorQ), if that tail matters.
const MAX_MIX = 256;

/** The chunks mixed into frame i (i >= n): the same on both sides, from the file id and i. */
export function mixOf(id: string, i: number, n: number): number[] {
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
  const d = 1 + Math.floor(rnd() * Math.min(n, MAX_MIX));
  const cols = new Set<number>();
  while (cols.size < d) cols.add(Math.floor(rnd() * n));
  return [...cols];
}

/** a ^= b, over b's length (a shorter b, the last chunk, counts as zero-padded) */
const xor = (a: Uint8Array, b: Uint8Array) => {
  for (let k = 0; k < b.length; k++) a[k] ^= b[k];
};

// Column sets as bitsets
const lowest = (w: Uint32Array) => {
  for (let k = 0; k < w.length; k++) if (w[k]) return k * 32 + 31 - Math.clz32(w[k] & -w[k]);
  return -1;
};
const only = (w: Uint32Array, c: number) => w.every((x, k) => x === (k === c >> 5 ? (1 << (c & 31)) >>> 0 : 0));
const has = (w: Uint32Array, c: number) => (w[c >> 5] >>> (c & 31)) & 1;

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

export async function encode(file: Uint8Array, name: string, type: string, chunk = CHUNK): Promise<Encoded> {
  const sha = await sha256(file);
  const zipped = await gzip(file);
  const packed = zipped && zipped.length < file.length * 0.9 ? zipped.length : undefined; // photos, zips, video: no gain
  const meta = new TextEncoder().encode(JSON.stringify({ name, type, size: file.length, sha, z: packed } satisfies Meta));
  const head = new Uint8Array(2);
  new DataView(head.buffer).setUint16(0, meta.length);
  const stream = concat([head, meta, packed ? zipped! : file]);
  const id = sha.slice(0, 8);
  const n = Math.ceil(stream.length / chunk);
  const parts = Array.from({ length: n }, (_, i) => stream.subarray(i * chunk, (i + 1) * chunk));
  const frames = parts.map((p, i) => `${MAGIC}|${id}|${i}|${n}|${toB64(p)}`);
  const extra = (i: number) => {
    const data = new Uint8Array(chunk);
    for (const c of mixOf(id, i, n)) xor(data, parts[c]);
    return `${MAGIC}|${id}|${i}|${n}|${toB64(data)}`;
  };
  return { frames, extra, packed };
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

  /** Mixed frames not solved yet, by pivot (their lowest unknown chunk). They hold only unknown chunks. */
  #rows = new Map<number, { cols: Uint32Array; data: Uint8Array }>();
  #used = new Set<number>(); // mixed frames already taken in
  #size = 0; // chunk size, from the first mixed frame

  /** Chunks known plus mixed frames held: the receiver is done when this reaches n. */
  get rank() {
    return this.chunks.size + this.#rows.size;
  }

  /** Bytes received so far, counting held mixed frames as a chunk each. */
  get received() {
    let b = this.#rows.size * this.#size;
    for (const c of this.chunks.values()) b += c.length;
    return b;
  }

  /** Feed one scanned or heard frame. Returns true if it told the receiver something new. */
  add(text: string): boolean {
    const [magic, id, i, nStr, payload] = text.split('|');
    const n = Number(nStr);
    const k = Number(i);
    if (magic !== MAGIC || payload === undefined || !Number.isInteger(n) || n < 1 || !/^[0-9a-f]{8}$/.test(id)) return false;
    if (this.id && (id !== this.id || n !== this.n)) return false; // another file: ignore until reset
    if (!Number.isInteger(k) || k < 0 || k > 2 ** 31 || this.chunks.has(k) || this.#used.has(k)) return false;
    let data: Uint8Array;
    try {
      data = fromB64(payload);
    } catch {
      return false; // bad base64
    }
    if (k >= n && (n < 2 || (this.#size && data.length !== this.#size))) return false;
    this.id = id;
    this.n = n;
    if (k < n) {
      this.#learn(k, data);
      return true;
    }
    if (this.done) return false;
    this.#size = data.length;
    this.#used.add(k);
    const before = this.rank;
    const cols = new Uint32Array(Math.ceil(n / 32));
    for (const c of mixOf(id, k, n)) {
      const known = this.chunks.get(c);
      if (known) xor(data, known);
      else cols[c >> 5] |= 1 << (c & 31);
    }
    const solved = this.#reduce(cols, data);
    if (solved) this.#learn(...solved);
    return this.rank > before;
  }

  /** Eliminate held rows from a new one. Stores it, or returns [chunk, data] if it comes down to one chunk. */
  #reduce(cols: Uint32Array, data: Uint8Array): [number, Uint8Array] | undefined {
    for (;;) {
      const p = lowest(cols);
      if (p < 0) return; // nothing new in it
      const row = this.#rows.get(p);
      if (!row) {
        if (only(cols, p)) return [p, data];
        this.#rows.set(p, { cols, data });
        return;
      }
      for (let w = 0; w < cols.length; w++) cols[w] ^= row.cols[w]; // clears p; only adds chunks after it
      xor(data, row.data);
    }
  }

  /** A chunk is known: take it out of every held row, which can solve more, and so on. */
  #learn(c0: number, d0: Uint8Array) {
    const queue: [number, Uint8Array][] = [[c0, d0]];
    while (queue.length) {
      const [c, data] = queue.pop()!;
      if (this.chunks.has(c)) continue;
      this.chunks.set(c, data);
      for (const [p, row] of [...this.#rows]) {
        if (!has(row.cols, c)) continue;
        this.#rows.delete(p);
        row.cols[c >> 5] &= ~(1 << (c & 31));
        xor(row.data, data);
        const solved = this.#reduce(row.cols, row.data);
        if (solved) queue.push(solved);
      }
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
    let max = 0;
    for (const c of this.chunks.values()) max = Math.max(max, c.length);
    return this.n * max;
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
