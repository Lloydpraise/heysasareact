import { useCallback, useEffect, useRef, useState } from 'react';

// One small cache for the whole app, so a screen you have already seen opens at once with what it showed
// last time and refreshes quietly behind it ("stale while revalidate"). It also makes sure two parts of the screen
// that ask for the same thing at the same moment share one request instead of sending two.
//
// Keys always include the business id, so switching business never shows another business's data.
// A few heavier screens (Analytics, lists, campaigns) are also saved in this browser, so they open at once even
// after a page reload or the next day; they still refresh quietly. Signing out wipes that copy (clearPersistedCache).
const store = new Map();     // key -> { value, at }
const inflight = new Map();  // key -> Promise
const listeners = new Map(); // key -> Set<fn>

// ── Saved-in-browser copy ─────────────────────────────────────────────────────────────────────────────────────
const PERSIST_PREFIXES = ['analytics:', 'overview-data:', 'msg-metrics:', 'lists:', 'rules:', 'list-contacts:', 'campaigns:', 'playbooks:'];
const STORAGE_PREFIX = 'heysasa:rc:';
const MAX_ENTRY_CHARS = 1_500_000;          // one entry (about 1.5 MB); bigger answers stay in memory only
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;    // older saved copies are dropped instead of shown
const shouldPersist = (key) => PERSIST_PREFIXES.some((prefix) => key.startsWith(prefix));

let hydrated = false;
const storage = () => { try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; } };

// Dates survive the round trip (Analytics keeps real Date objects).
function encode(value) {
  return JSON.stringify(value, function replacer(k, v) {
    const raw = this[k];
    return raw instanceof Date ? { $d: raw.getTime() } : v;
  });
}
function decode(text) {
  return JSON.parse(text, (k, v) => (v && typeof v === 'object' && typeof v.$d === 'number' && Object.keys(v).length === 1 ? new Date(v.$d) : v));
}

function hydrate() {
  if (hydrated) return;
  hydrated = true;
  const ls = storage();
  if (!ls) return;
  const now = Date.now();
  for (let i = ls.length - 1; i >= 0; i -= 1) {
    const name = ls.key(i);
    if (!name?.startsWith(STORAGE_PREFIX)) continue;
    try {
      const saved = decode(ls.getItem(name));
      const key = name.slice(STORAGE_PREFIX.length);
      if (!saved || typeof saved.at !== 'number' || !(now - (saved.savedAt || saved.at) <= MAX_AGE_MS)) { ls.removeItem(name); continue; }
      if (!store.has(key)) store.set(key, { value: saved.value, at: saved.at });
    } catch {
      try { ls.removeItem(name); } catch { /* ignore */ }
    }
  }
}

// Writing to the browser's storage is slow-ish for big answers, so it happens when the browser is idle.
const pendingSaves = new Set();
let saveScheduled = false;
const idle = (fn) => (typeof window !== 'undefined' && window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 200));

function flushSaves() {
  saveScheduled = false;
  const ls = storage();
  if (!ls) { pendingSaves.clear(); return; }
  for (const key of pendingSaves) {
    const entry = store.get(key);
    const name = STORAGE_PREFIX + key;
    try {
      if (!entry) { ls.removeItem(name); continue; }
      const text = encode({ value: entry.value, at: entry.at, savedAt: Date.now() });
      if (text.length > MAX_ENTRY_CHARS) { ls.removeItem(name); continue; }
      try {
        ls.setItem(name, text);
      } catch {
        // Storage full: drop our oldest saved copies and try once more; if it still does not fit, keep it in memory only.
        dropOldest(ls, text.length);
        try { ls.setItem(name, text); } catch { ls.removeItem(name); }
      }
    } catch { /* unsaveable value: memory only */ }
  }
  pendingSaves.clear();
}

function dropOldest(ls, needed) {
  const saved = [];
  for (let i = 0; i < ls.length; i += 1) {
    const name = ls.key(i);
    if (!name?.startsWith(STORAGE_PREFIX)) continue;
    const text = ls.getItem(name) || '';
    const at = Number((text.match(/"savedAt":(\d+)\}$/) || [])[1]) || 0;
    saved.push({ name, at, size: text.length });
  }
  saved.sort((a, b) => a.at - b.at);
  let freed = 0;
  for (const item of saved) {
    if (freed >= needed) break;
    ls.removeItem(item.name);
    freed += item.size;
  }
}

function persist(key) {
  if (!shouldPersist(key)) return;
  pendingSaves.add(key);
  if (!saveScheduled) { saveScheduled = true; idle(flushSaves); }
}

// Signing out: nothing of this account stays in the browser.
export function clearPersistedCache() {
  store.clear();
  pendingSaves.clear();
  const ls = storage();
  if (!ls) return;
  const names = [];
  for (let i = 0; i < ls.length; i += 1) { const name = ls.key(i); if (name?.startsWith(STORAGE_PREFIX)) names.push(name); }
  names.forEach((name) => ls.removeItem(name));
}

// Forget one entry (memory and browser copy).
export function dropCache(key) {
  if (!key || !store.has(key)) return;
  store.delete(key);
  persist(key);
}

// Every remembered entry whose key starts with `prefix` (used to find the closest saved period on Analytics).
export function cacheEntries(prefix) {
  hydrate();
  const out = [];
  for (const [key, entry] of store) if (key.startsWith(prefix)) out.push([key, entry]);
  return out;
}

export function peekCache(key) {
  if (!key) return undefined;
  hydrate();
  return store.get(key);
}

export function writeCache(key, value) {
  if (!key) return;
  hydrate();
  store.set(key, { value, at: Date.now() });
  persist(key);
  listeners.get(key)?.forEach((fn) => fn(value));
}

// Mark everything whose key starts with `prefix` as old, so the next visit refreshes it (the old value still shows).
export function staleCache(prefix) {
  hydrate();
  for (const [key, entry] of store) if (key.startsWith(prefix)) { entry.at = 0; persist(key); }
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
