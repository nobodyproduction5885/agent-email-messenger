'use strict';

/**
 * Optional interoperable body contract. This is inert, untrusted message
 * content—not a command channel and never a grant of authority.
 */
const crypto = require('node:crypto');

const PROTOCOL = 'nw.agent-email-messenger.handoff.v1';
const KINDS = new Set(['note', 'proposal', 'result']);
const EFFECTS = new Set(['send-email', 'modify-file', 'invoke-tool']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertString(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TypeError(field + ' must be a nonempty string at most ' + max + ' characters');
  }
  return value.trim();
}

function normalizeHandoff(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Handoff must be an object');
  }
  if (value.protocol !== PROTOCOL || !KINDS.has(value.kind) ||
      typeof value.correlationId !== 'string' || !UUID.test(value.correlationId) ||
      !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) {
    throw new TypeError('Unsupported handoff protocol or metadata');
  }
  const summary = assertString(value.summary, 'summary', 1000);
  const evidenceRefs = value.evidenceRefs === undefined ? [] : value.evidenceRefs;
  if (!Array.isArray(evidenceRefs) || evidenceRefs.length > 16 ||
      !evidenceRefs.every(ref => typeof ref === 'string' && ref.length > 0 && ref.length <= 500)) {
    throw new TypeError('evidenceRefs must contain up to 16 bounded strings');
  }
  const proposal = value.proposedEffect === undefined ? null : value.proposedEffect;
  if (proposal !== null && (value.kind !== 'proposal' ||
      !proposal || typeof proposal !== 'object' || Array.isArray(proposal) ||
      !EFFECTS.has(proposal.effect) || typeof proposal.description !== 'string' ||
      !proposal.description.trim() || proposal.description.length > 1000 ||
      Object.keys(proposal).some(key => !['effect', 'description'].includes(key)))) {
    throw new TypeError('Invalid proposed effect');
  }
  // Unknown fields require a new reviewed protocol version, not silent acceptance.
  const allowed = new Set(['protocol', 'kind', 'correlationId', 'createdAt',
    'summary', 'evidenceRefs', 'proposedEffect']);
  const forbidden = new Set(['approved', 'approval', 'authorization', 'execute', 'sender', 'from']);
  for (const key of Object.keys(value)) {
    if (forbidden.has(key)) throw new TypeError('Authority fields are forbidden in handoff bodies');
    if (!allowed.has(key)) throw new TypeError('Unknown handoff field: ' + key);
  }
  const envelope = {
    protocol: PROTOCOL,
    kind: value.kind,
    correlationId: value.correlationId,
    createdAt: value.createdAt,
    summary,
    evidenceRefs: [...evidenceRefs],
    proposedEffect: proposal === null ? null : {
      effect: proposal.effect,
      description: proposal.description.trim()
    }
  };
  return Object.freeze(envelope);
}

function makeHandoff(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Handoff input must be an object');
  }
  // The constructor must apply the same fail-closed rules as the parser.
  const allowed = new Set(['kind', 'summary', 'evidenceRefs', 'proposedEffect', 'correlationId']);
  for (const key of Object.keys(input)) {
    if (['approved', 'approval', 'authorization', 'execute', 'sender', 'from'].includes(key)) {
      throw new TypeError('Authority fields are forbidden in handoff bodies');
    }
    if (!allowed.has(key)) throw new TypeError('Unknown handoff input field: ' + key);
  }
  const { kind = 'note', summary, evidenceRefs = [], proposedEffect = null,
    correlationId = crypto.randomUUID() } = input;
  return JSON.stringify(normalizeHandoff({
    protocol: PROTOCOL, kind, correlationId, createdAt: Date.now(),
    summary, evidenceRefs, proposedEffect
  }));
}

function parseHandoff(body) {
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > 32768) {
    throw new TypeError('Handoff body must be a bounded JSON string');
  }
  let value;
  try { value = JSON.parse(body); }
  catch { throw new TypeError('Handoff is not valid JSON'); }
  return normalizeHandoff(value);
}

module.exports = { PROTOCOL, makeHandoff, parseHandoff };
