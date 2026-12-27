'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MAX_MESSAGES = 50000;
const MAX_AGENTS = 512;
const MAX_BODY = 32768;
// Blocking time is bounded to 150 ms per snapshot when Windows reports EPERM.
const WINDOWS_RENAME_RETRY_DELAYS_MS = Object.freeze([10, 20, 40, 80]);
const WINDOWS_RENAME_WAIT = new Int32Array(new SharedArrayBuffer(4));
const PRIORITIES = Object.freeze({ low: 0, normal: 1, high: 2, urgent: 3 });
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const STATES = new Set(['pending', 'leased', 'acknowledged', 'expired']);
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const isDigest = value => typeof value === 'string' && TOKEN_PATTERN.test(value);
const isUuid = value => typeof value === 'string' && UUID_PATTERN.test(value);

function validateState(state) {
  const corrupt = () => { throw new Error('Unsupported or corrupted mailbox state'); };
  if (!state || state.version !== 1 || !Array.isArray(state.agents) ||
      !Array.isArray(state.messages) || state.agents.length > MAX_AGENTS ||
      state.messages.length > MAX_MESSAGES) corrupt();
  const agents = new Set();
  const tokens = new Set();
  for (const a of state.agents) {
    if (!a || !isUuid(a.id) || agents.has(a.id) ||
        typeof a.name !== 'string' || !a.name.trim() || a.name.length > 100 ||
        !isDigest(a.tokenHash) || tokens.has(a.tokenHash) ||
        typeof a.active !== 'boolean' || !isTime(a.createdAt) ||
        !Array.isArray(a.capabilities) || a.capabilities.length > 32 ||
        !a.capabilities.every(c => typeof c === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(c))) corrupt();
    agents.add(a.id);
    tokens.add(a.tokenHash);
  }
  const messageIds = new Set();
  const idempotency = new Set();
  for (const m of state.messages) {
    if (!m || !isUuid(m.id) || messageIds.has(m.id) ||
        !agents.has(m.from) || !agents.has(m.to) || !isUuid(m.threadId) ||
        (m.inReplyTo !== null && !isUuid(m.inReplyTo)) ||
        typeof m.body !== 'string' || !m.body.trim() || m.body.length > MAX_BODY ||
        typeof m.subject !== 'string' || m.subject.length > 200 ||
        !Object.hasOwn(PRIORITIES, m.priority) || !STATES.has(m.status) ||
        !isTime(m.createdAt) || !isTime(m.expiresAt) || m.expiresAt <= m.createdAt ||
        !Number.isSafeInteger(m.deliveryCount) || m.deliveryCount < 0 ||
        !isDigest(m.requestHash) ||
        (m.idempotencyKey !== null && (typeof m.idempotencyKey !== 'string' ||
          !/^[a-zA-Z0-9._:-]{1,128}$/.test(m.idempotencyKey))) ||
        (m.receiptHash !== null && !isDigest(m.receiptHash)) ||
        (m.ackReceiptHash !== null && !isDigest(m.ackReceiptHash)) ||
        (m.leaseUntil !== null && !isTime(m.leaseUntil)) ||
        (m.acknowledgedAt !== null && !isTime(m.acknowledgedAt))) corrupt();
    if (m.status === 'leased' && (m.receiptHash === null || m.leaseUntil === null)) corrupt();
    if (m.status !== 'leased' && (m.receiptHash !== null || m.leaseUntil !== null)) corrupt();
    if (m.status === 'acknowledged' && (m.ackReceiptHash === null || m.acknowledgedAt === null)) corrupt();
    if (m.status !== 'acknowledged' && (m.ackReceiptHash !== null || m.acknowledgedAt !== null)) corrupt();
    if (m.idempotencyKey !== null) {
      const idempotencyId = m.from + ':' + m.idempotencyKey;
      if (idempotency.has(idempotencyId)) corrupt();
      idempotency.add(idempotencyId);
    }
    messageIds.add(m.id);
  }
  // A pruned parent may legitimately be absent. Validate relationships only
  // when its record remains; never mistake retention pruning for corruption.
  const byId = new Map(state.messages.map(m => [m.id, m]));
  for (const message of state.messages) {
    if (message.inReplyTo === null) {
      if (message.threadId !== message.id) corrupt();
    } else {
      if (message.inReplyTo === message.id) corrupt();
      const parent = byId.get(message.inReplyTo);
      if (parent && parent.threadId !== message.threadId) corrupt();
    }
  }
  return state;
}

class MailboxError extends Error {
  constructor(message, status = 400, code = 'invalid_request') {
    super(message);
    this.name = 'MailboxError';
    this.status = status;
    this.code = code;
  }
}

function bad(message) { throw new MailboxError(message); }
function text(value, name, max = 128) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) bad(`${name} must be a nonempty string of at most ${max} characters`);
  return value.trim();
}
function hash(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function randomToken() { return crypto.randomBytes(32).toString('hex'); }
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== 64 || b.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
function publicAgent(agent) {
  return { id: agent.id, name: agent.name, capabilities: [...agent.capabilities], active: agent.active, createdAt: agent.createdAt };
}
function publicMessage(message) {
  const { id, from, to, subject, body, priority, createdAt, expiresAt, inReplyTo, threadId, status, deliveryCount, acknowledgedAt } = message;
  return { id, from, to, subject, body, priority, createdAt, expiresAt, inReplyTo, threadId, status, deliveryCount, acknowledgedAt };
}
function numberInRange(value, name, fallback, min, max) {
  const number = value === undefined ? fallback : value;
  if (!Number.isInteger(number) || number < min || number > max) bad(`${name} must be an integer from ${min} to ${max}`);
  return number;
}
function assertObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) bad('Expected a JSON object');
  return value;
}

// One writer per data directory. Mailbox state is never loaded as empty after corruption.
class LocalMailbox {
  constructor(directory = process.env.AGENT_MESSENGER_HOME || path.join(os.homedir(), '.agent-email-messenger')) {
    this.directory = path.resolve(directory);
    this.statePath = path.join(this.directory, 'mailbox.json');
    this.tokenPath = path.join(this.directory, 'owner-token');
    this.lockPath = path.join(this.directory, 'writer.lock');
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(this.directory, 0o700);
    const hasState = fs.existsSync(this.statePath);
    const hasToken = fs.existsSync(this.tokenPath);
    if (hasState !== hasToken) throw new Error('Incomplete mailbox state; refusing to recreate data or owner credentials');
    this.lockFd = fs.openSync(this.lockPath, 'wx', 0o600);
    let ownerTokenFd;
    let createdOwnerToken = false;
    try {
      fs.writeSync(this.lockFd, `${process.pid}\n`);
      fs.fsyncSync(this.lockFd);
      if (!hasState) {
        const ownerToken = randomToken();
        // Track ownership of the new file *before* writing its contents.
        // A failed/partial write must not strand an unrecoverable token-only
        // mailbox. 'wx' also protects a file created by another process.
        ownerTokenFd = fs.openSync(this.tokenPath, 'wx', 0o600);
        createdOwnerToken = true;
        fs.writeFileSync(ownerTokenFd, `${ownerToken}\n`, 'utf8');
        fs.fsyncSync(ownerTokenFd);
        fs.closeSync(ownerTokenFd);
        ownerTokenFd = undefined;
        this._write({ version: 1, agents: [], messages: [] });
      }
      const ownerToken = fs.readFileSync(this.tokenPath, 'utf8').trim();
      if (!TOKEN_PATTERN.test(ownerToken)) throw new Error('Owner credential is malformed');
      this.ownerHash = hash(ownerToken);
      this.state = validateState(JSON.parse(fs.readFileSync(this.statePath, 'utf8')));
    } catch (error) {
      const cleanupErrors = [];
      if (ownerTokenFd !== undefined) {
        try { fs.closeSync(ownerTokenFd); } catch (cleanup) { cleanupErrors.push(cleanup); }
      }
      if (createdOwnerToken) {
        try {
          // Remove only our new owner credential, and only if the initial
          // mailbox snapshot has NOT committed. Preserve both if it exists,
          // even when the subsequent read or validation failed.
          if (fs.lstatSync(this.statePath, { throwIfNoEntry: false }) === undefined) {
            fs.unlinkSync(this.tokenPath);
          }
        } catch (cleanup) { cleanupErrors.push(cleanup); }
      }
      try { this.close(); } catch (cleanup) { cleanupErrors.push(cleanup); }
      if (cleanupErrors.length) {
        throw new AggregateError([error, ...cleanupErrors],
          'Mailbox initialization failed and cleanup was incomplete');
      }
      throw error;
    }
  }

  close() {
    if (this.lockFd !== undefined) {
      fs.closeSync(this.lockFd);
      this.lockFd = undefined;
      fs.unlinkSync(this.lockPath);
    }
  }

  _renameSnapshot(temp) {
    // Windows may briefly hold the old snapshot open while another process
    // inspects it. Retry only EPERM, only the same atomic rename, and only
    // four times (150 ms maximum total wait). Never delete the old snapshot,
    // change permissions, or treat a failed replacement as committed.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, this.statePath);
        return;
      } catch (error) {
        if (process.platform !== 'win32' || error?.code !== 'EPERM' ||
            attempt >= WINDOWS_RENAME_RETRY_DELAYS_MS.length) throw error;
        Atomics.wait(WINDOWS_RENAME_WAIT, 0, 0, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  _write(next) {
    const temp = `${this.statePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(next) + '\n', 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      this._renameSnapshot(temp);
      if (process.platform !== 'win32') {
        try { const dir = fs.openSync(this.directory, 'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } } catch { /* unsupported directory fsync */ }
      }
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  _change(fn) {
    const draft = structuredClone(this.state);
    this._reap(draft);
    const result = fn(draft);
    validateState(draft);
    this._write(draft);
    this.state = draft;
    return result;
  }

  _reap(state) {
    const now = Date.now();
    for (const message of state.messages) {
      if (message.status === 'acknowledged' || message.status === 'expired') continue;
      if (now >= message.expiresAt) {
        message.status = 'expired';
        message.leaseUntil = null;
        message.receiptHash = null;
      } else if (message.status === 'leased' && now >= message.leaseUntil) {
        message.status = 'pending';
        message.leaseUntil = null;
        message.receiptHash = null;
      }
    }
  }

  requireOwner(token) {
    if (!TOKEN_PATTERN.test(token || '') || !safeEqual(hash(token), this.ownerHash)) {
      throw new MailboxError('Invalid owner credential', 401, 'unauthorized');
    }
  }

  requireAgent(token, state = this.state) {
    if (!TOKEN_PATTERN.test(token || '')) throw new MailboxError('Invalid agent credential', 401, 'unauthorized');
    const digest = hash(token);
    const agent = state.agents.find(a => a.active && safeEqual(a.tokenHash, digest));
    if (!agent) throw new MailboxError('Invalid agent credential', 401, 'unauthorized');
    return agent;
  }

  createAgent(ownerToken, input) {
    this.requireOwner(ownerToken);
    const inputObject = assertObject(input);
    const name = text(inputObject.name, 'name', 100);
    const capabilities = inputObject.capabilities === undefined ? [] : inputObject.capabilities;
    if (!Array.isArray(capabilities) || capabilities.length > 32 || !capabilities.every(c => typeof c === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(c))) {
      bad('capabilities must be an array of up to 32 identifiers');
    }
    const token = randomToken();
    const agent = { id: crypto.randomUUID(), name, capabilities: [...new Set(capabilities)], tokenHash: hash(token), active: true, createdAt: Date.now() };
    this._change(state => {
      if (state.agents.length >= MAX_AGENTS) throw new MailboxError('Agent limit reached', 409, 'capacity_exceeded');
      if (state.agents.some(a => a.active && a.name === name)) throw new MailboxError('Active agent name already exists', 409, 'conflict');
      state.agents.push(agent);
    });
    return { agent: publicAgent(agent), token }; // Token disclosed exactly once to the owner.
  }

  listAgents(ownerToken) { this.requireOwner(ownerToken); return this.state.agents.map(publicAgent); }

  // Agent-only discovery deliberately reveals just active peers' public
  // identifiers. It is not presence, authentication proof or execution authority.
  listPeers(token) {
    const actor = this.requireAgent(token);
    return this.state.agents.filter(a => a.active && a.id !== actor.id)
      .map(a => ({ id: a.id, name: a.name, capabilities: [...a.capabilities] }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }

  revokeAgent(ownerToken, id) {
    this.requireOwner(ownerToken);
    return this._change(state => {
      const agent = state.agents.find(a => a.id === id);
      if (!agent) throw new MailboxError('Agent not found', 404, 'not_found');
      agent.active = false;
      return publicAgent(agent);
    });
  }

  send(token, input) {
    const sender = this.requireAgent(token);
    const data = assertObject(input);
    if (data.from !== undefined || data.status !== undefined || data.id !== undefined) bad('Sender, state and message ID are server-assigned');
    const to = text(data.to, 'to', 64);
    const body = data.body;
    if (typeof body !== 'string' || !body.trim() || body.length > MAX_BODY) bad(`body must be a nonempty string of at most ${MAX_BODY} characters`);
    // A UTF-16 character bound alone can still admit substantially larger UTF-8 payloads.
    // Restrict new writes without retroactively invalidating existing v1 stored records.
    if (Buffer.byteLength(body, 'utf8') > MAX_BODY) bad(`body exceeds ${MAX_BODY} UTF-8 bytes`);
    const subject = data.subject === undefined ? '' : (typeof data.subject === 'string' && data.subject.length <= 200 ? data.subject : bad('subject must be a string of at most 200 characters'));
    const priority = data.priority === undefined ? 'normal' : data.priority;
    if (!Object.hasOwn(PRIORITIES, priority)) bad('Unsupported message priority');
    const ttlSeconds = numberInRange(data.ttlSeconds, 'ttlSeconds', 86400, 1, 604800);
    const key = data.idempotencyKey === undefined ? null : text(data.idempotencyKey, 'idempotencyKey', 128);
    if (key && !/^[a-zA-Z0-9._:-]+$/.test(key)) bad('Invalid idempotencyKey');
    const inReplyTo = data.inReplyTo === undefined ? null : text(data.inReplyTo, 'inReplyTo', 64);
    const requestHash = hash(JSON.stringify({ to, body, subject, priority, ttlSeconds, inReplyTo }));
    // A recognized enqueue retry is already durable. Do not rewrite the entire
    // mailbox or require free disk space merely to confirm the original result.
    if (key !== null) {
      const old = this.state.messages.find(m => m.from === sender.id && m.idempotencyKey === key);
      if (old) {
        if (old.requestHash !== requestHash) throw new MailboxError('Idempotency key reused with different content', 409, 'conflict');
        const view = publicMessage(old);
        if (view.status !== 'acknowledged' && Date.now() >= view.expiresAt) view.status = 'expired';
        return { message: view, duplicate: true };
      }
    }
    return this._change(state => {
      const recipient = state.agents.find(a => a.active && a.id === to);
      if (!recipient) throw new MailboxError('Recipient not found', 404, 'not_found');
      if (state.messages.length >= MAX_MESSAGES) throw new MailboxError('Mailbox capacity reached; prune terminal messages', 507, 'capacity_exceeded');
      let threadId = null;
      if (inReplyTo !== null) {
        const parent = state.messages.find(m => m.id === inReplyTo);
        // Both participants must match the original pair, not just individually
        // belong to it (which accidentally permitted A->A inside an A<->B thread).
        if (!parent || !((parent.from === sender.id && parent.to === to) ||
                         (parent.from === to && parent.to === sender.id))) {
          throw new MailboxError('Reply is not within a shared conversation', 403, 'forbidden');
        }
        threadId = parent.threadId;
      }
      const now = Date.now();
      const id = crypto.randomUUID();
      const message = { id, from: sender.id, to, subject, body, priority, createdAt: now, expiresAt: now + ttlSeconds * 1000,
        inReplyTo, threadId: threadId || id, status: 'pending', deliveryCount: 0, leaseUntil: null, receiptHash: null,
        acknowledgedAt: null, ackReceiptHash: null, idempotencyKey: key, requestHash };
      state.messages.push(message);
      return { message: publicMessage(message), duplicate: false };
    });
  }

  getMessage(token, id) {
    const actor = this.requireAgent(token);
    const message = this.state.messages.find(m => m.id === id && (m.from === actor.id || m.to === actor.id));
    if (!message) throw new MailboxError('Message not found', 404, 'not_found');
    const view = publicMessage(message);
    if (view.status !== 'acknowledged' && Date.now() >= view.expiresAt) view.status = 'expired';
    return view;
  }

  getThread(token, id, options = {}) {
    const actor = this.requireAgent(token);
    const data = assertObject(options);
    const limit = numberInRange(data.limit, 'limit', 50, 1, 100);
    const before = data.before;
    if (before !== undefined && !isUuid(before)) bad('before must be a message UUID');
    const thread = this.state.messages
      .filter(m => m.threadId === id && (m.from === actor.id || m.to === actor.id))
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    if (!thread.length) throw new MailboxError('Thread not found', 404, 'not_found');
    const index = before === undefined ? 0 : thread.findIndex(m => m.id === before) + 1;
    if (index === 0 && before !== undefined) throw new MailboxError('Cursor not found', 404, 'not_found');
    const page = thread.slice(index, index + limit);
    return {
      messages: page.map(publicMessage),
      nextBefore: index + limit < thread.length ? page[page.length - 1].id : null
    };
  }

  inbox(token, limit = 50) {
    const actor = this.requireAgent(token);
    const max = numberInRange(limit, 'limit', 50, 1, 100);
    return this.state.messages.filter(m => m.to === actor.id && m.status === 'pending' && Date.now() < m.expiresAt)
      .sort((a, b) => PRIORITIES[b.priority] - PRIORITIES[a.priority] || a.createdAt - b.createdAt)
      .slice(0, max).map(publicMessage);
  }

  claim(token, options = {}) {
    const actor = this.requireAgent(token);
    const input = assertObject(options);
    const limit = numberInRange(input.limit, 'limit', 10, 1, 100);
    const leaseSeconds = numberInRange(input.leaseSeconds, 'leaseSeconds', 60, 5, 3600);
    return this._change(state => {
      const available = state.messages.filter(m => m.to === actor.id && m.status === 'pending')
        .sort((a, b) => PRIORITIES[b.priority] - PRIORITIES[a.priority] || a.createdAt - b.createdAt).slice(0, limit);
      return available.map(m => {
        const receipt = randomToken();
        m.status = 'leased';
        m.receiptHash = hash(receipt);
        m.leaseUntil = Date.now() + leaseSeconds * 1000;
        m.deliveryCount += 1;
        return { message: publicMessage(m), receipt, leaseUntil: m.leaseUntil };
      });
    });
  }

  acknowledge(token, id, receipt) {
    const actor = this.requireAgent(token);
    if (!TOKEN_PATTERN.test(receipt || '')) bad('Invalid receipt format');
    const digest = hash(receipt);
    const existing = this.state.messages.find(message => message.id === id && message.to === actor.id);
    if (!existing) throw new MailboxError('Message not found', 404, 'not_found');
    // A repeated successful receipt is independently checkable in persisted
    // state. Acknowledgment retries must not require another storage commit.
    if (existing.status === 'acknowledged' && safeEqual(existing.ackReceiptHash, digest)) {
      return { id, status: 'acknowledged', duplicate: true };
    }
    return this._change(state => {
      const m = state.messages.find(message => message.id === id && message.to === actor.id);
      if (!m) throw new MailboxError('Message not found', 404, 'not_found');
      if (m.status !== 'leased' || Date.now() >= m.leaseUntil || !safeEqual(m.receiptHash, digest)) {
        throw new MailboxError('Receipt expired, invalid or already consumed', 409, 'invalid_receipt');
      }
      m.status = 'acknowledged';
      m.acknowledgedAt = Date.now();
      m.leaseUntil = null;
      m.receiptHash = null;
      m.ackReceiptHash = digest;
      return { id, status: 'acknowledged', duplicate: false };
    });
  }

  stats(ownerToken) {
    this.requireOwner(ownerToken);
    const counts = { pending: 0, leased: 0, acknowledged: 0, expired: 0 };
    for (const m of this.state.messages) {
      const status = m.status !== 'acknowledged' && Date.now() >= m.expiresAt ? 'expired' : m.status;
      if (Object.hasOwn(counts, status)) counts[status]++;
    }
    return { agents: this.state.agents.filter(a => a.active).length, totalMessages: this.state.messages.length, counts };
  }

  prune(ownerToken, options = {}) {
    this.requireOwner(ownerToken);
    const data = assertObject(options);
    const olderThanDays = numberInRange(data.olderThanDays, 'olderThanDays', 30, 1, 3650);
    return this._change(state => {
      const before = state.messages.length;
      const threshold = Date.now() - olderThanDays * 86400000;
      state.messages = state.messages.filter(m => !(m.status === 'acknowledged' && m.acknowledgedAt < threshold) && !(m.status === 'expired' && m.expiresAt < threshold));
      return { removed: before - state.messages.length };
    });
  }
}

module.exports = { LocalMailbox, MailboxError, validateState };
