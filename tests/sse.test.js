import test from 'node:test';
import assert from 'node:assert/strict';
import { SSEParser, connectSSE } from '../apps/score-service/lib/sse.js';
import { parseMercureHub } from '../apps/score-service/lib/nevobo.js';
import { createServer } from 'node:http';

test('SSE parser: basic message with id and multi-line data', () => {
  const p = new SSEParser();
  const events = p.feed('id: 42\nevent: state\ndata: {"a":1}\ndata: {"b":2}\n\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].id, '42');
  assert.equal(events[0].event, 'state');
  assert.equal(events[0].data, '{"a":1}\n{"b":2}');
});

test('SSE parser: CRLF separators and comment lines', () => {
  const p = new SSEParser();
  const events = p.feed(':keepalive\r\n\r\ndata: one\r\n\r\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].data, 'one');
});

test('SSE parser: incremental chunks split across a message', () => {
  const p = new SSEParser();
  let events = p.feed('data: hel');
  assert.equal(events.length, 0);
  events = p.feed('lo\n\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].data, 'hello');
});

test('SSE parser: bare LF, CRLF-LF and CR-CR separators', () => {
  const p = new SSEParser();
  assert.deepEqual(p.feed('data: a\n\ndata: b\r\n\r\ndata: c\r\r'), [
    { id: null, event: 'message', data: 'a' },
    { id: null, event: 'message', data: 'b' },
    { id: null, event: 'message', data: 'c' },
  ]);
});

test('mercure Link header parsing (official regex behaviour)', () => {
  assert.equal(
    parseMercureHub('<https://api.nevobo.nl/.well-known/mercure>; rel="mercure"'),
    'https://api.nevobo.nl/.well-known/mercure',
  );
  assert.equal(
    parseMercureHub('<https://hub.example/.well-known/mercure>; rel=mercure'),
    'https://hub.example/.well-known/mercure',
  );
  assert.equal(
    parseMercureHub('<https://a/x>; rel=other, <https://b/y>; rel="mercure"'),
    'https://b/y',
  );
  assert.equal(parseMercureHub(null), null);
});

test('connectSSE receives events from a real text/event-stream response', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('id: 1\ndata: {"n":1}\n\n');
    setTimeout(() => { res.write('id: 2\ndata: {"n":2}\n\n'); res.end(); }, 50);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const got = [];
  await new Promise((resolve) => {
    const h = connectSSE(`http://127.0.0.1:${port}/`, {
      onEvent: (ev) => got.push(ev),
      onResponse: (res) => {
        // status 200 → wait for both events, then abort
        const iv = setInterval(() => {
          if (got.length >= 2) { clearInterval(iv); h.abort(); resolve(); }
        }, 10);
      },
    });
  });
  assert.equal(got.length, 2);
  assert.equal(got[1].data, '{"n":2}');
  server.close();
});

test('connectSSE calls onDone when the server closes the stream cleanly', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    setTimeout(() => res.end(), 30); // clean close, no error
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const done = await new Promise((resolve) => {
    const h = connectSSE(`http://127.0.0.1:${port}/`, { onDone: () => resolve(true) });
    setTimeout(() => resolve(false), 2000); // hang = the bug this test pins
  });
  assert.equal(done, true);
  server.close();
});
