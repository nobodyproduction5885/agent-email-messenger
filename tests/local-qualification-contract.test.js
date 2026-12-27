'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('local qualification procedure never assigns to read-only PowerShell automatic variables', () => {
  const script = fs.readFileSync(
    path.resolve(__dirname, '../scripts/Test-LocalQualification.ps1'), 'utf8');
  // The PowerShell parser does not reject writes to read-only automatic
  // variables. Catch the observed Host collision before a native host run.
  const readOnly = /^(?!\s*#)\s*\$(?:host|home|pid|pshome|true|false|null|psversiontable)\s*=/gim;
  assert.doesNotMatch(script, readOnly);
  assert.match(script, /\$HostResult\s*=\s*Invoke-NwCli\s+-FilePath\s+\$NpmPath/i);
  assert.match(script, /Test-NwToolchain\s+-Name\s+@\('Node',\s*'Npm'\)\s+-ResolveOnly/);
  assert.match(script, /\$HostResult\.Succeeded/);
  assert.match(script, /injected-storage-temp-open-enospc/);
  assert.match(script, /injected-storage-partial-temp-write-enospc/);
  assert.match(script, /injected-storage-temp-fsync-eio/);
  assert.match(script, /injected-storage-commit-rename-eacces/);
  assert.match(script, /injected-storage-backup-manifest-enospc/);
  assert.match(script, /injected-storage-restore-mailbox-partial-enospc/);
  assert.match(script, /injected-first-launch-initial-snapshot-open-enospc/);
  assert.match(script, /injected-first-launch-owner-token-partial-write-enospc/);
  assert.match(script, /injected-first-launch-postcommit-token-read-eio/);
  assert.match(script, /independent-agent-processes-inert-retry-and-ack/);
  assert.match(script, /LOCAL_TEST_FAILED_CASE/);
  assert.match(script, /LOCAL_AGENT_WORKER_STAGE/);
  assert.match(script, /LOCAL_CHECK_CAPTURE_INCOMPLETE/);
  assert.match(script, /LOCAL_TEST_REPORTER_TAP/);
  assert.match(script, /no_ipc_exit_/);
  assert.match(script, /windows-same-principal-native-file-access-exposure/);
  assert.match(script, /same-principal-file-opens-observed;distinct-principal-untested/);
  assert.match(script, /independentWindowsPrincipalVerified/);
  assert.match(script, /injected-fs-methods-with-disposable-native-file-io/);
});
