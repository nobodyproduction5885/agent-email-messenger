'use strict';

// An explicitly invoked, inert mailbox consumer. No task runner, scheduler,
// approval inference, sender provisioning or external effects.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { parseHandoff } = require('./handoff.cjs');

const SCHEMA = 'nw.agent-email-messenger.inert-inbox-record.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const RECORD_KEYS = ['bodySha256', 'from', 'handoff', 'messageId', 'schema', 'subject', 'to'];

class InertInboxError extends Error {
  constructor(code) {
    super('Inert inbox: ' + code);
    this.name = 'InertInboxError';
    this.code = code;
  }
}

function messageId(value) {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new InertInboxError('invalid_message_id');
  }
  return value.toLowerCase();
}

function storeDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new InertInboxError('absolute_store_required');
  }
  const root = path.resolve(directory);
  // The caller creates and owns a preexisting store outside version control.
  // Refuse links/junctions and nested git worktrees rather than guessing a path.
  let cursor = root;
  while (true) {
    let stat;
    try { stat = fs.lstatSync(cursor); }
    catch { throw new InertInboxError('store_directory_missing'); }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new InertInboxError('unsafe_store_directory');
    }
    if (fs.existsSync(path.join(cursor, '.git'))) {
      throw new InertInboxError('store_inside_repository');
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (process.platform !== 'win32' && (fs.statSync(root).mode & 0o077) !== 0) {
    throw new InertInboxError('store_permissions_too_broad');
  }
  return root;
}

function makeRecord(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new InertInboxError('invalid_message');
  }
  const id = messageId(message.id);
  const from = messageId(message.from);
  const to = messageId(message.to);
  if (typeof message.body !== 'string') {
    throw new InertInboxError('invalid_message');
  }
  const subject = message.subject === undefined ? '' : message.subject;
  if (typeof subject !== 'string' || subject.length > 200) {
    throw new InertInboxError('invalid_message');
  }
  let handoff;
  try { handoff = parseHandoff(message.body); }
  catch { throw new InertInboxError('invalid_handoff'); }
  return {
    schema: SCHEMA,
    messageId: id,
    from,
    to,
    subject,
    bodySha256: crypto.createHash('sha256').update(message.body, 'utf8').digest('hex'),
    handoff
  };
}

function recordPath(root, id) {
  return path.join(root, messageId(id) + '.json');
}

function readRecordFile(root, id) {
  const file = recordPath(root, id);
  let stat;
  try { stat = fs.lstatSync(file); }
  catch { throw new InertInboxError('record_missing'); }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65536) {
    throw new InertInboxError('record_corrupt_or_unsafe');
  }
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new InertInboxError('record_corrupt_or_unsafe'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !isDeepStrictEqual(Object.keys(value).sort(), RECORD_KEYS) ||
      value.schema !== SCHEMA || value.messageId !== id ||
      !UUID.test(value.from) || !UUID.test(value.to) ||
      typeof value.subject !== 'string' || value.subject.length > 200 ||
      typeof value.bodySha256 !== 'string' || !SHA256.test(value.bodySha256)) {
    throw new InertInboxError('record_corrupt_or_unsafe');
  }
  try {
    const parsed = parseHandoff(JSON.stringify(value.handoff));
    if (!isDeepStrictEqual(parsed, value.handoff)) {
      throw new TypeError('Not normalized');
    }
  } catch { throw new InertInboxError('record_corrupt_or_unsafe'); }
  return value;
}

function syncParent(root) {
  // File fsync alone does not necessarily make a new directory entry durable.
  // POSIX supports fsync on a directory; Windows directory sync is not proven.
  if (process.platform === 'win32') return;
  const fd = fs.openSync(root, 'r');
  try { fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function recordInertHandoff(directory, message) {
  const root = storeDirectory(directory);
  const value = makeRecord(message);
  const file = recordPath(root, value.messageId);
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const previous = readRecordFile(root, value.messageId);
    if (!isDeepStrictEqual(previous, value)) {
      throw new InertInboxError('record_identity_conflict');
    }
    syncParent(root);
    return { created: false, record: previous };
  }
  // If a write or fsync fails, leave the uncertain file in place. A later
  // retry must fail closed rather than replace evidence or ACK prematurely.
  try {
    fs.writeFileSync(fd, JSON.stringify(value) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  syncParent(root);
  return { created: true, record: value };
}

async function receiveOnce({ client, directory, allowedSenders, leaseSeconds = 30 } = {}) {
  if (!client || typeof client.claim !== 'function' ||
      typeof client.acknowledge !== 'function') {
    throw new InertInboxError('agent_client_required');
  }
  if (!Array.isArray(allowedSenders) || allowedSenders.length < 1 ||
      allowedSenders.length > 32) {
    throw new InertInboxError('sender_allowlist_required');
  }
  const allowed = new Set(allowedSenders.map(messageId));
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 3600) {
    throw new InertInboxError('invalid_lease');
  }
  const root = storeDirectory(directory);
  const deliveries = await client.claim({ limit: 1, leaseSeconds });
  if (!Array.isArray(deliveries) || deliveries.length > 1) {
    throw new InertInboxError('invalid_delivery');
  }
  if (deliveries.length === 0) {
    return { status: 'EMPTY', acknowledged: false, externalActionsExecuted: 0 };
  }
  const delivery = deliveries[0];
  if (!delivery || !delivery.message ||
      !allowed.has(messageId(delivery.message.from))) {
    throw new InertInboxError('sender_not_allowed');
  }
  if (typeof delivery.receipt !== 'string' || !/^[a-f0-9]{64}$/i.test(delivery.receipt)) {
    throw new InertInboxError('invalid_delivery');
  }
  const saved = recordInertHandoff(root, delivery.message);
  // The record is fully written/fsynced before the only ACK attempt.
  // A failed/expired ACK leaves the record for the next lease.
  await client.acknowledge(saved.record.messageId, delivery.receipt);
  return {
    status: saved.created ? 'RECORDED_AND_ACKNOWLEDGED' : 'RECOVERED_AND_ACKNOWLEDGED',
    messageId: saved.record.messageId,
    kind: saved.record.handoff.kind,
    correlationId: saved.record.handoff.correlationId,
    acknowledged: true,
    externalActionsExecuted: 0
  };
}

function listRecorded(directory) {
  const root = storeDirectory(directory);
  const names = fs.readdirSync(root).filter(name => UUID.test(name.slice(0, -5)) &&
    name.toLowerCase().endsWith('.json')).sort();
  if (names.length > 10000) throw new InertInboxError('too_many_records');
  return names.map(name => {
    const record = readRecordFile(root, name.slice(0, -5));
    return {
      messageId: record.messageId,
      from: record.from,
      kind: record.handoff.kind,
      correlationId: record.handoff.correlationId
    };
  });
}

function readRecorded(directory, id) {
  return readRecordFile(storeDirectory(directory), messageId(id));
}

module.exports = {
  SCHEMA, InertInboxError, recordInertHandoff, receiveOnce, listRecorded, readRecorded
};
