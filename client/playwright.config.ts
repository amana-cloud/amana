import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests.
 *   e2e/browser: what runs in the page alone (the HTML sanitizer, time zones, files read), no server
 *                needed; every browser.
 *   e2e/app:     the app against the real stack (root compose.yaml) on the fixtures (e2e/fixtures),
 *                an account per test.
 *   e2e/stack:   the app against the real stack, on the development accounts, one test at a time.
 *   e2e/site:    the presentation site's screenshots (website/), from the stack; not a test.
 *
 *   bun run test:e2e                       (browser, all browsers)
 *   bun run test:e2e:app                   (fixtures on the stack, side by side)
 *   bun run test:e2e:stack                 (real stack, one test at a time)
 *   bun run site:screenshots               (the site's images, written to website/dist/assets)
 */
const CI = !!process.env.CI;
// One name for the run, shared by its workers (they inherit the environment): the app tests' accounts
// carry it, and a run removes those that earlier runs left.
process.env.E2E_RUN ??= Date.now().toString(36);

/**
 * The stack's identity provider moved off 8592 (ISSUERD_PORT), or Keycloak in its place
 * (KEYCLOAK_PORT, docker-compose.keycloak.yml): the app must sign in there.
 */
const ISSUERD_PORT = process.env.ISSUERD_PORT;
const KEYCLOAK_PORT = process.env.KEYCLOAK_PORT;
const ISSUER = KEYCLOAK_PORT
  ? `http://keycloak.localhost:${KEYCLOAK_PORT}/realms/amana`
  : ISSUERD_PORT && `http://issuerd.localhost:${ISSUERD_PORT}/realms/amana`;

const french = { locale: 'fr-FR', timezoneId: 'Europe/Paris' };
/** How many app tests run at once on a developer's machine; CI keeps its own count. */
const APP_WORKERS = CI ? undefined : 4;
// The tests compute days and times on the runner: in the browser's zone, wherever they run (CI is UTC).
process.env.TZ = french.timezoneId;

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  expect: { toHaveScreenshot: { animations: 'disabled', caret: 'hide' } },
  use: {
    // The identity provider only redirects back to this origin.
    baseURL: 'http://127.0.0.1:5317',
    trace: 'retain-on-failure',
    ...french,
  },
  projects: [
    { name: 'chromium', testDir: 'e2e/browser', use: { ...devices['Desktop Chrome'], ...french } },
    { name: 'firefox', testDir: 'e2e/browser', use: { ...devices['Desktop Firefox'], ...french } },
    { name: 'webkit', testDir: 'e2e/browser', use: { ...devices['Desktop Safari'], ...french } },
    { name: 'mobile', testDir: 'e2e/browser', use: { ...devices['Pixel 7'], ...french } },
    {
      name: 'site',
      testDir: 'e2e/site',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
    { name: 'site-mobile', testDir: 'e2e/site', use: { ...devices['Pixel 7'] } },
    // The app on the fixtures, in the real stack: an account per test, side by side. A few at a time
    // off CI: the stack's sync service answers its API one request at a time, and many more tests
    // at once than CI runs wait on it past their timeouts.
    { name: 'app', testDir: 'e2e/app', workers: APP_WORKERS, use: { ...devices['Desktop Chrome'], ...french } },
    { name: 'app-mobile', testDir: 'e2e/app', workers: APP_WORKERS, use: { ...devices['Pixel 7'], ...french } },
    // Real accounts share one mailbox server: one test at a time, the files in turn too
    // (fullyParallel only orders the tests of a file; test:e2e:stack runs one worker).
    { name: 'stack', testDir: 'e2e/stack', fullyParallel: false, use: { ...devices['Desktop Chrome'], ...french } },
  ],
  webServer: {
    command: 'bun run dev',
    url: 'http://127.0.0.1:5317',
    reuseExistingServer: !CI,
    // Takes precedence over the .env files.
    env: ISSUER ? { VITE_OIDC_ISSUER: ISSUER, VITE_OIDC_CLIENT_ID: 'amana-web' } : {},
  },
});
