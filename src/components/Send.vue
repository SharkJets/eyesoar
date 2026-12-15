<script setup lang="ts">
import { ref, shallowRef, watch, onUnmounted } from 'vue';
import QRCode from 'qrcode';
import { encode, CHUNK } from '../lib/frames.ts';
import { soundTx, SOUND_CHUNK } from '../lib/sound.ts';

const WARN_BYTES = 1024 * 1024;
const SOUND_WARN_BYTES = 4 * 1024; // ~9 B/s: 4 KB is already several minutes
const GAP_MS = 300; // silence between sound bursts

const file = ref<File | null>(null);
const bytes = shallowRef<Uint8Array>(new Uint8Array());
const mode = ref<'qr' | 'sound'>('qr');
const frames = ref<string[]>([]);
const index = ref(0);
const fps = ref(8);
const big = ref(true);
const canvas = ref<HTMLCanvasElement | null>(null);
let timer: ReturnType<typeof setInterval> | undefined;

async function pick(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  bytes.value = new Uint8Array(await f.arrayBuffer());
  file.value = f;
}

function clear() {
  stopSound();
  file.value = null;
}

// Re-split the file whenever it or the mode changes: QR frames carry 600-byte chunks, sound bursts 84.
watch([file, mode], async () => {
  stopSound();
  index.value = 0;
  frames.value = file.value
    ? await encode(bytes.value, file.value.name, file.value.type, mode.value === 'qr' ? CHUNK : SOUND_CHUNK)
    : [];
});

// --- QR loop ---

// Fit the QR code in the viewport: page padding on the sides, header + info + controls above and below.
function qrSize() {
  const fit = Math.min(document.documentElement.clientWidth - 32, innerHeight - 280, 720);
  return Math.max(160, Math.floor(big.value ? fit : fit * 0.6));
}

function draw() {
  if (!canvas.value || !frames.value.length) return;
  index.value = (index.value + 1) % frames.value.length;
  QRCode.toCanvas(canvas.value, frames.value[index.value], { errorCorrectionLevel: 'L', margin: 2, width: qrSize() });
}

watch([frames, fps, big, mode], () => {
  clearInterval(timer);
  if (frames.value.length && mode.value === 'qr') timer = setInterval(draw, 1000 / fps.value);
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
    const buf = actx.createBuffer(1, wave.length, actx.sampleRate);
    buf.copyToChannel(wave, 0);
    burstSec.value ||= wave.length / actx.sampleRate;
    src = actx.createBufferSource();
    src.buffer = buf;
    src.connect(actx.destination);
    await new Promise((done) => {
      src!.onended = done;
      src!.start();
    });
    await new Promise((r) => setTimeout(r, GAP_MS));
    if (playing.value && me === run) index.value = (index.value + 1) % frames.value.length;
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

onUnmounted(() => {
  clearInterval(timer);
  stopSound();
  actx?.close();
});

const kb = (n: number) => (n / 1024).toFixed(1) + ' KB';
const duration = (s: number) => (s < 90 ? `${Math.ceil(s)} s` : `${Math.round(s / 60)} min`);
const loopSec = () =>
  mode.value === 'qr' ? frames.value.length / fps.value : frames.value.length * ((burstSec.value || 3.8) + GAP_MS / 1000);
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
      class="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-zinc-700 p-12 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
    >
      <span class="text-lg">Choose a file</span>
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
    </div>

    <template v-if="mode === 'qr'">
      <canvas ref="canvas" class="max-w-full rounded-lg bg-white" />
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
  </section>
</template>
