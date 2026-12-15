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
const index = ref(-1); // last frame sent; n and up are mixed (fountain) frames
const fps = ref(8);
const big = ref(true);
const packed = ref<number>(); // gzipped size, when the file compresses
// QR codes shown at once: 1, or a 2×2 grid (the scanner reads every code in a camera frame).
// 4 by default when each code can still be big enough to read (~3 px a module); see draw().
const codes = ref<1 | 4>(Math.min(innerWidth, innerHeight) >= 700 ? 4 : 1);
const canvas = ref<HTMLCanvasElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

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

// Re-split the file whenever it or the mode changes: QR frames carry 600-byte chunks, sound bursts 84.
watch([file, mode], async () => {
  stopSound();
  stopListening();
  acked.value = new Set();
  index.value = -1;
  const e = file.value
    ? await encode(bytes.value, file.value.name, file.value.type, mode.value === 'sound' ? SOUND_CHUNK : CHUNK)
    : { frames: [] };
  frames.value = e.frames;
  extra = 'extra' in e ? e.extra : () => '';
  packed.value = e.packed;
});

// --- QR loop ---

// Fit the QR code in the viewport: page padding on the sides, header + info + controls above and below.
function qrSize() {
  // everything that isn't the QR code: header, page padding, and the section around the canvas (measured, since controls wrap)
  const c = canvas.value!;
  const others = (document.querySelector('header')?.offsetHeight ?? 0) + 32 + (c.closest('section')!.offsetHeight - c.offsetHeight);
  const fit = Math.min(document.documentElement.clientWidth - 32, innerHeight - others - 8, 720);
  return Math.max(160, Math.floor(big.value ? fit : fit * 0.6));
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
  index.value < frames.value.length ? `${what} ${index.value + 1} / ${frames.value.length}` : `Mixed ${what.toLowerCase()} ${index.value - frames.value.length + 1}`;
const frameText = (i: number) => (i < frames.value.length ? frames.value[i] : extra(i));

const cell = document.createElement('canvas');
const GAP = 16; // white space between grid codes, on top of each code's own 2-module margin

function draw() {
  const n = frames.value.length;
  const c = canvas.value;
  if (!c || !n || allAcked.value) return;
  // the next few frames (no repeats: fewer when fewer chunks are left to send)
  const want = Math.min(codes.value, acked.value.size ? n - acked.value.size : n < 2 ? 1 : codes.value);
  const shown = Array.from({ length: want }, next);
  const size = qrSize();
  if (codes.value === 1) {
    QRCode.toCanvas(c, frameText(shown[0]), { errorCorrectionLevel: 'L', margin: 2, width: size });
    return;
  }
  const w = Math.floor((size - GAP) / 2);
  c.width = c.height = size;
  c.style.width = c.style.height = size + 'px';
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  shown.forEach((k, i) => {
    QRCode.toCanvas(cell, frameText(k), { errorCorrectionLevel: 'L', margin: 2, width: w });
    g.drawImage(cell, (i % 2) * (w + GAP), Math.floor(i / 2) * (w + GAP), w, w);
  });
}

watch([frames, fps, big, mode, codes], () => {
  clearInterval(timer);
  if (frames.value.length && mode.value !== 'sound') timer = setInterval(draw, 1000 / fps.value);
});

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
    const wave = tx(frameText(next()));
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
  const [, id, , n] = frames.value[0].split('|');
  try {
    unlisten = await listen(
      (text) => {
        const have = readAck(text, id, Number(n));
        if (!have) return;
        acksHeard.value++;
        acked.value = new Set([...acked.value, ...have]);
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
  const [, id, , n] = frames.value[0].split('|');
  const missing = readCode(typedCode.value, id, Number(n));
  if (typeof missing === 'string') {
    codeError.value = missing;
    return;
  }
  codeError.value = '';
  acked.value = new Set(frames.value.map((_, k) => k).filter((k) => !missing.includes(k)));
  index.value = (missing[0] ?? 0) - 1;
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
  clearInterval(timer);
  stopSound();
  stopListening();
  actx?.close();
});

const kb = (n: number) => (n < 1024 ? `${Math.round(n)} B` : (n / 1024).toFixed(1) + ' KB');
const duration = (s: number) => (s < 90 ? `${Math.ceil(s)} s` : `${Math.round(s / 60)} min`);
const loopSec = () =>
  mode.value !== 'sound' ? (frames.value.length - acked.value.size) / fps.value / codes.value : frames.value.length * ((burstSec.value || 3.8) + GAP_MS / 1000);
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
      <span class="text-center text-sm">QR: best under a few hundred KB (5–20 KB/s) · Sound: tiny files only (~9 B/s)</span>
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
      <canvas ref="canvas" class="max-w-full rounded-lg bg-white" />
      <p v-if="acked.size && mode !== 'duplex'" class="text-sm text-amber-300">
        Sending only the {{ remaining }} chunk{{ remaining === 1 ? '' : 's' }} the phone is missing
      </p>
      <div class="flex w-full flex-wrap items-center justify-center gap-4 text-sm text-zinc-400">
        <span>{{ frameLabel('Frame') }}</span>
        <button
          v-if="frames.length > 1"
          class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700"
          title="Several codes at once are faster; one big code is easier for an old phone to read"
          @click="codes = codes === 1 ? 4 : 1"
        >
          {{ codes === 1 ? '4 codes at once' : '1 code at a time' }}
        </button>
        <label class="flex items-center gap-2">
          Speed
          <input v-model.number="fps" type="range" min="2" max="20" class="accent-zinc-300" />
          {{ fps }} fps
        </label>
        <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" @click="big = !big">
          {{ big ? 'Smaller' : 'Bigger' }}
        </button>
        <button class="rounded-md bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700" @click="clear">Another file</button>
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
