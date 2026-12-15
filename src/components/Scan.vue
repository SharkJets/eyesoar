<script setup lang="ts">
import { ref, shallowRef, computed, watch, onUnmounted } from 'vue';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { Receiver } from '../lib/frames.ts';
import { listen, soundTx, playWave } from '../lib/sound.ts';
import { missingCode } from '../lib/words.ts';

type Detector = { detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]> };

// camera: read QR codes · mic: hear sound bursts · duplex: read QR codes and beep acks back to the sender
const mode = ref<'camera' | 'mic' | 'duplex'>('camera');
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
let unlisten: (() => void) | undefined;
const acksSent = ref(0);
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
  if (mode.value === 'mic') return startMic();
  // Two-way: the AudioContext for the acks must be made here, in the click, before any await.
  const ackCtx = mode.value === 'duplex' ? new AudioContext() : undefined;
  await startCamera();
  if (ackCtx) scanning.value ? ackLoop(ackCtx) : ackCtx.close();
}

// Two-way: beep what we have to the sender whenever it changes, and every few seconds anyway (beeps get missed).
async function ackLoop(ctx: AudioContext) {
  acksSent.value = 0;
  try {
    await ctx.resume();
    const tx = await soundTx(ctx.sampleRate);
    let lastGot = -1;
    let lastAt = 0;
    for (;;) {
      const r = rx.value;
      if (r.done) {
        for (let i = 0; i < 2; i++) await playWave(ctx, tx(r.ack())).done; // "got it all", twice in case one is missed
        acksSent.value += 2;
        break;
      }
      if (!scanning.value) break;
      if (r.n && (r.chunks.size !== lastGot || performance.now() - lastAt > 4000)) {
        lastGot = r.chunks.size;
        lastAt = performance.now();
        acksSent.value++;
        await playWave(ctx, tx(r.ack())).done;
      } else await new Promise((w) => setTimeout(w, 250));
    }
  } finally {
    ctx.close();
  }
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
    engine.value = 'ggwave';
    unlisten = await listen(
      (text) => scanning.value && onText(text),
      (rms) => {
        looks.value++;
        level.value = rms;
      },
    );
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
    // Autosave: start the download straight away. Browsers may still ask, or block it without a tap,
    // so the Save button stays as the fallback.
    const a = document.createElement('a');
    a.href = result.value.url;
    a.download = file.name;
    a.click();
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
  unlisten?.();
  unlisten = undefined;
  level.value = 0;
}

// Switching modes starts a fresh transfer (sound uses a different chunk size).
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

// chunks known plus mixed frames held: those solve into chunks, all at once near the end
const got = computed(() => (tick.value, rx.value.rank));
const total = computed(() => (tick.value, rx.value.n));
const cells = computed(() => (tick.value, Array.from({ length: rx.value.n }, (_, k) => rx.value.chunks.has(k))));
// A few chunks left: show them as words to type into the sender, so it loops only those.
const code = computed(() => (tick.value, missingCode(rx.value.id, rx.value.n, (k) => rx.value.chunks.has(k))));
const kb = (n: number) => (n < 1024 ? `${Math.round(n)} B` : (n / 1024).toFixed(1) + ' KB');
const rate = (n: number) => (n < 1024 ? `${Math.round(n)} B/s` : `${kb(n)}/s`);
const tab = (on: boolean) => `rounded-md px-3 py-1.5 ${on ? 'bg-zinc-200 text-zinc-900' : 'bg-zinc-800 hover:bg-zinc-700'}`;
// file bytes received: stream bytes minus the leading meta header once we know its size
const bytes = computed(() => (tick.value, rx.value.meta, Math.max(0, rx.value.received - rx.value.headLen)));
// Recomputed on every decoder pass (looks), so the rate drops while no new chunks arrive.
const speed = computed(() => {
  const s = (looks.value, (performance.now() - startedAt) / 1000);
  return startedAt && s > 0.5 ? bytes.value / s : 0;
});
// Time left at the average speed so far. Bytes still to come are counted against the zipped size when the file is
// zipped, since that's what travels. Shown once the speed has had a couple of seconds to settle.
const eta = computed(() => {
  const m = rx.value.meta;
  const left = (m ? (m.z ?? m.size) : rx.value.approxSize) - bytes.value;
  const s = (performance.now() - startedAt) / 1000;
  if (!speed.value || s < 2 || left <= 0) return '';
  const t = left / speed.value;
  return t < 60 ? `~${Math.max(1, Math.round(t))} s left` : t < 5400 ? `~${Math.round(t / 60)} min left` : `~${(t / 3600).toFixed(1)} h left`;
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
        <div class="mt-1 text-xs text-zinc-500">Saving to your downloads. If nothing appeared, tap Save.</div>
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
        <button :class="tab(mode === 'duplex')" @click="mode = 'duplex'">Two-way</button>
      </div>
      <p v-if="!scanning" class="text-zinc-400">
        {{
          mode === 'camera'
            ? 'Point the camera at the QR codes on the sending screen.'
            : mode === 'mic'
              ? 'Press Play on the sending device (Sound mode) and hold this phone close to its speaker.'
              : 'Sender in Two-way mode, with “Listen for the phone” on. Point the camera at its QR codes and turn this phone’s volume up: it beeps back what it has, so the sender skips those.'
        }}
      </p>

      <div
        class="relative mx-auto aspect-square w-full max-w-[30dvh] overflow-hidden rounded-xl bg-black"
        :class="{ hidden: !scanning || mode === 'mic' }"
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
        {{ mode === 'mic' ? `level ${level.toFixed(3)}` : `${video?.videoWidth}×${video?.videoHeight}` }}
        <template v-if="mode === 'duplex'"> · acks sent {{ acksSent }}</template>
        · looked {{ looks }} · read {{ reads }}
        <span v-if="lastErr" class="text-red-400"> · {{ lastErr }}</span>
      </p>

      <button v-if="!scanning" class="self-start rounded-md bg-white px-4 py-2 font-medium text-zinc-900" @click="start">
        {{ mode === 'mic' ? 'Start listening' : 'Start camera' }}
      </button>
      <button v-else class="self-start rounded-md bg-zinc-800 px-4 py-2" @click="stop">Stop</button>

      <div v-if="total" class="flex min-h-0 flex-1 flex-col gap-2">
        <div class="text-sm text-zinc-400">
          <div class="truncate text-zinc-200">{{ rx.meta?.name ?? 'Waiting for file name…' }}</div>
          <div class="flex flex-wrap justify-between gap-x-3">
            <!-- size is exact once the meta frame arrives; until then estimate from the chunk count -->
            <!-- a gzipped file counts zipped bytes against the zipped size, and names the real size -->
            <span
              >{{ kb(bytes) }} / {{ rx.meta ? kb(rx.meta.z ?? rx.meta.size) : '~' + kb(rx.approxSize) }}
              <template v-if="rx.meta?.z">zipped ({{ kb(rx.meta.size) }} file)</template></span
            >
            <span>{{ got }} / {{ total }} chunks · {{ rate(speed) }}<template v-if="eta"> · {{ eta }}</template></span>
          </div>
        </div>
        <div class="h-2 overflow-hidden rounded bg-zinc-800">
          <div class="h-full bg-emerald-400 transition-all" :style="{ width: (100 * got) / total + '%' }" />
        </div>
        <div v-if="code" class="rounded-lg bg-zinc-900 px-3 py-2 text-sm">
          <div class="text-zinc-400">Almost there. Type this into the sender to send only what's missing:</div>
          <div class="font-mono text-lg break-words text-amber-300 select-all">{{ code }}</div>
        </div>
        <div ref="gridEl" class="grid min-h-6 flex-1 gap-px" :style="gridStyle">
          <span v-for="(ok, k) in cells" :key="k" class="rounded-[1px]" :class="ok ? 'bg-emerald-400' : 'bg-zinc-700'" />
        </div>
      </div>
    </template>

    <p v-if="error" class="break-words text-red-400">{{ error }}</p>
  </section>
</template>
