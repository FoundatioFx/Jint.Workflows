// End-to-end tests for the Script Designer page. Needs the .NET runtime in public/_framework
// (run `node ../build.mjs` once). `npm run test:e2e` builds the site and serves the build: a dev server
// compiling Monaco's workers on demand drops some of them when many pages load at once.
// E2E_DEV=1 runs against the dev server instead, for a quick loop while working on a test.
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.DESIGNER_PORT ?? 5393);

export default defineConfig({
    testDir: 'e2e',
    timeout: 60_000,
    expect: { timeout: 15_000 },
    fullyParallel: true,
    // A retry covers a slow machine; a real failure fails twice.
    retries: 1,
    workers: process.env.CI ? 2 : 4,
    reporter: [['list']],
    use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure', ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } },
    webServer: {
        command: process.env.E2E_DEV
            ? `npx vite --host 127.0.0.1 --port ${port} --strictPort`
            : `npx vite build --outDir .e2e-dist --emptyOutDir --logLevel warn && npx vite preview --outDir .e2e-dist --host 127.0.0.1 --port ${port} --strictPort`,
        url: `http://127.0.0.1:${port}/playground/designer/`, reuseExistingServer: false, timeout: 180_000,
    },
});
