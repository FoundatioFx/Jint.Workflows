/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import process from 'node:process';

// Served by the docs site at /playground/. `node ../build.mjs` copies the .NET runtime into public/_framework first.
export default defineConfig({
    base: '/playground/',
    define: { __BUILD_ID__: JSON.stringify(process.env.GITHUB_SHA?.slice(0, 12) ?? Date.now().toString(36)) },
    build: {
        outDir: '../../docs/public/playground', emptyOutDir: true, chunkSizeWarningLimit: 8000,
        // The playground and the designer share the runtime, the worker and Monaco.
        rollupOptions: { input: { playground: 'index.html', designer: 'designer/index.html' } },
    },
    server: { port: 5287, strictPort: true, fs: { allow: ['..'] } },
    // Crawl both pages at startup, so the dev server doesn't reload when the designer is first opened.
    optimizeDeps: { entries: ['index.html', 'designer/index.html'] },
    // Unit tests and the runtime tests; e2e/ is Playwright's.
    test: { include: ['src/**/*.test.ts'], server: { deps: { external: [/_framework\//] } } },
});
