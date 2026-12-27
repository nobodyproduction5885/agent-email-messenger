'use strict';

// Ephemeral real mailbox under the same user-profile parent as the default
// service. NEVER operates on ~/.agent-email-messenger or changes any ACL.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { LocalMailbox } = require('../local/mailbox.cjs');

const SCHEMA = 'nw.agent-email-messenger.windows-acl-fixture.v1';
const MARKER = '.nw-mail-acl-fixture.json';
const FIXTURE = /^[a-f0-9]{32}$/;

function assertWindows() {
  if (process.platform !== 'win32') throw new Error('Windows ACL fixture only');
}
function fixturePath(fixtureId) {
  assertWindows();
  if (typeof fixtureId !== 'string' || !FIXTURE.test(fixtureId)) {
    throw new TypeError('Invalid ACL fixture identifier');
  }
  return path.join(os.homedir(), 'agent-mail-acl-' + fixtureId);
}
function prepare() {
  assertWindows();
  const fixtureId = crypto.randomBytes(16).toString('hex');
  const directory = fixturePath(fixtureId);
  let writer;
  let created = false;
  try {
    if (fs.existsSync(directory)) throw new Error('Fixture destination already exists');
    // The mailbox constructor creates the directory with a private POSIX mode,
    // which does not establish NTFS security. We inspect native ACL later.
    // Take ownership of this exact random path before invoking mailbox setup,
    // so a constructor failure cannot strand a partially created fixture.
    fs.mkdirSync(directory, { recursive: false, mode: 0o700 });
    created = true;
    writer = new LocalMailbox(directory);
    const owner = fs.readFileSync(path.join(directory, 'owner-token'), 'utf8').trim();
    const sender = writer.createAgent(owner, { name: 'ntfs-test-sender' });
    const receiver = writer.createAgent(owner, { name: 'ntfs-test-receiver' });
    writer.send(sender.token, {
      to: receiver.agent.id,
      body: 'synthetic message for effective-access qualification only',
      idempotencyKey: 'synthetic-ntfs-proof'
    });
    writer.close();
    writer = null;
    fs.writeFileSync(path.join(directory, MARKER),
      JSON.stringify({ schema: SCHEMA, fixtureId, synthetic: true }) + '\n',
      { flag: 'wx', mode: 0o600 });
    return { fixtureId, directory };
  } catch (error) {
    if (writer) writer.close();
    if (created && fs.existsSync(directory) &&
        !fs.lstatSync(directory).isSymbolicLink()) {
      fs.rmSync(directory, { force: true, recursive: true });
    }
    throw error;
  }
}
function cleanup(fixtureId) {
  const directory = fixturePath(fixtureId);
  if (!fs.existsSync(directory) || !fs.lstatSync(directory).isDirectory() ||
      fs.lstatSync(directory).isSymbolicLink()) {
    throw new Error('Fixture cleanup refused: missing or reparse directory');
  }
  const markerPath = path.join(directory, MARKER);
  if (!fs.existsSync(markerPath) || !fs.lstatSync(markerPath).isFile() ||
      fs.lstatSync(markerPath).isSymbolicLink()) {
    throw new Error('Fixture cleanup refused: marker missing or unsafe');
  }
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  if (marker.schema !== SCHEMA || marker.fixtureId !== fixtureId ||
      marker.synthetic !== true) {
    throw new Error('Fixture cleanup refused: wrong ownership marker');
  }
  // Unexpected files are evidence, not disposable assumptions.
  const expected = [MARKER, 'mailbox.json', 'owner-token'];
  const current = fs.readdirSync(directory).sort();
  if (JSON.stringify(current) !== JSON.stringify([...expected].sort())) {
    throw new Error('Fixture cleanup refused: unexpected files');
  }
  for (const name of expected) {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Fixture cleanup refused: non-regular file');
    }
  }
  fs.rmSync(directory, { recursive: true, force: false });
  return { status: 'CLEANED_SYNTHETIC_FIXTURE_ONLY' };
}

function probeAsCurrentIdentity(fixture) {
  const script = path.resolve(__dirname, 'Test-WindowsMailboxEffectiveAccess.ps1');
  const env = {};
  const allowed = ['Path', 'PATH', 'SystemRoot', 'WINDIR', 'TEMP',
    'TMP', 'USERPROFILE', 'HOME'];
  for (const key of allowed) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  const result = spawnSync('pwsh', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-File', script,
    '-FixtureDirectory', fixture.directory, '-FixtureId', fixture.fixtureId,
    '-Role', 'Owner'
  ], {
    cwd: path.resolve(__dirname, '..'), env, windowsHide: true,
    encoding: 'utf8', timeout: 20000, maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.status !== 0 || result.error || !result.stdout) {
    // The PowerShell output is intentionally not included: it may contain
    // environment/host details if the host has a broken module installation.
    throw new Error('Windows read-only effective-access probe did not complete');
  }
  let receipt;
  try { receipt = JSON.parse(result.stdout.trim()); }
  catch { throw new Error('Windows ACL probe produced invalid JSON'); }
  if (receipt.schema !== 'nw.agent-email-messenger.windows-effective-access.v1' ||
      receipt.fixtureId !== fixture.fixtureId || receipt.role !== 'Owner' ||
      receipt.status !== 'PASS_SAME_PRINCIPAL_EXPOSURE_ONLY' ||
      receipt.fixtureMarkerVerified !== true ||
      receipt.tokenFileOpen !== 'ALLOWED' ||
      receipt.mailboxFileOpen !== 'ALLOWED' ||
      receipt.differentOsPrincipalTested !== false ||
      receipt.operationallyAccepted !== false) {
    throw new Error('Windows same-principal file-open evidence did not meet expected scope');
  }
  return receipt;
}
function proveSamePrincipalExposure() {
  assertWindows();
  const fixture = prepare();
  let result;
  try {
    result = probeAsCurrentIdentity(fixture);
    return {
      status: result.status,
      scope: 'synthetic-user-profile-sibling',
      tokenFileOpen: result.tokenFileOpen,
      mailboxFileOpen: result.mailboxFileOpen,
      markerVerified: result.fixtureMarkerVerified,
      broadTokenReadAceObserved: result.tokenAcl.selectedBroadReadAllowAce,
      broadMailboxReadAceObserved: result.mailboxAcl.selectedBroadReadAllowAce,
      distinctPrincipalVerified: false,
      changedHostAcl: false,
      realMailboxTouched: false,
      operationallyAccepted: false
    };
  } finally {
    // Only our freshly created exact-ID marker-verified synthetic directory.
    cleanup(fixture.fixtureId);
  }
}
if (require.main === module) {
  const [command, id] = process.argv.slice(2);
  try {
    if (command === 'prepare' && id === undefined) {
      const fixture = prepare();
      console.log(JSON.stringify({ ...fixture,
        scope: 'synthetic-profile-sibling', persistsForSeparateProbe: true }));
    } else if (command === 'cleanup' && id) {
      console.log(JSON.stringify(cleanup(id)));
    } else if (command === 'same-user' && id === undefined) {
      console.log(JSON.stringify(proveSamePrincipalExposure()));
    } else {
      process.exitCode = 2;
      console.error('ACL fixture command refused: unsupported arguments');
    }
  } catch {
    process.exitCode = 1;
    console.error('ACL fixture command failed; no secrets displayed');
  }
}
module.exports = {
  SCHEMA, fixturePath, prepare, cleanup,
  probeAsCurrentIdentity, proveSamePrincipalExposure
};
