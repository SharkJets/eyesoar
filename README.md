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
  - **QR codes** (5–20 KB/s): the sender loops the file as QR codes, four at a time in a 2×2 grid on screens at least
    700 px tall and wide (one big code on smaller ones, or with the "1 code at a time" button for older phones); the phone
    reads every code in view, in any order. After one pass it sends mixed frames (below), so whatever the phone missed,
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

Putting the details inside the stream keeps every frame the same size, whatever the chunk size (600 bytes for QR codes,
84 for sound, because one ggwave burst carries at most 140 characters).

### Frames

Each chunk becomes one text frame, which is what a QR code or a sound burst carries:

```
ES1|<file id>|<chunk index>|<chunk count>|<base64 chunk>
```

The file id is the first 8 hex characters of the file's SHA-256. The receiver ignores frames from other files, duplicates,
and anything malformed, and keeps chunks in a map until it has them all. A QR data frame is a version 20 code at error
correction level L.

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

Typed word codes and two-way acks still work: once the sender knows what the phone is missing, it loops just those
plain chunks.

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

- **QR**: the browser's built-in `BarcodeDetector` where it reads QR codes (Android Chrome, macOS); otherwise ZXing compiled
  to WebAssembly ([barcode-detector](https://github.com/Sec-ant/barcode-detector) /
  [zxing-wasm](https://github.com/Sec-ant/zxing-wasm)), served from this site rather than a CDN.
- **Sound**: [ggwave](https://github.com/ggerganov/ggwave) (FSK with error correction, wasm bundled in its JS), audible
  "fastest" protocol. The mic is opened with echo cancellation, noise suppression and auto gain off, since those would eat
  the tones.

## Using it

1. Open the site on the sending device and choose a file.
2. Pick a mode: **QR codes**, **Sound** or **Two-way**.
3. On the phone, open `/scan`, choose the matching mode (Camera, Microphone or Two-way) and press Start.
4. In Two-way mode, also press **Listen for the phone** on the sender, and turn the phone's volume up.
5. If the phone shows a word code near the end, type it into the box on the sender.

Tips: make the QR code big and fill most of the phone's view with it; slow the speed slider down if the phone misses a lot
of frames; for sound, turn the volume up and keep the phone 10–30 cm from the speaker.

## Development

Requires Node 24+ and pnpm 10.

```sh
pnpm install
pnpm dev        # https://localhost:4321 and https://<your-ip>:4321 (self-signed, so phones can use the camera)
pnpm check      # round-trip tests: frame codec, mixed frames, acks, word codes, and a sound loopback through ggwave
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
  sw.js                   service worker template (the build fills in the file list)
scripts/check.ts          the tests behind `pnpm check`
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
