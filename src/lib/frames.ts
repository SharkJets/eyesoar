// Frame text: ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>
// The chunks split one stream: [meta length: u16][meta JSON {name, type, size, sha, z?}][body].
// The body is the file, gzipped when that makes it at least 10% smaller (meta.z = gzipped length);
// size and sha are always of the original file.
// Putting the meta in the stream keeps every frame the same size, whatever the chunk size
// (QR codes take 600-byte chunks; sound bursts top out at 140 characters).
export const MAGIC = 'ES1';
export const CHUNK = 600; // bytes per QR frame, keeps the QR code around version 20 (ECC L)

export type Meta = { name: string; type: string; size: number; sha: string; z?: number };
export type Encoded = { frames: string[]; /** gzipped body length, when compressed */ packed?: number };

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
  const frames = Array.from({ length: n }, (_, i) => `${MAGIC}|${id}|${i}|${n}|${toB64(stream.subarray(i * chunk, (i + 1) * chunk))}`);
  return { frames, packed };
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

  /** Feed one scanned or heard frame. Returns true if it added a new chunk. */
  add(text: string): boolean {
    const [magic, id, i, nStr, payload] = text.split('|');
    const n = Number(nStr);
    const k = Number(i);
    if (magic !== MAGIC || payload === undefined || !Number.isInteger(n) || n < 1) return false;
    if (this.id && (id !== this.id || n !== this.n)) return false; // another file: ignore until reset
    if (!Number.isInteger(k) || k < 0 || k >= n || this.chunks.has(k)) return false;
    try {
      this.chunks.set(k, fromB64(payload));
    } catch {
      return false; // bad base64
    }
    this.id = id;
    this.n = n;
    return true;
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
    let bytes = stream.slice(2 + len);
    if (meta.z !== undefined) {
      if (bytes.length !== meta.z) throw new Error('Checksum mismatch');
      bytes = await gunzip(bytes, meta.size);
    }
    if (bytes.length !== meta.size || (await sha256(bytes)) !== meta.sha) throw new Error('Checksum mismatch');
    return new File([bytes], meta.name, { type: meta.type || 'application/octet-stream' });
  }
}
