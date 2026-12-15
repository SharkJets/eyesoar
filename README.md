# eyesoar

Send a file from one device to another using only **QR codes and sound**. No upload, no server, no account, no network.

Pick a file in the browser on one device; it stays there and is shown as a loop of QR codes (or played as beeps). Open the
scan page on your phone, point the camera at the screen (or let it listen), and the phone rebuilds the file, checks its
SHA-256 checksum and saves it.

**Live:** https://eyesoar.sharkjets.com

| Send | Scan | Received |
| --- | --- | --- |
| ![Send page looping QR codes](public/screenshots/send-qr.png) | ![Phone scanning, with a missing-chunk word code](public/screenshots/scan-progress.png) | ![Received, checksum OK](public/screenshots/scan-received.png) |

| Two-way: sender | Two-way: phone | Sound |
| --- | --- | --- |
| ![Sender hearing the phone's acks](public/screenshots/send-twoway.png) | ![Phone beeping acks back](public/screenshots/scan-twoway.png) | ![Phone listening to a file sent as sound](public/screenshots/scan-sound.png) |

## Features

- **Three transfer modes**
  - **QR codes** (6–100 KB/s): the sender loops the file as QR codes, up to eight at a time (grids of 1, 2×2, 3×2, 4×2
    or 3×3; 2×2 by default on screens at least 700 px tall and wide, one big code on smaller ones). Presets from
    Compatibility (1 code, 8 fps) to Experimental (4×2, 30 fps), and a Fullscreen button. The phone reads every code in
    view, in any order. After one pass it sends mixed frames (below), so whatever the phone missed,
    it needs only about as many more frames as it missed.
  - **Sound** (~9 B/s): the sender plays the file as short beeps ([ggwave](https://github.com/ggerganov/ggwave)) and the
    phone listens. Slow, so for notes, links and passwords, but it needs no camera.
  - **Two-way**: QR codes one way, beeps the other. The phone beeps back which chunks it already has and the sender
    sends only the rest. Mostly a fallback now that mixed frames fix the end of a transfer on their own.
- **Compression**: text, documents and anything else that shrinks by at least 10% is gzipped in the browser before
  sending (a 83 KB CSV went as 28 KB). Photos, video and zips are sent as they are.
- **Word codes**: when 8 or fewer chunks are missing, the phone shows them as words, like `coyote-blue-angus`. Type the
  code (full words or just the first three letters) into the sender and it sends only those chunks. Works in every mode.
- **Checked and saved automatically**: the phone verifies the size and SHA-256 of the rebuilt file, then starts the
  download on its own (Save and Share buttons stay as a fallback).
- **Live progress**: received / total size, chunks, transfer speed, and a grid of which chunks have arrived.
- **Installable and offline**: a web app manifest plus a service worker that caches every built file, so once added to
  the home screen it works in airplane mode.
- **Diagnostics on screen**: the scan page shows which decoder is in use, the camera resolution or mic level, and how many
  frames it has looked at and decoded, so "nothing happens" can be told apart from "camera not running" or "can't read".

## How it works

### The stream

The file is prefixed with its details and split into equal chunks:

```
[ meta length: u16 ][ meta JSON {name, type, size, sha, z?} ][ body ]
```

The body is the file gzipped (with the browser's built-in `CompressionStream`) when that saves at least 10%, and `z` is
its length; otherwise the body is the file as it is. `size` and `sha` are always those of the original file, and the
receiver refuses to unzip past `size`, so a small malicious body can't expand into gigabytes.

Putting the details inside the stream keeps every frame the same size, whatever the chunk size (800 bytes for QR codes,
84 for sound, because one ggwave burst carries at most 140 characters).

### Frames

Each chunk becomes one text frame, which is what a QR code or a sound burst carries. There are two forms:

```
ES3:<FILE ID>:<chunk index>:<chunk count>:<block size>:<base45 chunk>     QR codes
ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>     sound
```

QR frames use only characters from the QR alphanumeric set (Base45, [RFC 9285](https://www.rfc-editor.org/rfc/rfc9285)),
which QR stores at 5.5 bits a character instead of 8. So a version 20 code at error correction level L carries 800 bytes
instead of 600 as Base64, with the same dot size, and it stays text, which every decoder (including Android's built-in
one) returns intact. Sound bursts are limited in characters rather than bits, and Base64 uses fewer characters a byte,
so sound keeps it. The receiver reads both, and the older `ES2:<FILE ID>:<i>:<n>:<base45>` form (no blocks).

The file id is 8 hex characters of a SHA-256 over the file's hash, the chunk size, the frame form and block size, so the same file sent with other settings counts as another transfer. The receiver ignores frames from other files, duplicates,
and anything malformed, and keeps chunks in a map until it has them all. It decodes once per new camera frame
(`requestVideoFrameCallback`), never the same frame twice.

### Mixed frames (fountain code)

The sender shows each chunk once, then switches to endless *mixed* frames, numbered `n`, `n+1`, …: each is the XOR of
a random set of chunks, 1 to 256 of them. Which chunks is decided by a seeded random generator (`mixOf` in
[`src/lib/frames.ts`](src/lib/frames.ts)) from the file id and the frame number, so the frame only carries its number
and the receiver knows the mix.

The receiver keeps mixed frames it can't solve yet in a reduced (echelon) form over GF(2) and solves them as chunks
arrive, so nearly every mixed frame fills a gap whichever chunks were missed. In `pnpm check`, a receiver needs about
2 frames more than it missed, even one that saw none of the plain chunks. Rebuilding a 600 KB file from mixed frames
alone takes under a second. The mix size varies at random because a fixed even size can never isolate a single chunk.

Measured in the browser with 40% of frames lost, a 39 KB file arrived in 14 s with one code on screen (it needed 5
loops, about 40 s, before), and in 2.7 s with four codes.

**Blocks.** QR transfers split the chunks into blocks of up to 2,048 (about 1.6 MB, equal sizes), and mixed frame `i`
mixes only within block `(i − n) mod blocks`, so the sender cycles through the blocks and the phone solves each block on
its own. Mixing across the whole file made each frame cost (frames held) × (file's chunk count): on a 25 MB file with
60% loss that was 457 s of receiver time on a PC, up to 159 ms for one frame. With blocks it's 7 s, under 4 ms a frame.
The cost is frames wasted on blocks the phone already finished (about 2–4% of the file under random loss). The first
pass is sent interleaved across blocks (one chunk from each in turn), so a phone that joins late or loses a stretch
misses a little of every block, not all of a few; joining halfway costs 0.5% extra instead of 50%. Sound transfers are
small and keep whole-file mixing.

Typed word codes and two-way acks still work: once the sender knows what the phone is missing, it loops just those
plain chunks.

### Speed

Measured in Chrome with the scan page reading the send page through a fake camera (both on one machine, so they share a
CPU), 600 KB of random data, four codes on screen:

- 8 fps: 24.9 KB/s; 14.9 KB/s with 40% of frames lost
- 12 fps: 37.3 KB/s
- 20 fps: 57.6 KB/s; 35.7 KB/s with 40% of frames lost (decoder pool)
- Standard preset (2×2, 12 fps): 30.2 KB/s
- Performance preset (4×2, 20 fps), 1.5 MB: 98.1 KB/s, 2% of camera frames skipped

A real phone filming a screen will read fewer frames; slow the speed slider down until it keeps up. When a transfer
finishes, **Speed details** on the phone has a summary to copy: camera mode granted, frames seen, decodes and decode
time, skipped frames, codes read and repeats, throughput by quarter, mixed-frame overhead, camera pixels per QR dot and
long main-thread tasks. While scanning, the same live rates show under the camera, with a hint to move closer when the
codes look too small to the camera.

How the sender draws: QR matrices are built ahead in two workers ([`src/lib/qr.worker.ts`](src/lib/qr.worker.ts)),
scaled up to fill their slots with smoothing off, and each update is held for a whole number of screen refreshes
(so at 60 Hz the speeds that land exactly are 30, 20, 15, 12...; the label shows what's actually used). The phone asks
for a 60 fps camera at 1080p and decodes with ZXing (the phone's built-in detector was dropped: much slower on
Android). Text and documents
are zipped first, so they go faster in file terms.

### Acks (two-way mode)

The phone beeps back what it has:

```
EA1|<file id>|<start>|<base64 bitmap>
```

meaning "I have every chunk before `start`, and these of the next 720". That fits one 140-character burst. For files under
720 chunks (about 430 KB) one ack covers everything; bigger files are acked a window at a time. The phone acks whenever it
gets something new and every 4 seconds anyway, and beeps a final "got it all" twice.

### Word codes

The first word is a check byte from the file id (so a code for another file is rejected). Each missing chunk index follows
in base 256: one word per chunk for files of up to 256 chunks, two up to 65,536. The 256 words in
[`src/lib/words.ts`](src/lib/words.ts) all have a unique first three letters.

### Decoding

- **QR**: ZXing compiled to WebAssembly (the browser's built-in `BarcodeDetector` was dropped: on Android it was far
  slower) ([barcode-detector](https://github.com/Sec-ant/barcode-detector) /
  [zxing-wasm](https://github.com/Sec-ant/zxing-wasm)), served from this site rather than a CDN. Decoding runs in a pool
  of up to 3 Web Workers ([`src/lib/decode.worker.ts`](src/lib/decode.worker.ts)): each new camera frame goes to an
  idle worker, so frames decode in parallel off the main thread, and a frame that arrives while all are busy is skipped.
  One ZXing decode at a time on the main thread capped the scanner at about 12 frames a second (61% of codes caught at
  20 fps in the test below); with the pool it caught 99%.
- **Sound**: [ggwave](https://github.com/ggerganov/ggwave) (FSK with error correction, wasm bundled in its JS), audible
  "fastest" protocol. The mic is opened with echo cancellation, noise suppression and auto gain off, since those would eat
  the tones.

## Using it

1. Open the site on the sending device and choose a file.
2. Pick a mode: **QR codes**, **Sound** or **Two-way**.
3. On the phone, open `/scan`, choose the matching mode (Camera, Microphone or Two-way) and press Start.
4. In Two-way mode, also press **Listen for the phone** on the sender, and turn the phone's volume up.
5. If the phone shows a word code near the end, type it into the box on the sender.

Tips: make the QR code big and fill most of the phone's view with it; for 3×2 and 4×2 grids use Fullscreen and hold the
phone sideways; keep the sender's speed at most half the phone's camera rate; slow down if the phone misses a lot of
frames; for sound, turn the volume up and keep the phone 10–30 cm from the speaker.

## Development

Requires Node 24+ and pnpm 10.

```sh
pnpm install
pnpm dev        # https://localhost:4321 and https://<your-ip>:4321 (self-signed, so phones can use the camera)
pnpm check      # round-trip tests: frame codec, mixed frames, acks, word codes, and a sound loopback through ggwave
pnpm benchmark  # receiver under loss, bursts, late join and repeats, 6/10/25 MB (or: pnpm benchmark 2 6)
pnpm build      # static site in dist/, plus dist/sw.js
pnpm preview
```

The dev server uses a self-signed certificate: phones allow the camera after you accept the warning, but they won't
install the app or run the service worker from it. The service worker is only registered in production builds.

### Layout

```
src/
  pages/index.astro       send page, plus the "how it works" section
  pages/scan.astro        scan page
  components/Send.vue     file picker, QR loop, sound player, ack listener, word-code box
  components/Scan.vue     camera / mic / two-way receiver, progress, autosave
  layouts/Layout.astro    shell, manifest, service worker registration
  lib/frames.ts           stream, frames, Receiver, acks
  lib/sound.ts            ggwave encode/decode, play a burst, listen on the mic
  lib/words.ts            word list and missing-chunk codes
  lib/decode.worker.ts    one QR decoder (ZXing), run as a pool by Scan.vue
  lib/qr.worker.ts        builds QR matrices ahead for Send.vue
  sw.js                   service worker template (the build fills in the file list)
scripts/check.ts          the tests behind `pnpm check`
scripts/benchmark.ts      the receiver benchmark behind `pnpm benchmark`
public/                   manifest, icons, screenshots, CNAME
astro.config.mjs          also writes dist/sw.js after each build
```

Stack: [Astro](https://astro.build), [Vue](https://vuejs.org), [Tailwind CSS](https://tailwindcss.com),
[qrcode](https://github.com/soldair/node-qrcode), barcode-detector / zxing-wasm, ggwave.

## Deployment

### GitHub Pages (current)

[`.github/workflows/pages.yml`](.github/workflows/pages.yml) runs `pnpm check` and `pnpm build` on every push to `main`
and publishes `dist/` to GitHub Pages.

One-time setup:

1. Settings → Pages → Source: **GitHub Actions**.
2. Settings → Pages → Custom domain: `eyesoar.sharkjets.com`, then **Enforce HTTPS** once the certificate is ready.
3. DNS: a `CNAME` record for `eyesoar` pointing to `<user>.github.io` (DNS only, not proxied).

### Docker / nginx (alternative)

[`.github/workflows/pipeline.yml`](.github/workflows/pipeline.yml) builds an nginx image with `dist/` and
[`nginx.conf`](nginx.conf) and pushes it to Docker Hub (needs the `DOCKER_USER` and `DOCKER_PASS` secrets). The nginx config
allows the camera and microphone for the site itself, serves the manifest with the right type, caches the hashed
`/_astro/` files for a year and never caches `sw.js` or the pages.

Either way the site must be served over HTTPS with a real certificate: the camera, the microphone and installing the app
all need it.

## Limits

- QR suits files up to a few hundred KB; sound suits a few hundred bytes (about 9 bytes a second).
- iPhone Safari may ask before saving, or open a preview: tap Save if the download doesn't start on its own.
- Pages load from the network whenever the site is reachable, and from the offline cache only when it isn't, so an
  installed copy runs the current version once it's online. A phone that installed a version from before this
  change shows the old page one more time, then the new one from the next open.
- `ScriptProcessorNode` is deprecated but still universal; it is used for the mic until it needs replacing with an
  AudioWorklet.
