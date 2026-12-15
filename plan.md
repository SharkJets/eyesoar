# Eyesoar transfer speed plan

Keep transfers offline and air-gapped. Preserve exact file recovery and SHA-256 verification by default. Keep QR as the compatibility mode and explore an optional Turbo mode for faster optical transfers.

The next experimental milestone is **100 KB/s sustained** with standard QR codes on a real phone. Rates use decimal KB and MB.

## Implemented improvements

- QR frames now carry 800 bytes using ES2 and Base45 in QR alphanumeric mode. Sample frames fit version 20 at error correction level L. This raises payload per code by 33% over the previous 600-byte Base64 format.
- Sound retains ES1 and Base64 with 84-byte chunks. The receiver accepts both formats.
- The scanner uses requestVideoFrameCallback when available, with requestAnimationFrame as a fallback.
- Up to three Web Workers decode different camera frames in parallel using native BarcodeDetector or ZXing WASM. The scanner transfers each ImageBitmap to an idle worker and skips frames when all workers are busy.
- The receiver draws its progress grid on a canvas at most once per display refresh.
- Mixed-frame recovery uses bitsets and 32-bit XOR operations on aligned buffers.

The local checks passed for fountain recovery and sound loopback. Sustained camera throughput still needs device testing.

## Phase 1 progress (2026-12-14)

Done, tested with the simulated camera (Chrome, one PC); real-phone runs still needed:

- **Step 1, instrumentation:** the scan page shows granted camera mode, camera frames/s, decodes/s, decode ms, skipped frames, codes/s (new vs repeat) and camera pixels per QR module, live. At the end, *Speed details* has a copyable summary: device, camera, settings, throughput by quarter, plain vs mixed frames, mixed overhead, receiver time, long tasks. The sender shows its actual update rate and any codes it had to build late.
- **Step 2, benchmark:** `pnpm benchmark [MB...]`, seeded: 0/10/25/40/60% loss, 20% burst loss, late join at 50%, repeats. Peak memory and paced arrival not yet measured.
- **Step 3, incremental progress:** running byte counts; numbers and grid refresh at most 10×/s, flushed on completion; the word code is only computed when ≤ 8 chunks are missing; repeat frames are rejected from the header, before decoding the payload.
- **Step 5, transfer identity (part):** the file id is now a hash of the file's SHA-256, chunk size and frame form, so the same file with other settings is a separate transfer. No new magic: nothing incompatible shipped yet.
- **Step 6:** Fullscreen button (no 720 px cap there), landscape camera view on the scan page, and a "move closer / hold sideways" hint below 3.5 camera px per module.
- **Step 7:** QR matrices built ahead in two workers (rolling buffer, replanned when acks or a typed code change what's missing), scaled to fill their slots with smoothing off (whole-pixel snapping was tried and dropped: it shrank codes up to 16%).
- **Step 8:** camera asks for 60 fps at 1080p (or 720p, selectable); sender updates locked to whole refresh intervals via rAF, slider up to 30.
- **Step 9:** grids 1, 2×2, 3×2, 4×2, 3×3 and the five presets.

Simulated-camera results after these changes (synthetic camera, perfect image, so upper bounds):

| Setting | File | Time | Verified rate | Notes |
| --- | --- | --- | --- | --- |
| Standard 2×2 @ 12 | 600 KB | 19.9 s | 30.2 KB/s | 0 skipped, 0 long tasks |
| Performance 4×2 @ 20 | 1.5 MB | 15.3 s | 98.1 KB/s | 2% skipped, decode 45 ms avg, mixed overhead 6, receiver 101 ms |

Sender alone: 4×2 @ 20 drew 160 codes/s, 4×2 @ 30 drew 240 codes/s; late codes only in the first frames after a start or preset change.

`pnpm benchmark 6` (7,501 chunks, PC; a phone is likely 3–5× slower):

| Channel | Sent beyond n | Mixed overhead | Receiver time | Slowest frame |
| --- | --- | --- | --- | --- |
| 0% loss | 0% | 0 | 0.3 s | 0.9 ms |
| 10% loss | 11.2% | 26 | 0.4 s | 1.9 ms |
| 25% loss | 33.5% | 19 | 1.6 s | 3.4 ms |
| 40% loss | 68.9% | 12 | 3.8 s | 6.7 ms |
| 60% loss | 152% | 19 | 8.1 s | 9.8 ms |
| 20% bursts | 25.9% | 22 | 1.2 s | 2.6 ms |
| Late join at 50% | 0.2% | 18 | 4.6 s | 5.5 ms |
| 10% loss + repeats | 11.2% | 26 | 0.4 s | 1.9 ms |

`pnpm benchmark 25` (31,251 chunks, PC):

| Channel | Mixed overhead | Receiver time | Slowest frame |
| --- | --- | --- | --- |
| 0% loss | 0 | 1.3 s | 11.6 ms |
| 10% loss | 116 | 11.4 s | 18.5 ms |
| 25% loss | 85 | 77 s | 42 ms |
| 40% loss | 72 | 199 s | 66 ms |
| 60% loss | 62 | 457 s | 159 ms |
| 20% bursts | 117 | 49 s | 31 ms |
| Late join at 50% | 61 | 317 s | 97 ms |

Whole-file mixing is roughly quadratic: 4× the chunks costs 25–70× the receiver time under loss. At 25 MB it is unusable on a phone, so block mixing (step 5) is required for large files, not optional. Recovery overhead itself stays small (≤ 0.4% of n).

Real phone (Android, Brave), 2026-12-14: the built-in detector on full 1080×1920 frames took 314 ms per decode, 6 decodes/s, capping 2×2 at ~12 KB/s. After cropping to the visible square, ZXing ×3 at 720p: camera 52 fps, 51 decodes/s at 24 ms, 3.0 px/dot; the sender (2×2 @ 8) became the limit at 18 KB/s.

**Step 5 done (2026-12-14): block mixing.** QR frames are now `ES3:<ID>:<i>:<n>:<block>:<base45>` (block size in every frame; still version 20). Blocks are equal-sized, at most 2,048 chunks; mixed frame i mixes within block (i − n) mod count; the first pass is sent interleaved across blocks. ES2 and ES1 still read (whole-file mixing). `pnpm benchmark 25 --blocks=1024,2048`:

| 25 MB | Whole file | Blocks of 1,024 | Blocks of 2,048 (shipped) |
| --- | --- | --- | --- |
| 40% loss, receiver time | 199 s | 3.1 s | 3.9 s |
| 60% loss, receiver time | 457 s | 4.7 s | 7.2 s |
| Late join at 50%, receiver time | 317 s | 3.4 s | 4.8 s |
| Late join, sent beyond n | 0.2% | 0.6% | 0.5% |
| Slowest frame | 159 ms | ≤ 3.3 ms | ≤ 3.9 ms |
| Wasted mixed frames, random loss | 62–117 | 600–1,600 | 550–1,160 |

Without interleaving, a late join cost 50% extra frames (whole blocks missed while the sender cycled through finished ones). Remaining waste comes from blocks finishing at different times; two-way acks that name finished blocks would remove it. Browser test: 3 MB (2 blocks), 4×2 @ 20, phone joined after 1,272 frames: 61.9 KB/s, checksum OK, mixed overhead 6, quarters 63.9 / 61.4 / 59.6 / 63.2 KB/s (within the 15% criterion).

Real phone, 2×2 @ 30, 1080p, ZXing ×3, after block mixing: 52 KB/s reported. Screenshot mid-run: camera 46 fps, 23 decodes/s at 105 ms, 23 frames/s skipped, 62 codes/s (47 new) of 120 shown, 4.6 px/dot. Decoder-bound with more resolution than needed, so the scan page now shrinks frames to ~3.8 px/dot before decoding (scale set each second from measured corners, 40–100%). Simulated camera at 5.0 px/dot: decoding at 76%, 47 → 34 ms a decode, every code still read.

Recovery overhead stays at ~20 frames whatever the loss. Receiver CPU is the issue: it grows with the number of held mixed rows times the file's chunk count, so heavy loss or a late join on a large file costs seconds of main-thread time, and at 160 codes/s one frame has ~6 ms. That points at step 5 (block mixing, which bounds the row width) and step 4 (move the receiver to a worker) as the next work, gated on the 25 MB run and on step 1's real-phone numbers.

## Current QR baseline

The sender defaults to 30 display updates per second (8 before 2026-12-15) with one code or a 2×2 grid. After the first pass, mixed frames help recover missed chunks.

| Configuration | Ideal payload rate | Time for 1 MB |
| --- | ---: | ---: |
| Single QR at 8 FPS | 6.4 KB/s | 2m 36s |
| Four QR codes at 8 FPS | 25.6 KB/s | 39s |
| Four QR codes at 12 FPS | 38.4 KB/s | 26s |
| Four QR codes at 16 FPS | 51.2 KB/s | 20s |
| Four QR codes at 20 FPS | 64 KB/s | 16s |

These ceilings assume every displayed chunk contributes new data. Compression can shorten the transfer. Missed frames, duplicate reads, recovery and processing can lengthen it.

### Simulated-camera results

The [README benchmarks](README.md#speed) used Chrome with the sender and simulated camera sharing one computer, four codes per update and 600 KB of random data. Physical phone-to-screen performance remains unverified.

| FPS | Measured | Share of ideal rate | With 40% simulated frame loss |
| ---: | ---: | ---: | ---: |
| 8 | 24.9 KB/s | 97% | 14.9 KB/s |
| 12 | 37.3 KB/s | 97% | Unreported |
| 20 | 57.6 KB/s | 90% | 35.7 KB/s |

At 20 FPS, the reported share of codes captured rose from 61% with serial ZXing decoding to 99% with the worker pool. Capture rate counts codes read. Throughput measures useful bytes recovered over time.

## Camera timing and grid size

Start with one display update per two camera frames to reduce rolling-shutter artifacts. Test faster rates too. Mixed-frame recovery can tolerate misses, so rank settings by useful bytes recovered per second. At 800 bytes per code, the 100 KB/s target requires 125 useful full-size chunks per second.

| Grid | 12 FPS | 15 FPS | 20 FPS | 30 FPS | Ideal camera px per module |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2×2 | 38.4 | 48 | 64 | 96 | 5.35 |
| 3×2 | 57.6 | 72 | 96 | 144 | 5.35 |
| 4×2 | 76.8 | 96 | 128 | 192 | 4.75 |
| 3×3 | 86.4 | 108 | 144 | 216 | 3.56 |

Rates are theoretical KB/s. Pixel estimates assume a 1920×1080 landscape capture, 101 modules per side including the app's margins, perfect framing and no inter-code gaps. Measure actual sizes on the phone.

**Use 4×2 at 20 FPS as the reference for higher-capacity layouts.** It needs about 78.1% of ideal throughput to reach 100 KB/s. At 80% it delivers 102.4 KB/s, while 15 FPS at 95% delivers 91.2 KB/s. These are examples. A 3×3 grid at 15 FPS needs about 92.6% and leaves less room for each code.

## Phase 1 — Sustain throughput from capture through verification

### Proposed acceptance criteria

On each device pair used to claim the milestone, record the hardware, browser, camera mode and sender settings. Use random, incompressible files and time from the first displayed payload through successful SHA-256 verification. Report preparation time separately.

- Sustain at least 100 KB/s of verified file data. Complete 5 MB within 50 seconds and 10 MB within 100 seconds.
- Require ten consecutive successful transfers per tested size with matching SHA-256 hashes. Report failures and retries.
- Keep the drop in useful throughput from the first to the last quarter of the payload under 15%. Include recovery in the final quarter and report verification time separately.
- Keep the interface responsive during recovery. Log long tasks and check that progress and stop controls respond under load.

### 1. Measure real-phone performance

- Record granted camera resolution and FPS, observed camera FPS, worker saturation, skipped frames, decode latency, unique reads per grid position and actual sender update rate. Provide a copyable result summary that also includes mixed-frame overhead: mixed frames caught beyond the number of chunks missed. Measure reconstruction time separately because extra frames alone cannot identify CPU cost.
- Count only independent chunks toward useful throughput. Report transfer time through SHA-256 verification, startup time and compression savings separately.
- Establish a 2×2 baseline at 8, 12 and 15 FPS. Change one variable per run. Repeat with random data and compressible files.
- Test 100 KB for startup overhead, 1 MB for everyday use, 5 MB for sustained speed, 10 MB for memory and recovery, and 25 MB for thermal stability. Compare early, middle and late throughput. Confirm the 100 KB/s milestone on repeated verified transfers of at least 5 MB of random data.

Track backpressure at each stage. Sample queue depth, oldest pending chunk age and peak memory where available. Compare decoded codes per second with duplicates, independent chunks per second and time spent in reconstruction. A growing queue with steady camera delivery points to downstream work.

### 2. Build repeatable synthetic benchmarks

Add a proposed pnpm benchmark command using deterministic seeds. Save settings, revision, runtime and results for comparisons. Run the same traces against the current receiver and each candidate. Keep physical camera tests separate.

| Scenario | What to measure |
| --- | --- |
| 0%, 10%, 25%, 40% and 60% random loss | Processing rate, recovery cost and extra frames |
| Burst loss and repeated misses in one grid position | Recovery from interruptions and uneven losses |
| Late join halfway through the first pass | Time to completion and uneven block progress |
| Duplicate and out-of-order delivery | Deduplication, independent progress and correct reconstruction |

Run 6, 10 and 25 MB cases. Record peak memory, wall time, CPU time where available, recovery frames beyond the missed count and final checksum. Test both maximum processing speed and paced arrival at 125–200 chunks per second.

### 3. Make progress accounting incremental

- Replace the scan of all known chunks in Receiver.received with a running byte count. Include held mixed rows and account for the shorter final chunk as rows become known. Test against the existing calculation after each frame and reset.
- Batch worker results, test 5–10 numeric updates per second and redraw only changed grid cells. Flush immediately on completion.
- Measure the cost of parsing duplicates. Consider skipping known frame IDs before decoding payloads after checking the session and header.

### 4. Prototype a reconstruction worker

Move receiver state, mixed-frame solving, decompression and SHA-256 verification into one dedicated worker. Keep camera scheduling and UI on the main thread. Send batches from the QR decoders, publish compact progress and acknowledgment snapshots, and return the verified file once.

Bound the pending queue and slow camera dispatch if reconstruction falls behind. Test cancellation, restart, stale results, two-way acknowledgments and manual missing-chunk requests. Compare against the main-thread baseline on low-core phones to measure contention and messaging costs.

### 5. Benchmark block-based fountain recovery

The recorded 6 MB test at 40% loss took 7.8 seconds of decoding on the test PC. The earlier estimate of roughly two minutes and 60 MB of held rows at 25 MB is an extrapolation. Verify scaling before changing the format.

Compare whole-file mixing with blocks of 256, 512, 1,024, 2,048 and 4,096 chunks. Cycle through blocks and measure wasted frames for completed blocks, time waiting for the slowest block and overhead relative to whole-file recovery. Include a short final block, late joins and burst losses. Choose a block size by verified completion time and peak memory.

#### Transfer identity and compatibility

Before shipping incompatible mixing or chunking changes, define a compact versioned descriptor with the file ID, transfer session ID, chunk size, block size and encoding version. Make it recoverable by late joiners. Account for header bytes when measuring QR capacity. Keep ES1 and ES2 readable, isolate incompatible sessions and test restarting the same file with different settings. Retain full SHA-256 verification.

### 6. Test fullscreen and landscape framing

Remove the 720 px cap in fullscreen. Hold grid and FPS constant to isolate readability gains. Keep clear margins and a single-code fallback.

### 7. Prepare QR matrices in sender workers

The sender keeps up at 20 FPS with four codes on a 720 px canvas: 80 codes per second. A 4×2 grid at 20 FPS needs 160. Building one version 20 code takes about 4.2 ms on the test PC, so about 670 ms of every second goes to encoding on the main thread before any drawing. Slower laptops will fall behind.

- Build QR module matrices ahead of time in one or two workers. Keep a rolling buffer of upcoming frames and invalidate it when settings or missing-chunk requests change.
- On the main thread, draw each matrix at 1 px per module and scale it up in one draw with smoothing off, at a whole number of screen pixels per module.
- As a fallback, a fixed mask pattern cuts encoding to about 2.4 ms per code, at some risk to readability. Measure before using it.

### 8. Test camera capture and display timing

#### Test 60 FPS camera capture

Request an ideal frame rate of 60 at 1920×1080. Try 1280×720 if needed. Compare against 30 FPS at full resolution to measure whether faster capture offsets smaller codes in the camera image.

#### Synchronize updates with display refresh

Use requestAnimationFrame and hold each update for whole refresh intervals. Test 12, 15, 20 and 30 FPS on 60 Hz displays. Compare actual update intervals against the current timer and expose rates up to 30 FPS for testing.

#### Decoder load

- Compare the whole-frame pool with grid tracking, cropping, lower capture resolutions and decoding separate regions in parallel. Count bitmap preparation time, and fall back to whole-frame detection if tracking fails.
- Compare native and ZXing performance on available devices before choosing optimizations.
- Expect ZXing on iPhone to be the first decoder bottleneck: eight codes per 1080p frame at 20 FPS will likely saturate three workers. If step 1 shows frequent skips there, crop each code's region from its tracked position and decode the crops in parallel.

### 9. Compare grid layouts and payload sizes

Test 3×2 and 4×2 against 2×2 at the same display rate, then sweep rates on each layout. Track misses near the edges. Try 3×3 after measuring framing and decode load.

Compare configurations at 20 FPS on the same phone and display. Fewer codes may reduce detection and reconstruction work, while higher density may lower readability.

| Grid | Bytes per code | Ideal KB/s |
| --- | ---: | ---: |
| 4×2 | 800 | 128 |
| 3×2 | 1,000 | 120 |
| 2×2 | 1,500 | 120 |
| 2×2 | 1,800 | 144 |
| 3×2 | 1,200 | 144 |

#### Experimental presets

Use these 800-byte presets as reproducible test shortcuts. Keep manual controls and choose defaults only after real-device trials.

| Preset | Grid | FPS | Ideal KB/s |
| --- | --- | ---: | ---: |
| Compatibility | 1×1 | 8 | 6.4 |
| Standard | 2×2 | 12 | 38.4 |
| Fast | 3×2 | 15 | 72 |
| Performance | 4×2 | 20 | 128 |
| Experimental | 4×2 | 30 | 192 |

#### Tune payload size (real phone only)

| Bytes per QR | Ideal rate with four codes at 12 FPS |
| ---: | ---: |
| 400 | 19.2 KB/s |
| 600 | 28.8 KB/s |
| 800 (current) | 38.4 KB/s |
| 1,000 | 48 KB/s |
| 1,500 | 72 KB/s |

Per area of screen, data density barely changes with QR version. Fewer, bigger codes (versions 25–30) mainly save quiet zones, finder patterns and gaps, at a higher decode cost per code. Measure where increased density starts costing more missed reads than it saves. Choose chunk size before encoding so mixed frames retain consistent chunk boundaries.

### 10. Add QR-only calibration and positioning guidance

Start with positioning guidance. Forward available corner points from the decoder workers, which currently return only text. Estimate pixels per module using the detected side length and the actual QR version. Version 20 has 97 modules across without margins. Build the calibration sequence after step 1 shows whether the best settings vary between phones. Until then, the live readout and the speed slider cover most of it.

- A Calibrate button starts a short sequence of generated frames. Encode the test configuration, sequence number, cell position and expected count so the receiver can identify missed and duplicate codes without audio.
- Rank configurations by unique payload bytes received per second. Show the recommendation on the phone for manual selection on the sender. Save it locally and offer recalibration when the camera, orientation or display changes.
- Where available, use QR corner coordinates to estimate pixels per module. Test 3.5 px as an initial warning threshold. Use framing and persistent misses to suggest moving closer, backing up to fit the grid or rotating to landscape.

#### Test staggered updates

Alternate two checkerboard groups half an update interval apart while preserving each code's display duration. Start with 15 FPS on 60 Hz so the offset is exactly two refreshes. Compare against simultaneous updates at equal payload rates. Keep staggering only if it improves verified throughput.

Expect little gain. Each code is still displayed for the same duration, so the chance that a camera frame captures it cleanly is unchanged. Test it cheaply once grid drawing supports per-cell updates, and treat it as low priority.

#### Further encoding and compression gains (low priority)

- Raw binary payloads: probably not worth it. Base45 in alphanumeric mode costs 8.25 bits per byte against 8 in byte mode, so about 3% to gain, and Android's native detector returns text, so binary may not survive it.
- Brotli isn't available in every browser's CompressionStream, and Zstandard would need a WASM dependency. Measure savings by file type.
- Revisit the 10% savings threshold. Count preparation and decompression time when evaluating savings.
- Consider optional image resizing or recompression only when the user explicitly accepts a changed file.

## Phase 2 — Adaptive transfers

Start from the QR-only calibration result. Compare continuous audio feedback with that fixed setting when lighting, framing or decoder load changes.

### 11. Use audio feedback to tune QR transmission

Use the existing two-way audio channel to send compact summaries of useful throughput, missed frames and readability by grid position. Budget feedback alongside existing acknowledgments.

- Calibrate density and grid size before transfer. Adjust FPS and layout during transfer as conditions change.
- Probe a higher rate, measure useful bytes per second and back off if performance declines. Avoid repeated switching near the optimum.

Illustrative trial with a fixed grid and payload size

| Elapsed | Display FPS | Codes received | Next action |
| ---: | ---: | ---: | --- |
| 0s | 8 | 98% | Increase |
| 3s | 12 | 95% | Increase |
| 6s | 16 | 87% | Increase |
| 9s | 20 | 52% | Decrease |
| 12s | 16 | 89% | Hold |

### 12. Explore faster sound transfers (parked)

Sound currently delivers about 9 B/s. Prioritize feedback for optical transfers, then benchmark faster ggwave protocols and shorter gaps than the current 300 ms. Longer-term experiments include continuous streaming, multiple simultaneous carriers using OFDM and adaptive error correction.

## Phase 3 — Custom optical Turbo mode

Research target of 100–500 KB/s or higher. Validate a monochrome prototype before adding color.

Revisit after real-phone testing if standard QR falls short. Prototype QR-assisted transfer first. Use a standard QR code to establish configuration, permanent markers to locate a monochrome payload grid, and the existing mixed-frame recovery and SHA-256 verification. Keep standard QR available as a fallback. Measure gains against the best QR configuration on the same hardware before investing in color.

### 13. Build a fixed optical data grid

- Use four persistent corner markers for tracking and perspective correction.
- Sample known cell positions directly after initial alignment. Reacquire the grid after movement or loss of tracking.
- Include frame synchronization markers and error correction. Test partial frames caused by camera rolling shutter and screen refresh.
- Explore GPU decoding and reuse compression, mixed-frame recovery and final checksum verification.

| Data grid | Bits per cell | FPS | Raw capacity |
| --- | ---: | ---: | ---: |
| 150×150 | 1 | 15 | 42 KB/s |
| 200×200 | 1 | 20 | 100 KB/s |
| 250×250 | 2 | 20 | 313 KB/s |
| 300×300 | 3 | 30 | 1.01 MB/s |

Raw capacity equals cells × bits per cell × FPS ÷ 8. These ceilings exclude markers, synchronization, error correction and dropped frames.

### 14. Test multicolor encoding

Start with four colors and a calibration strip around the grid. Measure sensitivity to white balance, exposure, ambient light and color bleeding. Keep monochrome available in poor conditions.

| Colors | Bits per cell | Raw capacity multiplier |
| ---: | ---: | ---: |
| 2 | 1 | 1× |
| 4 | 2 | 2× |
| 8 | 3 | 3× |
| 16 | 4 | 4× |

## Experimental milestones

Use 50 KB/s as the initial reliability target, 100 KB/s as the next milestone and 150 KB/s as a stretch goal. Treat 250 and 500 KB/s as research targets. At those five rates, 1 MB takes approximately 20, 10, 6.7, 4 and 2 seconds respectively.

## Illustrative transfer times

Assumes sustained useful throughput with no compression or setup time.

| File size | 10 KB/s | 50 KB/s | 100 KB/s | 500 KB/s |
| --- | ---: | ---: | ---: | ---: |
| 100 KB | 10s | 2s | 1s | 0.2s |
| 1 MB | 1m 40s | 20s | 10s | 2s |
| 5 MB | 8m 20s | 1m 40s | 50s | 10s |
| 10 MB | 16m 40s | 3m 20s | 1m 40s | 20s |
