import { createReadStream, existsSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * Serves `/scanner-data/*` directly as raw static files (bypassing Vite's `/public` module
 * transform check so `onnxruntime-web` can dynamically `import('/scanner-data/wasm/*.mjs')`
 * in `vite dev` and `vite preview`), and removes `dist/scanner-data/` after `vite build` so
 * Cloudflare Pages deploys stay strictly under the 25 MiB per-file hard cap.
 */
function scannerDataAssetPlugin(): Plugin {
  const scannerDataDir = path.resolve(process.cwd(), 'public', 'scanner-data');

  const serveRawScannerAsset = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): void => {
    const cleanPath = (req.url ?? '/').split('?')[0] ?? '/';
    const resolved = path.resolve(scannerDataDir, `.${cleanPath}`);
    if (!resolved.startsWith(scannerDataDir) || !existsSync(resolved)) {
      next();
      return;
    }
    const st = statSync(resolved);
    if (!st.isFile()) {
      next();
      return;
    }
    if (resolved.endsWith('.json')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
    else if (resolved.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
    else if (resolved.endsWith('.mjs') || resolved.endsWith('.js')) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    } else if (resolved.endsWith('.txt')) {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    } else {
      res.setHeader('Content-Type', 'application/octet-stream');
    }
    res.setHeader('Content-Length', String(st.size));
    res.setHeader('Cache-Control', 'no-cache');
    createReadStream(resolved).pipe(res);
  };

  return {
    name: 'ripple99-scanner-data-assets',
    configureServer(server) {
      // Runs BEFORE Vite's transformMiddleware so `/scanner-data/wasm/ort-wasm-*.mjs`
      // is served as raw JS instead of throwing Vite's "/public cannot be imported" error.
      server.middlewares.use('/scanner-data', serveRawScannerAsset);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/scanner-data', serveRawScannerAsset);
    },
    closeBundle() {
      const distScannerDir = path.resolve(process.cwd(), 'dist', 'scanner-data');
      if (existsSync(distScannerDir)) {
        rmSync(distScannerDir, { recursive: true, force: true });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), scannerDataAssetPlugin()],
  assetsInclude: ['**/*.onnx', '**/*.wasm'],
  resolve: {
    // Use external ORT WASM loaded lazily from `ort.env.wasm.wasmPaths` (R2 / `/scanner-data/wasm/`)
    // instead of bundling the 29.5 MB `.jsep.wasm` binary into `dist/assets/` (Cloudflare Pages 25 MiB cap).
    conditions: ['onnxruntime-web-use-extern-wasm'],
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web'],
  },
  worker: {
    format: 'es',
  },
});
