// Turns any error (network, database, backend, a crash) into one sentence a customer can act on.
//
//   friendlyError(error, 'Could not load products.')
//     -> "Could not load products. Check your internet connection, then try again."
//
// Messages our own code wrote for customers ("Please sign in again.", "Give it a name first.") pass through as they
// are. Anything that looks technical (database codes, table names, "Failed to fetch", "Cannot read properties of
// undefined", "Supabase is not configured") is never shown: the customer gets what failed, why in plain words, and
// what to do next. The original error is still logged to the console for us.

export const SUPPORT_HINT = 'If it keeps happening, contact support.';

const NETWORK = /failed to fetch|networkerror|network error|network request failed|load failed|fetch failed|err_internet|err_network|err_connection|err_name_not_resolved|econnrefused|econnreset|enotfound|socket hang up|the internet connection appears to be offline|could not reach|connection (was )?(reset|refused|closed)/i;
const TIMEOUT = /timed? ?out|timeout|aborterror|the operation was aborted|signal is aborted|statement timeout|57014/i;
const SESSION = /jwt|token (has )?expired|invalid (auth|refresh) token|refresh token|not authenticated|auth session missing|missing_auth_token|invalid_auth_token|please sign in again/i;
const PERMISSION = /row-level security|permission denied|not allowed|forbidden|42501|insufficient_privilege/i;
const NOT_FOUND = /pgrst116|0 rows|no rows|multiple \(or no\) rows|not found/i;
const DUPLICATE = /duplicate key|already exists|23505|unique constraint/i;
const INVALID = /violates (not-null|check|foreign key)|invalid input syntax|22p02|23502|23503|23514|value too long|out of range/i;
const RATE = /too many requests|rate limit|over_request_rate_limit|over_email_send_rate_limit/i;
const DOWN = /supabase|pgrst0\d\d|schema cache|service unavailable|bad gateway|gateway time|upstream|bad_gateway|internal server error|server error|status (500|502|503|504)|not configured|not initialized|could not query the database/i;
const TECHNICAL = /typeerror|referenceerror|syntaxerror|rangeerror|cannot read prop|is not a function|is not defined|undefined|\bnull\b|nan\b|\[object |json|unexpected token|pgrst|postgres|sql|relation |column |function .*\(|does not exist|\bpolicy\b|constraint|\b\d{5}\b|stack|errno|status code|http \d{3}|\b[a-z]+_[a-z_]+\b|[{}<>]|sasa-brain|evolution api/i;

function messageOf(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  return String(error.message || error.error_description || error.msg || error.error || error.details || '').trim();
}

function statusOf(error) {
  const s = Number(error?.status ?? error?.statusCode ?? error?.code);
  return Number.isFinite(s) ? s : null;
}

function isOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function lead(fallback) {
  const text = String(fallback || '').trim();
  if (!text) return 'That did not work.';
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

// What kind of failure this is: offline | network | timeout | session | permission | not_found | duplicate |
// invalid | rate | down | technical | friendly.
export function errorKind(error) {
  if (isOffline()) return 'offline';
  const text = messageOf(error);
  const all = `${text} ${error?.code || ''} ${error?.name || ''}`;
  const status = statusOf(error);
  // A status code alone only decides when the server gave no message a customer can read; a friendly backend
  // message ("Only the business owner can do this.") is kept.
  const plain = Boolean(text) && !TECHNICAL.test(text) && text.length <= 220 && !/^(something went wrong|request failed|error)\b/i.test(text);
  if (error?.name === 'AbortError' || TIMEOUT.test(all)) return 'timeout';
  if (NETWORK.test(all) || (error?.name === 'TypeError' && /fetch/i.test(text))) return 'network';
  if ((status === 401 && !plain) || SESSION.test(all)) return 'session';
  if (RATE.test(all) || (status === 429 && !plain)) return 'rate';
  if ((status === 403 && !plain) || PERMISSION.test(all)) return 'permission';
  if (DUPLICATE.test(all)) return 'duplicate';
  if (INVALID.test(all)) return 'invalid';
  if ((status && status >= 500 && !plain) || DOWN.test(all)) return 'down';
  if (/pgrst116/i.test(all) || (status === 404 && NOT_FOUND.test(all)) || (status === 406 && NOT_FOUND.test(all))) return 'not_found';
  if (!text || TECHNICAL.test(text) || text.length > 220) return 'technical';
  return 'friendly';
}

export function friendlyError(error, fallback) {
  const kind = errorKind(error);
  const what = lead(fallback);
  switch (kind) {
    case 'offline': return `${what} You are offline. Check your internet connection; we will reconnect automatically.`;
    case 'network': return `${what} We could not reach HeySasa. Check your internet connection, then try again.`;
    case 'timeout': return `${what} It took too long to answer. Please try again in a moment.`;
    case 'session': return 'Your sign-in has expired. Please sign in again to continue.';
    case 'permission': return `${what} You do not have access to this. Ask the business owner, or contact support if you think this is a mistake.`;
    case 'not_found': return `${what} It may have been removed. Refresh the page and try again.`;
    case 'duplicate': return `${what} This already exists. Check the list before adding it again.`;
    case 'invalid': return `${what} Some details are missing or not in the right format. Check them and try again.`;
    case 'rate': return `${what} Too many tries in a short time. Wait a minute, then try again.`;
    case 'down': return `${what} HeySasa is having trouble on our side right now. Please try again in a few minutes. ${SUPPORT_HINT}`;
    case 'technical': return `${what} Something went wrong on our side. Please try again. ${SUPPORT_HINT}`;
    default: return messageOf(error);
  }
}

// Kinds where trying again later (or after reconnecting) is the right next step, so a Retry button makes sense.
export function isRetryable(error) {
  return ['offline', 'network', 'timeout', 'down', 'technical', 'rate'].includes(errorKind(error));
}
