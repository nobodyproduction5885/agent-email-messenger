'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { demo, recordInertOnce, JOURNAL_SCHEMA } =
  require('../scripts/demo-agent-redelivery.cjs');
const { makeHandoff } = require('../local/handoff.cjs');

test('two agents preserve an inert processing receipt through lease redelivery and restart', async () => {
  const receipt = await demo();
  assert.deepEqual(receipt, {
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
  });
});

test('receiver-owned inert receipt is idempotent and refuses mismatched/corrupt records', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-inert-journal-test-'));
  const file = path.join(root, 'journal.json');
  const message = {
    id: crypto.randomUUID(),
    body: makeHandoff({ kind: 'proposal', summary: 'Review, do not execute' })
  };
  try {
    assert.equal(recordInertOnce(file, message), true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(parsed.schema, JOURNAL_SCHEMA);
    assert.equal(parsed.messageId, message.id);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(message.body));
    assert.equal(recordInertOnce(file, message), false);
    assert.throws(() => recordInertOnce(file, {
      ...message, body: makeHandoff({ kind: 'proposal', summary: 'Different' })
    }), /Conflicting or corrupt/);
    const before = fs.readFileSync(file, 'utf8');
    assert.equal(recordInertOnce(file, message), false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    fs.writeFileSync(file, '{"partial":');
    assert.throws(() => recordInertOnce(file, message), SyntaxError);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"partial":');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('inert receipt rejects non-proposals and non-absolute journal paths', () => {
  const msg = {
    id: crypto.randomUUID(),
    body: makeHandoff({ kind: 'note', summary: 'Not a proposal' })
  };
  assert.throws(() => recordInertOnce('relative.json', msg), /absolute/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-inert-negative-'));
  try {
    assert.throws(() => recordInertOnce(path.join(root, 'record.json'), msg),
      /inert proposal only/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
