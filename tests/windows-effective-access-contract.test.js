'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  fixturePath, cleanup, proveSamePrincipalExposure
} = require('../scripts/windows-acl-fixture.cjs');

test('Windows effective-access probe is read-only, fixture-scoped and distinguishes both token classes', () => {
  const script = fs.readFileSync(
    path.resolve(__dirname, '../scripts/Test-WindowsMailboxEffectiveAccess.ps1'),
    'utf8'
  );
  assert.match(script, /\[IO\.File\]::Open\(/);
  assert.match(script, /\[IO\.FileAccess\]::Read/);
  assert.match(script, /'PASS_SAME_PRINCIPAL_EXPOSURE_ONLY'/);
  assert.match(script, /'DENIED_DISTINCT_PRINCIPAL_FIXTURE_ONLY'/);
  assert.match(script, /'DENIED_DISTINCT_PRINCIPAL_MARKER_UNVERIFIED'/);
  assert.match(script, /'FAIL_NOT_DISTINCT_PRINCIPAL'/);
  assert.match(script, /'FAIL_INDEPENDENT_PRINCIPAL_CAN_READ'/);
  assert.match(script, /'agent-mail-acl-' \+ \$FixtureId/);
  assert.match(script, /operationallyAccepted = \$false/);
  assert.doesNotMatch(script, /^\s*(Set-Acl|icacls|takeown|New-LocalUser|Start-Process)\b/mi);
  assert.doesNotMatch(script, /ReadAllText|ReadAllBytes|ConvertTo-SecureString/);
  assert.doesNotMatch(script, /^\s*Write-Host\s+\$Sid/mi);
});

test('Windows fixture module requires an actual Windows host', {
  skip: process.platform === 'win32'
}, () => {
  assert.throws(() => fixturePath('0'.repeat(32)), /Windows ACL fixture only/);
  assert.throws(() => cleanup('0'.repeat(32)), /Windows ACL fixture only/);
  assert.throws(() => proveSamePrincipalExposure(), /Windows ACL fixture only/);
});

test('Windows cleanup refuses malformed or unowned synthetic targets', {
  skip: process.platform !== 'win32'
}, () => {
  for (const id of ['../', 'a', 'x'.repeat(32)]) {
    assert.throws(() => cleanup(id), /Invalid ACL fixture identifier/);
  }
  assert.throws(() => cleanup('0'.repeat(32)),
    /Fixture cleanup refused: missing or reparse directory/);
});
