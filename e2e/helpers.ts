import type { BrowserContext, Page } from '@playwright/test';
import {
  installFakeSupabase, seedBabySettings, seedChild, storedLoginScript,
  type FakeSupabaseHandle, type FakeUser, type Tables,
} from './fakeSupabase';

export const USER_A: FakeUser = { id: 'user-a', email: 'parent-a@example.com' };
export const USER_B: FakeUser = { id: 'user-b', email: 'parent-b@example.com' };
export const CHILD_ID = 'child-1';

/** Seeds one baby + settings, installs the fake backend on this context,
 * stores a login for `user`, and loads the app to a signed-in Log tab —
 * the common starting point for every test below. */
export async function openSignedIn(
  page: Page, context: BrowserContext,
  opts: { tables?: Tables; user?: FakeUser } = {},
): Promise<FakeSupabaseHandle> {
  const tables: Tables = opts.tables ?? {};
  if (!tables.children?.length) {
    seedChild(tables, CHILD_ID);
    seedBabySettings(tables, CHILD_ID);
  }
  const fake = await installFakeSupabase(context, { tables, user: opts.user ?? USER_A });
  await context.addInitScript(storedLoginScript(opts.user ?? USER_A, false));
  await page.goto('/');
  await page.getByText('🍼 Bottle').waitFor();
  return fake;
}
