'use strict';

// Demonstrates messaging semantics only. No external action is performed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalMailbox } = require('../local/mailbox.cjs');
const { makeHandoff, parseHandoff } = require('../local/handoff.cjs');

function demo() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-messenger-demo-'));
  let mailbox;
  try {
    mailbox = new LocalMailbox(directory);
    const owner = fs.readFileSync(path.join(directory, 'owner-token'), 'utf8').trim();
    const proposer = mailbox.createAgent(owner, { name: 'proposer', capabilities: ['propose'] });
    const reviewer = mailbox.createAgent(owner, { name: 'reviewer', capabilities: ['review'] });
    const body = makeHandoff({
      kind: 'proposal',
      summary: 'Please review the proposed outbound update',
      evidenceRefs: ['local-case:demo-001'],
      proposedEffect: { effect: 'send-email', description: 'Send a reviewed project update' }
    });
    const request = {
      to: reviewer.agent.id,
      subject: 'Review requested',
      body,
      idempotencyKey: 'demo-001'
    };
    const sent = mailbox.send(proposer.token, request);
    const retry = mailbox.send(proposer.token, request);
    if (!retry.duplicate || retry.message.id !== sent.message.id) {
      throw new Error('Idempotency regression');
    }
    const delivery = mailbox.claim(reviewer.token)[0];
    if (!delivery || delivery.message.id !== sent.message.id) {
      throw new Error('Review inbox regression');
    }
    const handoff = parseHandoff(delivery.message.body);
    if (handoff.kind !== 'proposal' || handoff.proposedEffect.effect !== 'send-email') {
      throw new Error('Handoff round-trip regression');
    }
    // This ACK confirms receipt only. It does not approve an external action.
    const acknowledged = mailbox.acknowledge(reviewer.token, sent.message.id, delivery.receipt);
    if (acknowledged.status !== 'acknowledged') throw new Error('Acknowledgment regression');
    return {
      status: 'PASS',
      mode: 'offline-inert-demo',
      messages: mailbox.stats(owner).totalMessages,
      processed: 1,
      externalActionsExecuted: 0,
      approvalGranted: false
    };
  } finally {
    if (mailbox) mailbox.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try { console.log(JSON.stringify(demo(), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { demo };
