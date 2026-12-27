'use strict';

// Internal, disposable agent-process fixture. Never takes a credential from
// command-line arguments, ambient environment, stdin or an on-disk token.
const { AgentMessengerClient, AgentMessengerError } = require('../local/agent-client.cjs');
const { makeHandoff } = require('../local/handoff.cjs');
const { recordInertOnce } = require('./demo-agent-redelivery.cjs');

// Fixed diagnostic phases only: no exception messages, tokens, payloads or paths
// are returned through the fixture IPC channel.
const STAGES = Object.freeze([
  'validate-input', 'construct-client', 'discover-peer', 'send-message',
  'claim-message', 'record-first', 'verify-redelivery', 'acknowledge'
]);
let currentStage = STAGES[0];

function sendResult(result, exitCode) {
  // Forcing immediate termination may cut short pending IPC work.
  // Record the intended status, flush the IPC send, then close our channel so
  // Node can exit naturally. The parent still bounds each child's lifetime.
  process.exitCode = exitCode;
  try {
    process.send(result, sendError => {
      if (sendError) process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
  } catch {
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  }
}

async function perform(input) {
  currentStage = 'validate-input';
  if (!input || input.type !== 'start' ||
      !['send', 'receive-first', 'receive-retry'].includes(input.role) ||
      typeof input.baseUrl !== 'string' ||
      typeof input.token !== 'string') {
    throw new TypeError('Unsupported agent fixture input');
  }
  currentStage = 'construct-client';
  const client = new AgentMessengerClient({
    token: input.token, baseUrl: input.baseUrl, timeoutMs: 10000
  });

  if (input.role === 'send') {
    currentStage = 'discover-peer';
    const peers = await client.getPeers();
    const target = peers.find(peer => peer.name === 'process-receiver');
    if (!target) throw new Error('No registered fixture receiver');
    currentStage = 'send-message';
    const sent = await client.send({
      to: target.id,
      idempotencyKey: 'agent-process-e2e-001',
      body: makeHandoff({
        kind: 'proposal',
        summary: 'Inert interprocess delivery proof only',
        proposedEffect: {
          effect: 'invoke-tool',
          description: 'This is untrusted data; never invoke a tool'
        }
      })
    });
    if (sent.duplicate) throw new Error('Unexpected duplicate first enqueue');
    return { type: 'result', role: input.role, messageId: sent.message.id };
  }

  if (typeof input.journalPath !== 'string') {
    throw new TypeError('Fixture receiver journal path required');
  }
  currentStage = 'claim-message';
  const delivery = (await client.claim({ limit: 1, leaseSeconds: 5 }))[0];
  if (!delivery) throw new Error('Expected one claimable fixture message');
  if (input.role === 'receive-first') {
    currentStage = 'record-first';
    if (recordInertOnce(input.journalPath, delivery.message) !== true) {
      throw new Error('First receiver failed to commit its inert receipt');
    }
    // Deliberately EXIT without ACK after flushing the local receipt. This
    // models an interruption, but does NOT emulate a hard crash/power loss.
    return {
      type: 'result', role: input.role,
      messageId: delivery.message.id, durableWrites: 1, acknowledged: false
    };
  }

  currentStage = 'verify-redelivery';
  if (recordInertOnce(input.journalPath, delivery.message) !== false) {
    throw new Error('Duplicate delivery unexpectedly reprocessed');
  }
  currentStage = 'acknowledge';
  const ack = await client.acknowledge(delivery.message.id, delivery.receipt);
  const repeated = await client.acknowledge(delivery.message.id, delivery.receipt);
  if (ack.duplicate !== false || repeated.duplicate !== true) {
    throw new Error('ACK retry did not preserve idempotency');
  }
  return {
    type: 'result', role: input.role,
    messageId: delivery.message.id, durableWrites: 0, acknowledged: true
  };
}

if (typeof process.send !== 'function') {
  // No standalone worker, command-line credentials, or long-running service.
  process.exitCode = 2;
} else {
  let started = false;
  process.on('message', async input => {
    if (started) {
      sendResult({ type: 'error' }, 2);
      return;
    }
    started = true;
    try {
      const output = await perform(input);
      // Do not send bearer tokens, message bodies or claim receipts to parent.
      sendResult(output, 0);
    } catch (error) {
      const reason = error instanceof AgentMessengerError &&
        typeof error.code === 'string' && /^[a-z_]{1,64}$/.test(error.code)
          ? error.code
          : error instanceof TypeError ? 'invalid_input' : 'fixture_failure';
      sendResult({
        type: 'error',
        stage: STAGES.includes(currentStage) ? currentStage : 'unknown',
        reason
      }, 1);
    }
  });
}
