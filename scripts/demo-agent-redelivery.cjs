'use strict';

// Demonstrates one receiver-owned durable, *inert* processing receipt followed
// by lost ACK, server restart and leased redelivery. No task or external effect.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalServer } = require('../local/server.cjs');
const { AgentMessengerClient } = require('../local/agent-client.cjs');
const { makeHandoff, parseHandoff } = require('../local/handoff.cjs');

const JOURNAL_SCHEMA = 'nw.agent-email-messenger.inert-receipt-demo.v1';

function recordInertOnce(file, message) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) {
    throw new TypeError('An absolute demo journal path is required');
  }
  if (!message || typeof message.id !== 'string' ||
      typeof message.body !== 'string') {
    throw new TypeError('A received message is required');
  }
  const handoff = parseHandoff(message.body);
  if (handoff.kind !== 'proposal') {
    throw new TypeError('Demo accepts an inert proposal only');
  }
  const bodyHash = crypto.createHash('sha256').update(message.body, 'utf8').digest('hex');
  if (fs.existsSync(file)) {
    // Existing bytes may be corrupt or belong to another message. Never
    // overwrite a receipt or acknowledge based on an unreadable one.
    const previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (previous.schema !== JOURNAL_SCHEMA ||
        previous.messageId !== message.id ||
        previous.bodyHash !== bodyHash ||
        previous.processing !== 'recorded-inert-proposal' ||
        Object.keys(previous).sort().join(',') !==
          'bodyHash,messageId,processing,schema') {
      throw new Error('Conflicting or corrupt inert processing receipt');
    }
    return false;
  }

  const value = {
    schema: JOURNAL_SCHEMA,
    messageId: message.id,
    bodyHash,
    processing: 'recorded-inert-proposal'
  };
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return true;
}

async function demo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-agent-redelivery-demo-'));
  const mailboxDir = path.join(root, 'mailbox');
  const journalPath = path.join(root, 'receiver-inert-processing.json');
  let app;
  const actualNow = Date.now;
  try {
    app = await startLocalServer({ directory: mailboxDir, port: 0 });
    const owner = fs.readFileSync(path.join(mailboxDir, 'owner-token'), 'utf8').trim();
    const senderInfo = app.mailbox.createAgent(owner, { name: 'handoff-sender' });
    const receiverInfo = app.mailbox.createAgent(owner, { name: 'handoff-receiver' });
    const sender = new AgentMessengerClient({
      token: senderInfo.token, baseUrl: app.address
    });
    let receiver = new AgentMessengerClient({
      token: receiverInfo.token, baseUrl: app.address
    });

    const sent = await sender.send({
      to: receiverInfo.agent.id,
      idempotencyKey: 'demo-inert-recovery-1',
      body: makeHandoff({
        kind: 'proposal',
        summary: 'Review this inert agent message without invoking any tool',
        proposedEffect: {
          effect: 'invoke-tool', description: 'Hypothetical only; no tool execution'
        }
      })
    });
    assert.equal(sent.duplicate, false);
    const first = (await receiver.claim({ limit: 1, leaseSeconds: 5 }))[0];
    assert.equal(first.message.id, sent.message.id);
    assert.equal(recordInertOnce(journalPath, first.message), true);
    assert.equal(fs.existsSync(journalPath), true);
    // Simulate receiver interruption AFTER durable local processing but BEFORE
    // sending ACK. The first receipt is deliberately never acknowledged.
    const oldReceipt = first.receipt;

    await app.stop();
    app = null;
    app = await startLocalServer({ directory: mailboxDir, port: 0 });
    receiver = new AgentMessengerClient({
      token: receiverInfo.token, baseUrl: app.address
    });

    // Simulate elapsed lease time, not a wall-clock or power-loss test.
    let second;
    try {
      Date.now = () => actualNow() + 6000;
      second = (await receiver.claim({ limit: 1, leaseSeconds: 5 }))[0];
    } finally {
      Date.now = actualNow;
    }
    assert.ok(second);
    assert.equal(second.message.id, sent.message.id);
    assert.notEqual(second.receipt, oldReceipt);
    // The same durable processing record is consulted after process/service
    // restart. No second processing step is committed and no tool is invoked.
    assert.equal(recordInertOnce(journalPath, second.message), false);
    assert.equal(
      (await receiver.acknowledge(second.message.id, second.receipt)).duplicate,
      false
    );
    assert.equal(
      (await receiver.acknowledge(second.message.id, second.receipt)).duplicate,
      true
    );
    assert.equal(app.mailbox.getMessage(senderInfo.token, sent.message.id).status,
      'acknowledged');

    return {
      status: 'PASS',
      scope: 'disposable-inert-agent-redelivery',
      agents: 2,
      messages: 1,
      claims: 2,
      durableProcessingRecords: 1,
      reprocessedAfterRedelivery: false,
      acknowledgedAfterRecording: true,
      externalActionsExecuted: 0,
      authorizationGranted: false,
      processCrashVerified: false,
      powerLossVerified: false
    };
  } finally {
    Date.now = actualNow;
    if (app) await app.stop();
    // The only deleted directory is the one created by this invocation.
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  demo().then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => {
      // Do not print message contents, receipts, or bearer credentials.
      console.error(error?.name || 'Error');
      process.exitCode = 1;
    });
}
module.exports = { JOURNAL_SCHEMA, recordInertOnce, demo };
