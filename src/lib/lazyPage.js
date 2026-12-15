import { lazy } from 'react';

// React.lazy with a way to start the download early. `Page.preload()` fetches the page's code without showing it.
//
// Once the code is downloaded, the page opens with no loading flash at all: React.lazy normally waits one tick
// (and React then holds the placeholder for up to 300 ms) even when the code is already there, so after a
// download we hand React an answer it can read on the spot.
//
// If a download fails (for example the site was updated and the old file is gone), it tries once more, then reloads
// the page once so the person gets the new version instead of a broken screen.
export function lazyPage(load) {
  let promise = null;
  let loaded = null;
  const fetchOnce = () => {
    if (!promise) {
      promise = load()
        .then((module) => { loaded = module; return module; })
        .catch(async (error) => {
          promise = null;
          try { loaded = await load(); return loaded; } catch {
            const key = 'heysasa:chunk-reload';
            if (typeof window !== 'undefined' && !sessionStorage.getItem(key)) {
              sessionStorage.setItem(key, '1');
              window.location.reload();
            }
            throw error;
          }
        });
    }
    return promise;
  };
  // A "thenable" that calls back straight away when the code is already here, so React can show the page at once.
  const Page = lazy(() => (loaded ? { then: (resolve) => resolve(loaded) } : fetchOnce()));
  Page.preload = fetchOnce;
  return Page;
}

// Download the other pages' code once the browser is idle, one after another, so it never competes with what the
// person is looking at. Skipped on "Save data" connections.
export function preloadPages(pages) {
  if (typeof window === 'undefined') return undefined;
  if (navigator.connection?.saveData) return undefined;
  let cancelled = false;
  const idle = window.requestIdleCallback || ((cb) => window.setTimeout(cb, 1200));
  const next = (i) => {
    if (cancelled || i >= pages.length) return;
    idle(() => { if (!cancelled) pages[i].preload?.().catch(() => {}).finally(() => next(i + 1)); });
  };
  const start = window.setTimeout(() => next(0), 1500);
  return () => { cancelled = true; window.clearTimeout(start); };
}
