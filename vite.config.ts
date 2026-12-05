import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  assetsInclude: ['**/*.onnx', '**/*.wasm'],
  resolve: {
    // Use external ORT WASM loaded lazily from `ort.env.wasm.wasmPaths` (R2 / `/scanner-data/ort/`)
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
