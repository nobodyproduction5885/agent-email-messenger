'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalMailbox } = require('../local/mailbox.cjs');
const { startLocalServer } = require('../local/server.cjs');

function freshDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'messenger-test-')); }

test('durable mailbox, isolation, idempotency, receipts and restart', () => {
  const dir = freshDir();
  try {
    const first = new LocalMailbox(dir);
    const owner = fs.readFileSync(path.join(dir, 'owner-token'), 'utf8').trim();
    const alice = first.createAgent(owner, { name: 'alice' });
    const bob = first.createAgent(owner, { name: 'bob' });
    const eve = first.createAgent(owner, { name: 'eve' });
    const input = { to: bob.agent.id, body: 'hello', idempotencyKey: 'abc', priority: 'high' };
    const sent = first.send(alice.token, input);
    assert.equal(first.send(alice.token, input).duplicate, true);
    assert.throws(() => first.send(alice.token, { ...input, body: 'changed' }), /Idempotency/);
    assert.throws(() => first.getMessage(eve.token, sent.message.id), /not found/);
    assert.throws(() => first.send(eve.token, { to: bob.agent.id, body: 'spoof', inReplyTo: sent.message.id }), /shared conversation/);
    const delivery = first.claim(bob.token)[0];
    assert.equal(delivery.message.id, sent.message.id);
    assert.equal(first.claim(bob.token).length, 0);
    assert.throws(() => first.acknowledge(eve.token, sent.message.id, delivery.receipt), /not found/);
    assert.throws(() => new LocalMailbox(dir), /EEXIST/);
    first.close();
    const second = new LocalMailbox(dir);
    try {
      assert.equal(second.getMessage(alice.token, sent.message.id).status, 'leased');
      assert.equal(second.acknowledge(bob.token, sent.message.id, delivery.receipt).duplicate, false);
      assert.equal(second.acknowledge(bob.token, sent.message.id, delivery.receipt).duplicate, true);
      assert.equal(second.getMessage(alice.token, sent.message.id).status, 'acknowledged');
      assert.equal(second.stats(owner).counts.acknowledged, 1);
      second.revokeAgent(owner, bob.agent.id);
      assert.throws(() => second.inbox(bob.token), /credential/);
      assert.ok(!fs.readFileSync(path.join(dir, 'mailbox.json'), 'utf8').includes(alice.token));
      assert.ok(!fs.readFileSync(path.join(dir, 'mailbox.json'), 'utf8').includes(delivery.receipt));
    } finally { second.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('loopback REST denies unauthorized and browser-origin requests', async () => {
  const dir = freshDir();
  let app;
  try {
    app = await startLocalServer({ directory: dir, port: 0 });
    assert.match(app.address, /^http:\/\/127\.0\.0\.1:/);
    const health = await fetch(app.address + '/health/live');
    assert.equal(health.status, 200);
    const unauthorized = await fetch(app.address + '/v1/agents');
    assert.equal(unauthorized.status, 401);
    const owner = fs.readFileSync(path.join(dir, 'owner-token'), 'utf8').trim();
    const headers = { Authorization: 'Bearer ' + owner };
    const blocked = await fetch(app.address + '/v1/agents', { headers: { ...headers, Origin: 'https://evil.invalid' } });
    assert.equal(blocked.status, 403);
    const created = await fetch(app.address + '/v1/agents', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'agent-one' })
    });
    assert.equal(created.status, 201);
    const agent = await created.json();
    assert.match(agent.token, /^[a-f0-9]{64}$/);
    const denied = await fetch(app.address + '/v1/admin/stats', { headers: { Authorization: 'Bearer ' + agent.token } });
    assert.equal(denied.status, 401);
    const stats = await fetch(app.address + '/v1/admin/stats', { headers });
    assert.equal(stats.status, 200);
  } finally {
    if (app) await app.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt state fails closed without discarding messages', () => {
  const dir = freshDir();
  try {
    const mailbox = new LocalMailbox(dir);
    mailbox.close();
    const file = path.join(dir, 'mailbox.json');
    fs.writeFileSync(file, 'CORRUPT', 'utf8');
    assert.throws(() => new LocalMailbox(dir), SyntaxError);
    assert.equal(fs.readFileSync(file, 'utf8'), 'CORRUPT');
    assert.equal(fs.existsSync(path.join(dir, 'writer.lock')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('replies cannot mix the original pair with a self-recipient', () => {
  const dir = freshDir();
  let writer;
  try {
    writer = new LocalMailbox(dir);
    const owner = fs.readFileSync(path.join(dir, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    const root = writer.send(a.token, { to: b.agent.id, body: 'original' }).message;
    assert.throws(() => writer.send(a.token,
      { to: a.agent.id, body: 'self-substitution', inReplyTo: root.id }), /shared conversation/);
    assert.throws(() => writer.send(b.token,
      { to: b.agent.id, body: 'self-substitution', inReplyTo: root.id }), /shared conversation/);
    const reply = writer.send(b.token, { to: a.agent.id, body: 'valid reply', inReplyTo: root.id }).message;
    assert.equal(reply.threadId, root.threadId);
    assert.equal(writer.getThread(a.token, root.threadId).messages.length, 2);
  } finally {
    if (writer) writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('new messages reject excessive UTF-8 bytes without breaking existing v1 schema', () => {
  const dir = freshDir();
  let writer;
  try {
    writer = new LocalMailbox(dir);
    const owner = fs.readFileSync(path.join(dir, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    assert.throws(() => writer.send(a.token,
      { to: b.agent.id, body: '😀'.repeat(9000) }), /UTF-8 bytes/);
    assert.equal(writer.inbox(b.token).length, 0);
  } finally {
    if (writer) writer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
