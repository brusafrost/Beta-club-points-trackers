import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { createServer } from 'vite';

interface ObserverTestState {
  getRequestCount: () => number;
  getRequestScrollPositions: () => number[];
}

declare global {
  interface Window {
    __historyObserverTest?: ObserverTestState;
    __officerDashboardTest?: {
      getPendingRequests: () => number;
      getRosterRequests: () => number;
    };
  }
}

async function scrollUntil(page: Page, predicate: () => Promise<boolean>, attempts = 30): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await predicate()) return;
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(100);
  }
  assert.fail('Timed out while waiting for automatic history pagination.');
}

async function getRequestCount(page: Page): Promise<number> {
  return page.evaluate(() => window.__historyObserverTest?.getRequestCount() ?? 0);
}

async function run(): Promise<void> {
  const server = await createServer({
    configFile: resolve('vite.config.ts'),
    server: { host: '127.0.0.1', port: 4179, strictPort: true }
  });
  let browser: Browser | undefined;
  try {
    await server.listen();
    browser = await chromium.launch({ headless: true });

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto('http://127.0.0.1:4179/test_student_history_observer.html?mode=success');
    await page.getByRole('button', { name: /My Submissions & Credit History/ }).click();
    const recordHeadings = page.locator('h3').filter({ hasText: /^History record \d+$/ });
    await recordHeadings.first().waitFor();
    assert.equal(await recordHeadings.count(), 10, 'student dashboard should render loaded history records immediately');
    assert.equal(
      await page.getByRole('button', { name: /load more|load older/i }).count(),
      0,
      'student history must not require a manual load-more button'
    );

    const errorPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await errorPage.goto('http://127.0.0.1:4179/test_student_history_observer.html?mode=error');
    await errorPage.getByRole('button', { name: /My Submissions & Credit History/ }).click();
    await errorPage.getByRole('button', { name: /retry loading history/i }).waitFor({ state: 'hidden' }).catch(() => undefined);
    assert.equal(
      await errorPage.getByRole('button', { name: /load more|load older/i }).count(),
      0,
      'student history error state must not show legacy load-more buttons'
    );

    const officerPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await officerPage.goto('http://127.0.0.1:4179/test_student_history_observer.html?view=officer&mode=success');
    await officerPage.getByRole('button', { name: 'Roster Management' }).click();
    await officerPage.waitForFunction(() => (window.__officerDashboardTest?.getRosterRequests() ?? 0) >= 1);

    console.log('Student history browser test passed: records render immediately with no manual load-more buttons.');
    console.log('Officer dashboard browser test passed: dashboard renders and roster management loads cleanly.');
  } finally {
    await browser?.close();
    await server.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
