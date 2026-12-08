# GEMINI.md — Ripple99 Agent Guidelines

Ripple99 (*"Build Decks, Not Piles"*) is a fast, offline-first, browser-native Magic: The Gathering Commander deck builder and client-side card scanner built with **React 19**, **TypeScript**, **Vite 6**, **Tailwind CSS v4**, **Dexie (IndexedDB)**, and **Web Workers**.

Every architectural decision, feature, and code change must uphold the four non-negotiable pillars below.

---

## 1. Non-Negotiable Product & Engineering Pillars

### 1.1 Always \$0 / Free-Tier Forever
- **Cloudflare Pages 25 MiB per-file hard limit:** Every file emitted into `dist/` MUST remain strictly under **25 MiB** (verified in CI).
- **Keep `public/data/cards.min.json` compact:** Never add bloated or redundant fields to the serialized card catalog; it must stay safely under 25 MiB.
- **Keep heavy/optional assets out of Git and Pages:** Card scanner binary shards (`public/scanner-data/`), quantized ONNX models, and the external ORT WASM runtime MUST NOT be committed to Git or bundled into `dist/`. Keep `conditions: ['onnxruntime-web-use-extern-wasm']` in `vite.config.ts` and serve scanner assets lazily from **Cloudflare R2 Free Tier** (10 GB storage, 10M Class B reads/month, \$0 egress) in production or `/scanner-data/` in local dev.
- **No paid APIs or runtime servers:** Never introduce backend compute servers, paid APIs, paid image/ML inference endpoints, or SaaS dependencies that incur hosting costs.
- **Optional Firebase Spark only:** Cloud accounts, deck sync, and friend sharing (`src/cloud/`, `firestore.rules`) must stay comfortably within Firebase Spark's free tier and remain 100% optional.
- **Free automation:** Nightly catalog and scanner index updates run via GitHub Actions (`.github/workflows/update-cards.yml`, `update-scanner-index.yml`).

### 1.2 Clean, Intuitive UI
- **Clarity over clutter:** Keep layouts clean, scannable, and purposeful on both desktop and mobile viewports. Avoid crowded toolbars, redundant controls, or visual noise.
- **Low-friction flows:** Prefer direct, intuitive interactions (e.g., instant search, inline edits, 1-tap disambiguation in the card scanner, clear empty/loading/error states).
- **Hide implementation internals:** Never expose internal bitmasks, raw IDs, schema versions, or developer jargon in normal user-facing UI.
- **Accessible & resilient:** Maintain readable contrast, sensible keyboard/focus behavior in modals and inputs, and graceful fallbacks when optional features (camera, cloud sync, network) are unavailable.

### 1.3 Offline-First Always
- **Core features must work 100% offline:** Deck building, Commander rule validation, instant card search & Method A synergy scoring, import/export, `?d=...` URL sharing, and card scanning (once its local index is synced) must function with zero network connectivity using **IndexedDB (`Dexie`)**, **CacheStorage**, and the service worker (`public/sw.js`).
- **Zero-config local execution:** Leaving all environment variables unset (no `.env.local`) must run the full app cleanly with zero Firebase or analytics network calls.
- **Online only when explicitly necessary:** Limit runtime network requests to:
  1. Checking lightweight manifests (`manifest.json`, `scanner-manifest.json`) to refresh cached data when online.
  2. Loading uncached Scryfall card art images (with graceful fallback when offline).
  3. Explicit user-initiated cloud sync/sharing when Firebase is configured.
  4. Offline build scripts (`scripts/`) fetching Scryfall bulk datasets at build/CI time.
- **Never block on the network:** Always fall back cleanly to cached IndexedDB/CacheStorage data if a manifest check times out or fails offline.

### 1.4 Very Fast on Low-End & Mobile Devices
- **Keep the main thread light:** Run heavy computation inside dedicated module Web Workers (`src/workers/` for bitmask search & synergy scoring; `src/workers/scannerWorker.ts` for CV geometry, visual descriptors, vector search, and optional ONNX inference).
- **Strict lazy-loading for heavy modules:** Never statically import `onnxruntime-web` or scanner runtime/CV code into the main app bundle. Keep `src/scanner/scannerConfig.ts` zero-dependency so users who never open the scanner pay **0 bytes** of JS, WASM, or binary index cost.
- **Lean data structures & rendering:** Use typed arrays (`Uint8Array`, `Int8Array`, `Uint32Array`), bitmasks, and compact binary formats for large datasets. Never render unbounded lists of thousands of cards directly in the DOM, and avoid unnecessary React re-renders on hot paths (typing in search, scanning frames, editing decks).
- **Performance budgets:** Preserve `< 100 ms` repeat catalog startup from IndexedDB and `< 25 ms` search/synergy queries (check with `npm run test:perf`).

---

## 2. Repository Map

- `src/components/` — React UI components (`DeckWorkspace`, `HeaderBar`, `CardScannerModal`, etc.)
- `src/deck/` — Commander legality rules, partner/background/companion logic, import/export, `?d=...` binary URL codec
- `src/search/` & `src/workers/` — 5-bit color identity masks, role/theme bitmasks, inverted token search, Method A synergy scoring
- `src/db/` — `Dexie` IndexedDB storage (`cardDb.ts`, `scannerDb.ts`)
- `src/scanner/` — Client-side card scanner pipeline (geometry/rectification, binary codecs, asset sync, visual descriptors, vector search, OCR post-processing, set disambiguation)
- `src/cloud/` — Optional Firebase Auth / Firestore sync & sharing
- `src/pwa/` & `public/sw.js` — PWA / service worker registration and offline caching
- `scripts/` — Zero-runtime-cost Scryfall build pipelines (`build-card-index.ts`, `build-scanner-index.ts`, `benchmark-scanner.ts`, `generate-seo-pages.ts`, `inspect-cards.ts`)
- `functions/` — Cloudflare Pages Function (`index.ts`) for dynamic Open Graph / social bot previews
- `public/_headers` — Security headers, CSP, `Permissions-Policy`, and CDN cache rules

---

## 3. Coding Conventions & Technical Guardrails

- **Runtime:** Node.js `22` (pinned in `.nvmrc` and `.node-version`).
- **Strict TypeScript:** `tsconfig.json` enables `"strict": true` and `"noUncheckedIndexedAccess": true`. Always handle `undefined` cleanly on indexed array/object lookups; avoid `any` and unsafe casts unless genuinely required and justified.
- **Cross-runtime binary codecs:** Code shared between `scripts/` (Node) and `src/` (browser/Web Workers), such as `src/scanner/scannerBinaryCodec.ts`, must use only Web-Standard APIs (`DataView`, typed arrays, `TextEncoder`/`TextDecoder`) — no Node-only imports in `src/`.
- **Security & CSP:** Respect `public/_headers` (`Permissions-Policy: camera=(self)`, strict `Content-Security-Policy`). Never add inline scripts or unapproved external origins without explicitly updating `public/_headers` and explaining why.
- **No secrets in Git:** Never commit `.env`, `.env.local`, or Firebase admin/service-account JSON files (enforced by `.github/workflows/ci.yml`). Keep `public/scanner-data/`, `.cache/`, and `benchmark-photos/` git-ignored.
- **Minimal dependencies:** Prefer Web-Standard APIs and existing dependencies (`react`, `dexie`, `lucide-react`, `tailwindcss`) before adding new npm packages.

---

## 4. Essential Commands & Verification

Always verify changes before finishing a task:

```bash
npm run typecheck      # tsc --noEmit
npm test               # vitest run
npm run build          # tsc --noEmit && vite build && npm run build:seo
```

Additional useful scripts:

```bash
npm run dev                # Start local Vite dev server (http://localhost:5173)
npm run preview            # Preview production dist/ bundle locally
npm run test:perf          # Run search engine performance tests
npm run build:cards        # Rebuild public/data/cards.min.json from Scryfall
npm run build:scanner      # Build/update public/scanner-data/ binary shards
npm run benchmark:scanner  # Run physical card scanner accuracy/latency benchmark
```

When modifying build outputs, dependencies, or bundled assets, also verify that **every file in `dist/` is strictly `< 25 MiB`**.

---

## 5. Additional Project Docs

Consult these files when working on their respective areas:
- `README.md` — High-level architecture and local development overview
- `SCANNER_SETUP.md` — Card scanner local assets, Cloudflare R2 hosting, ONNX upgrades, and physical card benchmarking
- `CLOUD_SETUP.md` — Optional Firebase Spark & Cloudflare Web Analytics setup
- `ROADMAP.md` & `FUTURE_IDEAS.md` — Planned features and design notes
- `BUGS_AND_FIXES.md` — Historical bug context and lessons learned
