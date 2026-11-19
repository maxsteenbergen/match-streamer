// Minimal logger — stderr only (journald picks it up). No external deps.
const levels = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = 20;

export function setLogLevel(name) {
  threshold = levels[name] ?? 20;
}

export function log(level, msg, extra) {
  if ((levels[level] ?? 20) < threshold) return;
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] ${msg}`;
  if (extra === undefined) console.error(line);
  else {
    const s = typeof extra === 'string' ? extra : JSON.stringify(extra);
    console.error(`${line} ${s}`);
  }
}

export const logger = {
  debug: (m, e) => log('debug', m, e),
  info: (m, e) => log('info', m, e),
  warn: (m, e) => log('warn', m, e),
  error: (m, e) => log('error', m, e),
};
