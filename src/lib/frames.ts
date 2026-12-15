// Frame text: ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>
// The chunks split one stream: [meta length: u16][meta JSON {name, type, size, sha}][file bytes].
// Putting the meta in the stream keeps every frame the same size, whatever the chunk size
// (QR codes take 600-byte chunks; sound bursts top out at 140 characters).
export const MAGIC = 'ES1';
export const CHUNK = 600; // bytes per QR frame, keeps the QR code around version 20 (ECC L)

export type Meta = { name: string; type: string; size: number; sha: string };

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

export async function encode(file: Uint8Array, name: string, type: string, chunk = CHUNK): Promise<string[]> {
  const sha = await sha256(file);
  const meta = new TextEncoder().encode(JSON.stringify({ name, type, size: file.length, sha } satisfies Meta));
  const head = new Uint8Array(2);
  new DataView(head.buffer).setUint16(0, meta.length);
  const stream = concat([head, meta, file]);
  const id = sha.slice(0, 8);
  const n = Math.ceil(stream.length / chunk);
  return Array.from({ length: n }, (_, i) => `${MAGIC}|${id}|${i}|${n}|${toB64(stream.subarray(i * chunk, (i + 1) * chunk))}`);
}

export class Receiver {
  id = '';
  n = 0;
  chunks = new Map<number, Uint8Array>();
  #meta?: Meta;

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
      if (typeof meta.name === 'string' && typeof meta.sha === 'string' && Number.isInteger(meta.size)) this.#meta = meta;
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

  /** Rebuild the file and check its size and SHA-256. Throws if they don't match. */
  async file(): Promise<File> {
    const meta = this.meta;
    if (!meta) throw new Error('Missing file details');
    const stream = concat(Array.from({ length: this.n }, (_, k) => this.chunks.get(k)!));
    const len = new DataView(stream.buffer).getUint16(0);
    const bytes = stream.slice(2 + len);
    if (bytes.length !== meta.size || (await sha256(bytes)) !== meta.sha) throw new Error('Checksum mismatch');
    return new File([bytes], meta.name, { type: meta.type || 'application/octet-stream' });
  }
}
