// text/event-stream parser + one-shot SSE connection over fetch().
// Zero dependencies (Node >= 18 global fetch). Reconnect/backoff lives in nevobo.js.

/**
 * Parse an SSE chunk stream incrementally.
 * Usage: feed(buf) -> array of {id, event, data} events (may be empty).
 */
export class SSEParser {
  constructor() {
    this.buf = '';
  }

  feed(text) {
    this.buf += text;
    const events = [];
    // SSE messages are separated by a blank line (LF, CRLF, or CR).
    let idx;
    while ((idx = this._findSeparator()) !== -1) {
      const raw = this.buf.slice(0, idx.sepStart);
      this.buf = this.buf.slice(idx.sepEnd);
      const ev = parseMessage(raw);
      if (ev) events.push(ev);
    }
    return events;
  }

  _findSeparator() {
    for (let i = 0; i < this.buf.length; i++) {
      if (this.buf[i] === '\n') {
        if (this.buf[i + 1] === '\n') return { sepStart: i, sepEnd: i + 2 };
        if (this.buf[i + 1] === '\r' && this.buf[i + 2] === '\n') return { sepStart: i, sepEnd: i + 3 };
      }
      if (this.buf[i] === '\r' && this.buf[i + 1] === '\r') return { sepStart: i, sepEnd: i + 2 };
    }
    return -1;
  }
}

function parseMessage(raw) {
  const lines = raw.split(/\r\n|\n|\r/);
  const dataLines = [];
  let id = null;
  let event = 'message';
  for (const line of lines) {
    if (line === '' || line.startsWith(':')) continue; // comment / keep-alive
    let field, value;
    const colon = line.indexOf(':');
    if (colon === -1) { field = line; value = ''; }
    else { field = line.slice(0, colon); value = line.slice(colon + 1); }
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data': dataLines.push(value); break;
      case 'id':
        // Per SSE spec: id containing NUL is invalid, keep last valid.
        if (!value.includes('\0')) id = value;
        break;
      case 'event': event = value || 'message'; break;
      // 'retry' is honoured by browsers only; we handle backoff in the caller.
      default: break;
    }
  }
  if (dataLines.length === 0) return null;
  return { id, event, data: dataLines.join('\n') };
}

/**
 * Open one SSE connection and invoke callbacks until the stream ends/errors.
 * Returns an AbortHandle. Backoff & resume are the caller's job.
 * onDone fires when the stream ends cleanly (server closed the response) —
 * without it the caller cannot distinguish "over" from "still open".
 */
export function connectSSE(url, { headers = {}, onEvent, onResponse, onDone, signal } = {}) {
  const controller = new AbortController();
  if (signal) signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });

  const run = async () => {
    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...headers },
        redirect: 'follow',
        signal: controller.signal,
      });
    } catch (err) {
      if (!controller.signal.aborted) onErrorSafe(err);
      return;
    }
    onResponse?.(res); // caller inspects status + headers (Link, Retry-After)
    if (res.status !== 200) { res.body?.cancel().catch(() => {}); return; }
    if (!res.body) return;
    const parser = new SSEParser();
    const decoder = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        for (const ev of parser.feed(decoder.decode(chunk, { stream: true }))) {
          try { onEvent?.(ev); } catch (err) { console.error('onEvent handler error:', err); }
        }
      }
      onDone?.(); // stream ended cleanly (server closed the response)
    } catch (err) {
      if (!controller.signal.aborted) onErrorSafe(err);
    }
  };
  run();

  function onErrorSafe(err) {
    try { onResponse?.(err); } catch { /* ignore */ }
  }

  return { abort: (reason) => controller.abort(reason ?? new Error('sse aborted')) };
}
