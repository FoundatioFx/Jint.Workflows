import { defineConfig } from 'vite';
import process from 'node:process';

// Served by the docs site at /playground/. `node ../build.mjs` copies the .NET runtime into public/_framework first.
export default defineConfig({
    base: '/playground/',
    define: { __BUILD_ID__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 12) ?? Date.now().toString(36)) },
    build: { outDir: '../../docs/public/playground', emptyOutDir: true, chunkSizeWarningLimit: 8000 },
    server: { port: 5287, strictPort: true, fs: { allow: ['..'] } }
});
