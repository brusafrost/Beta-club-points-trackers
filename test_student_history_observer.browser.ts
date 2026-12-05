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
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForFunction(() => window.__historyObserverTest?.getRequestCount() === 1);
    await page.waitForTimeout(300);
    assert.equal(await getRequestCount(page), 1, 'a page appended while the sentinel remains visible must not immediately chain another read');
    await scrollUntil(page, async () => (await getRequestCount(page)) === 2);

    const recordHeadings = page.locator('h3').filter({ hasText: /^History record \d+$/ });
    await assert.equal(await recordHeadings.count(), 23, 'all page records should append to the initial history');
    const recordNames = await recordHeadings.allTextContents();
    assert.equal(new Set(recordNames).size, 23, 'appended history should contain no duplicates');
    assert.equal(await page.getByRole('button', { name: /load more|load older/i }).count(), 0, 'student history must not show a manual load button');
    assert.ok(
      (await page.evaluate(() => window.__historyObserverTest?.getRequestScrollPositions() ?? []))
        .some(scrollY => scrollY > 0),
      'at least one automatic history request should occur after scrolling'
    );
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await page.waitForTimeout(250);
    assert.equal(await getRequestCount(page), 2, 'pagination must stop after the final history page');

    const errorPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await errorPage.goto('http://127.0.0.1:4179/test_student_history_observer.html?mode=error');
    await errorPage.getByRole('button', { name: /My Submissions & Credit History/ }).click();
    await scrollUntil(errorPage, async () => (await getRequestCount(errorPage)) === 1);
    await errorPage.getByRole('alert').waitFor();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await errorPage.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await errorPage.waitForTimeout(100);
    }
    assert.equal(await getRequestCount(errorPage), 1, 'a failed page request must not retry automatically');
    assert.equal(await errorPage.getByRole('button', { name: /load more|load older/i }).count(), 0);

    const officerPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await officerPage.goto('http://127.0.0.1:4179/test_student_history_observer.html?view=officer&mode=success');
    await officerPage.getByRole('status').waitFor();
    await officerPage.getByRole('status').waitFor({ state: 'hidden' });
    const successfulOfficerLoads = await officerPage.evaluate(() => ({
      pending: window.__officerDashboardTest?.getPendingRequests() ?? 0,
      roster: window.__officerDashboardTest?.getRosterRequests() ?? 0
    }));
    assert.deepEqual(successfulOfficerLoads, { pending: 1, roster: 0 }, 'officer inbox should load pending records without eagerly reading the roster');
    await officerPage.getByRole('button', { name: 'Roster Management' }).click();
    await officerPage.waitForFunction(() => window.__officerDashboardTest?.getRosterRequests() === 1);
    const rosterTabLoads = await officerPage.evaluate(() => ({
      pending: window.__officerDashboardTest?.getPendingRequests() ?? 0,
      roster: window.__officerDashboardTest?.getRosterRequests() ?? 0
    }));
    assert.deepEqual(rosterTabLoads, { pending: 1, roster: 1 }, 'the roster page should load when an officer opens roster management');

    const officerErrorPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await officerErrorPage.goto('http://127.0.0.1:4179/test_student_history_observer.html?view=officer&mode=error');
    await officerErrorPage.getByRole('status').waitFor({ state: 'hidden' });
    await officerErrorPage.getByRole('alert').getByText(/Firestore error \(unavailable\).*test database is unavailable/i).waitFor();
    await officerErrorPage.waitForTimeout(500);
    const failedOfficerLoads = await officerErrorPage.evaluate(() => ({
      pending: window.__officerDashboardTest?.getPendingRequests() ?? 0,
      roster: window.__officerDashboardTest?.getRosterRequests() ?? 0
    }));
    assert.deepEqual(failedOfficerLoads, { pending: 1, roster: 0 }, 'pending load failures should be surfaced without loading unrelated roster data');
    await officerErrorPage.getByRole('button', { name: 'Roster Management' }).click();
    await officerErrorPage.waitForFunction(() => window.__officerDashboardTest?.getRosterRequests() === 1);
    await officerErrorPage.waitForTimeout(500);
    const failedRosterLoads = await officerErrorPage.evaluate(() => ({
      pending: window.__officerDashboardTest?.getPendingRequests() ?? 0,
      roster: window.__officerDashboardTest?.getRosterRequests() ?? 0
    }));
    assert.deepEqual(failedRosterLoads, { pending: 1, roster: 1 }, 'roster errors should not trigger automatic retries');
    console.log('Student history browser test passed: IntersectionObserver pagination on scroll, append/deduplication, no load button, completion stop, and no retry loop after errors.');
    console.log('Officer dashboard browser test passed: pending approvals load initially, roster reads are deferred until needed, and errors do not retry.');
  } finally {
    await browser?.close();
    await server.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
