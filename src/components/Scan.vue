<script setup lang="ts">
import { ref, shallowRef, computed, watch, onUnmounted } from 'vue';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { Receiver } from '../lib/frames.ts';
import { soundRx } from '../lib/sound.ts';

type Detector = { detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]> };

const mode = ref<'camera' | 'mic'>('camera');
const video = ref<HTMLVideoElement | null>(null);
const rx = shallowRef(new Receiver());
const tick = ref(0); // bumped on each new frame, since Receiver isn't reactive
const scanning = ref(false);
const error = ref('');
// Live status, so "nothing happens" can be told apart: camera not running / decoder failing / no QR seen.
const engine = ref('');
const looks = ref(0); // video frames / audio blocks handed to the decoder
const reads = ref(0); // QR codes or sound bursts decoded (ours or not)
const level = ref(0); // mic loudness (RMS), to show the mic hears something
const lastErr = ref('');
const result = ref<{ file: File; url: string } | null>(null);
let stream: MediaStream | undefined;
let raf = 0;
let actx: AudioContext | undefined;
let startedAt = 0; // time of the first new chunk
const took = ref(0); // seconds, set when done

// Native BarcodeDetector where it reads QR (Android Chrome, macOS), otherwise ZXing wasm served from this site.
async function makeDetector(): Promise<Detector> {
  const Native = (globalThis as any).BarcodeDetector;
  if (Native && (await Native.getSupportedFormats()).includes('qr_code')) {
    engine.value = 'native';
    return new Native({ formats: ['qr_code'] });
  }
  engine.value = 'zxing';
  const { BarcodeDetector, prepareZXingModule } = await import('barcode-detector/ponyfill');
  prepareZXingModule({ overrides: { locateFile: (p: string, prefix: string) => (p.endsWith('.wasm') ? wasmUrl : prefix + p) } });
  return new BarcodeDetector({ formats: ['qr_code'] });
}

async function start() {
  error.value = '';
  looks.value = reads.value = 0;
  lastErr.value = '';
  return mode.value === 'camera' ? startCamera() : startMic();
}

async function startCamera() {
  try {
    const detector = await makeDetector();
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    // Show the video before play(): iOS Safari won't start a display:none video.
    scanning.value = true;
    video.value!.srcObject = stream;
    await video.value!.play();
    loop(detector);
  } catch (e) {
    error.value = window.isSecureContext
      ? `Couldn't start the camera: ${(e as Error).message}`
      : 'The camera needs HTTPS. Open this page over https://.';
    stop();
  }
}

function loop(detector: Detector) {
  raf = requestAnimationFrame(async () => {
    if (!scanning.value) return;
    const v = video.value!;
    if (v.readyState >= 2 && v.videoWidth) {
      try {
        looks.value++;
        for (const code of await detector.detect(v)) onText(code.rawValue);
      } catch (e) {
        lastErr.value = String((e as Error)?.message ?? e); // shown on screen; keep scanning
      }
    }
    if (scanning.value) loop(detector); // finish() stops scanning
  });
}

async function startMic() {
  try {
    actx = new AudioContext(); // created in the click: browsers only allow audio after a gesture
    // Raw audio: echo cancellation and noise suppression would eat the tones.
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    engine.value = 'ggwave';
    const hear = await soundRx(actx.sampleRate);
    const proc = actx.createScriptProcessor(1024, 1, 1); // ponytail: deprecated but universal; AudioWorklet if it ever goes
    proc.onaudioprocess = (e) => {
      if (!scanning.value) return;
      const samples = e.inputBuffer.getChannelData(0);
      looks.value++;
      level.value = Math.sqrt(samples.reduce((s, x) => s + x * x, 0) / samples.length);
      const text = hear(samples);
      if (text) onText(text);
    };
    actx.createMediaStreamSource(stream).connect(proc);
    proc.connect(actx.destination); // a ScriptProcessor only runs while connected to the output
    await actx.resume();
    scanning.value = true;
  } catch (e) {
    error.value = window.isSecureContext
      ? `Couldn't start the microphone: ${(e as Error).message}`
      : 'The microphone needs HTTPS. Open this page over https://.';
    stop();
  }
}

/** One decoded QR code or sound burst. */
function onText(text: string) {
  reads.value++;
  if (rx.value.add(text)) {
    startedAt ||= performance.now();
    tick.value++;
  }
  if (rx.value.done) finish();
}

async function finish() {
  stop();
  try {
    const file = await rx.value.file();
    took.value = (performance.now() - startedAt) / 1000;
    result.value = { file, url: URL.createObjectURL(file) };
  } catch (e) {
    error.value = `${(e as Error).message}. Scan again.`;
    reset();
  }
}

function stop() {
  scanning.value = false;
  cancelAnimationFrame(raf);
  stream?.getTracks().forEach((t) => t.stop());
  stream = undefined;
  actx?.close();
  actx = undefined;
  level.value = 0;
}

// Switching between camera and mic starts a fresh transfer (the two use different chunk sizes).
watch(mode, () => {
  stop();
  reset();
});

function reset() {
  if (result.value) URL.revokeObjectURL(result.value.url);
  result.value = null;
  rx.value = new Receiver();
  startedAt = 0;
  tick.value++;
}

const canShare = computed(() => !!result.value && navigator.canShare?.({ files: [result.value.file] }));
const share = () => navigator.share({ files: [result.value!.file] }).catch(() => {});

const got = computed(() => (tick.value, rx.value.chunks.size));
const total = computed(() => (tick.value, rx.value.n));
const cells = computed(() => (tick.value, Array.from({ length: rx.value.n }, (_, k) => rx.value.chunks.has(k))));
const kb = (n: number) => (n / 1024).toFixed(1) + ' KB';
const rate = (n: number) => (n < 1024 ? `${Math.round(n)} B/s` : `${kb(n)}/s`);
const tab = (on: boolean) => `rounded-md px-3 py-1.5 ${on ? 'bg-zinc-200 text-zinc-900' : 'bg-zinc-800 hover:bg-zinc-700'}`;
const bytes = computed(() => (tick.value, [...rx.value.chunks.values()].reduce((s, c) => s + c.length, 0)));
// Recomputed on every decoder pass (looks), so the rate drops while no new chunks arrive.
const speed = computed(() => {
  const s = (looks.value, (performance.now() - startedAt) / 1000);
  return startedAt && s > 0.5 ? bytes.value / s : 0;
});

// Chunk grid fills the space left under the progress bar: pick columns so n square-ish cells fit its box.
const gridEl = ref<HTMLElement | null>(null);
const box = ref({ width: 0, height: 0 });
watch(gridEl, (el, _, onCleanup) => {
  if (!el) return;
  const ro = new ResizeObserver(([e]) => (box.value = e.contentRect));
  ro.observe(el);
  onCleanup(() => ro.disconnect());
});
const gridStyle = computed(() => {
  const n = Math.max(1, total.value);
  const { width, height } = box.value;
  const cols = Math.min(n, Math.max(1, Math.ceil(Math.sqrt((n * width) / Math.max(1, height)))));
  const rows = Math.ceil(n / cols);
  return { gridTemplateColumns: `repeat(${cols}, 1fr)`, gridTemplateRows: `repeat(${rows}, 1fr)` };
});

onUnmounted(() => {
  stop();
  if (result.value) URL.revokeObjectURL(result.value.url);
});
</script>

<template>
  <section class="flex flex-1 flex-col gap-4">
    <template v-if="result">
      <h1 class="text-2xl font-semibold">Received</h1>
      <div class="rounded-xl bg-zinc-900 p-4">
        <div class="truncate text-lg">{{ result.file.name }}</div>
        <div class="text-sm text-zinc-400">{{ kb(result.file.size) }} in {{ took.toFixed(1) }} s · {{ rate(result.file.size / Math.max(took, 0.1)) }} · checksum OK</div>
      </div>
      <div class="flex flex-wrap gap-2">
        <a :href="result.url" :download="result.file.name" class="rounded-md bg-white px-4 py-2 font-medium text-zinc-900">
          Save
        </a>
        <button v-if="canShare" class="rounded-md bg-zinc-800 px-4 py-2" @click="share">Share…</button>
        <button class="rounded-md bg-zinc-800 px-4 py-2" @click="reset">Scan another</button>
      </div>
    </template>

    <template v-else>
      <h1 class="text-2xl font-semibold">Scan</h1>
      <div v-if="!scanning" class="flex gap-2 text-sm">
        <button :class="tab(mode === 'camera')" @click="mode = 'camera'">Camera</button>
        <button :class="tab(mode === 'mic')" @click="mode = 'mic'">Microphone</button>
      </div>
      <p v-if="!scanning" class="text-zinc-400">
        {{
          mode === 'camera'
            ? 'Point the camera at the QR codes on the sending screen.'
            : 'Press Play on the sending device (Sound mode) and hold this phone close to its speaker.'
        }}
      </p>

      <div
        class="relative mx-auto aspect-square w-full max-w-[30dvh] overflow-hidden rounded-xl bg-black"
        :class="{ hidden: !scanning || mode !== 'camera' }"
      >
        <video ref="video" autoplay playsinline muted class="size-full object-cover" />
      </div>

      <div
        v-if="scanning && mode === 'mic'"
        class="mx-auto flex aspect-square w-full max-w-[30dvh] flex-col items-center justify-center gap-3 rounded-xl bg-zinc-900"
      >
        <div class="text-4xl">🎙️</div>
        <div class="h-2 w-2/3 overflow-hidden rounded bg-zinc-800">
          <div class="h-full bg-sky-400" :style="{ width: Math.min(100, level * 400) + '%' }" />
        </div>
        <div class="text-xs text-zinc-500">Listening…</div>
      </div>

      <p v-if="scanning" class="font-mono text-xs break-words text-zinc-500">
        {{ engine }} ·
        {{ mode === 'camera' ? `${video?.videoWidth}×${video?.videoHeight}` : `level ${level.toFixed(3)}` }}
        · looked {{ looks }} · read {{ reads }}
        <span v-if="lastErr" class="text-red-400"> · {{ lastErr }}</span>
      </p>

      <button v-if="!scanning" class="self-start rounded-md bg-white px-4 py-2 font-medium text-zinc-900" @click="start">
        {{ mode === 'camera' ? 'Start camera' : 'Start listening' }}
      </button>
      <button v-else class="self-start rounded-md bg-zinc-800 px-4 py-2" @click="stop">Stop</button>

      <div v-if="total" class="flex min-h-0 flex-1 flex-col gap-2">
        <div class="text-sm text-zinc-400">
          <div class="truncate text-zinc-200">{{ rx.meta?.name ?? 'Waiting for file name…' }}</div>
          <div class="flex flex-wrap justify-between gap-x-3">
            <!-- size is exact once the meta frame arrives; until then estimate from the chunk count -->
            <span>{{ kb(bytes) }} / {{ rx.meta ? kb(rx.meta.size) : '~' + kb(rx.approxSize) }}</span>
            <span>{{ got }} / {{ total }} chunks · {{ rate(speed) }}</span>
          </div>
        </div>
        <div class="h-2 overflow-hidden rounded bg-zinc-800">
          <div class="h-full bg-emerald-400 transition-all" :style="{ width: (100 * got) / total + '%' }" />
        </div>
        <div ref="gridEl" class="grid min-h-6 flex-1 gap-px" :style="gridStyle">
          <span v-for="(ok, k) in cells" :key="k" class="rounded-[1px]" :class="ok ? 'bg-emerald-400' : 'bg-zinc-700'" />
        </div>
      </div>
    </template>

    <p v-if="error" class="break-words text-red-400">{{ error }}</p>
  </section>
</template>
