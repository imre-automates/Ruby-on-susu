import { defineConfig, devices } from '@playwright/test';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './e2e/fakeSupabase';

// Points the built app at a host that only ever exists inside the fake
// Supabase backend each test installs (e2e/fakeSupabase.ts) — nothing here
// ever talks to a real project, online or offline.
export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    headless: true,
    // A real phone viewport — this app is phone-first and some offline
    // behavior (PWA install, service worker) only matters at that size.
    // devices['iPhone 13'] defaults to WebKit (the real iPhone browser) —
    // override back to Chromium explicitly, since that's the only engine
    // installed in this environment.
    ...devices['iPhone 13'],
    browserName: 'chromium',
    launchOptions: process.env.PW_CHROMIUM_PATH
      ? { executablePath: process.env.PW_CHROMIUM_PATH, args: ['--no-sandbox'], headless: true }
      : undefined,
  },
  projects: [
    { name: 'chromium', use: { ...devices['iPhone 13'], browserName: 'chromium' } },
  ],
  webServer: {
    // --host 127.0.0.1 matters in CI: `vite preview` with no --host binds to
    // whatever "localhost" resolves to first, which on some GitHub Actions
    // runners is IPv6-only (::1) — Playwright's readiness probe to
    // 127.0.0.1 then never connects and the whole run times out waiting on
    // webServer, even though the server actually started fine.
    command: 'npm run build && npm run preview -- --port 4173 --host 127.0.0.1',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      VITE_SUPABASE_URL: SUPABASE_URL,
      VITE_SUPABASE_ANON_KEY: SUPABASE_ANON_KEY,
    },
  },
});
