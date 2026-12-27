'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  CASES, FIRST_LAUNCH_CASES, runStorageFaultCase, runFirstLaunchFaultCase
} = require('../scripts/storage-fault-cases.cjs');
const { LocalMailbox } = require('../local/mailbox.cjs');

for (const phase of CASES) {
  test(`disposable mailbox preserves committed state under ${phase}`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-fault-test-'));
    try {
      const result = runStorageFaultCase(root, phase);
      assert.deepEqual(result, {
        case: phase, status: 'PASS', scope: 'injected-filesystem-call'
      });
      assert.deepEqual(fs.readdirSync(root), [],
        'The fault helper must clean up only its own fixture');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
for (const phase of FIRST_LAUNCH_CASES) {
  test(`first-launch storage fault ${phase} preserves the correct committed boundary`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-first-launch-test-'));
    try {
      assert.deepEqual(runFirstLaunchFaultCase(root, phase), {
        case: phase, status: 'PASS', scope: 'injected-filesystem-call'
      });
      assert.deepEqual(fs.readdirSync(root), [],
        'First-launch fault helper must clean its own fixture only');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('fault helper refuses nonexistent roots and unrecognized stages', () => {
  assert.throws(() => runStorageFaultCase('relative', CASES[0]), /absolute fixture root/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-fault-negative-'));
  try {
    assert.throws(() => runStorageFaultCase(root, 'delete-production-mailbox'),
      /Unknown storage-fault case/);
    assert.throws(() => runFirstLaunchFaultCase(root, 'replace-owner-token'),
      /Unknown first-launch storage-fault case/);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function withDisposableRenameMailbox(check) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-rename-regression-'));
  const home = path.join(root, 'mail');
  const originalRename = fs.renameSync;
  let writer;
  try {
    writer = new LocalMailbox(home);
    const owner = fs.readFileSync(path.join(home, 'owner-token'), 'utf8').trim();
    const sender = writer.createAgent(owner, { name: 'sender' });
    const recipient = writer.createAgent(owner, { name: 'recipient' });
    check({ writer, home, originalRename, sender, recipient });
  } finally {
    fs.renameSync = originalRename;
    if (writer) writer.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('Windows snapshot rename retries transient EPERM without a duplicate message', {
  skip: process.platform !== 'win32'
}, () => {
  withDisposableRenameMailbox(({ writer, home, originalRename, sender, recipient }) => {
    const statePath = path.join(home, 'mailbox.json');
    let attempts = 0;
    fs.renameSync = function (source, destination) {
      if (destination === statePath) {
        attempts++;
        if (attempts <= 2) {
          const error = new Error('Injected transient rename EPERM');
          error.code = 'EPERM';
          throw error;
        }
      }
      return originalRename.call(fs, source, destination);
    };
    const request = {
      to: recipient.agent.id,
      body: 'single durable message',
      idempotencyKey: 'transient-rename'
    };
    const sent = writer.send(sender.token, request);
    assert.equal(sent.duplicate, false);
    assert.equal(attempts, 3, 'Two failed replaces followed by one successful replace');
    assert.equal(writer.send(sender.token, request).duplicate, true);
    assert.equal(writer.inbox(recipient.token).length, 1);
    const committed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(committed.messages.filter(m => m.id === sent.message.id).length, 1);
    assert.equal(fs.readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0);
  });
});

test('Windows persistent EPERM exhausts bounded retries without committing state', {
  skip: process.platform !== 'win32'
}, () => {
  withDisposableRenameMailbox(({ writer, home, originalRename, sender, recipient }) => {
    const statePath = path.join(home, 'mailbox.json');
    const diskBefore = fs.readFileSync(statePath);
    const memoryBefore = structuredClone(writer.state);
    let attempts = 0;
    fs.renameSync = function (source, destination) {
      if (destination === statePath) {
        attempts++;
        const error = new Error('Injected permanent rename EPERM');
        error.code = 'EPERM';
        throw error;
      }
      return originalRename.call(fs, source, destination);
    };
    const request = {
      to: recipient.agent.id,
      body: 'not yet committed',
      idempotencyKey: 'permanent-rename'
    };
    assert.throws(() => writer.send(sender.token, request), { code: 'EPERM' });
    assert.equal(attempts, 5, 'Initial rename plus four bounded retries');
    assert.deepEqual(fs.readFileSync(statePath), diskBefore);
    assert.deepEqual(writer.state, memoryBefore);
    assert.equal(writer.inbox(recipient.token).length, 0);
    assert.equal(fs.readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0);
    fs.renameSync = originalRename;
    const accepted = writer.send(sender.token, request);
    assert.equal(accepted.duplicate, false, 'Uncommitted failure must not register idempotency');
    assert.equal(writer.inbox(recipient.token).length, 1);
  });
});
