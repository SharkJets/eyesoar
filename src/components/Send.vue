<script setup lang="ts">
import { ref, shallowRef, computed, watch, onUnmounted } from 'vue';
import QRCode from 'qrcode';
import { encode, readAck, CHUNK } from '../lib/frames.ts';
import { soundTx, playWave, listen, SOUND_CHUNK } from '../lib/sound.ts';
import { readCode } from '../lib/words.ts';

const WARN_BYTES = 1024 * 1024;
const SOUND_WARN_BYTES = 4 * 1024; // ~9 B/s: 4 KB is already several minutes
const GAP_MS = 300; // silence between sound bursts

const file = ref<File | null>(null);
const bytes = shallowRef<Uint8Array>(new Uint8Array());
// qr: loop QR codes · sound: play bursts · duplex: loop QR codes, hear the phone's beeped acks, skip what it has
const mode = ref<'qr' | 'sound' | 'duplex'>('qr');
const frames = ref<string[]>([]);
let extra: (i: number) => string = () => '';
let order: number[] = []; // plain chunks in sending order (encode: interleaved across blocks)
let fileId = '';
const index = ref(-1); // last frame planned; n and up are mixed (fountain) frames
const shown = ref(-1); // last frame on screen
const fps = ref(30); // updates a second wanted; the screen's refresh rate decides what's possible (see hold)
const big = ref(true);
const packed = ref<number>(); // gzipped size, when the file compresses
// QR codes shown at once, as columns × rows (the scanner reads every code in a camera frame).
// 2×2 by default when each code can still be big enough to read (~3 px a module), one code on small screens.
const cols = ref(Math.min(innerWidth, innerHeight) >= 700 ? 2 : 1);
const rows = ref(cols.value);
const perScreen = computed(() => cols.value * rows.value);
const GRIDS = [[1, 1], [2, 2], [3, 2], [4, 2], [3, 3]] as const;
// Starting points for testing on a real phone (plan.md). Wide grids need the phone held sideways.
const PRESETS = [
  { name: 'Compatibility', grid: [1, 1], fps: 8 },
  { name: 'Standard', grid: [2, 2], fps: 12 },
  { name: 'Fast', grid: [3, 2], fps: 15 },
  { name: 'Performance', grid: [4, 2], fps: 20 },
  { name: 'Experimental', grid: [4, 2], fps: 30 },
] as const;
function preset(p: (typeof PRESETS)[number]) {
  [cols.value, rows.value] = p.grid;
  fps.value = p.fps;
}
const canvas = ref<HTMLCanvasElement | null>(null);
const stage = ref<HTMLElement | null>(null);

async function pick(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) await load(f);
}

const loadError = ref('');
async function load(f: File) {
  loadError.value = '';
  try {
    bytes.value = new Uint8Array(await f.arrayBuffer());
  } catch {
    loadError.value = `Couldn't read "${f.name}". Folders can't be sent; zip them first.`;
    return;
  }
  file.value = f;
}

// Drag and drop: the whole page is the drop target, so a near miss doesn't make the browser open the file instead.
// Dropping while a file is being sent replaces it.
const dragging = ref(false);
let dragEnd: ReturnType<typeof setTimeout> | undefined;
// Array.from: older Safari gives a DOMStringList, which has no .includes
const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
const onDragOver = (e: DragEvent) => {
  // dragenter and dragover both have to be cancelled for the page to accept the drop
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer!.dropEffect = 'copy';
  dragging.value = true;
  // dragover repeats every ~50 ms while a file is over the page; when it stops, the drag left or was cancelled.
  // (dragleave fires on every move between child elements, so it can't be trusted for this.)
  clearTimeout(dragEnd);
  dragEnd = setTimeout(() => (dragging.value = false), 200);
};
const onDrop = (e: DragEvent) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  clearTimeout(dragEnd);
  dragging.value = false;
  const f = e.dataTransfer!.files[0];
  if (f) load(f);
};
addEventListener('dragenter', onDragOver);
addEventListener('dragover', onDragOver);
addEventListener('drop', onDrop);

function clear() {
  stopSound();
  stopListening();
  file.value = null;
}

// The home page's "how it works" section (index.astro) steps aside while a file is being sent.
watch(file, (f) => {
  const about = document.getElementById('about');
  if (about) about.hidden = !!f;
});

// Re-split the file whenever it or the mode changes: QR frames carry 800-byte chunks, sound bursts 84.
watch([file, mode], async () => {
  stopSound();
  stopListening();
  acked.value = new Set();
  index.value = -1;
  const e = file.value
    ? await encode(bytes.value, file.value.name, file.value.type, ...(mode.value === 'sound' ? [SOUND_CHUNK, false] as const : [CHUNK, true] as const))
    : { id: '', frames: [], order: [] };
  fileId = e.id;
  order = e.order;
  frames.value = e.frames;
  extra = 'extra' in e ? e.extra : () => '';
  packed.value = e.packed;
});

// --- QR loop ---

// Room for the codes: the viewport minus the header, page padding and the controls around the canvas (measured,
// since controls wrap); capped at 720 px except in fullscreen, which gets the whole screen.
function room(): [number, number] {
  if (full.value) return [innerWidth, innerHeight];
  const c = canvas.value!;
  const others = (document.querySelector('header')?.offsetHeight ?? 0) + 32 + (c.closest('section')!.offsetHeight - c.offsetHeight);
  const k = big.value ? 1 : 0.6;
  const cap = 720 * Math.max(cols.value, rows.value);
  return [Math.min(document.documentElement.clientWidth - 32, cap) * k, Math.min(innerHeight - others - 8, 720) * k];
}

// What to send next. One pass of the plain chunks, then endless mixed frames: each fills a gap on the phone,
// whichever chunks it missed. Once the phone has said what it has (Two-way acks, or a typed code), just the chunks
// it's missing, in a loop.
function next(): number {
  const n = frames.value.length;
  if (acked.value.size && acked.value.size < n) {
    do index.value = (index.value + 1) % n;
    while (acked.value.has(index.value));
  } else index.value = n < 2 ? 0 : index.value + 1;
  return index.value;
}
const frameLabel = (what: string) =>
  shown.value < frames.value.length ? `${what} ${shown.value + 1} / ${frames.value.length}` : `Mixed ${what.toLowerCase()} ${shown.value - frames.value.length + 1}`;
// Steps (index, queue, shown) count through the first pass, then the mixed frames; once acks are in, a step is the
// chunk itself. (Changes to acks replan, so a step never changes meaning while queued.)
const frameText = (s: number) => {
  const i = !acked.value.size && s < order.length ? order[s] : s;
  return i < frames.value.length ? frames.value[i] : extra(i);
};

// Codes are built ahead of time by two workers (src/lib/qr.worker.ts): `queue` is the frames planned next, `ready`
// their module matrices as they come back. A frame due before its matrix is ready is built here instead.
type Matrix = { size: number; data: Uint8Array };
const builders = Array.from({ length: 2 }, () => new Worker(new URL('../lib/qr.worker.ts', import.meta.url), { type: 'module' }));
let queue: number[] = [];
const ready = new Map<number, Matrix>();
const asked = new Set<number>();
let builtHere = 0; // frames the workers didn't have ready in time
const late = ref(0); // ...in the last second (the first frames after a start or a settings change are expected)
let turn = 0;
for (const w of builders)
  w.onmessage = (e: MessageEvent<({ i: number } & Matrix)[]>) => {
    for (const m of e.data) if (asked.has(m.i)) ready.set(m.i, m);
  };
function plan() {
  // keep about half a second of frames planned and asked for
  const ahead = Math.max(8, Math.ceil(perScreen.value * fps.value * 0.5));
  const batch: { i: number; text: string }[] = [];
  while (queue.length < ahead && frames.value.length) {
    const i = next();
    queue.push(i);
    if (!asked.has(i)) {
      asked.add(i);
      batch.push({ i, text: frameText(i) });
    }
    if (frames.value.length < 2) break; // a one-frame file: nothing more to plan
  }
  if (batch.length) builders[turn++ % builders.length].postMessage(batch);
}
/** Forget the plan (the file, or what the phone is missing, changed): carry on from the frame on screen. */
function replan() {
  index.value = shown.value;
  queue = [];
  ready.clear();
  asked.clear();
}

const cell = document.createElement('canvas');
const GAP = 16; // white space between grid codes, on top of each code's own 2-module margin

function draw() {
  const n = frames.value.length;
  const c = canvas.value;
  if (!c || !n || allAcked.value) return;
  // the next few frames (no repeats: fewer when fewer chunks are left to send)
  const want = Math.min(perScreen.value, acked.value.size ? n - acked.value.size : n < 2 ? 1 : perScreen.value);
  if (queue.length < want) plan();
  const ids = queue.splice(0, want);
  if (!ids.length) return;
  shown.value = ids[ids.length - 1];
  // Canvas in device pixels, so codes are drawn at the screen's full resolution.
  const dpr = devicePixelRatio || 1;
  const [w, h] = room();
  const slot = Math.floor(Math.min((w - (cols.value - 1) * GAP) / cols.value, (h - (rows.value - 1) * GAP) / rows.value)) * dpr;
  const gap = GAP * dpr;
  c.width = cols.value * slot + (cols.value - 1) * gap;
  c.height = rows.value * slot + (rows.value - 1) * gap;
  c.style.width = c.width / dpr + 'px';
  c.style.height = c.height / dpr + 'px';
  const g = c.getContext('2d')!;
  g.imageSmoothingEnabled = false;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  ids.forEach((i, k) => {
    let m = ready.get(i);
    if (!m) {
      const q = QRCode.create(frameText(i), { errorCorrectionLevel: 'L' }).modules;
      m = { size: q.size, data: q.data };
      builtHere++;
    }
    ready.delete(i);
    asked.delete(i);
    const side = m.size + 4; // 2-module margin each side
    const img = new ImageData(side, side);
    img.data.fill(255);
    for (let y = 0; y < m.size; y++)
      for (let x = 0; x < m.size; x++)
        if (m.data[y * m.size + x]) {
          const o = ((y + 2) * side + x + 2) * 4;
          img.data[o] = img.data[o + 1] = img.data[o + 2] = 0;
        }
    cell.width = cell.height = side;
    cell.getContext('2d')!.putImageData(img, 0, 0);
    // Fill the slot, nearest-neighbour: some modules a pixel wider than others, which decoders don't mind. Snapping to
    // whole pixels per module shrank codes by up to a sixth, and size in the camera image matters more.
    const x = (k % cols.value) * (slot + gap);
    const y = Math.floor(k / cols.value) * (slot + gap);
    g.drawImage(cell, x, y, slot, slot);
  });
  plan();
}

// Display timing: each update stays up for a whole number of screen refreshes (`hold`), so every update is on
// screen equally long. (A timer let some show for one refresh and others for three, and the short ones got missed.)
const hz = ref(60); // this screen's refresh rate, measured
const hold = computed(() => Math.max(1, Math.round(hz.value / fps.value)));
const achieved = ref(0); // updates actually drawn in the last second
let raf = 0;
let since = 0;
let gaps: number[] = [];
let lastT = 0;
let draws = 0;
let drawsAt = 0;
function frameLoop(t: number) {
  raf = requestAnimationFrame(frameLoop);
  if (lastT) {
    gaps.push(t - lastT);
    if (gaps.length === 30) {
      const sorted = gaps.sort((a, b) => a - b);
      hz.value = Math.round(1000 / sorted[15]);
      gaps = [];
    }
  }
  lastT = t;
  if (++since >= hold.value) {
    since = 0;
    draw();
    draws++;
  }
  if (t - drawsAt >= 1000) {
    achieved.value = Math.round((draws * 1000) / (t - drawsAt || 1));
    late.value = builtHere;
    builtHere = 0;
    draws = 0;
    drawsAt = t;
  }
}
watch([frames, mode], () => {
  cancelAnimationFrame(raf);
  replan();
  shown.value = index.value = -1;
  if (frames.value.length && mode.value !== 'sound') raf = requestAnimationFrame(frameLoop);
});

// Fullscreen: just the codes, on the whole screen. Esc or a click leaves.
const full = ref(false);
const onFullscreen = () => (full.value = document.fullscreenElement === stage.value);
document.addEventListener('fullscreenchange', onFullscreen);
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else stage.value?.requestFullscreen().catch(() => {});
}

// --- Sound loop ---

const playing = ref(false);
const burstSec = ref(0); // length of one burst, measured from the first one played
let actx: AudioContext | undefined;
let src: AudioBufferSourceNode | undefined;
let run = 0; // a Stop then Play must not leave the old loop running

async function playSound() {
  actx ??= new AudioContext(); // created in the click: browsers only allow audio after a gesture
  await actx.resume();
  playing.value = true;
  const me = ++run;
  const tx = await soundTx(actx.sampleRate);
  while (playing.value && me === run && frames.value.length) {
    shown.value = next();
    const wave = tx(frameText(shown.value));
    burstSec.value ||= wave.length / actx.sampleRate;
    const burst = playWave(actx, wave);
    src = burst.src;
    await burst.done;
    await new Promise((r) => setTimeout(r, GAP_MS));
  }
}

function stopSound() {
  playing.value = false;
  run++;
  try {
    src?.stop();
  } catch {
    /* not started yet */
  }
}

// --- Two-way: acks from the phone ---

const acked = shallowRef(new Set<number>()); // chunks the phone says it has: not shown again
const listening = ref(false);
const acksHeard = ref(0);
const level = ref(0);
const listenError = ref('');
let unlisten: (() => void) | undefined;
const allAcked = computed(() => mode.value === 'duplex' && !!frames.value.length && acked.value.size === frames.value.length);

async function startListening() {
  listenError.value = '';
  const id = fileId, n = frames.value.length;
  try {
    unlisten = await listen(
      (text) => {
        const have = readAck(text, id, Number(n));
        if (!have) return;
        acksHeard.value++;
        acked.value = new Set([...acked.value, ...have]);
        replan();
        if (allAcked.value) stopListening();
      },
      (rms) => (level.value = rms),
    );
    listening.value = true;
  } catch (e) {
    listenError.value = window.isSecureContext
      ? `Couldn't start the microphone: ${(e as Error).message}`
      : 'The microphone needs HTTPS. Open this page over https://.';
  }
}

// Typed code from the phone (words naming the chunks it's missing): send only those from now on.
const typedCode = ref('');
const codeError = ref('');
function applyCode() {
  const id = fileId, n = frames.value.length;
  const missing = readCode(typedCode.value, id, Number(n));
  if (typeof missing === 'string') {
    codeError.value = missing;
    return;
  }
  codeError.value = '';
  acked.value = new Set(frames.value.map((_, k) => k).filter((k) => !missing.includes(k)));
  shown.value = (missing[0] ?? 0) - 1;
  replan();
  typedCode.value = '';
}
const remaining = computed(() => frames.value.length - acked.value.size);

function stopListening() {
  unlisten?.();
  unlisten = undefined;
  listening.value = false;
  level.value = 0;
}

onUnmounted(() => {
  removeEventListener('dragenter', onDragOver);
  removeEventListener('dragover', onDragOver);
  removeEventListener('drop', onDrop);
  clearTimeout(dragEnd);
  cancelAnimationFrame(raf);
  builders.forEach((w) => w.terminate());
  document.removeEventListener('fullscreenchange', onFullscreen);
  stopSound();
  stopListening();
  actx?.close();
});

const kb = (n: number) => (n < 1024 ? `${Math.round(n)} B` : (n / 1024).toFixed(1) + ' KB');
const duration = (s: number) => (s < 90 ? `${Math.ceil(s)} s` : `${Math.round(s / 60)} min`);
const loopSec = () =>
  mode.value !== 'sound' ? (frames.value.length - acked.value.size) / (hz.value / hold.value) / perScreen.value : frames.value.length * ((burstSec.value || 3.8) + GAP_MS / 1000);
const tab = (on: boolean) => `rounded-md px-3 py-1.5 ${on ? 'bg-zinc-200 text-zinc-900' : 'bg-zinc-800 hover:bg-zinc-700'}`;
</script>

<template>
  <!-- shown while a file is dragged over the page; pointer-events-none so it never swallows the drop -->
  <div
    v-if="dragging"
    class="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/80 p-6"
  >
    <div class="rounded-2xl border-2 border-dashed border-emerald-400 px-10 py-16 text-center text-lg text-emerald-200">
      {{ file ? 'Drop to send this file instead' : 'Drop the file to send it' }}
    </div>
  </div>

  <section v-if="!file" class="space-y-4">
    <h1 class="text-2xl font-semibold">Send a file</h1>
    <p class="text-zinc-400">
      The file stays on this device. It's sent as a loop of QR codes, or as sound; open <b>Scan</b> on the other device
      and point its camera at the screen, or let it listen.
    </p>
    <label
      class="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-12 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
      :class="dragging ? 'border-emerald-400 bg-emerald-950/40 text-emerald-200' : 'border-zinc-700'"
    >
      <span class="text-lg">{{ dragging ? 'Drop it here' : 'Choose a file or drop it here' }}</span>
      <span class="text-center text-sm">QR: best under a few MB (6–100 KB/s) · Sound: tiny files only (~9 B/s)</span>
      <input type="file" class="sr-only" @change="pick" />
    </label>
    <p v-if="loadError" class="text-red-400">{{ loadError }}</p>
  </section>

  <section v-else class="flex flex-col items-center gap-4">
    <div class="w-full text-sm text-zinc-400">
      <div class="flex flex-col gap-x-4 sm:flex-row sm:justify-between">
        <span class="min-w-0 truncate text-zinc-200">{{ file.name }}</span>
        <span
          >{{ kb(file.size) }}<template v-if="packed"> (zipped to {{ kb(packed) }})</template> · {{ frames.length }} frames ·
          ~{{ duration(loopSec()) }} a pass</span
        >
      </div>
      <p v-if="mode === 'qr' && file.size > WARN_BYTES" class="mt-2 text-amber-400">
        This file is large. A transfer may take several minutes.
      </p>
      <p v-if="mode === 'sound' && file.size > SOUND_WARN_BYTES" class="mt-2 text-amber-400">
        Sound is slow (about 9 bytes a second). This file will take a long time; QR is much faster.
      </p>
    </div>

    <div class="flex gap-2 text-sm">
      <button :class="tab(mode === 'qr')" @click="mode = 'qr'">QR codes</button>
      <button :class="tab(mode === 'sound')" @click="mode = 'sound'">Sound</button>
      <button :class="tab(mode === 'duplex')" @click="mode = 'duplex'">Two-way</button>
    </div>

    <div
      v-if="allAcked"
      class="flex aspect-square w-full max-w-64 flex-col items-center justify-center gap-2 rounded-xl bg-emerald-950 text-emerald-300"
    >
      <div class="text-5xl">✓</div>
      <div class="text-sm">The phone has every chunk</div>
    </div>

    <template v-else-if="mode !== 'sound'">
      <div v-if="mode === 'duplex'" class="flex w-full flex-wrap items-center justify-center gap-3 text-sm text-zinc-400">
        <button v-if="!listening" class="rounded-md bg-white px-3 py-1.5 font-medium text-zinc-900" @click="startListening">
          Listen for the phone
        </button>
        <button v-else class="rounded-md bg-zinc-800 px-3 py-1.5" @click="stopListening">Stop listening</button>
        <span>Phone has {{ acked.size }} / {{ frames.length }}</span>
        <span v-if="listening" class="flex items-center gap-2">
          🎙️
          <span class="inline-block h-1.5 w-16 overflow-hidden rounded bg-zinc-800">
            <span class="block h-full bg-sky-400" :style="{ width: Math.min(100, level * 400) + '%' }" />
          </span>
          {{ acksHeard }} acks
        </span>
        <span v-if="listenError" class="w-full text-center text-red-400">{{ listenError }}</span>
      </div>
      <div
        ref="stage"
        class="flex max-w-full items-center justify-center"
        :class="{ 'bg-white': full }"
        :title="full ? 'Click or press Esc to leave fullscreen' : ''"
        @click="full && toggleFullscreen()"
      >
        <canvas ref="canvas" class="max-w-full rounded-lg bg-white" />
      </div>
      <p v-if="acked.size && mode !== 'duplex'" class="text-sm text-amber-300">
        Sending only the {{ remaining }} chunk{{ remaining === 1 ? '' : 's' }} the phone is missing
      </p>
      <div class="flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm text-zinc-400">
        <span>{{ frameLabel('Frame') }}</span>
        <label v-if="frames.length > 1" class="flex items-center gap-2" title="Several codes at once are faster; one big code is easier for an old phone to read">
          Codes
          <select
            :value="`${cols}x${rows}`"
            class="rounded-md bg-zinc-800 px-2 py-1.5"
            @change="[cols, rows] = ($event.target as HTMLSelectElement).value.split('x').map(Number)"
          >
            <option v-for="[c, r] in GRIDS" :key="`${c}x${r}`" :value="`${c}x${r}`">{{ c === 1 ? '1' : `${c}×${r}` }}</option>
          </select>
        </label>
        <label class="flex items-center gap-2" title="Keep it at most half the phone's camera rate (15 for a 30 fps camera)">
          Speed
          <input v-model.number="fps" type="range" min="2" max="30" class="accent-zinc-300" />
          <span>{{ Math.round(hz / hold) }} fps<template v-if="achieved && achieved < hz / hold - 1"> ({{ achieved }} drawn)</template></span>
        </label>
        <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" @click="big = !big">
          {{ big ? 'Smaller' : 'Bigger' }}
        </button>
        <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" @click="toggleFullscreen">Fullscreen</button>
        <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" @click="clear">Another file</button>
      </div>
      <div v-if="frames.length > 1" class="flex w-full flex-wrap items-center justify-center gap-2 text-xs text-zinc-500">
        Presets:
        <button
          v-for="p in PRESETS"
          :key="p.name"
          class="rounded-md px-2 py-1"
          :class="cols === p.grid[0] && rows === p.grid[1] && fps === p.fps ? 'bg-zinc-200 text-zinc-900' : 'bg-zinc-900 hover:bg-zinc-800'"
          @click="preset(p)"
        >
          {{ p.name }} <span class="opacity-60">{{ p.grid[0] === 1 ? '1' : `${p.grid[0]}×${p.grid[1]}` }} · {{ p.fps }}</span>
        </button>
        <span v-if="late > perScreen" class="text-amber-400">· {{ late }} codes a second drawn late: this computer is slow for these settings</span>
      </div>
    </template>

    <template v-else>
      <div class="flex aspect-square w-full max-w-64 flex-col items-center justify-center gap-2 rounded-xl bg-zinc-900">
        <div class="text-5xl" :class="{ 'animate-pulse': playing }">{{ playing ? '🔊' : '🔈' }}</div>
        <div class="text-sm text-zinc-400">{{ frameLabel('Burst') }}</div>
      </div>
      <p class="text-center text-sm text-zinc-400">
        Turn the volume up and keep the phone close to the speaker. Scan → Microphone on the phone.
      </p>
      <div class="flex flex-wrap justify-center gap-2 text-sm">
        <button
          v-if="!playing"
          class="rounded-md bg-white px-4 py-2 font-medium text-zinc-900"
          :disabled="!frames.length"
          @click="playSound"
        >
          Play
        </button>
        <button v-else class="rounded-md bg-zinc-800 px-4 py-2" @click="stopSound">Stop</button>
        <button class="rounded-md bg-zinc-800 px-4 py-2 hover:bg-zinc-700" @click="clear">Another file</button>
      </div>
    </template>

    <form v-if="!allAcked && frames.length" class="flex w-full max-w-md flex-wrap gap-2 text-sm" @submit.prevent="applyCode">
      <input
        v-model="typedCode"
        placeholder="Phone's code, e.g. coyote-blue-angus"
        autocapitalize="off"
        autocomplete="off"
        spellcheck="false"
        class="min-w-0 flex-1 rounded-md bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100 placeholder:text-zinc-600"
      />
      <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" :disabled="!typedCode.trim()">Send only those</button>
      <span v-if="codeError" class="w-full text-red-400">{{ codeError }}</span>
    </form>
  </section>
</template>
