// End-to-end tests for the Script Designer page. Needs the .NET runtime in public/_framework
// (run `node ../build.mjs` once). `npm run test:e2e` starts its own dev server.
import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.DESIGNER_PORT ?? 5393);

export default defineConfig({
    testDir: 'e2e',
    timeout: 60_000,
    expect: { timeout: 15_000 },
    fullyParallel: true,
    // A cold dev server optimizes dependencies on first load and reloads the page once, which can break a
    // test that is navigating at that moment. A retry covers that; a real failure fails twice.
    retries: 1,
    workers: process.env.CI ? 2 : 4,
    reporter: [['list']],
    use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure', ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } },
    webServer: { command: `npx vite --host 127.0.0.1 --port ${port} --strictPort`, url: `http://127.0.0.1:${port}/playground/designer/`, reuseExistingServer: true, timeout: 60_000 },
});
