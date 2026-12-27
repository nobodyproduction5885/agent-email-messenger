'use strict';

// Real separate Node child processes, disposable loopback server, inert data.
// This is interprocess transport verification, not OS-principal isolation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { startLocalServer } = require('../local/server.cjs');

const WORKER_PATH = path.join(__dirname, 'agent-process-fixture.cjs');
const TIMEOUT_MS = 20000;

function sanitizeChildEnvironment(source = process.env) {
  // Inherit only basic OS process-launch needs, not arbitrary caller secrets,
  // debugging hooks, proxy credentials or an ambient agent/owner token.
  const allowed = [
    'PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'LANG'
  ];
  return Object.fromEntries(allowed
    .filter(key => typeof source[key] === 'string')
    .map(key => [key, source[key]]));
}

function runAgentProcess(input) {
  const child = fork(WORKER_PATH, [], {
    cwd: path.resolve(__dirname, '..'),
    env: sanitizeChildEnvironment(),
    execArgv: [],
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let response = null;
    let workerFailure = null;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('Disposable agent worker timed out'));
    }, TIMEOUT_MS);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    }
    child.on('message', value => {
      if (response === null && workerFailure === null &&
          value?.type === 'error' && typeof value.stage === 'string' &&
          /^(validate-input|construct-client|discover-peer|send-message|claim-message|record-first|verify-redelivery|acknowledge|unknown)$/.test(value.stage) &&
          typeof value.reason === 'string' && /^[a-z_]{1,64}$/.test(value.reason)) {
        workerFailure = { stage: value.stage, reason: value.reason };
        return;
      }
      if (response !== null || workerFailure !== null || !value || value.type !== 'result' ||
          value.role !== input.role || typeof value.messageId !== 'string') {
        child.kill('SIGKILL');
        finish(new Error('Disposable agent worker returned invalid result'));
        return;
      }
      response = value;
    });
    child.once('error', () => {
      child.kill('SIGKILL');
      finish(new Error('Disposable agent worker could not start'));
    });
    // Wait for 'close', not 'exit': on some hosts IPC 'message' delivery can
    // lag process exit; close runs after child channels have finished closing.
    child.once('close', (code, signal) => {
      if (code !== 0 || signal !== null || response === null) {
        // Only a fixed phase and bounded category from code-owned IPC; never
        // forward child error messages, arguments, paths, or token values.
        const safeReason = workerFailure
          ? workerFailure.stage + '/' + workerFailure.reason
          : Number.isInteger(code) && code >= 0 && code <= 255
            ? 'no_ipc_exit_' + code : 'no_ipc_result';
        finish(new Error('Disposable agent worker did not complete successfully: ' + safeReason));
        return;
      }
      finish(null, response);
    });
    try {
      // Credentials travel only on Node's private child IPC channel, never
      // in argv, stdout/stderr, process env, evidence, or the repository.
      child.send({ type: 'start', ...input }, error => {
        if (error) {
          child.kill('SIGKILL');
          finish(new Error('Could not initialize disposable agent worker'));
        }
      });
    } catch {
      child.kill('SIGKILL');
      finish(new Error('Could not initialize disposable agent worker'));
    }
  });
}

async function demo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nw-interprocess-agent-'));
  const directory = path.join(root, 'mailbox');
  const journalPath = path.join(root, 'receiver-inert-journal.json');
  const originalNow = Date.now;
  let app;
  try {
    app = await startLocalServer({ directory, port: 0 });
    const owner = fs.readFileSync(path.join(directory, 'owner-token'), 'utf8').trim();
    const sender = app.mailbox.createAgent(owner, { name: 'process-sender' });
    const receiver = app.mailbox.createAgent(owner, { name: 'process-receiver' });

    const sent = await runAgentProcess({
      role: 'send', token: sender.token, baseUrl: app.address
    });
    const first = await runAgentProcess({
      role: 'receive-first', token: receiver.token,
      baseUrl: app.address, journalPath
    });
    assert.equal(first.messageId, sent.messageId);
    assert.equal(first.durableWrites, 1);
    assert.equal(first.acknowledged, false);
    assert.equal(fs.existsSync(journalPath), true);
    assert.equal(app.mailbox.getMessage(sender.token, sent.messageId).status, 'leased');

    await app.stop();
    app = null;
    app = await startLocalServer({ directory, port: 0 });

    let retry;
    try {
      // Advance the *server's* lease clock without changing the real OS clock.
      Date.now = () => originalNow() + 6000;
      retry = await runAgentProcess({
        role: 'receive-retry', token: receiver.token,
        baseUrl: app.address, journalPath
      });
    } finally {
      Date.now = originalNow;
    }
    assert.equal(retry.messageId, sent.messageId);
    assert.equal(retry.durableWrites, 0);
    assert.equal(retry.acknowledged, true);
    assert.equal(app.mailbox.getMessage(sender.token, sent.messageId).status, 'acknowledged');

    return {
      status: 'PASS',
      scope: 'disposable-separate-node-agent-processes',
      childProcessesCompleted: 3,
      agentIdentities: 2,
      messages: 1,
      processingRecords: 1,
      claims: 2,
      duplicateProcessing: false,
      externalActionsExecuted: 0,
      realWorkerCrashVerified: false,
      differentOsPrincipalsVerified: false,
      realVolumeFaultVerified: false
    };
  } finally {
    Date.now = originalNow;
    if (app) await app.stop();
    // Unique root created only by this invocation.
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  demo().then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(() => {
      console.error('Disposable agent process check failed');
      process.exitCode = 1;
    });
}
module.exports = { demo, sanitizeChildEnvironment, runAgentProcess };
