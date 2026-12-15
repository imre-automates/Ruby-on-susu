import { useSyncExternalStore } from 'react';
import { supabase } from './supabase';

/** A write made while offline (or just made locally-first, regardless of
 * connectivity) that hasn't been confirmed by the server yet. `row` is:
 *  - insert/upsert: the full row, including a client-generated `id` (or the
 *    natural key columns, for a table like vitamin_d_doses that has none).
 *  - update: the target row's `id` plus only the changed columns.
 *  - delete: just `{ id }`.
 * `conflictKey` is the column(s) upsert() should treat as the unique key —
 * 'id' for every table except vitamin_d_doses, which is keyed on
 * (child_id, dose_date) and has no id column at all. */
export type OutboxKind = 'insert' | 'update' | 'upsert' | 'delete';

export interface OutboxEntry {
  entryId: string; // outbox-internal key, stable even if the row has no `id`
  table: string;
  kind: OutboxKind;
  childId: string;
  row: Record<string, unknown>;
  conflictKey: string;
  queuedAt: number;
  failed?: { message: string; code?: string };
}

const KEY = 'baby:outbox';

// useSyncExternalStore requires getSnapshot() to return a referentially
// stable result when nothing changed — parsing JSON fresh on every call
// would hand back a new array each time and spin React into "getSnapshot
// should be cached" / max-update-depth territory. This cache is keyed on
// the raw stored string, so a read after a write (same process) is free,
// and a read after another tab wrote is still correctly re-parsed once.
let cachedRaw: string | null = null;
let cachedEntries: OutboxEntry[] = [];

function readAll(): OutboxEntry[] {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return cachedEntries;
  }
  if (raw === cachedRaw) return cachedEntries;
  cachedRaw = raw;
  try {
    cachedEntries = raw ? (JSON.parse(raw) as OutboxEntry[]) : [];
  } catch {
    cachedEntries = [];
  }
  return cachedEntries;
}

function writeAll(entries: OutboxEntry[]) {
  cachedRaw = JSON.stringify(entries);
  cachedEntries = entries;
  try {
    localStorage.setItem(KEY, cachedRaw);
  } catch {
    // storage full/unavailable — nothing more we can do locally; the
    // in-memory listeners still fire so the UI stays consistent this session
  }
  listeners.forEach((l) => l());
}

const listeners = new Set<() => void>();

/** For useSyncExternalStore — getEntries() below is the matching snapshot. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getEntries(): OutboxEntry[] {
  return readAll();
}

export function useOutbox(): OutboxEntry[] {
  return useSyncExternalStore(subscribe, getEntries, getEntries);
}

function rowKey(table: string, row: Record<string, unknown>, conflictKey: string): string {
  return `${table}:${conflictKey.split(',').map((c) => String(row[c.trim()])).join(':')}`;
}

/** Pending entries for one table + baby — used to merge "on this phone
 * only" rows into whatever a cache-first load() displays. */
export function pendingFor(table: string, childId: string): OutboxEntry[] {
  return readAll()
    .filter((e) => e.table === table && e.childId === childId)
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

/** Just the rows of still-unsynced inserts/upserts for one table + baby —
 * what a read-side list, count or "last X" card should merge in on top of
 * whatever the server/cache returned. Pending *edits* (kind 'update') are
 * left out: those target rows the server already has and already counted,
 * so there's nothing new to merge, only an in-place change to show. */
export function pendingRows(table: string, childId: string): Record<string, unknown>[] {
  return pendingFor(table, childId)
    .filter((e) => e.kind === 'insert' || e.kind === 'upsert')
    .map((e) => e.row);
}

function findTarget(table: string, entryId: string, entries: OutboxEntry[]) {
  return entries.findIndex((e) => e.table === table && e.entryId === entryId);
}

/** Queue an insert or upsert. For insert, `row.id` (or the natural key
 * columns for a keyless table) must already be set by the caller — the
 * client generates it up front so the same write can never land twice. */
export function enqueueInsert(
  table: string, childId: string, row: Record<string, unknown>, conflictKey = 'id',
): OutboxEntry {
  const entry: OutboxEntry = { entryId: rowKey(table, row, conflictKey), table, kind: 'insert', childId, row, conflictKey, queuedAt: Date.now() };
  writeAll([...readAll(), entry]);
  return entry;
}

/** A true upsert (insert-or-overwrite), for a naturally idempotent write
 * like the Vitamin D daily checkbox — unlike enqueueInsert, re-sending this
 * is meant to win, not be ignored. */
export function enqueueUpsert(
  table: string, childId: string, row: Record<string, unknown>, conflictKey: string,
): OutboxEntry {
  const entries = readAll();
  const entryId = rowKey(table, row, conflictKey);
  const idx = findTarget(table, entryId, entries);
  const entry: OutboxEntry = {
    entryId, table, kind: 'upsert', childId, row, conflictKey,
    queuedAt: idx !== -1 ? entries[idx].queuedAt : Date.now(),
  };
  writeAll(idx !== -1
    ? entries.map((e, i) => (i === idx ? entry : e))
    : [...entries, entry]);
  return entry;
}

/** Queue an edit to an existing row. If that row is itself still a pending
 * insert/upsert (never reached the server), the patch is folded straight
 * into it instead of queued separately — e.g. starting then ending a sleep
 * offline becomes one insert with end_ts already set, not insert+update. */
export function enqueueUpdate(
  table: string, childId: string, id: string, patch: Record<string, unknown>,
): OutboxEntry {
  const entries = readAll();
  const entryId = `${table}:${id}`;
  const idx = findTarget(table, entryId, entries);
  if (idx !== -1 && (entries[idx].kind === 'insert' || entries[idx].kind === 'upsert' || entries[idx].kind === 'update')) {
    const merged: OutboxEntry = { ...entries[idx], row: { ...entries[idx].row, ...patch }, failed: undefined };
    writeAll(entries.map((e, i) => (i === idx ? merged : e)));
    return merged;
  }
  const entry: OutboxEntry = {
    entryId, table, kind: 'update', childId, row: { id, ...patch }, conflictKey: 'id', queuedAt: Date.now(),
  };
  writeAll([...entries, entry]);
  return entry;
}

/** Queue a delete. If the row never reached the server, it's simply
 * dropped from the outbox instead — there's nothing to delete remotely. */
export function enqueueDelete(table: string, childId: string, id: string): void {
  const entries = readAll();
  const entryId = `${table}:${id}`;
  const idx = findTarget(table, entryId, entries);
  if (idx !== -1 && (entries[idx].kind === 'insert' || entries[idx].kind === 'upsert')) {
    writeAll(entries.filter((_, i) => i !== idx));
    return;
  }
  writeAll([
    ...entries.filter((e) => !(e.table === table && e.entryId === entryId)),
    { entryId, table, kind: 'delete', childId, row: { id }, conflictKey: 'id', queuedAt: Date.now() },
  ]);
}

/** Give up and drop a failed entry (user tapped "Delete" on it, not "Try again"). */
export function discard(table: string, entryId: string): void {
  writeAll(readAll().filter((e) => !(e.table === table && e.entryId === entryId)));
}

function isPgrstError(err: unknown): err is { code?: string; message?: string } {
  return typeof err === 'object' && err !== null && 'message' in err;
}

/** A failed write counts as a connectivity problem (worth silently retrying
 * later) rather than a genuine server refusal (worth surfacing) when we're
 * known offline, or the error carries no Postgrest error code and its
 * message looks network-shaped. A real refusal always carries a code. */
export function isNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  if (!isPgrstError(err)) return false;
  if (err.code) return false;
  return /fetch|network|load failed|internet|offline|timed? ?out/i.test(err.message ?? '');
}

let flushing = false;
let rerunRequested = false;

async function sendOne(entry: OutboxEntry): Promise<'sent' | 'network-error' | { code?: string; message: string }> {
  if (!supabase) return 'network-error';
  const { table, kind, row, conflictKey } = entry;
  let error: { code?: string; message: string } | null = null;
  if (kind === 'insert') {
    ({ error } = await supabase.from(table)
      .upsert(row, { onConflict: conflictKey, ignoreDuplicates: true }).select());
  } else if (kind === 'upsert') {
    ({ error } = await supabase.from(table).upsert(row, { onConflict: conflictKey }));
  } else if (kind === 'update') {
    const { id, ...patch } = row;
    ({ error } = await supabase.from(table).update(patch).eq('id', id as string));
  } else {
    ({ error } = await supabase.from(table).delete().eq('id', row.id as string));
  }
  if (!error) return 'sent';
  return isNetworkError(error) ? 'network-error' : error;
}

/** Oldest-first, strictly FIFO: a network error stops the whole batch right
 * there (so a later entry can never reach the server ahead of an earlier
 * one still waiting for connectivity) — a genuine refusal only marks that
 * one entry failed and moves on to the rest. Safe to call repeatedly: a
 * call that arrives while one is already running doesn't just no-op — it
 * schedules one more pass right after the current one finishes, so a
 * trigger that lands mid-flush (e.g. two 'online' events close together)
 * still gets to act on whatever was queued by the time it fired, instead
 * of being silently swallowed until the next unrelated trigger. */
export async function flush(): Promise<void> {
  if (!supabase) return;
  if (flushing) { rerunRequested = true; return; }
  flushing = true;
  try {
    const queue = [...readAll()].sort((a, b) => a.queuedAt - b.queuedAt);
    for (const entry of queue) {
      if (entry.failed) continue;
      const result = await sendOne(entry);
      if (result === 'sent') {
        discard(entry.table, entry.entryId);
      } else if (result === 'network-error') {
        break;
      } else {
        const entries = readAll();
        const idx = findTarget(entry.table, entry.entryId, entries);
        if (idx !== -1) {
          const failedEntry = { ...entries[idx], failed: { message: result.message, code: result.code } };
          writeAll(entries.map((e, i) => (i === idx ? failedEntry : e)));
        }
      }
    }
  } finally {
    flushing = false;
  }
  if (rerunRequested) {
    rerunRequested = false;
    await flush();
  }
}

/** Clear a failed entry's error and try it (and everything else pending) again. */
export function retry(table: string, entryId: string): void {
  const entries = readAll();
  const idx = findTarget(table, entryId, entries);
  if (idx !== -1) {
    const cleared = { ...entries[idx], failed: undefined };
    writeAll(entries.map((e, i) => (i === idx ? cleared : e)));
  }
  void flush();
}

let wired = false;

/** Call once (e.g. from App.tsx) to flush on every trigger the handover doc
 * calls for: app start, regaining connectivity, the tab becoming visible
 * again, and a 30s poll while anything's pending (covers iOS PWAs, which
 * can't background-sync and never fire 'online' reliably while backgrounded). */
export function wireOutboxSync(): () => void {
  if (wired) return () => {};
  wired = true;
  void flush();
  const onOnline = () => void flush();
  const onVisible = () => { if (document.visibilityState === 'visible') void flush(); };
  window.addEventListener('online', onOnline);
  document.addEventListener('visibilitychange', onVisible);
  const interval = setInterval(() => {
    if (readAll().some((e) => !e.failed)) void flush();
  }, 30_000);
  return () => {
    wired = false;
    window.removeEventListener('online', onOnline);
    document.removeEventListener('visibilitychange', onVisible);
    clearInterval(interval);
  };
}
