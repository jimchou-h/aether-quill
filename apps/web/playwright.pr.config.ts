import { defineConfig, devices } from '@playwright/test';

const port = Number(process.env.AQ_PLAYWRIGHT_PORT ?? 4179);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('AQ_PLAYWRIGHT_PORT must be a valid port');
}
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './e2e',
  outputDir: `./test-results-pr/${port}`,
  testMatch: [
    'next-chapter-discussion.smoke.spec.ts',
    'workbench-persona-continuity.smoke.spec.ts',
    'chapter-jump.spec.ts',
    'writing-dialog-viewport.spec.ts',
    'workbench-writing-session.spec.ts',
    'knowledge-index-version.spec.ts',
    'chapter-draft-recovery.spec.ts',
    'chapter-persona-states.spec.ts',
    'chapter-scene-usage.spec.ts',
    'author-operation-usage.spec.ts',
    'project-token-usage.spec.ts',
    'chapter-segment-review.spec.ts',
    'chapter-segment-review-resume.spec.ts',
    'chapter-segment-review-timeline.spec.ts',
    'project-token-usage-race.spec.ts',
    'project-settings-navigation.spec.ts',
  ],
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    command: `pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
