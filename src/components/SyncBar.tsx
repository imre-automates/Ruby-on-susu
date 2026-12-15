import { useEffect, useState } from 'react';
import { discard, flush, retry, useOutbox } from '../lib/outbox';

/** Shown under the header whenever there's something to say about
 * connectivity or the outbox: offline, pending writes waiting to sync, or
 * writes the server actually refused. Syncing itself is automatic (see
 * wireOutboxSync in App.tsx) — "Sync now" is just a manual nudge, and the
 * bar clears on its own once everything's confirmed. */
export default function SyncBar({ childId }: { childId: string }) {
  const entries = useOutbox().filter((e) => e.childId === childId);
  const [offline, setOffline] = useState(
    typeof navigator !== 'undefined' && navigator.onLine === false,
  );

  useEffect(() => {
    const onOnline = () => setOffline(false);
    const onOffline = () => setOffline(true);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  const pending = entries.filter((e) => !e.failed);
  const failed = entries.filter((e) => e.failed);

  if (!offline && pending.length === 0 && failed.length === 0) return null;

  return (
    <div className="mx-4 mb-2 space-y-1.5">
      {offline && (
        <div className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs text-slate-500">
          📴 Offline — showing saved data; new entries sync once you're back online.
        </div>
      )}
      {pending.length > 0 && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
          <span>⏳ {pending.length} saved on this phone, waiting to sync</span>
          {!offline && (
            <button onClick={() => void flush()} className="shrink-0 font-semibold underline">
              Sync now
            </button>
          )}
        </div>
      )}
      {failed.map((e) => (
        <div key={e.entryId}
          className="flex items-center justify-between gap-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs text-red-700">
          <span className="min-w-0 break-words">⚠ Couldn't save: {e.failed!.message}</span>
          <span className="flex shrink-0 gap-2 font-semibold">
            <button onClick={() => retry(e.table, e.entryId)} className="underline">Try again</button>
            <button onClick={() => discard(e.table, e.entryId)} className="underline">Delete</button>
          </span>
        </div>
      ))}
    </div>
  );
}
