// Knows whether HeySasa can be reached right now, for the offline screen and the "trouble connecting" banner.
//
// status:
//   'online'      everything works
//   'offline'     the device has no internet (browser says so, or our requests fail while it claims to be online
//                 and a quick check confirms it)
//   'unreachable' the internet works but HeySasa's servers (database or backend) are failing or not answering
//
// It watches the browser's online/offline events and every fetch the app makes to its own servers (Supabase and the
// HeySasa backend). Other sites (fonts, images) are ignored. When the connection comes back it fires
// 'heysasa:reconnected' on window so screens can reload their data.

const listeners = new Set();
let status = typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online';
let failures = 0;
// Consecutive failures per server (database, backend): one server down is enough to warn, even if the other answers.
const hostFailures = new Map();
let installed = false;
let probeTimer = null;

const OWN_HOSTS = [import.meta.env.VITE_SUPABASE_URL, import.meta.env.VITE_BACKEND_API_URL, import.meta.env.VITE_FOLLOWUP_API_URL]
  .filter(Boolean)
  .map((u) => { try { return new URL(u).host; } catch { return null; } })
  .filter(Boolean);

function isOwn(url) {
  try {
    const host = new URL(url, window.location.href).host;
    return OWN_HOSTS.includes(host);
  } catch { return false; }
}

function set(next) {
  if (next === status) return;
  const was = status;
  status = next;
  if (next === 'online') { failures = 0; hostFailures.clear(); }
  for (const fn of listeners) fn(status);
  if (next === 'online' && was !== 'online') window.dispatchEvent(new CustomEvent('heysasa:reconnected', { detail: { from: was } }));
  scheduleProbe();
}

export function getConnectionStatus() { return status; }

export function subscribeConnection(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// One light request to see if HeySasa answers again. Any answer (even 401/404) means the server is reachable.
export async function checkConnection() {
  if (navigator.onLine === false) { set('offline'); return 'offline'; }
  // Ask the servers that failed (or the database when none is known). Any answer below 500 means it is back.
  const targets = hostFailures.size
    ? [...hostFailures.keys()]
    : [import.meta.env.VITE_SUPABASE_URL ? `${import.meta.env.VITE_SUPABASE_URL.replace(/\/$/, '')}/auth/v1/health` : window.location.origin];
  try {
    const results = await Promise.all(targets.map(async (target) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        // The database wants its public key; other servers get a plain request (no extra headers, so no CORS preflight).
        const isDatabase = import.meta.env.VITE_SUPABASE_URL && target.startsWith(new URL(import.meta.env.VITE_SUPABASE_URL).origin);
        const headers = isDatabase && import.meta.env.VITE_SUPABASE_ANON_KEY ? { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY } : {};
        const response = await nativeFetch(target, { method: 'GET', cache: 'no-store', signal: controller.signal, headers });
        return response.status < 500;
      } finally { clearTimeout(timer); }
    }));
    set(results.every(Boolean) ? 'online' : 'unreachable');
  } catch {
    set(navigator.onLine === false ? 'offline' : 'unreachable');
  }
  return status;
}

function scheduleProbe() {
  clearTimeout(probeTimer);
  if (status === 'online') return;
  // Check again every 10 s while something is wrong (the browser's 'online' event also triggers a check at once).
  probeTimer = setTimeout(() => { checkConnection(); }, 10000);
}

let nativeFetch = (...args) => window.fetch(...args);

export function installConnectionMonitor() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  const original = window.fetch.bind(window);
  nativeFetch = original;

  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || String(input);
    if (!isOwn(url)) return original(input, init);
    // Keyed by server and first path part, so the database (/rest, /auth) and the backend are told apart even when
    // they share a host.
    let host = '';
    try { const u = new URL(url, window.location.href); host = `${u.origin}/${u.pathname.split('/')[1] || ''}`; } catch { /* keep '' */ }
    try {
      const response = await original(input, init);
      if ([502, 503, 504].includes(response.status)) {
        const n = (hostFailures.get(host) || 0) + 1;
        hostFailures.set(host, n);
        if (n >= 2) set('unreachable');
      } else {
        hostFailures.delete(host);
        failures = 0;
        if (status !== 'online' && hostFailures.size === 0) set('online');
      }
      return response;
    } catch (error) {
      if (error?.name !== 'AbortError') {
        failures += 1;
        hostFailures.set(host, (hostFailures.get(host) || 0) + 1);
        if (navigator.onLine === false) set('offline');
        else if (failures >= 2) checkConnection();
      }
      throw error;
    }
  };

  window.addEventListener('offline', () => set('offline'));
  window.addEventListener('online', () => { checkConnection(); });
}
