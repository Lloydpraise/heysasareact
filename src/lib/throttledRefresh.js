// Turns "something changed in the database" events into at most one refresh per `gapMs`, and none at all while the
// browser tab is hidden: a hidden tab only remembers that it is out of date and refreshes once when it comes back.
// Without this, every message a busy business receives re-reads a whole screen.
export function throttledRefresh(refresh, gapMs = 15_000) {
  let last = Date.now();
  let timer = null;
  let dirty = false;

  const run = () => {
    last = Date.now();
    dirty = false;
    refresh();
  };

  const request = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { dirty = true; return; }
    const wait = gapMs - (Date.now() - last);
    if (wait <= 0) { run(); return; }
    if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') dirty = true;
        else run();
      }, wait);
    }
  };

  const onVisible = () => { if (document.visibilityState === 'visible' && dirty) request(); };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);

  request.cancel = () => {
    clearTimeout(timer);
    timer = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  };
  return request;
}
