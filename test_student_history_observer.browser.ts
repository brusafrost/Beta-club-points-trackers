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
    console.log('Student history browser test passed: IntersectionObserver pagination on scroll, append/deduplication, no load button, completion stop, and no retry loop after errors.');
  } finally {
    await browser?.close();
    await server.close();
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
