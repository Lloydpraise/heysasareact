import { useCallback, useEffect, useRef, useState } from 'react';

// One small in-memory cache for the whole app, so a screen you have already seen opens at once with what it showed
// last time and refreshes quietly behind it ("stale while revalidate"). It also makes sure two parts of the screen
// that ask for the same thing at the same moment share one request instead of sending two.
//
// Keys always include the business id, so switching business never shows another business's data.
// Nothing is kept across a page reload; this is only about moving around inside the app.
const store = new Map();     // key -> { value, at }
const inflight = new Map();  // key -> Promise
const listeners = new Map(); // key -> Set<fn>

export function peekCache(key) {
  return key ? store.get(key) : undefined;
}

export function writeCache(key, value) {
  if (!key) return;
  store.set(key, { value, at: Date.now() });
  listeners.get(key)?.forEach((fn) => fn(value));
}

// Mark everything whose key starts with `prefix` as old, so the next visit refreshes it (the old value still shows).
export function staleCache(prefix) {
  for (const [key, entry] of store) if (key.startsWith(prefix)) entry.at = 0;
}

// Load `key` with `loader`, sharing one request between callers. Saves the answer in the cache.
export function loadShared(key, loader) {
  if (!key) return loader();
  const running = inflight.get(key);
  if (running) return running;
  const promise = Promise.resolve()
    .then(loader)
    .then((value) => { writeCache(key, value); return value; })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

// Like loadShared, but answers from the cache when it is younger than maxAge.
export function loadCached(key, loader, maxAge = 30_000) {
  const hit = peekCache(key);
  if (hit && Date.now() - hit.at < maxAge) return Promise.resolve(hit.value);
  return loadShared(key, loader);
}

function subscribe(key, fn) {
  if (!listeners.has(key)) listeners.set(key, new Set());
  listeners.get(key).add(fn);
  return () => listeners.get(key)?.delete(fn);
}

// React side. Returns { data, error, loading, reload, setData }.
// - data starts as the cached value (or undefined), so a second visit paints immediately.
// - On mount it fetches unless the cached value is younger than maxAge.
// - reload() always fetches (used by "Try again", focus refresh, and after a change).
// - setData(next) changes what is shown and the cached copy, for quick local updates after an action.
// - A failed refresh keeps showing the last good data; error is only set when there is nothing to show.
export function useCachedResource(key, loader, { maxAge = 30_000 } = {}) {
  const [state, setState] = useState(() => ({ key, data: peekCache(key)?.value, error: null }));
  const loaderRef = useRef(loader);
  useEffect(() => { loaderRef.current = loader; }, [loader]);

  const reload = useCallback(async () => {
    if (!key) return undefined;
    try {
      const value = await loadShared(key, () => loaderRef.current());
      setState({ key, data: value, error: null });
      return value;
    } catch (error) {
      setState((current) => {
        const kept = current.key === key ? current.data : peekCache(key)?.value;
        return { key, data: kept, error: kept === undefined ? error : null };
      });
      return undefined;
    }
  }, [key]);

  useEffect(() => {
    if (!key) return undefined;
    const hit = peekCache(key);
    if (!hit || Date.now() - hit.at >= maxAge) reload();
    // Another part of the app loaded or changed the same thing: show it here too.
    return subscribe(key, (value) => setState({ key, data: value, error: null }));
  }, [key, maxAge, reload]);

  const setData = useCallback((next) => {
    if (!key) return;
    const prev = peekCache(key)?.value;
    const value = typeof next === 'function' ? next(prev) : next;
    writeCache(key, value);
  }, [key]);

  // A value for a key we have since left (another business) is never shown.
  const current = state.key === key ? state : { data: peekCache(key)?.value, error: null };
  return { data: current.data, error: current.error, loading: current.data === undefined && !current.error, reload, setData };
}
