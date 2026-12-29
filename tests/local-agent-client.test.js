'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentMessengerClient, AgentMessengerError } = require('../local/agent-client.cjs');

// The client only talks to test doubles in this file.
const token = 'a1'.repeat(32);

test('local client keeps its credential off health checks and serialized objects', async (t) => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return Response.json(url.pathname === '/health/live' ? { ok: true } : { messages: [] });
  });
  const client = new AgentMessengerClient({ token });
  assert.equal(JSON.stringify(client), '{}');
  assert.deepEqual(await client.health(), { ok: true });
  assert.deepEqual(await client.inbox({ limit: 3 }), []);
  assert.equal(requests.length, 2);
  const [health, inbox] = requests;
  assert.equal(health.url.pathname, '/health/live');
  assert.equal(health.options.headers.Authorization, undefined);
  assert.equal(inbox.url.href, 'http://127.0.0.1:3000/v1/inbox?limit=3');
  assert.equal(inbox.options.headers.Authorization, 'Bearer ' + token);
  assert.equal(inbox.options.redirect, 'error');
});

test('invalid limits and nonlocal endpoints stop before transport', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected request'));
  assert.throws(() => new AgentMessengerClient({ token, baseUrl: 'https://example.invalid/' }), TypeError);
  const client = new AgentMessengerClient({ token });
  await assert.rejects(client.inbox({ limit: 0 }), TypeError);
  await assert.rejects(client.inbox({ limit: 101 }), TypeError);
  assert.equal(transport.mock.callCount(), 0);
});

test('remote error details stay outside the client error', async (t) => {
  const marker = 'fictional-private-message';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ code: 'unavailable', detail: marker }, { status: 503 }));
  await assert.rejects(new AgentMessengerClient({ token }).getPeers(), (error) => {
    assert.ok(error instanceof AgentMessengerError);
    assert.equal(error.status, 503);
    assert.equal(error.code, 'unavailable');
    assert.ok(!String(error).includes(marker));
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  });
});

test('malformed inbox responses do not look like an empty inbox', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ messages: null }));
  await assert.rejects(new AgentMessengerClient({ token }).inbox(), { code: 'invalid_response' });
});

