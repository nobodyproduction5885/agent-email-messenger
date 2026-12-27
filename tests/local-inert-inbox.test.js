'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { startLocalServer } = require('../local/server.cjs');
const { AgentMessengerClient } = require('../local/agent-client.cjs');
const { makeHandoff } = require('../local/handoff.cjs');
const {
  SCHEMA, recordInertHandoff, receiveOnce, listRecorded, readRecorded
} = require('../local/inert-inbox.cjs');

const CLI = path.resolve(__dirname, '../local/inert-inbox-cli.cjs');

async function fixture(action) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nw-agent-inbox-'));
  const store = path.join(root, 'saved-handoffs');
  fs.mkdirSync(store, { mode: 0o700 });
  let service;
  try {
    service = await startLocalServer({ directory: path.join(root, 'mailbox'), port: 0 });
    const owner = fs.readFileSync(path.join(root, 'mailbox', 'owner-token'), 'utf8').trim();
    const sender = service.mailbox.createAgent(owner, { name: 'trusted-sender' });
    const receiver = service.mailbox.createAgent(owner, { name: 'durable-agent-inbox' });
    const client = token => new AgentMessengerClient({ token, baseUrl: service.address });
    return await action({ service, root, store, sender, receiver,
      senderClient: client(sender.token), receiverClient: client(receiver.token) });
  } finally {
    if (service) await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runCli(args, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const env = {};
    for (const key of ['Path', 'PATH', 'SystemRoot', 'WINDIR',
      'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
      if (typeof process.env[key] === 'string') env[key] = process.env[key];
    }
    Object.assign(env, envExtra);
    const child = spawn(process.execPath, [CLI, ...args], {
      env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], execArgv: []
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('One-shot inert inbox CLI timed out'));
    }, 20000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (Buffer.byteLength(stdout) > 65536) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (Buffer.byteLength(stderr) > 4096) child.kill('SIGKILL');
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test('trusted agent consumes a real loopback handoff into durable inert storage before ACK', async () => {
  await fixture(async ({ service, store, sender, receiver, senderClient, receiverClient }) => {
    const body = makeHandoff({ kind: 'note', summary: 'A practical status handoff' });
    const sent = await senderClient.send({
      to: receiver.agent.id, idempotencyKey: 'inert-inbox-note-1', body
    });
    const receipt = await receiveOnce({
      client: receiverClient, directory: store, allowedSenders: [sender.agent.id],
      leaseSeconds: 5
    });
    assert.equal(receipt.status, 'RECORDED_AND_ACKNOWLEDGED');
    assert.equal(receipt.messageId, sent.message.id);
    assert.equal(receipt.kind, 'note');
    assert.equal(receipt.acknowledged, true);
    assert.equal(receipt.externalActionsExecuted, 0);
    assert.equal(service.mailbox.getMessage(sender.token, sent.message.id).status, 'acknowledged');

    const rows = listRecorded(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].messageId, sent.message.id);
    assert.equal(rows[0].from, sender.agent.id);
    assert.ok(!JSON.stringify(rows).includes('practical status'));

    const saved = readRecorded(store, sent.message.id);
    assert.equal(saved.schema, SCHEMA);
    assert.equal(saved.handoff.summary, 'A practical status handoff');
    assert.equal(saved.from, sender.agent.id);
    assert.ok(!JSON.stringify(saved).includes(sender.token));
    assert.ok(!JSON.stringify(saved).includes(receiver.token));

    const rerecord = recordInertHandoff(store, sent.message);
    assert.equal(rerecord.created, false);
    assert.equal(fs.readdirSync(store).length, 1);
    assert.equal((await receiveOnce({
      client: receiverClient, directory: store, allowedSenders: [sender.agent.id]
    })).status, 'EMPTY');
  });
});

test('interrupted ACK preserves one inert record and recovers with the next receipt', async () => {
  await fixture(async ({ service, store, sender, receiver, senderClient, receiverClient }) => {
    const send = await senderClient.send({
      to: receiver.agent.id, idempotencyKey: 'inert-inbox-ack-lost',
      body: makeHandoff({
        kind: 'proposal', summary: 'Do not execute this proposal',
        proposedEffect: { effect: 'invoke-tool', description: 'Not authorized here' }
      })
    });
    const simulatedLostAck = {
      claim: options => receiverClient.claim(options),
      acknowledge: async () => { throw new Error('simulated loss before ACK'); }
    };
    await assert.rejects(() => receiveOnce({
      client: simulatedLostAck, directory: store,
      allowedSenders: [sender.agent.id], leaseSeconds: 5
    }), /simulated loss/);
    const filename = path.join(store, send.message.id + '.json');
    const before = fs.readFileSync(filename, 'utf8');
    assert.equal(service.mailbox.getMessage(sender.token, send.message.id).status, 'leased');
    const actualClock = Date.now;
    let recovered;
    try {
      Date.now = () => actualClock() + 6000;
      recovered = await receiveOnce({
        client: receiverClient, directory: store,
        allowedSenders: [sender.agent.id], leaseSeconds: 5
      });
    } finally { Date.now = actualClock; }
    assert.equal(recovered.status, 'RECOVERED_AND_ACKNOWLEDGED');
    assert.equal(recovered.externalActionsExecuted, 0);
    assert.equal(fs.readFileSync(filename, 'utf8'), before);
    assert.equal(service.mailbox.getMessage(sender.token, send.message.id).status, 'acknowledged');
    assert.equal(readRecorded(store, send.message.id).handoff.proposedEffect.effect, 'invoke-tool');
  });
});

test('unallowlisted sender is never stored or acknowledged', async () => {
  await fixture(async ({ store, senderClient, receiver, sender, service, receiverClient }) => {
    const sent = await senderClient.send({
      to: receiver.agent.id,
      body: makeHandoff({ kind: 'result', summary: 'Unapproved sender' })
    });
    await assert.rejects(() => receiveOnce({
      client: receiverClient, directory: store,
      allowedSenders: [crypto.randomUUID()], leaseSeconds: 5
    }), { code: 'sender_not_allowed' });
    assert.deepEqual(fs.readdirSync(store), []);
    assert.equal(service.mailbox.getMessage(sender.token, sent.message.id).status, 'leased');
  });
});

test('malformed handoff and corrupt or conflicting stored records fail closed', async () => {
  await fixture(async ({ store, senderClient, receiverClient, receiver, sender, service }) => {
    const sent = await senderClient.send({
      to: receiver.agent.id, body: 'not a handoff'
    });
    await assert.rejects(() => receiveOnce({
      client: receiverClient, directory: store,
      allowedSenders: [sender.agent.id]
    }), { code: 'invalid_handoff' });
    assert.equal(fs.readdirSync(store).length, 0);
    assert.equal(service.mailbox.getMessage(sender.token, sent.message.id).status, 'leased');
  });

  await fixture(async ({ store }) => {
    const id = crypto.randomUUID();
    const message = { id, from: crypto.randomUUID(), to: crypto.randomUUID(),
      body: makeHandoff({ kind: 'note', summary: 'Original data' }) };
    assert.equal(recordInertHandoff(store, message).created, true);
    assert.throws(() => recordInertHandoff(store, {
      ...message, body: makeHandoff({ kind: 'note', summary: 'Conflicting data' })
    }), { code: 'record_identity_conflict' });
    fs.writeFileSync(path.join(store, id + '.json'), '{"truncated":');
    assert.throws(() => recordInertHandoff(store, message),
      { code: 'record_corrupt_or_unsafe' });
    assert.throws(() => readRecorded(store, id), { code: 'record_corrupt_or_unsafe' });
    assert.throws(() => listRecorded(store), { code: 'record_corrupt_or_unsafe' });
  });
});

test('storage path must exist, be absolute and outside source checkout', () => {
  const msg = { id: crypto.randomUUID(), from: crypto.randomUUID(),
    to: crypto.randomUUID(), body: makeHandoff({ kind: 'note', summary: 'No change' }) };
  assert.throws(() => recordInertHandoff('relative', msg), { code: 'absolute_store_required' });
  assert.throws(() => recordInertHandoff(path.join(os.tmpdir(),
    'nonexistent-nw-inbox-' + crypto.randomUUID()), msg), {
    code: 'store_directory_missing'
  });
  assert.throws(() => recordInertHandoff(path.resolve(__dirname, '..'), msg), {
    code: 'store_inside_repository'
  });
});

test('real separate-process CLI receives, lists and explicitly reads inert records', async () => {
  await fixture(async ({ service, store, senderClient, sender, receiver }) => {
    const sent = await senderClient.send({
      to: receiver.agent.id, idempotencyKey: 'inert-cli-end-to-end',
      body: makeHandoff({ kind: 'result', summary: 'Inert structured result' })
    });
    const env = {
      AGENT_MESSENGER_URL: service.address,
      AGENT_MESSENGER_AGENT_TOKEN: receiver.token
    };
    const receive = await runCli([
      'receive-once', '--store', store, '--from', sender.agent.id
    ], env);
    assert.equal(receive.code, 0, receive.stderr);
    assert.equal(receive.stderr, '');
    const result = JSON.parse(receive.stdout);
    assert.equal(result.status, 'RECORDED_AND_ACKNOWLEDGED');
    assert.equal(result.messageId, sent.message.id);
    assert.ok(!receive.stdout.includes(receiver.token));
    assert.ok(!receive.stdout.includes('Inert structured result'));

    const list = await runCli(['list', '--store', store]);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).entries.length, 1);
    const read = await runCli([
      'read', '--store', store, '--id', sent.message.id
    ]);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(JSON.parse(read.stdout).handoff.summary, 'Inert structured result');

    const refused = await runCli(['receive-once', '--store', store,
      '--from', sender.agent.id], { ...env, AGENT_MESSENGER_AGENT_TOKEN: 'PRIVATE_MARKER' });
    assert.notEqual(refused.code, 0);
    assert.ok(!refused.stderr.includes('PRIVATE_MARKER'));
  });
});
