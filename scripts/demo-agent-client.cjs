'use strict';

// Entirely disposable two-agent HTTP demonstration. No task execution.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalServer } = require('../local/server.cjs');
const { AgentMessengerClient } = require('../local/agent-client.cjs');
const { makeHandoff, parseHandoff } = require('../local/handoff.cjs');

async function demo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-agent-client-demo-'));
  let server;
  try {
    const directory = path.join(root, 'mailbox');
    server = await startLocalServer({ directory, port: 0 });
    const owner = fs.readFileSync(path.join(directory, 'owner-token'), 'utf8').trim();
    const a = server.mailbox.createAgent(owner, { name: 'proposer' });
    const b = server.mailbox.createAgent(owner, { name: 'reviewer' });
    const sender = new AgentMessengerClient({ token: a.token, baseUrl: server.address });
    const receiver = new AgentMessengerClient({ token: b.token, baseUrl: server.address });
    const peers = await sender.getPeers();
    assert.equal(peers[0].id, b.agent.id);
    const first = await sender.send({
      to: peers[0].id, subject: 'review requested',
      body: makeHandoff({ kind: 'proposal', summary: 'Review only',
        proposedEffect: { effect: 'send-email', description: 'Do not send in this demonstration' } }),
      idempotencyKey: 'inert-demo-1'
    });
    assert.equal((await sender.send({
      to: peers[0].id, subject: 'review requested', body: first.message.body,
      idempotencyKey: 'inert-demo-1'
    })).duplicate, true);
    const delivery = (await receiver.claim({ limit: 1 }))[0];
    assert.equal(parseHandoff(delivery.message.body).kind, 'proposal');
    assert.equal((await receiver.acknowledge(delivery.message.id, delivery.receipt)).status,
      'acknowledged');
    return { status: 'PASS', mode: 'agent-client-inert-local',
      messages: 1, agents: 2, externalActionsExecuted: 0, approvalGranted: false };
  } finally {
    if (server) await server.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (require.main === module) {
  demo().then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.name || 'Error'); process.exitCode = 1; });
}
module.exports = { demo };
