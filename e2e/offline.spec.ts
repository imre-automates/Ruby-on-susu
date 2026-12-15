import { expect, test } from '@playwright/test';
import { seedBabySettings, seedChild, storedLoginScript, type Tables } from './fakeSupabase';
import { CHILD_ID, USER_A, USER_B, openSignedIn } from './helpers';

test('1. opens the Log tab within 3s offline with an expired token', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  await page.evaluate(() => navigator.serviceWorker.ready);
  // A fresh reload, still online, so every card's cache is populated.
  await page.reload();
  await page.getByText('🍼 Bottle').waitFor();

  // Now the token goes stale and connectivity drops — exactly the state a
  // phone is in after being left idle for an hour, then opened in airplane
  // mode. Re-stores the session with expires_at in the past.
  await context.addInitScript(storedLoginScript(USER_A, true));
  await context.setOffline(true);
  fake.setOffline(true);

  const start = Date.now();
  await page.reload();
  await expect(page.getByText('🍼 Bottle')).toBeVisible({ timeout: 3000 });
  await expect(page.getByText('🌙 Last sleep')).toBeVisible();
  await expect(page.getByText('💩 Diaper')).toBeVisible();
  expect(Date.now() - start).toBeLessThan(3000);
});

test('2. offline log entries survive a reload, marked pending', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  // The service worker must be controlling this page *before* we go truly
  // offline, or the later reload below has no precache fallback to serve
  // the navigation from and fails outright (ERR_INTERNET_DISCONNECTED).
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await page.getByText('🍼 Bottle').waitFor();

  await context.setOffline(true);
  fake.setOffline(true);

  await page.getByRole('button', { name: '120 mL', exact: true }).click();
  await page.getByRole('button', { name: /^Save 120 mL$/ }).click();
  await page.getByRole('button', { name: 'Wet', exact: true }).click();
  await page.getByRole('button', { name: 'Falling asleep now' }).click();

  await page.getByRole('button', { name: 'Timeline' }).click();
  await expect(page.getByText('Sleeping… (tap ⏹ to end)')).toBeVisible();
  await page.getByTitle('End sleep').click();
  await expect(page.getByText(/^Slept /)).toBeVisible();
  await expect(page.getByText('⏳ on this phone only')).toHaveCount(3);

  await page.reload();
  await page.getByRole('button', { name: 'Timeline' }).click();
  await expect(page.getByText(/^Slept /)).toBeVisible();
  await expect(page.getByText('⏳ on this phone only')).toHaveCount(3);

  await page.getByRole('button', { name: 'Log' }).click();
  await expect(page.getByText('Feed window open', { exact: false })
    .or(page.getByText('Overdue by', { exact: false }))
    .or(page.getByText('Next feed in', { exact: false }))).toBeVisible();
});

test('3. everything syncs exactly once when connectivity returns', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  await context.setOffline(true);
  fake.setOffline(true);

  await page.getByRole('button', { name: '120 mL', exact: true }).click();
  await page.getByRole('button', { name: /^Save 120 mL$/ }).click();
  await page.getByRole('button', { name: 'Dirty', exact: true }).click();
  await page.getByRole('button', { name: 'Falling asleep now' }).click();
  await page.getByRole('button', { name: 'Timeline' }).click();
  await page.getByTitle('End sleep').click();
  await expect(page.getByText('⏳ on this phone only')).toHaveCount(3);

  // The fake must stop aborting *before* the browser goes back online —
  // otherwise the 'online' event can fire (and trigger a flush attempt)
  // while the fake is still rejecting every request, which fails that one
  // flush and leaves the batch stuck until the next 30s poll.
  fake.setOffline(false);
  await context.setOffline(false);
  // No manual "Sync now" tap — the browser's 'online' event alone must
  // trigger the flush. Asserting the bar clears (rather than clicking
  // anything) avoids racing the flush.
  await expect(page.getByText('⏳ on this phone only')).toHaveCount(0, { timeout: 10_000 });

  expect(fake.tables.feeds?.length).toBe(1);
  expect(fake.tables.diapers?.length).toBe(1);
  expect(fake.tables.sleeps?.length).toBe(1);
  expect(fake.tables.sleeps?.[0].end_ts).toBeTruthy();
});

test('4. a lost reply never duplicates the row', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  fake.loseNextReply('feeds', 'POST');

  await page.getByRole('button', { name: '150 mL', exact: true }).click();
  await page.getByRole('button', { name: /^Save 150 mL$/ }).click();

  // The outbox retries on its own (interval/online/visibility triggers) —
  // nudge via the same 'online' event a real reconnect would fire, rather
  // than waiting out the 30s poll interval.
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => fake.tables.feeds?.length ?? 0, { timeout: 10_000 }).toBe(1);
  await page.waitForTimeout(500); // give any further accidental retry a chance to land
  expect(fake.tables.feeds?.length).toBe(1);
});

test('5. a refused write is kept with its reason, and Try again resends it', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  fake.rejectNext('feeds', 'POST', '23514', 'volume_ml check violation');

  await page.getByRole('button', { name: '180 mL', exact: true }).click();
  await page.getByRole('button', { name: /^Save 180 mL$/ }).click();

  await expect(page.getByText(/Couldn't save/)).toBeVisible();
  expect(fake.tables.feeds?.length ?? 0).toBe(0);

  await page.getByRole('button', { name: 'Try again' }).click();
  await expect.poll(() => fake.tables.feeds?.length ?? 0).toBe(1);
  await expect(page.getByText(/Couldn't save/)).toHaveCount(0);
});

test('6. two caregivers logging offline on two phones both arrive, exactly once', async ({ browser }) => {
  const tables: Tables = {};
  seedChild(tables, CHILD_ID);
  seedBabySettings(tables, CHILD_ID);

  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  const fakeA = await openSignedIn(pageA, ctxA, { tables, user: USER_A });
  const fakeB = await openSignedIn(pageB, ctxB, { tables, user: USER_B });

  await ctxA.setOffline(true);
  await ctxB.setOffline(true);
  fakeA.setOffline(true);
  fakeB.setOffline(true);

  await pageA.getByRole('button', { name: '120 mL', exact: true }).click();
  await pageA.getByRole('button', { name: /^Save 120 mL$/ }).click();
  await pageB.getByRole('button', { name: 'Wet', exact: true }).click();

  // Same ordering concern as test 3: flip the fakes back on before the
  // browser contexts, so the 'online' event never races a still-aborting fake.
  fakeA.setOffline(false);
  fakeB.setOffline(false);
  await ctxA.setOffline(false);
  await ctxB.setOffline(false);
  // Both phones are still on the Log tab here, where Timeline's per-item
  // "⏳ on this phone only" badge never renders — wait on SyncBar's own
  // pending banner instead, which is visible on every tab.
  await expect(pageA.getByText(/saved on this phone, waiting to sync/)).toHaveCount(0, { timeout: 10_000 });
  await expect(pageB.getByText(/saved on this phone, waiting to sync/)).toHaveCount(0, { timeout: 10_000 });

  expect(tables.feeds?.length).toBe(1);
  expect(tables.diapers?.length).toBe(1);

  // Each phone, after reloading, sees BOTH entries — not just its own.
  await pageA.reload();
  await pageA.getByRole('button', { name: 'Timeline' }).click();
  await expect(pageA.getByText(/Formula 120 mL/)).toBeVisible();
  await expect(pageA.getByText('Diaper: wet')).toBeVisible();

  await ctxA.close();
  await ctxB.close();
});

test('7. paracetamol warns that other phones\' doses are invisible while offline', async ({ page, context }) => {
  const fake = await openSignedIn(page, context);
  await context.setOffline(true);
  fake.setOffline(true);
  await expect(page.getByText(/doses logged on another phone/)).toBeVisible();
});

test('8. signing out still shows the sign-in screen', async ({ page, context }) => {
  await openSignedIn(page, context);
  await page.getByRole('button', { name: 'sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
});
