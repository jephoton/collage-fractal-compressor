# Collage

**Drop in any photo and watch it dream, live, with no AI model.**

![Collage: a photograph beside the same photograph rebuilt from rules at dream 1.0](docs/media/devpost-thumbnail.png)

**Try it: <https://collage-fractal-compressor.vercel.app>** (Chrome or Edge with WebGPU for the full version)

Collage revives **fractal image coding** (Barnsley; Jacquin, 1992), a 1990s compression
technique that was dropped mainly because encoding took minutes to hours. A photo is stored as a
short list of rules: "this block is a shrunk, turned, contrast-adjusted copy of that bigger
region". Applying the rules to any starting picture, even a pumpkin, over and over, settles on
the photo. WebGPU does the slow search in seconds, so the rules can be edited and the picture
rebuilt in real time on your own GPU. There is no model to download and no server.

Entry for **Kiroween 2026, Resurrection category**.

## What you can do

- Drop a photo or pick one of the four sample plates. The page encodes it on your GPU and shows
  how long that took.
- Bend the rules live. **Dream** pushes each block's contrast toward the limit, **Detail
  negative** turns the detail inside each block inside out, **Kaleidoscope** changes how each
  block is turned, and **Shimmer** gives each block its own contrast. Each can animate; nothing
  moves by itself under `prefers-reduced-motion`.
- Zoom up to 32× and pan. The same rules keep applying at finer scales.
- Read "How it works" on the homepage: four plates worked by the real codec on a small piece of
  a photo (cut into blocks, find a shrunk copy, rebuild from a pumpkin, bend the rules).

Without WebGPU the page falls back to a smaller (128-pixel), slower CPU version and says so.

## Honest limits

- **The zoom invents detail** and is less accurate than plain bicubic enlargement. No method
  recovers detail the camera did not capture.
- **It is not a better codec.** At matched file size, fractal coding lost to JPEG, WebP and AVIF
  on every test crop (a one-off comparison, not kept in the repository).
- **AI can produce similar-looking stills.** What Collage claims is real-time editing on
  ordinary GPUs, no model download, a stable picture from frame to frame, and the same result on
  every device.
- **Flat or repeating images are slow on the GPU path** (a repeating synthetic image took 32.8 s,
  slower than the CPU; [decision 0004](docs/decisions/0004-gpu-encoder-precision.md)).
- The confidence heat-map from the original plan is not shipped: the evidence was mixed
  ([decision 0003](docs/decisions/0003-confidence-go-no-go.md)).

## Measured numbers

All on one machine: AMD RDNA 2 GPU (reported by the browser as `amd / rdna-2`), Chrome 158,
Windows 11, the dev server, 512×512 photos, the adaptive (quadtree) encoder. These are single
measurements, not a benchmark of other hardware.

| Sample | Encode (s), two runs | Frame time while dream animates (median / p95, ms) |
|---|---|---|
| Dresden, colour | 3.73, 4.12 | 15.2 / 17.9 |
| Migrant Mother, grey | 4.24, 2.81 | 11.8 / 14.7 |
| Documerica rowan, colour | 7.66, 6.27 | 16.6 / 22.6 |

Source: `docs/current-state.md` (product page measurements, 2026-11-26). The public deployment
encoded the Dresden sample in 3.12 s and 6.40 s on two loads on 2026-11-28.

## Run it

Needs Node 24 and pnpm.

```
pnpm install
pnpm dev          # http://localhost:5173
pnpm build        # static site in dist/
pnpm test         # Vitest, including fast-check property tests
pnpm typecheck
pnpm shaders:check   # naga validation of the WGSL (needs naga-cli)
pnpm test:gpu     # Playwright in headed Chrome with WebGPU (the /selftest oracle and the product flow)
```

`pnpm study` and the other `pnpm study:*` scripts run the studies in `studies/` on the CPU and
write CSV files to `studies/results/`. The site is a static build; `vercel.json` has the one
rewrite it needs (`/photo`).

## How it is built

- `src/core`: pure TypeScript (no DOM, no WebGPU) and **the specification**: the encoder,
  decoder, quadtree, effects and metrics. It runs in Node under Vitest and fast-check.
- `src/gpu`: raw WebGPU and WGSL (no wrappers): the encoder's search, the decoder, the scale
  ladder zoom and the live viewer. Every GPU result is tested against `src/core`: per block, GPU
  error is within 1e-4 of the CPU best, and GPU decode is within one grey level of the CPU.
- `src/app`: the product page, the `/selftest` oracle page, `/explainer` and the `/viewer`
  development page.
- Invariants the tests enforce: every |s| below 1 (so decoding converges from any start), the
  encoder uses the quantised s and o, and GPU matches CPU as above.

The design and the 12 decision records are in [`docs/`](docs/). The map is
[`docs/architecture.md`](docs/architecture.md).

## Built with Kiro

The repository includes `.kiro/` on purpose.

- **Specs:** eight, in order: `core-codec`, `confidence-study`, `gpu-encoder`, `gpu-decoder`,
  `adaptive-blocks`, `effects`, `colour`, `product-ui` (`.kiro/specs/`).
- **Steering:** product, tech, structure, collaboration and GPU rules (`.kiro/steering/`).
- **Hooks:** `guard-author-owned` blocks agent edits to the files the author writes by hand;
  `wgsl-validate` runs naga on shader saves (`.kiro/hooks/`, scripts in `scripts/hooks/`).
- **Custom agents:** `gpu-tutor` (a tutor that gives hints, not answers) and `shader-reviewer`
  (runs naga and the `/selftest` oracle in a real browser through the Playwright MCP).
- **Property-based tests** challenged assumptions: for example, one disproved that f32 and f64
  error agree to 1e-3, which led to the exact host refit.
- Evidence of how Kiro was used, entry by entry, is in
  [`docs/kiro/usage-journal.md`](docs/kiro/usage-journal.md).

Three things were written by hand by the author as a GPU-programming exercise: the least-squares
derivation, the CPU decoder body (`src/core/decoder.ts`) and the decode shader
(`src/gpu/shaders/decode.wgsl`). Agents wrote the tests and the code around them.

## Status

Feature-complete for the Kiroween 2026 entry. Live status and known issues:
[`docs/current-state.md`](docs/current-state.md).

## Images

The four sample photographs are in the public domain; each is credited on the page and listed
with its source in [`test-images/SOURCES.md`](test-images/SOURCES.md).

## Licence

MIT © Jethro Tan. See [`LICENSE`](LICENSE).
