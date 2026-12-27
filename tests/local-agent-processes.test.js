'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { demo, sanitizeChildEnvironment, runAgentProcess } =
  require('../scripts/demo-agent-processes.cjs');

test('independent agent processes exchange and redeliver inert messages', {
  timeout: 60000
}, async () => {
  const result = await demo();
  assert.deepEqual(result, {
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
  });
});

test('internal agent fixture refuses standalone execution without IPC', {
  timeout: 10000
}, async () => {
  const file = path.resolve(__dirname, '../scripts/agent-process-fixture.cjs');
  const child = spawn(process.execPath, [file], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', resolve);
  });
  assert.equal(code, 2);
  assert.equal(stdout, '');
  assert.equal(stderr, '');
});

test('agent child processes receive only an allowlisted OS environment', () => {
  const filtered = sanitizeChildEnvironment({
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    NODE_OPTIONS: '--require unwanted.js',
    HTTP_PROXY: 'http://private-credentials@proxy.invalid',
    AGENT_MESSENGER_AGENT_TOKEN: 'a'.repeat(64),
    AGENT_MESSENGER_OWNER_TOKEN: 'b'.repeat(64),
    AGENT_MESSENGER_HOME: 'private-directory',
    PRIVATE_TOKEN: 'private'
  });
  assert.deepEqual(filtered, { PATH: '/usr/bin', SystemRoot: 'C:\\Windows' });
});

// Child failure classification is intentionally bounded to code-owned stages
// and error categories; fixture secrets never enter error messages.
test('invalid interprocess credential yields a safe specific failure stage', {
  timeout: 10000
}, async () => {
  const marker = 'private-agent-credential-marker';
  await assert.rejects(
    runAgentProcess({
      role: 'send', token: marker, baseUrl: 'http://127.0.0.1:3000'
    }),
    error => error instanceof Error &&
      error.message.includes('construct-client/invalid_input') &&
      !error.message.includes(marker) &&
      !error.message.includes('127.0.0.1')
  );
});

// A graceful exit with an IPC send is required for the fixture to provide a
// useful machine-readable result before the parent observes process closure.
test('agent process fixture uses IPC channel closure rather than forced exit', () => {
  const fs = require('node:fs');
  const file = path.resolve(__dirname, '../scripts/agent-process-fixture.cjs');
  const fixture = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(fixture, /process\.exit\s*\(/);
  assert.match(fixture, /process\.send\(result, sendError =>/);
  assert.match(fixture, /process\.disconnect\(\)/);
});
