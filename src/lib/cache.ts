import { useCallback, useEffect, useRef, useState } from 'react';

interface CacheEntry<T> { data: T; cachedAt: number }

const cacheKey = (key: string) => `baby:cache:${key}`;

function readCache<T>(key: string): CacheEntry<T> | null {
  try {
    const raw = localStorage.getItem(cacheKey(key));
    return raw ? (JSON.parse(raw) as CacheEntry<T>) : null;
  } catch {
    return null;
  }
}

function writeCache<T>(key: string, data: T) {
  try {
    localStorage.setItem(cacheKey(key), JSON.stringify({ data, cachedAt: Date.now() }));
  } catch {
    // storage full/unavailable — just means this read won't survive a reload
  }
}

export interface CachedQueryResult<T> {
  data: T | null;
  /** True only on the very first load when there's neither a cache nor a
   * result yet — never true again afterward, even while a background
   * refetch is in flight, so the UI never flashes back to "Loading…". */
  loading: boolean;
  /** When the currently-shown data was fetched. Null means "this render's
   * data came from the network just now" (fresh) as opposed to a cache hit. */
  cachedAt: number | null;
  /** We're currently unable to refresh — known offline, or the last fetch
   * attempt failed as a network error. Stale `data` (from cache) stays on
   * screen; callers show an "Offline · showing data from …" style notice. */
  offline: boolean;
  reload: () => void;
  /** Optimistically overwrite the shown (and cached) value without waiting
   * on a fetch — e.g. right after a save, before the server confirms it. */
  mutate: (data: T) => void;
}

/** Cache-first data loading: a localStorage cache is shown immediately (no
 * waiting on the network — this is what makes the Log tab's cards render
 * within 3s even offline with a dead/expired token), then a fresh fetch
 * runs in the background and swaps in once it resolves. Offline, or on any
 * fetch failure, the cache just stays on screen instead of flipping to a
 * spinner or an error. `key` null disables the hook (e.g. no child yet). */
export function useCachedQuery<T>(
  key: string | null,
  fetcher: () => Promise<T>,
  deps: readonly unknown[],
): CachedQueryResult<T> {
  // `hasValue` tracks whether we've ever actually gotten a value (cache hit
  // or a completed fetch) separately from `data` itself — a fetcher whose
  // legitimate "nothing yet" result *is* `null` (e.g. "no sleep logged yet")
  // would otherwise look indistinguishable from "haven't loaded at all",
  // leaving `loading` stuck true forever and the card never rendering.
  const [state, setState] = useState<{ data: T | null; cachedAt: number | null; offline: boolean; hasValue: boolean }>(
    () => {
      const cached = key ? readCache<T>(key) : null;
      return { data: cached?.data ?? null, cachedAt: cached?.cachedAt ?? null, offline: false, hasValue: cached !== null };
    },
  );
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const keyRef = useRef(key);
  keyRef.current = key;

  const load = useCallback(() => {
    const k = keyRef.current;
    if (!k) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setState((s) => ({ ...s, offline: true }));
      return;
    }
    fetcherRef.current()
      .then((data) => {
        writeCache(k, data);
        // A fetch started while online can still resolve after we've since
        // gone offline (e.g. the 'offline' event fired mid-flight) — don't
        // let a stale success flip the offline banner back off underneath it.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        setState({ data, cachedAt: Date.now(), offline: false, hasValue: true });
      })
      .catch(() => {
        setState((s) => ({ ...s, offline: true }));
      });
  }, []);

  useEffect(() => {
    const cached = key ? readCache<T>(key) : null;
    setState({ data: cached?.data ?? null, cachedAt: cached?.cachedAt ?? null, offline: false, hasValue: cached !== null });
    load();
    // deps is caller-supplied and its length is fixed per call site, same as
    // useCallback/useMemo's deps array.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, load, ...deps]);

  useEffect(() => {
    const onOnline = () => load();
    // Re-running load() the moment connectivity drops (rather than waiting
    // for the next unrelated trigger) is what lets `offline` flip to true
    // right away — e.g. so a caveat like Paracetamol's "doses on other
    // phones aren't visible" appears immediately, not just after a reload.
    const onOffline = () => load();
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const mutate = useCallback((data: T) => {
    const k = keyRef.current;
    if (k) writeCache(k, data);
    setState({ data, cachedAt: Date.now(), offline: false, hasValue: true });
  }, []);

  return {
    data: state.data,
    loading: key !== null && !state.hasValue && !state.offline,
    cachedAt: state.cachedAt,
    offline: state.offline,
    reload: load,
    mutate,
  };
}
