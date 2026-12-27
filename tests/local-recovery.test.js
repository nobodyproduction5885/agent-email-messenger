'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalMailbox } = require('../local/mailbox.cjs');
const { createBackup, restoreBackup } = require('../local/backup.cjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-messenger-recovery-'));
  return { root, live: path.join(root, 'live'), backup: path.join(root, 'backup'), restored: path.join(root, 'restored') };
}

test('an offline backup refuses a running writer and restores a complete mailbox', () => {
  const f = fixture();
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'Sender' });
    const b = writer.createAgent(owner, { name: 'Recipient' });
    const queued = writer.send(a.token, { to: b.agent.id, body: 'persist this', idempotencyKey: 'persist-1' });
    assert.throws(() => createBackup(f.backup, f.live), /EEXIST/);
    writer.close();
    writer = undefined;
    const result = createBackup(f.backup, f.live);
    assert.equal(result.encrypted, false);
    assert.equal(fs.existsSync(path.join(f.backup, 'writer.lock')), false);
    const restored = restoreBackup(f.backup, f.restored);
    assert.equal(restored.restored, true);
    assert.throws(() => restoreBackup(f.backup, f.restored), /existing mailbox directory/);
    writer = new LocalMailbox(f.restored);
    assert.equal(writer.getMessage(a.token, queued.message.id).body, 'persist this');
    const claim = writer.claim(b.token)[0];
    assert.equal(claim.message.id, queued.message.id);
    assert.equal(writer.acknowledge(b.token, queued.message.id, claim.receipt).status, 'acknowledged');
    writer.close();
    writer = undefined;
    const backupContents = fs.readFileSync(path.join(f.backup, 'mailbox.json'), 'utf8');
    assert.ok(!backupContents.includes(a.token));
    assert.ok(!backupContents.includes(b.token));
  } finally {
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('checksum mismatch stops restore without creating any target', () => {
  const f = fixture();
  try {
    const writer = new LocalMailbox(f.live);
    writer.close();
    createBackup(f.backup, f.live);
    fs.appendFileSync(path.join(f.backup, 'mailbox.json'), ' ');
    assert.throws(() => restoreBackup(f.backup, f.restored), /checksum mismatch/);
    assert.equal(fs.existsSync(f.restored), false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('malformed records fail closed on reopen without deleting the state', () => {
  const f = fixture();
  try {
    const writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    writer.createAgent(owner, { name: 'Agent' });
    writer.close();
    const statePath = path.join(f.live, 'mailbox.json');
    const bad = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    bad.agents[0].tokenHash = 'bad-digest';
    const tampered = JSON.stringify(bad);
    fs.writeFileSync(statePath, tampered);
    assert.throws(() => new LocalMailbox(f.live), /corrupted mailbox state/);
    assert.equal(fs.existsSync(path.join(f.live, 'writer.lock')), false);
    assert.equal(fs.readFileSync(statePath, 'utf8'), tampered);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('lease expiry redelivers with a new receipt; sender can retry after recipient revocation', () => {
  const f = fixture();
  const now = Date.now;
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const alice = writer.createAgent(owner, { name: 'Alice' });
    const bob = writer.createAgent(owner, { name: 'Bob' });
    const request = { to: bob.agent.id, body: 'at least once', ttlSeconds: 3600, idempotencyKey: 'lease-1' };
    const original = writer.send(alice.token, request);
    const clock = now();
    Date.now = () => clock;
    const first = writer.claim(bob.token, { leaseSeconds: 5 })[0];
    Date.now = () => clock + 6000;
    const second = writer.claim(bob.token, { leaseSeconds: 5 })[0];
    assert.equal(second.message.id, original.message.id);
    assert.notEqual(first.receipt, second.receipt);
    assert.throws(() => writer.acknowledge(bob.token, original.message.id, first.receipt), /Receipt expired/);
    assert.equal(writer.acknowledge(bob.token, original.message.id, second.receipt).duplicate, false);
    writer.revokeAgent(owner, bob.agent.id);
    const retry = writer.send(alice.token, request);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.message.id, original.message.id);
  } finally {
    Date.now = now;
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('failed persistence cannot expose a successful receipt or mutate in-memory state', () => {
  const f = fixture();
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    const persisted = fs.readFileSync(path.join(f.live, 'mailbox.json'), 'utf8');
    const actualWrite = writer._write;
    writer._write = () => { throw new Error('simulated disk full'); };
    try {
      assert.throws(() => writer.send(a.token, { to: b.agent.id, body: 'not persisted' }), /simulated disk full/);
      assert.equal(writer.inbox(b.token).length, 0);
      assert.equal(fs.readFileSync(path.join(f.live, 'mailbox.json'), 'utf8'), persisted);
    } finally { writer._write = actualWrite; }
  } finally {
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});


test('thread pagination is newest-first, bounded, and scoped to its participants', () => {
  const f = fixture();
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    const outsider = writer.createAgent(owner, { name: 'Outsider' });
    let rootId;
    const ids = [];
    for (let i = 0; i < 55; i++) {
      const request = { to: b.agent.id, body: 'message ' + i };
      if (rootId) request.inReplyTo = rootId;
      const sent = writer.send(a.token, request);
      rootId ||= sent.message.id;
      ids.push(sent.message.id);
    }
    const first = writer.getThread(b.token, rootId);
    assert.equal(first.messages.length, 50);
    assert.ok(first.nextBefore);
    assert.equal(new Set(first.messages.map(m => m.id)).size, 50);
    const older = writer.getThread(b.token, rootId, { before: first.nextBefore });
    assert.equal(older.messages.length, 5);
    assert.equal(older.nextBefore, null);
    assert.deepEqual(new Set([...first.messages, ...older.messages].map(m => m.id)), new Set(ids));
    assert.throws(() => writer.getThread(outsider.token, rootId), /not found/);
    assert.throws(() => writer.getThread(b.token, rootId, { limit: 101 }), /limit/);
    assert.throws(() => writer.getThread(b.token, rootId, { before: a.agent.id }), /Cursor not found/);
  } finally {
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('persisted thread links fail closed on tampering but tolerate pruned parents', () => {
  const f = fixture();
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    const root = writer.send(a.token, { to: b.agent.id, body: 'original' }).message;
    const child = writer.send(b.token,
      { to: a.agent.id, body: 'response', inReplyTo: root.id }).message;
    writer.close();
    writer = undefined;
    const file = path.join(f.live, 'mailbox.json');
    const original = fs.readFileSync(file, 'utf8');
    const malformed = JSON.parse(original);
    malformed.messages.find(m => m.id === child.id).threadId = child.id;
    fs.writeFileSync(file, JSON.stringify(malformed));
    assert.throws(() => new LocalMailbox(f.live), /corrupted mailbox state/);
    assert.equal(fs.existsSync(path.join(f.live, 'writer.lock')), false);
    fs.writeFileSync(file, original);
    const pruned = JSON.parse(original);
    pruned.messages = pruned.messages.filter(m => m.id !== root.id);
    fs.writeFileSync(file, JSON.stringify(pruned));
    writer = new LocalMailbox(f.live);
    assert.equal(writer.getThread(a.token, root.threadId).messages[0].id, child.id);
  } finally {
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('recognized send and acknowledged receipt retries remain successful during write failure', () => {
  const f = fixture();
  let writer;
  try {
    writer = new LocalMailbox(f.live);
    const owner = fs.readFileSync(path.join(f.live, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'A' });
    const b = writer.createAgent(owner, { name: 'B' });
    const request = { to: b.agent.id, body: 'persisted', idempotencyKey: 'retry-after-write-failure' };
    const queued = writer.send(a.token, request);
    const claimed = writer.claim(b.token)[0];
    assert.equal(writer.acknowledge(b.token, queued.message.id, claimed.receipt).duplicate, false);
    const onDisk = fs.readFileSync(path.join(f.live, 'mailbox.json'), 'utf8');
    const write = writer._write;
    writer._write = () => { throw new Error('simulated unavailable storage'); };
    try {
      const repeatedSend = writer.send(a.token, request);
      assert.equal(repeatedSend.duplicate, true);
      assert.equal(repeatedSend.message.id, queued.message.id);
      const repeatedAck = writer.acknowledge(b.token, queued.message.id, claimed.receipt);
      assert.equal(repeatedAck.duplicate, true);
      assert.equal(repeatedAck.status, 'acknowledged');
      assert.throws(() => writer.send(a.token, { ...request, body: 'different' }), /Idempotency/);
      assert.throws(() => writer.send(a.token,
        { to: b.agent.id, body: 'new write' }), /simulated unavailable storage/);
      assert.equal(fs.readFileSync(path.join(f.live, 'mailbox.json'), 'utf8'), onDisk);
    } finally { writer._write = write; }
  } finally {
    if (writer) writer.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
