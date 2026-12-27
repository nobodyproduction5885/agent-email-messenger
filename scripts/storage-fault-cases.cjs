'use strict';

// Scoped OS-file-operation fault injection on disposable mailbox fixtures.
// No physical drive exhaustion, limited volume, live mailbox, or external effect.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { LocalMailbox } = require('../local/mailbox.cjs');
const { createBackup, restoreBackup } = require('../local/backup.cjs');

const CASES = Object.freeze([
  'temp-open-enospc',
  'partial-temp-write-enospc',
  'temp-fsync-eio',
  'commit-rename-eacces',
  'backup-manifest-enospc',
  'restore-mailbox-partial-enospc'
]);

function fault(code) {
  const error = new Error('Injected disposable-storage failure');
  error.code = code;
  return error;
}

function withInjectedFailure(settings, operation) {
  const originals = {
    openSync: fs.openSync,
    writeFileSync: fs.writeFileSync,
    fsyncSync: fs.fsyncSync,
    renameSync: fs.renameSync
  };
  const { phase, statePath, backupDir, restoreDir } = settings;
  const expectedCode = phase === 'temp-fsync-eio' ? 'EIO' :
    phase === 'commit-rename-eacces' ? 'EACCES' : 'ENOSPC';
  let tempFd;
  let triggered = 0;
  const isTemp = candidate => typeof candidate === 'string' &&
    candidate.startsWith(statePath + '.') && candidate.endsWith('.tmp');
  function fail() {
    triggered += 1;
    throw fault(expectedCode);
  }
  try {
    if (phase === 'temp-open-enospc') {
      fs.openSync = function (candidate, flags, ...extra) {
        if (isTemp(candidate) && flags === 'wx') fail();
        return originals.openSync.call(fs, candidate, flags, ...extra);
      };
    }
    if (phase === 'partial-temp-write-enospc' || phase === 'temp-fsync-eio') {
      fs.openSync = function (candidate, flags, ...extra) {
        const fd = originals.openSync.call(fs, candidate, flags, ...extra);
        if (isTemp(candidate) && flags === 'wx') tempFd = fd;
        return fd;
      };
    }
    if (phase === 'partial-temp-write-enospc') {
      fs.writeFileSync = function (target, data, options) {
        if (target === tempFd && typeof target === 'number') {
          // A native write leaves an incomplete temporary JSON file, then
          // an injected ENOSPC interrupts the application's snapshot write.
          const partial = Buffer.from('{"partial":');
          const count = fs.writeSync(target, partial, 0, partial.length, null);
          assert.equal(count, partial.length);
          fail();
        }
        return originals.writeFileSync.call(fs, target, data, options);
      };
    }
    if (phase === 'temp-fsync-eio') {
      fs.fsyncSync = function (fd) {
        if (fd === tempFd && typeof fd === 'number') fail();
        return originals.fsyncSync.call(fs, fd);
      };
    }
    if (phase === 'commit-rename-eacces') {
      fs.renameSync = function (source, destination) {
        if (isTemp(source) && destination === statePath) fail();
        return originals.renameSync.call(fs, source, destination);
      };
    }
    if (phase === 'backup-manifest-enospc') {
      fs.writeFileSync = function (target, data, options) {
        if (target === path.join(backupDir, 'manifest.json')) {
          originals.writeFileSync.call(fs, target, Buffer.from('{"partial":'), options);
          fail();
        }
        return originals.writeFileSync.call(fs, target, data, options);
      };
    }
    if (phase === 'restore-mailbox-partial-enospc') {
      fs.writeFileSync = function (target, data, options) {
        if (target === path.join(restoreDir, 'mailbox.json')) {
          originals.writeFileSync.call(fs, target, Buffer.from('{"partial":'), options);
          fail();
        }
        return originals.writeFileSync.call(fs, target, data, options);
      };
    }
    assert.throws(operation, error => error?.code === expectedCode,
      'Expected precisely the injected storage error');
  } finally {
    fs.openSync = originals.openSync;
    fs.writeFileSync = originals.writeFileSync;
    fs.fsyncSync = originals.fsyncSync;
    fs.renameSync = originals.renameSync;
  }
  assert.equal(triggered, 1, 'Fault injection must intercept exactly one file operation');
}

function runStorageFaultCase(root, phase) {
  if (!CASES.includes(phase)) throw new TypeError('Unknown storage-fault case');
  if (typeof root !== 'string' || !path.isAbsolute(root) ||
      !fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) {
    throw new TypeError('A previously created real absolute fixture root is required');
  }
  const owned = fs.mkdtempSync(path.join(root, 'nw-storage-fault-'));
  const home = path.join(owned, 'mail');
  const backupDir = path.join(owned, 'backup');
  const restoreDir = path.join(owned, 'restored');
  const statePath = path.join(home, 'mailbox.json');
  let writer;
  try {
    writer = new LocalMailbox(home);
    const owner = fs.readFileSync(path.join(home, 'owner-token'), 'utf8').trim();
    const a = writer.createAgent(owner, { name: 'sender' });
    const b = writer.createAgent(owner, { name: 'recipient' });
    const original = writer.send(a.token, {
      to: b.agent.id, body: 'baseline retained', idempotencyKey: 'baseline'
    });
    const isBackup = phase === 'backup-manifest-enospc' ||
      phase === 'restore-mailbox-partial-enospc';
    let lease;
    if (phase === 'commit-rename-eacces') lease = writer.claim(b.token)[0];
    const before = fs.readFileSync(statePath);
    const prior = structuredClone(writer.state);

    if (isBackup) {
      writer.close();
      writer = undefined;
      if (phase === 'restore-mailbox-partial-enospc') createBackup(backupDir, home);
      const sourceBefore = fs.readFileSync(statePath);
      const backupBefore = phase === 'restore-mailbox-partial-enospc'
        ? fs.readFileSync(path.join(backupDir, 'mailbox.json')) : null;
      withInjectedFailure({ phase, statePath, backupDir, restoreDir }, () => {
        if (phase === 'backup-manifest-enospc') createBackup(backupDir, home);
        else restoreBackup(backupDir, restoreDir);
      });
      assert.deepEqual(fs.readFileSync(statePath), sourceBefore);
      assert.equal(fs.existsSync(path.join(home, 'writer.lock')), false);
      if (phase === 'backup-manifest-enospc') {
        assert.equal(fs.existsSync(backupDir), false,
          'Failed backup must leave no partial destination');
        createBackup(backupDir, home);
      } else {
        assert.equal(fs.existsSync(restoreDir), false,
          'Failed restore must leave no partial destination');
        assert.deepEqual(fs.readFileSync(path.join(backupDir, 'mailbox.json')), backupBefore);
      }
      restoreBackup(backupDir, restoreDir);
      writer = new LocalMailbox(restoreDir);
      assert.equal(writer.getMessage(b.token, original.message.id).body, 'baseline retained');
      assert.deepEqual(writer.state, prior);
    } else {
      const newSend = () => writer.send(a.token, {
        to: b.agent.id, body: 'write after failure', idempotencyKey: 'retry-after-fault'
      });
      const action = phase === 'temp-fsync-eio'
        ? () => writer.claim(b.token, { limit: 1 })
        : phase === 'commit-rename-eacces'
          ? () => writer.acknowledge(b.token, original.message.id, lease.receipt)
          : newSend;
      withInjectedFailure({ phase, statePath, backupDir, restoreDir }, action);
      assert.deepEqual(fs.readFileSync(statePath), before,
        'Previously committed mailbox bytes must be unchanged');
      assert.deepEqual(writer.state, prior, 'Failed transaction must not modify process state');
      assert.equal(fs.readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0,
        'Incomplete temporary snapshot must be removed');
      assert.throws(() => new LocalMailbox(home), /EEXIST/,
        'A storage fault must not silently release the writer lock');
      writer.close();
      writer = undefined;
      writer = new LocalMailbox(home);
      assert.deepEqual(writer.state, prior, 'Restart must recover previous committed state');
      if (phase === 'temp-fsync-eio') {
        const claimed = writer.claim(b.token, { limit: 1 });
        assert.equal(claimed.length, 1);
        assert.equal(claimed[0].message.id, original.message.id);
      } else if (phase === 'commit-rename-eacces') {
        assert.equal(writer.acknowledge(
          b.token, original.message.id, lease.receipt).status, 'acknowledged');
      } else {
        const sent = newSend();
        assert.equal(sent.duplicate, false);
        assert.equal(writer.send(a.token, {
          to: b.agent.id, body: 'write after failure',
          idempotencyKey: 'retry-after-fault'
        }).duplicate, true);
      }
    }
    writer.close();
    writer = undefined;
    return { case: phase, status: 'PASS', scope: 'injected-filesystem-call' };
  } finally {
    if (writer) writer.close();
    // Delete this call's mkdtemp-owned folder, never a caller's root.
    fs.rmSync(owned, { recursive: true, force: true });
  }
}

const FIRST_LAUNCH_CASES = Object.freeze([
  'initial-snapshot-open-enospc',
  'owner-token-partial-write-enospc',
  'postcommit-token-read-eio'
]);

// First-launch recovery must not erase a committed credential/state pair.
function runFirstLaunchFaultCase(root, phase) {
  if (!FIRST_LAUNCH_CASES.includes(phase)) {
    throw new TypeError('Unknown first-launch storage-fault case');
  }
  if (typeof root !== 'string' || !path.isAbsolute(root) ||
      !fs.lstatSync(root).isDirectory() || fs.lstatSync(root).isSymbolicLink()) {
    throw new TypeError('A previously created real absolute fixture root is required');
  }
  const owned = fs.mkdtempSync(path.join(root, 'nw-first-launch-fault-'));
  const home = path.join(owned, 'mail');
  const ownerPath = path.join(home, 'owner-token');
  const statePath = path.join(home, 'mailbox.json');
  const lockPath = path.join(home, 'writer.lock');
  const originals = {
    openSync: fs.openSync,
    writeFileSync: fs.writeFileSync,
    readFileSync: fs.readFileSync
  };
  let capturedOwnerFd;
  let injections = 0;
  const expectedCode = phase === 'postcommit-token-read-eio' ? 'EIO' : 'ENOSPC';
  let writer;
  try {
    try {
      fs.openSync = function (candidate, flags, ...args) {
        if (phase === 'initial-snapshot-open-enospc' &&
            typeof candidate === 'string' &&
            candidate.startsWith(statePath + '.') &&
            candidate.endsWith('.tmp') && flags === 'wx') {
          injections++;
          throw fault('ENOSPC');
        }
        const fd = originals.openSync.call(fs, candidate, flags, ...args);
        if (phase === 'owner-token-partial-write-enospc' &&
            candidate === ownerPath && flags === 'wx') capturedOwnerFd = fd;
        return fd;
      };
      if (phase === 'owner-token-partial-write-enospc') {
        fs.writeFileSync = function (target, data, options) {
          if (typeof target === 'number' && target === capturedOwnerFd) {
            const partial = Buffer.from('incomplete-credential');
            assert.equal(fs.writeSync(target, partial, 0, partial.length, null),
              partial.length);
            injections++;
            throw fault('ENOSPC');
          }
          return originals.writeFileSync.call(fs, target, data, options);
        };
      }
      if (phase === 'postcommit-token-read-eio') {
        fs.readFileSync = function (target, ...args) {
          if (target === ownerPath && fs.existsSync(statePath)) {
            injections++;
            throw fault('EIO');
          }
          return originals.readFileSync.call(fs, target, ...args);
        };
      }
      assert.throws(() => new LocalMailbox(home), error => error?.code === expectedCode,
        'First-launch operation must expose the targeted injected error');
    } finally {
      fs.openSync = originals.openSync;
      fs.writeFileSync = originals.writeFileSync;
      fs.readFileSync = originals.readFileSync;
    }
    assert.equal(injections, 1, 'Expected exactly one first-launch fault');
    assert.equal(fs.existsSync(lockPath), false, 'Constructor failure must release writer lock');
    assert.equal(fs.readdirSync(home).filter(name => name.endsWith('.tmp')).length, 0,
      'Constructor failure must clean its temporary snapshot');
    if (phase === 'postcommit-token-read-eio') {
      assert.equal(fs.existsSync(statePath), true,
        'A committed mailbox must be preserved after a read failure');
      assert.equal(fs.existsSync(ownerPath), true,
        'A committed owner credential must never be deleted after a read failure');
    } else {
      assert.equal(fs.existsSync(statePath), false,
        'Uncommitted initial state must not be present');
      assert.equal(fs.existsSync(ownerPath), false,
        'An uncommitted newly-created credential must be removed');
    }
    writer = new LocalMailbox(home);
    const credential = fs.readFileSync(ownerPath, 'utf8').trim();
    assert.match(credential, /^[a-f0-9]{64}$/);
    assert.deepEqual(writer.state, { version: 1, agents: [], messages: [] });
    writer.close();
    writer = undefined;
    return { case: phase, status: 'PASS', scope: 'injected-filesystem-call' };
  } finally {
    fs.openSync = originals.openSync;
    fs.writeFileSync = originals.writeFileSync;
    fs.readFileSync = originals.readFileSync;
    if (writer) writer.close();
    fs.rmSync(owned, { recursive: true, force: true });
  }
}

module.exports = { CASES, FIRST_LAUNCH_CASES, runStorageFaultCase, runFirstLaunchFaultCase };
