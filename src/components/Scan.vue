<script setup lang="ts">
import { ref, shallowRef, computed, watch, onUnmounted } from 'vue';
import { Receiver } from '../lib/frames.ts';
import { listen, soundTx, playWave } from '../lib/sound.ts';
import { missingCode, MAX_CODE_MISSING } from '../lib/words.ts';

// camera: read QR codes · mic: hear sound bursts · duplex: read QR codes and beep acks back to the sender
const mode = ref<'camera' | 'mic' | 'duplex'>('camera');
const video = ref<HTMLVideoElement | null>(null);
const rx = shallowRef(new Receiver());
const tick = ref(0); // bumped after new frames, since Receiver isn't reactive: at most ~10 times a second (see bump)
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

// --- Speed readout: what limits a transfer on this phone. Live once a second, and a summary to copy at the end. ---
const cam = ref(''); // what the camera granted
// Both ask for 60 fps: a faster camera is what lets the sender go past ~15 updates a second. Phones often offer 60 fps
// only at 720p, so that's the second choice; the readout shows what was granted.
const camMode = ref<'1080' | '720'>('1080');
// Android's built-in detector may serve one frame at a time however many workers ask; ZXing runs in each worker.
const decoder = ref<'auto' | 'zxing'>('auto');
const hint = ref(''); // positioning advice from how big the codes look to the camera
const live = ref(''); // per-second rates
const summary = ref('');
let st = newStats();
function newStats() {
  return {
    frames: 0, // camera frames seen
    decodes: 0,
    skipped: 0, // camera frames dropped because every decoder was busy
    decodeMs: 0,
    codes: 0, // QR codes read, including repeats
    fresh: 0, // ...that told the receiver something new
    perFrame: 0, // most codes read from one camera frame
    ppm: 0, // camera pixels per QR module, summed over full-size codes
    ppmN: 0,
    longTasks: 0,
    longMax: 0,
    quarters: [] as number[], // ms when a quarter, half, three quarters and all chunks were in
  };
}
let last = st;
let liveTimer: ReturnType<typeof setInterval> | undefined;
let longObs: PerformanceObserver | undefined;
// Frames are shrunk before decoding so codes come out at about TARGET_PPM pixels per dot: decode time grows with
// pixels, and a phone close to the screen saw 4.6 px/dot at 1080p (105 ms a decode, half the frames skipped) when
// ~3.5 reads reliably. Set once a second from the codes measured in camera pixels.
const TARGET_PPM = 3.8;
let scale = 1;
function startStats() {
  scale = 1;
  st = newStats();
  last = { ...st };
  live.value = summary.value = hint.value = '';
  clearInterval(liveTimer);
  liveTimer = setInterval(() => {
    const d = (k: 'frames' | 'decodes' | 'skipped' | 'codes' | 'fresh') => st[k] - last[k];
    const ms = d('decodes') ? (st.decodeMs - last.decodeMs) / d('decodes') : 0;
    live.value =
      `${d('frames')} camera frames/s · ${d('decodes')} decodes/s (${Math.round(ms)} ms, ${d('skipped')} skipped)` +
      ` · ${d('codes')} codes/s, ${d('fresh')} new` +
      (st.ppmN ? ` · ${(st.ppm / st.ppmN).toFixed(1)} px/dot` : '') +
      (scale < 1 ? ` · decoding at ${Math.round(scale * 100)}%` : '');
    // Under ~3.5 camera pixels per module, reads start failing: say how to fix it.
    const ppm = st.ppmN - last.ppmN ? (st.ppm - last.ppm) / (st.ppmN - last.ppmN) : 0;
    if (ppm) scale = Math.min(1, Math.max(0.4, TARGET_PPM / ppm));
    else if (!d('codes')) scale = Math.min(1, scale * 1.25); // reading nothing: maybe shrunk too far
    hint.value =
      ppm && ppm < 3.5
        ? `The codes look small to the camera (${ppm.toFixed(1)} px per dot). Move closer` +
          (innerHeight > innerWidth ? ', or hold the phone sideways for wide grids.' : '.')
        : '';
    last = { ...st };
  }, 1000);
  try {
    longObs = new PerformanceObserver((l) =>
      l.getEntries().forEach((e) => {
        st.longTasks++;
        st.longMax = Math.max(st.longMax, e.duration);
      }),
    );
    longObs.observe({ type: 'longtask' });
  } catch {
    /* not in this browser (Safari) */
  }
}
function stopStats() {
  clearInterval(liveTimer);
  longObs?.disconnect();
}

/** Camera pixels per module from a full-size code's corners (a version 20 code is 97 modules across). `at`: how much
 *  the frame it was found in had been shrunk. */
function measureModules(text: string, c: number[], at: number) {
  if (!/^ES[23]:/.test(text) || text.length < 1150 || c.length < 8) return;
  const side = (i: number, j: number) => Math.hypot(c[2 * i] - c[2 * j], c[2 * i + 1] - c[2 * j + 1]);
  st.ppm += (side(0, 1) + side(1, 2) + side(2, 3) + side(3, 0)) / 4 / 97 / at;
  st.ppmN++;
}

function makeSummary(file: File, secs: number) {
  const r = rx.value;
  const kbs = (b: number, s: number) => (s > 0 ? (b / 1000 / s).toFixed(1) : '-');
  const q = st.quarters.map((t, i) => kbs((file.size || 1) / 4, (t - (st.quarters[i - 1] ?? 0)) / 1000));
  return [
    `eyesoar transfer · ${new Date().toISOString()}`,
    `device: ${navigator.userAgent}`,
    `camera: ${cam.value} (asked ${camMode.value}p at 60 fps), ${st.frames && secs ? (st.frames / secs).toFixed(1) : '?'} frames/s seen · decoder: ${engine.value}`,
    `file: ${file.size} B${r.meta?.z ? ` (zipped to ${r.meta.z} B)` : ''} in ${r.n} chunks · ${secs.toFixed(1)} s · ${kbs(file.size, secs)} KB/s of file`,
    `by quarter (KB/s): ${q.join(' / ')}`,
    `camera frames ${st.frames} · decodes ${st.decodes} (avg ${st.decodes ? Math.round(st.decodeMs / st.decodes) : 0} ms) · skipped ${st.skipped} (${st.frames ? Math.round((100 * st.skipped) / st.frames) : 0}%)`,
    `codes read ${st.codes} · new ${st.fresh} · repeats ${st.codes - st.fresh} · most codes in one frame ${st.perFrame}`,
    `plain chunks ${r.plain} · mixed frames ${r.mixed} · mixed overhead ${r.plain + r.mixed - r.n} · solving ${Math.round(r.work)} ms`,
    `camera px per dot ${st.ppmN ? (st.ppm / st.ppmN).toFixed(2) : '?'} · decoded at ${Math.round(scale * 100)}% at the end · long tasks ${st.longTasks} (max ${Math.round(st.longMax)} ms)`,
  ].join('\n');
}
const copied = ref(false);
async function copySummary() {
  await navigator.clipboard?.writeText(summary.value).catch(() => {});
  copied.value = true;
  setTimeout(() => (copied.value = false), 1500);
}

// Decoder pool (src/lib/decode.worker.ts): a few workers decode frames in parallel, off the main thread. Each takes
// one frame at a time; a camera frame that arrives while all are busy is skipped (the next one is as good).
let pool: { w: Worker; busy: boolean; scale: number }[] = []; // scale: how much the frame being decoded was shrunk
function startPool() {
  const size = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1)); // a core left for the page
  engine.value = 'starting';
  pool = Array.from({ length: size }, () => {
    const p = { w: new Worker(new URL('../lib/decode.worker.ts', import.meta.url), { type: 'module' }), busy: false, scale: 1 };
    p.w.postMessage(decoder.value);
    p.w.onmessage = (e) => {
      p.busy = false;
      if (e.data.error) return void (lastErr.value = e.data.error); // shown on screen; keep scanning
      engine.value = `${e.data.engine} ×${pool.length}`;
      st.decodes++;
      st.decodeMs += e.data.ms;
      st.perFrame = Math.max(st.perFrame, e.data.texts.length);
      e.data.texts.forEach((t: string, i: number) => measureModules(t, e.data.corners[i], p.scale));
      if (scanning.value) for (const t of e.data.texts) onText(t);
    };
    p.w.onerror = (e) => {
      p.busy = false;
      lastErr.value = e.message || "The decoder didn't load";
    };
    return p;
  });
}
function stopPool() {
  for (const p of pool) p.w.terminate();
  pool = [];
}

async function start() {
  error.value = '';
  looks.value = reads.value = 0;
  lastErr.value = '';
  startStats();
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
    startPool();
    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: 'environment',
        width: { ideal: camMode.value === '1080' ? 1920 : 1280 },
        height: { ideal: camMode.value === '1080' ? 1080 : 720 },
        frameRate: { ideal: 60 },
      },
      audio: false,
    });
    // Show the video before play(): iOS Safari won't start a display:none video.
    scanning.value = true;
    const set = stream.getVideoTracks()[0].getSettings();
    cam.value = `${set.width}×${set.height} at ${Math.round(set.frameRate ?? 0)} fps`;
    video.value!.srcObject = stream;
    await video.value!.play();
    loop();
  } catch (e) {
    error.value = window.isSecureContext
      ? `Couldn't start the camera: ${(e as Error).message}`
      : 'The camera needs HTTPS. Open this page over https://.';
    stop();
  }
}

// Each new camera frame (requestVideoFrameCallback; screen refreshes where that's missing) goes to an idle decoder.
// The next frame is asked for straight away, without waiting for the decode.
function loop() {
  const v = video.value!;
  const next = (f: () => void) =>
    'requestVideoFrameCallback' in v ? v.requestVideoFrameCallback(f) : (raf = requestAnimationFrame(f));
  next(() => {
    if (!scanning.value) return; // finish() stops scanning
    st.frames++;
    const p = pool.find((p) => !p.busy);
    if (!p) st.skipped++;
    if (p && v.readyState >= 2 && v.videoWidth) {
      p.busy = true;
      looks.value++;
      // Only the part of the camera image shown in the view (object-cover crops it): the codes are aimed there, and
      // a 1080×1920 frame cost ~300 ms a decode on a phone.
      const s = v.clientWidth ? Math.min(v.videoWidth / v.clientWidth, v.videoHeight / v.clientHeight) : 0;
      const sw = s ? Math.round(v.clientWidth * s) : v.videoWidth;
      const sh = s ? Math.round(v.clientHeight * s) : v.videoHeight;
      p.scale = scale;
      const resize = scale < 1 ? { resizeWidth: Math.round(sw * scale), resizeHeight: Math.round(sh * scale), resizeQuality: 'medium' as const } : {};
      createImageBitmap(v, (v.videoWidth - sw) >> 1, (v.videoHeight - sh) >> 1, sw, sh, resize).then(
        (b) => p.w.postMessage(b, [b]),
        (e) => {
          p.busy = false;
          lastErr.value = String(e?.message ?? e);
        },
      );
    }
    loop();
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
  st.codes++;
  const r = rx.value;
  if (r.add(text)) {
    startedAt ||= performance.now();
    st.fresh++;
    while (st.quarters.length < 4 && r.rank >= (r.n * (st.quarters.length + 1)) / 4)
      st.quarters.push(performance.now() - startedAt);
    bump();
  }
  if (rx.value.done) finish();
}

// Progress, counts and the grid refresh about 10 times a second, not on every frame: at 100+ codes a second the
// re-rendering cost more than the decoding.
let bumpTimer: ReturnType<typeof setTimeout> | undefined;
function bump() {
  bumpTimer ??= setTimeout(() => {
    bumpTimer = undefined;
    tick.value++;
  }, 100);
}

async function finish() {
  stop();
  clearTimeout(bumpTimer);
  bumpTimer = undefined;
  tick.value++;
  try {
    const file = await rx.value.file();
    took.value = (performance.now() - startedAt) / 1000;
    summary.value = makeSummary(file, took.value);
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
  stopStats();
  cancelAnimationFrame(raf);
  stopPool();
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
// A few chunks left: show them as words to type into the sender, so it loops only those.
const code = computed(() => {
  const r = (tick.value, rx.value);
  return r.n - r.chunks.size > MAX_CODE_MISSING ? null : missingCode(r.id, r.n, (k) => r.chunks.has(k));
});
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
// Drawn on a canvas, at most once a screen refresh: thousands of grid elements re-rendered on every chunk took
// most of the main thread on big files.
const gridCanvas = ref<HTMLCanvasElement | null>(null);
let gridRaf = 0;
watch([tick, box, gridCanvas], () => (gridRaf ||= requestAnimationFrame(drawGrid)));
function drawGrid() {
  gridRaf = 0;
  const c = gridCanvas.value;
  const n = rx.value.n;
  const { width, height } = box.value;
  if (!c || !n || !width || !height) return;
  const dpr = devicePixelRatio || 1;
  c.width = Math.round(width * dpr);
  c.height = Math.round(height * dpr);
  const cols = Math.min(n, Math.max(1, Math.ceil(Math.sqrt((n * width) / height))));
  const rows = Math.ceil(n / cols);
  const cw = c.width / cols;
  const ch = c.height / rows;
  const gap = cw > 3 * dpr && ch > 3 * dpr ? dpr : 0; // 1 px between cells when they're big enough to keep it
  const g = c.getContext('2d')!;
  for (const [fill, want] of [['#3f3f46', false], ['#34d399', true]] as const) {
    g.fillStyle = fill;
    for (let k = 0; k < n; k++)
      if (rx.value.chunks.has(k) === want) g.fillRect((k % cols) * cw, Math.floor(k / cols) * ch, cw - gap, ch - gap);
  }
}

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
      <details v-if="summary" class="rounded-xl bg-zinc-900 p-3 text-xs text-zinc-400">
        <summary class="cursor-pointer">Speed details</summary>
        <pre class="mt-2 font-mono break-words whitespace-pre-wrap select-all">{{ summary }}</pre>
        <button class="mt-2 rounded-md bg-zinc-800 px-3 py-1.5" @click="copySummary">{{ copied ? 'Copied' : 'Copy' }}</button>
      </details>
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
            ? 'Point the camera at the QR codes on the sending screen. For wide grids (3×2, 4×2), hold the phone sideways.'
            : mode === 'mic'
              ? 'Press Play on the sending device (Sound mode) and hold this phone close to its speaker.'
              : 'Sender in Two-way mode, with “Listen for the phone” on. Point the camera at its QR codes and turn this phone’s volume up: it beeps back what it has, so the sender skips those.'
        }}
      </p>

      <label v-if="!scanning && mode !== 'mic'" class="flex items-center gap-2 text-sm text-zinc-400">
        Camera
        <select v-model="camMode" class="rounded-md bg-zinc-800 px-2 py-1.5">
          <option value="1080">1080p</option>
          <option value="720">720p (more phones give 60 fps)</option>
        </select>
        Decoder
        <select v-model="decoder" class="rounded-md bg-zinc-800 px-2 py-1.5">
          <option value="auto">Built-in</option>
          <option value="zxing">ZXing</option>
        </select>
      </label>

      <!-- landscape: the camera's full width, for 3×2 and 4×2 grids -->
      <div
        class="relative mx-auto aspect-square w-full max-w-[30dvh] overflow-hidden rounded-xl bg-black landscape:aspect-video landscape:max-w-[min(100%,80dvh)]"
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
        <template v-if="mode !== 'mic'"
          ><br />{{ cam }}<template v-if="live"> · {{ live }}</template></template
        >
      </p>

      <p v-if="scanning && hint" class="text-sm text-amber-300">{{ hint }}</p>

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
        <div ref="gridEl" class="relative min-h-6 flex-1">
          <canvas ref="gridCanvas" class="absolute inset-0 size-full" />
        </div>
      </div>
    </template>

    <p v-if="error" class="break-words text-red-400">{{ error }}</p>
  </section>
</template>
