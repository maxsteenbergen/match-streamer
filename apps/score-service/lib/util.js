export function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Exponential backoff with jitter. attempt starts at 0. */
export function backoffMs(attempt, baseMs = 1000, capMs = 120000) {
  const exp = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(exp * (0.5 + Math.random() * 0.5)); // 50–100 % of computed value
}

/** Fetch with timeout. Returns the Response; caller handles status. */
export async function fetchTimeout(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
