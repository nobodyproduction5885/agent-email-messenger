'use strict';

/**
 * Offline copy/restore of the owner credential and local mailbox.
 * Refuse running concurrently with the server by acquiring the very same
 * writer.lock. This is a confidentiality-sensitive, unencrypted backup.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateState } = require('./mailbox.cjs');

const FILES = ['mailbox.json', 'owner-token'];
const DEFAULT_HOME = path.join(os.homedir(), '.agent-email-messenger');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}
function actualDirectory(directory) {
  const resolved = path.resolve(directory);
  if (!fs.lstatSync(resolved).isDirectory()) throw new Error('Expected a real, non-symlink directory: ' + resolved);
  return resolved;
}
function plainFile(directory, name) {
  const file = path.join(directory, name);
  if (!fs.lstatSync(file).isFile()) throw new Error('Refusing non-regular file: ' + name);
  return fs.readFileSync(file);
}
function validateContents(contents) {
  const owner = contents['owner-token'].toString('utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(owner)) throw new Error('Invalid owner credential in backup');
  validateState(JSON.parse(contents['mailbox.json'].toString('utf8')));
}
function readPair(directory) {
  const contents = Object.fromEntries(FILES.map(name => [name, plainFile(directory, name)]));
  validateContents(contents);
  return contents;
}
function writePair(target, contents) {
  // Destination must not exist. This prevents accidental destructive restore.
  fs.mkdirSync(target, { mode: 0o700 });
  try {
    for (const name of FILES) {
      fs.writeFileSync(path.join(target, name), contents[name], { flag: 'wx', mode: 0o600 });
    }
    if (process.platform !== 'win32') fs.chmodSync(target, 0o700);
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    throw error;
  }
}
function isInside(parent, child) {
  return child === parent || child.startsWith(parent + path.sep);
}

/**
 * Acquire the mailbox writer lock during export. A running server prevents
 * the backup and a running backup prevents the server from starting.
 */
function createBackup(destination, source = process.env.AGENT_MESSENGER_HOME || DEFAULT_HOME) {
  const directory = actualDirectory(source);
  const target = path.resolve(destination);
  if (isInside(directory, target) || isInside(target, directory)) {
    throw new Error('Backup destination must be separate from the live mailbox directory');
  }
  if (fs.existsSync(target)) throw new Error('Refusing to replace an existing backup');
  const lockPath = path.join(directory, 'writer.lock');
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeSync(lockFd, String(process.pid) + ' offline-backup\n');
    fs.fsyncSync(lockFd);
    const contents = readPair(directory);
    writePair(target, contents);
    try {
      const manifest = {
        format: 'agent-email-messenger-backup',
        version: 1,
        createdAt: new Date().toISOString(),
        sha256: Object.fromEntries(FILES.map(name => [name, sha256(contents[name])]))
      };
      fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
        flag: 'wx', mode: 0o600
      });
    } catch (error) {
      fs.rmSync(target, { recursive: true, force: true });
      throw error;
    }
    return { destination: target, files: FILES.length, encrypted: false };
  } finally {
    if (lockFd !== undefined) {
      fs.closeSync(lockFd);
      fs.unlinkSync(lockPath);
    }
  }
}

function restoreBackup(source, destination) {
  const directory = actualDirectory(source);
  const target = path.resolve(destination);
  if (isInside(directory, target) || isInside(target, directory)) {
    throw new Error('Restore destination must be separate from the backup directory');
  }
  if (fs.existsSync(target)) throw new Error('Refusing to overwrite an existing mailbox directory');
  const manifestBytes = plainFile(directory, 'manifest.json');
  let manifest;
  try { manifest = JSON.parse(manifestBytes.toString('utf8')); }
  catch { throw new Error('Backup manifest is invalid JSON'); }
  if (!manifest || manifest.format !== 'agent-email-messenger-backup' ||
      manifest.version !== 1 || !manifest.sha256 ||
      typeof manifest.sha256 !== 'object' || Array.isArray(manifest.sha256) ||
      Object.keys(manifest.sha256).sort().join(',') !== [...FILES].sort().join(',')) {
    throw new Error('Unsupported or corrupt backup manifest');
  }
  const contents = readPair(directory);
  for (const name of FILES) {
    if (!/^[a-f0-9]{64}$/.test(manifest.sha256[name]) ||
        sha256(contents[name]) !== manifest.sha256[name]) {
      throw new Error('Backup checksum mismatch: ' + name);
    }
  }
  writePair(target, contents);
  return { destination: target, restored: true, encrypted: false };
}

function usage() {
  console.log('Offline local mailbox backup and restore (includes secrets; not encrypted)\n' +
    '  node local/backup.cjs backup <new-backup-directory> [existing-mailbox-directory]\n' +
    '  node local/backup.cjs restore <backup-directory> <new-mailbox-directory>\n' +
    'Stop the running server first. Backups should be stored securely outside your repository.');
}

if (require.main === module) {
  const [action, first, second] = process.argv.slice(2);
  try {
    if (action === 'backup' && first) {
      console.log(JSON.stringify(createBackup(first, second), null, 2));
    } else if (action === 'restore' && first && second) {
      console.log(JSON.stringify(restoreBackup(first, second), null, 2));
    } else {
      usage();
      process.exitCode = 2;
    }
  } catch (error) {
    console.error('Backup operation refused: ' + (error instanceof Error ? error.message : 'unknown error'));
    process.exitCode = 1;
  }
}

module.exports = { createBackup, restoreBackup };
