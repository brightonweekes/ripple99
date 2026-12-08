# Ripple99 Card Scanner — Free Asset Hosting Setup (Cloudflare R2 + Local Dev)

Ripple99's client-side MTG Card Scanner (Option A) keeps `public/data/cards.min.json` untouched and stays **100% free (\$0/month)** by serving the lazy-loaded scanner binary shards (`~6–8 MB`) and quantized ONNX models (`~12–18 MB`) outside of Git and Cloudflare Pages' 25 MiB per-file limit.

---

## 1. Local Development (Zero Cloud Setup Required)

When `VITE_SCANNER_ASSET_BASE_URL` is unset (the default), the app automatically loads scanner assets from:

```text
/scanner-data/  -->  public/scanner-data/  (git-ignored)
```

Place generated scanner files and ONNX models in `public/scanner-data/` (Phase 1's `npm run build:scanner` writes directly here):

```text
public/scanner-data/
  scanner-manifest.json
  scanner-printings.bin
  scanner-art-vectors.bin
  scanner-set-symbols.bin
  models/
    models-manifest.json
    vision-encoder-int8.onnx
    ocr-rec-int8.onnx
    ocr-dict.txt
  wasm/
    ort-wasm-simd-threaded.wasm
    ort-wasm-simd-threaded.mjs
    ort-wasm-simd-threaded.jsep.wasm
    ort-wasm-simd-threaded.jsep.mjs
```

---

## 2. Production Hosting on Cloudflare R2 Free Tier (\$0/month)

Cloudflare R2's free tier includes **10 GB storage**, **10 million Class B reads/month**, and **\$0 egress bandwidth** — ideal for static binary indexes cached in users' browsers via `IndexedDB` and `CacheStorage`.

1. **Create an R2 Bucket:**
   * Open **Cloudflare Dashboard → R2 Object Storage → Create bucket**.
   * Name it e.g. `ripple99-scanner-assets` (Automatic location).
2. **Enable Public Read Access:**
   * Open the bucket's **Settings → Public access**.
   * Either enable the managed **`r2.dev` subdomain** (`https://pub-<hash>.r2.dev` — already whitelisted in [`public/_headers`](./public/_headers)), **or** attach a custom domain (e.g. `scanner.yourdomain.com`, and add that origin to `connect-src` in `public/_headers`).
3. **Configure Bucket CORS Policy:**
   * Under **Settings → CORS Policy**, add:

```json
[
  {
    "AllowedOrigins": [
      "https://ripple99.pages.dev",
      "http://localhost:5173",
      "http://127.0.0.1:5173"
    ],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["Content-Length", "ETag"],
    "MaxAgeSeconds": 86400
  }
]
```

4. **Point Cloudflare Pages at Your R2 Bucket:**
   * Go to **Cloudflare Pages → `ripple99` → Settings → Environment variables**.
   * Add `VITE_SCANNER_ASSET_BASE_URL` = `https://pub-<your-hash>.r2.dev` (no trailing slash) for **Production** (and Preview if desired).
   * Redeploy Cloudflare Pages.
5. **Upload Assets & Headers (Important — Explicit MIME Types):**
   * `scanner-manifest.json`: `Content-Type: application/json`, `Cache-Control: public, max-age=60, must-revalidate`
   * `wasm/*.mjs`: **`Content-Type: text/javascript`** *(required for browser ES module `import()`; omitting `--content-type` in Wrangler leaves MIME blank and breaks WASM init)*, `Cache-Control: public, max-age=31536000, immutable`
   * `wasm/*.wasm`: **`Content-Type: application/wasm`**, `Cache-Control: public, max-age=31536000, immutable`
   * `models/models-manifest.json`: `Content-Type: application/json`, `Cache-Control: public, max-age=31536000, immutable`
   * `models/ocr-dict.txt`: `Content-Type: text/plain; charset=utf-8`, `Cache-Control: public, max-age=31536000, immutable`
   * All `.bin` and `.onnx` files (requested with `?v=<hash>`): `Content-Type: application/octet-stream`, `Cache-Control: public, max-age=31536000, immutable`

   Example one-shot upload with Wrangler:
   ```bash
   BUCKET="ripple99-scanner-assets"
   npx wrangler r2 object put "$BUCKET/scanner-manifest.json" --file=public/scanner-data/scanner-manifest.json --content-type="application/json" --cache-control="public, max-age=60, must-revalidate" --remote
   npx wrangler r2 object put "$BUCKET/models/models-manifest.json" --file=public/scanner-data/models/models-manifest.json --content-type="application/json" --cache-control="public, max-age=31536000, immutable" --remote
   npx wrangler r2 object put "$BUCKET/models/ocr-dict.txt" --file=public/scanner-data/models/ocr-dict.txt --content-type="text/plain; charset=utf-8" --cache-control="public, max-age=31536000, immutable" --remote
   for f in scanner-printings.bin scanner-art-vectors.bin scanner-set-symbols.bin models/vision-encoder-int8.onnx models/ocr-rec-int8.onnx; do
     npx wrangler r2 object put "$BUCKET/$f" --file="public/scanner-data/$f" --content-type="application/octet-stream" --cache-control="public, max-age=31536000, immutable" --remote
   done
   for f in wasm/ort-wasm-simd-threaded.mjs wasm/ort-wasm-simd-threaded.jsep.mjs; do
     npx wrangler r2 object put "$BUCKET/$f" --file="public/scanner-data/$f" --content-type="text/javascript" --cache-control="public, max-age=31536000, immutable" --remote
   done
   for f in wasm/ort-wasm-simd-threaded.wasm wasm/ort-wasm-simd-threaded.jsep.wasm; do
     npx wrangler r2 object put "$BUCKET/$f" --file="public/scanner-data/$f" --content-type="application/wasm" --cache-control="public, max-age=31536000, immutable" --remote
   done
   ```

---

## 3. Running Your 99.5% Real-World Physical Card Benchmark (Phase 6)

To empirically verify **>= 99.5% accuracy (<= 1 error per 200 cards)** on your own physical Magic cards, Ripple99 includes an automated benchmark harness (`scripts/benchmark-scanner.ts`) that executes the **exact same CV geometry, lighting normalization, vision embedding, optional ONNX OCR, and exact-set disambiguator** used in the browser worker.

1. **Scaffold the Git-Ignored Benchmark Folder:**
   ```bash
   npm run benchmark:scanner -- --init
   ```
   This creates `benchmark-photos/manifest.csv` (already ignored by `.gitignore`).

2. **Collect ~200+ Real Phone Photos Across 6 Buckets:**
   Place your phone photos inside `benchmark-photos/` and list each row in `manifest.csv` (`photo_path,expected_name,expected_set,expected_collector_number,condition_tag,expected_art_style,cropped`):
   * `daylight` (~40 cards): bright indirect natural light
   * `dim-lamp` (~40 cards): warm indoor / low-light room
   * `glare-sleeves` (~40 cards): glossy dragon-shield / penny sleeves under overhead lights
   * `alt-art` (~40 cards): borderless, showcase, extended art, retro frame, Secret Lair
   * `multi-reprint` (~40 cards): multiple sets of *Sol Ring*, *Command Tower*, *Arcane Signet*, *Swords to Plowshares*, *Cultivate*
   * `pre-2014-foil` (~30+ cards): old-border, white-border, foils, and MDFC front/back faces

3. **Build Your Local Full Index & Run the Benchmark:**
   ```bash
   npm run build:scanner
   npm run benchmark:scanner
   ```
   *(For a quick zero-photo self-test of the pipeline, run `npm run benchmark:scanner -- --synthetic-smoke`.)*

4. **Inspect the Scorecard & Visual Failure Crops:**
   The runner writes `benchmark-photos/report/scorecard.md` and `scorecard.json` with:
   * **Card Name Accuracy** (target `>= 99.8%`)
   * **Art Style Accuracy** (target `>= 99.5%`)
   * **Exact Set Auto-Match & Top-3 1-Tap Coverage** (target `>= 99.5%`)
   * **False Auto-Lock Rate** (target `<= 0.5%` — unsure printings should route to the 1-tap disambiguator rather than auto-locking the wrong set)
   * **Latency (p50 / p95 / max ms)** and a **per-bucket table**
   * For every miss, visual debug PNGs in `benchmark-photos/report/failures/`:
     * `*-overlay.png`: detected 4-corner quad & guide frame on your photo
     * `*-normalized.png`: exact rectified `360 × 504` CLAHE crop sent to vision
     * `*-collector.png`: 2× upscaled inverted bottom-left collector-code crop sent to OCR

---

## 4. Local AI ONNX Vision & Mobile OCR Setup (Turnkey)

Ripple99 supports a hybrid client-side AI pipeline combining **quantized ONNX Vision** (MobileCLIP-S0 INT8 by default, or DINOv2-Small INT8 for maximum glare invariance) + **smart cascaded PP-OCRv4/v5 Mobile OCR** (title bar verification + batched dual-line M15+ collector code OCR + pre-2015 copyright year fallback) + **lighting-resilient multi-channel CV geometry**:

1. **Provision Local ONNX Models & ORT WASM Runtimes in One Command:**
   ```bash
   npm run setup:scanner-models
   ```
   This stages:
   * `wasm/ort-wasm-simd-threaded.{wasm,mjs}` (~14.8 MB WASM-only for non-WebGPU mobile devices) and `wasm/ort-wasm-simd-threaded.jsep.{wasm,mjs}` (WebGPU + WASM SIMD) directly from `node_modules/onnxruntime-web/dist/`.
   * `models/vision-encoder-int8.onnx` — Quantized INT8 **MobileCLIP-S0** (`--vision=mobileclip-s0`, ~12 MB, fastest on mobile WASM SIMD + WebGPU) or **DINOv2-Small** (`--vision=dinov2-small`, ~22 MB, CLS + patch-mean pooling for extreme glare).
   * `models/ocr-rec-int8.onnx` + `models/ocr-dict.txt` — **PP-OCRv4/v5 English Mobile Recognition** (~10 MB) for single-line Title Bar and split dual-line M15+ collector code (`0328 U` / `CMM ★ EN`) recognition.
   * `models/models-manifest.json` — Verified input shapes, channel order, normalization stats, and SHA-256 hashes (self-tested live in `onnxruntime-web`).

2. **Re-Embed the Artwork Index with Your Local ONNX Vision Model:**
   ```bash
   npm run build:scanner -- --model=public/scanner-data/models/vision-encoder-int8.onnx
   ```
   *(Both `--model=` and `--onnx-model=` are accepted. The incremental disk cache automatically reads `models/models-manifest.json`, invalidates on `modelId` changes, and checkpoints every 500 artworks.)*

3. **Iterate on Any Remaining Misses:**
   * *Quad alignment misses (`*-overlay.png`):* Adjust per-band edge thresholds in `src/scanner/cardGeometry.ts`.
   * *Collector-code misreads (`*-collector.png`):* Adjust `CARD_TEXT_ROIS.collectorTopLine` / `collectorBottomLine` or character-confusion weights in `src/scanner/ocrPostProcess.ts`.
   * *False auto-locks (> 0.5%):* Tighten `autoLockThreshold` / `autoLockMinMargin` in `src/scanner/setDisambiguator.ts` so ambiguous vintage/reprint cards present the 1-tap disambiguator strip instead of guessing.
   * Re-run `npm run benchmark:scanner -- --fail-below-target` until the gate prints **PASS**.
