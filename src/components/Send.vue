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
const index = ref(0);
const fps = ref(8);
const big = ref(true);
const canvas = ref<HTMLCanvasElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

async function pick(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) await load(f);
}

async function load(f: File) {
  bytes.value = new Uint8Array(await f.arrayBuffer());
  file.value = f;
}

// Drag and drop: the whole page is the drop target, so a near miss doesn't make the browser open the file instead.
// Only while no file is being sent; dropping during a transfer is ignored.
const dragging = ref(false);
const onDragOver = (e: DragEvent) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  dragging.value = !file.value;
};
const onDragLeave = (e: DragEvent) => {
  if (!e.relatedTarget) dragging.value = false; // left the window, not just moved between elements
};
const onDrop = (e: DragEvent) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  dragging.value = false;
  const f = e.dataTransfer.files[0];
  if (f && !file.value) load(f);
};
addEventListener('dragover', onDragOver);
addEventListener('dragleave', onDragLeave);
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
  index.value = 0;
  frames.value = file.value
    ? await encode(bytes.value, file.value.name, file.value.type, mode.value === 'sound' ? SOUND_CHUNK : CHUNK)
    : [];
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

function draw() {
  const n = frames.value.length;
  if (!canvas.value || !n || allAcked.value) return;
  // next frame the phone hasn't acked (in qr mode nothing is acked, so this is just the next frame)
  do index.value = (index.value + 1) % n;
  while (acked.value.has(index.value));
  QRCode.toCanvas(canvas.value, frames.value[index.value], { errorCorrectionLevel: 'L', margin: 2, width: qrSize() });
}

watch([frames, fps, big, mode], () => {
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
    const wave = tx(frames.value[index.value]);
    burstSec.value ||= wave.length / actx.sampleRate;
    const burst = playWave(actx, wave);
    src = burst.src;
    await burst.done;
    await new Promise((r) => setTimeout(r, GAP_MS));
    if (playing.value && me === run) {
      // next burst the phone hasn't got (all of them, unless a code or ack said otherwise)
      do index.value = (index.value + 1) % frames.value.length;
      while (acked.value.has(index.value) && acked.value.size < frames.value.length);
    }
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
  index.value = missing[0];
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
  removeEventListener('dragover', onDragOver);
  removeEventListener('dragleave', onDragLeave);
  removeEventListener('drop', onDrop);
  clearInterval(timer);
  stopSound();
  stopListening();
  actx?.close();
});

const kb = (n: number) => (n < 1024 ? `${Math.round(n)} B` : (n / 1024).toFixed(1) + ' KB');
const duration = (s: number) => (s < 90 ? `${Math.ceil(s)} s` : `${Math.round(s / 60)} min`);
const loopSec = () =>
  mode.value !== 'sound' ? (frames.value.length - acked.value.size) / fps.value : frames.value.length * ((burstSec.value || 3.8) + GAP_MS / 1000);
const tab = (on: boolean) => `rounded-md px-3 py-1.5 ${on ? 'bg-zinc-200 text-zinc-900' : 'bg-zinc-800 hover:bg-zinc-700'}`;
</script>

<template>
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
      <span class="text-center text-sm">QR: best under a few hundred KB (5–10 KB/s) · Sound: tiny files only (~9 B/s)</span>
      <input type="file" class="sr-only" @change="pick" />
    </label>
  </section>

  <section v-else class="flex flex-col items-center gap-4">
    <div class="w-full text-sm text-zinc-400">
      <div class="flex flex-col gap-x-4 sm:flex-row sm:justify-between">
        <span class="min-w-0 truncate text-zinc-200">{{ file.name }}</span>
        <span>{{ kb(file.size) }} · {{ frames.length }} frames · ~{{ duration(loopSec()) }} per loop</span>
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
        <span>Frame {{ index + 1 }} / {{ frames.length }}</span>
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
        <div class="text-sm text-zinc-400">Burst {{ index + 1 }} / {{ frames.length }}</div>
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
