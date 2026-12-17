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

/**
 * ONE 429 cooldown shared by every Nevobo request path (feed client, ticker
 * probes, resolver page walks): a 429 on any path cools all of them down.
 */
export const nevoboCooldown = {
  blockedUntil: 0,
  consec429: 0,
  /** Record a 429; returns the wait in ms. baseMs/capMs per caller's policy. */
  note429(retryAfter, baseMs = 20000, capMs = 300000) {
    this.consec429++;
    const wait = Math.max((Number(retryAfter) || 0) * 1000, backoffMs(this.consec429, baseMs, capMs));
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + wait);
    return wait;
  },
  ok() { this.consec429 = 0; },
  /** Await until the shared cooldown has expired (no-op when clear). */
  async wait() {
    const w = this.blockedUntil - Date.now();
    if (w > 0) await sleep(w);
  },
};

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
