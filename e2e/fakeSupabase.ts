import type { BrowserContext, Route } from '@playwright/test';

export const SUPABASE_URL = 'https://e2e.supabase.co';
export const SUPABASE_ANON_KEY = 'e2e-anon-key';

export interface Row { [key: string]: unknown }
export type Tables = Record<string, Row[]>;

export interface FakeUser { id: string; email: string }

export interface FakeSupabaseHandle {
  tables: Tables;
  /** The next request to this table+method gets a dropped connection
   * (request received, reply lost) — simulates acceptance test 4. */
  loseNextReply(table: string, method?: string): void;
  /** The next request to this table+method is refused with a genuine
   * Postgrest-style error (a code, not a network failure) — test 5. */
  rejectNext(table: string, method: string, code: string, message: string): void;
  /** Fails every request to this fake backend as a network error. Needed
   * alongside (not instead of) context.setOffline(): Playwright's offline
   * emulation never reaches a request a context.route() handler answers
   * itself — the fulfilled response short-circuits it — so without this,
   * "offline" tests would still see every write succeed immediately. */
  setOffline(v: boolean): void;
}

const EXPIRES_MARKER = '__expired__';

function makeSession(user: FakeUser, expired: boolean) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: expired ? EXPIRES_MARKER : 'fake-access-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expired ? now - 3600 : now + 3600,
    refresh_token: 'fake-refresh-token',
    user: {
      id: user.id, email: user.email, aud: 'authenticated', role: 'authenticated',
      app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString(),
    },
  };
}

/** Writes a supabase-js v2 session straight into localStorage under its own
 * default key — equivalent to having signed in for real, but instant, and
 * (with `expired: true`) lets a test start already holding a dead token,
 * which is exactly the "offline-with-an-expired-token" scenario this
 * feature exists for. */
export function storedLoginScript(user: FakeUser, expired = false): string {
  const projectRef = new URL(SUPABASE_URL).hostname.split('.')[0];
  const key = `sb-${projectRef}-auth-token`;
  const session = makeSession(user, expired);
  return `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(JSON.stringify(session))});`;
}

function matchFilters(row: Row, params: URLSearchParams): boolean {
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    const dot = raw.indexOf('.');
    if (dot === -1) continue;
    const op = raw.slice(0, dot);
    const val = raw.slice(dot + 1);
    const rowVal = row[key];
    if (op === 'eq' && String(rowVal) !== val) return false;
    if (op === 'gte' && !(rowVal !== undefined && rowVal !== null && String(rowVal) >= val)) return false;
    if (op === 'lte' && !(rowVal !== undefined && rowVal !== null && String(rowVal) <= val)) return false;
  }
  return true;
}

/** Installs an in-memory fake of just enough of the Supabase REST + Auth +
 * Realtime surface for this app to run against entirely offline from the
 * real world. Routed at the BROWSER-CONTEXT level (not page level) — a
 * page-level route would miss requests the service worker intercepts and
 * replays, letting them leak through to the real internet. */
export async function installFakeSupabase(
  context: BrowserContext,
  opts: { tables?: Tables; user?: FakeUser } = {},
): Promise<FakeSupabaseHandle> {
  const user: FakeUser = opts.user ?? { id: 'user-a', email: 'parent-a@example.com' };
  const tables: Tables = opts.tables ?? {};
  let loseNext: { table: string; method: string } | null = null;
  let rejectNext: { table: string; method: string; code: string; message: string } | null = null;
  let offline = false;

  // Realtime isn't under test here — closing it immediately keeps every
  // `.channel(...).subscribe()` call quiet instead of hanging or retrying.
  await context.routeWebSocket(/\/realtime\//, (ws) => ws.close());

  await context.route(`${SUPABASE_URL}/**`, async (route: Route) => {
    // context.setOffline() only emulates the browser's real network layer
    // being down; it never touches a request this handler fulfills itself,
    // so a genuinely dead connection has to be faked here too.
    if (offline) return route.abort('failed');

    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();

    if (path === '/auth/v1/token') {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(makeSession(user, false)),
      });
    }
    if (path === '/auth/v1/logout') {
      return route.fulfill({ status: 204, body: '' });
    }
    if (path === '/auth/v1/user') {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(makeSession(user, false).user),
      });
    }

    if (path.startsWith('/rest/v1/rpc/')) {
      const fn = path.slice('/rest/v1/rpc/'.length);
      const body = (req.postDataJSON?.() ?? {}) as Record<string, unknown>;
      return handleRpc(fn, body, tables, user, route);
    }

    if (path.startsWith('/rest/v1/')) {
      const table = path.slice('/rest/v1/'.length);
      tables[table] ??= [];

      if (loseNext && loseNext.table === table && loseNext.method === method) {
        loseNext = null;
        return route.abort('failed');
      }
      if (rejectNext && rejectNext.table === table && rejectNext.method === method) {
        const { code, message } = rejectNext;
        rejectNext = null;
        return route.fulfill({
          status: 409, contentType: 'application/json',
          body: JSON.stringify({ code, message, details: null, hint: null }),
        });
      }
      return handleTable(table, tables, url, req, method, route);
    }

    return route.continue();
  });

  return {
    tables,
    loseNextReply(table, method = 'POST') { loseNext = { table, method }; },
    rejectNext(table, method, code, message) { rejectNext = { table, method, code, message }; },
    setOffline(v) { offline = v; },
  };
}

async function handleTable(
  table: string, tables: Tables, url: URL,
  req: ReturnType<Route['request']>, method: string, route: Route,
): Promise<void> {
  const prefer = req.headers()['prefer'] ?? '';
  const wantsObject = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');

  if (method === 'HEAD' || (method === 'GET' && prefer.includes('count=exact') && url.searchParams.get('select')?.includes('head'))) {
    const rows = tables[table].filter((r) => matchFilters(r, url.searchParams));
    return route.fulfill({
      status: 200, headers: { 'content-range': `0-${Math.max(rows.length - 1, 0)}/${rows.length}` }, body: '',
    });
  }

  if (method === 'GET') {
    let rows = tables[table].filter((r) => matchFilters(r, url.searchParams));
    const order = url.searchParams.get('order');
    if (order) {
      const [col, dir] = order.split('.');
      rows = [...rows].sort((a, b) => {
        const av = String(a[col] ?? ''); const bv = String(b[col] ?? '');
        return dir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
      });
    }
    const limit = url.searchParams.get('limit');
    if (limit) rows = rows.slice(0, Number(limit));
    const headers: Record<string, string> = {};
    if (prefer.includes('count=exact')) {
      headers['content-range'] = `0-${Math.max(rows.length - 1, 0)}/${rows.length}`;
    }
    if (wantsObject) {
      return route.fulfill({
        status: rows.length ? 200 : 200, contentType: 'application/json', headers,
        body: JSON.stringify(rows[0] ?? null),
      });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(rows) });
  }

  if (method === 'POST') {
    const body = req.postDataJSON();
    const incoming: Row[] = Array.isArray(body) ? body : [body];
    const onConflict = url.searchParams.get('on_conflict')?.split(',') ?? ['id'];
    const resolution = prefer.includes('resolution=ignore-duplicates')
      ? 'ignore'
      : prefer.includes('resolution=merge-duplicates') ? 'merge' : 'insert';
    for (const row of incoming) {
      const idx = tables[table].findIndex((r) => onConflict.every((c) => r[c] === row[c]));
      if (idx !== -1) {
        if (resolution === 'merge') tables[table][idx] = { ...tables[table][idx], ...row };
        // 'ignore' and plain insert-on-existing-key: leave the stored row
        // untouched — this is exactly the exactly-once semantics the
        // outbox's enqueueInsert() depends on.
      } else {
        tables[table].push({ ...row });
      }
    }
    const minimal = prefer.includes('return=minimal');
    return route.fulfill({
      status: 201, contentType: 'application/json',
      body: JSON.stringify(minimal ? [] : incoming),
    });
  }

  if (method === 'PATCH') {
    const body = req.postDataJSON() as Row;
    tables[table] = tables[table].map((r) => (matchFilters(r, url.searchParams) ? { ...r, ...body } : r));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  }

  if (method === 'DELETE') {
    tables[table] = tables[table].filter((r) => !matchFilters(r, url.searchParams));
    return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
  }

  return route.fulfill({ status: 404, body: '' });
}

async function handleRpc(
  fn: string, body: Record<string, unknown>, tables: Tables, user: FakeUser, route: Route,
): Promise<void> {
  if (fn === 'list_remarks') {
    const rows = (tables.daily_remarks ?? [])
      .filter((r) => r.child_id === body.child)
      .map((r) => ({ ...r, email: user.email }));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(rows) });
  }
  if (fn === 'list_caregivers') {
    return route.fulfill({
      status: 200, contentType: 'application/json', body: JSON.stringify([{ email: user.email }]),
    });
  }
  // Every other RPC (add_caregiver_by_email, bump_daycare_import_usage, …)
  // isn't exercised by the offline acceptance tests — a harmless success
  // response is enough to keep the app from erroring out around it.
  return route.fulfill({ status: 200, contentType: 'application/json', body: 'null' });
}

export function seedChild(tables: Tables, childId: string, overrides: Row = {}): void {
  tables.children ??= [];
  tables.children.push({ id: childId, name: 'Test Baby', dob: '2026-01-01', birth_weight_g: 3500, ...overrides });
}

export function seedCaregiver(tables: Tables, childId: string, userId: string): void {
  tables.caregivers ??= [];
  tables.caregivers.push({ child_id: childId, user_id: userId });
}

export function seedBabySettings(tables: Tables, childId: string): void {
  tables.baby_settings ??= [];
  tables.baby_settings.push({ child_id: childId });
}
