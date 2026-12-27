'use strict';

// Local, unprivileged agent transport. No owner administration or task executor.
const TOKEN = /^[a-f0-9]{64}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AgentMessengerError extends Error {
  constructor(code, status = null) {
    super(status === null ? `Local messenger: ${code}` : `Local messenger: ${code} (${status})`);
    this.name = 'AgentMessengerError';
    this.code = code;
    this.status = status;
  }
}

function checkOptions(value, allowed, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`Unsupported ${name} field: ${key}`);
  }
  return value;
}
function boundedInteger(value, name, min, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    throw new TypeError(`${name} must be an integer from ${min} to ${max}`);
  }
}
function messageId(id) {
  if (typeof id !== 'string' || !UUID.test(id)) throw new TypeError('message ID must be a UUID');
  return id;
}
function endpointUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw new TypeError('Invalid local messenger URL'); }
  if (parsed.protocol !== 'http:' ||
      !['127.0.0.1', 'localhost'].includes(parsed.hostname) ||
      parsed.username || parsed.password || parsed.pathname !== '/' ||
      parsed.search || parsed.hash) {
    throw new TypeError('Only a root-path loopback HTTP messenger URL is permitted');
  }
  return parsed;
}

class AgentMessengerClient {
  #base;
  #token;
  #timeoutMs;

  constructor({ token, baseUrl = 'http://127.0.0.1:3000', timeoutMs = 10000 } = {}) {
    if (typeof token !== 'string' || !TOKEN.test(token)) {
      throw new TypeError('An individual 64-hex-character agent credential is required');
    }
    boundedInteger(timeoutMs, 'timeoutMs', 1, 60000);
    this.#base = endpointUrl(baseUrl);
    this.#token = token.toLowerCase();
    this.#timeoutMs = timeoutMs;
    Object.freeze(this); // Bearer token is not an enumerable public property.
  }

  async #request(method, route, body, authenticated = true) {
    let payload;
    if (body !== undefined) {
      try { payload = JSON.stringify(body); }
      catch { throw new TypeError('Request body must be JSON serializable'); }
      if (typeof payload !== 'string' || Buffer.byteLength(payload, 'utf8') > 65536) {
        throw new TypeError('Request JSON exceeds 64 KiB');
      }
    }
    const headers = {
      ...(authenticated ? { Authorization: `Bearer ${this.#token}` } : {}),
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' })
    };
    let response;
    try {
      response = await fetch(new URL(route, this.#base), {
        method, headers, body: payload,
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs)
      });
    } catch (error) {
      throw new AgentMessengerError(
        error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'transport_error'
      );
    }
    let result;
    try { result = await response.json(); }
    catch { throw new AgentMessengerError('invalid_response', response.status); }
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new AgentMessengerError('invalid_response', response.status);
    }
    if (!response.ok) {
      const code = typeof result.code === 'string' && /^[a-z_]{1,64}$/.test(result.code)
        ? result.code : 'http_error';
      // The server may be untrusted. Never echo its response body, request, or token.
      throw new AgentMessengerError(code, response.status);
    }
    return result;
  }

  health() {
    return this.#request('GET', '/health/live', undefined, false);
  }

  async getPeers() {
    const response = await this.#request('GET', '/v1/peers');
    if (!Array.isArray(response.peers)) throw new AgentMessengerError('invalid_response', 200);
    return response.peers;
  }

  async inbox({ limit } = {}) {
    boundedInteger(limit, 'limit', 1, 100);
    const route = limit === undefined ? '/v1/inbox' : `/v1/inbox?limit=${limit}`;
    const response = await this.#request('GET', route);
    if (!Array.isArray(response.messages)) throw new AgentMessengerError('invalid_response', 200);
    return response.messages;
  }

  async claim(options = {}) {
    const input = checkOptions(options, ['limit', 'leaseSeconds'], 'claim');
    boundedInteger(input.limit, 'limit', 1, 100);
    boundedInteger(input.leaseSeconds, 'leaseSeconds', 5, 3600);
    const response = await this.#request('POST', '/v1/inbox/claim', input);
    if (!Array.isArray(response.deliveries)) throw new AgentMessengerError('invalid_response', 200);
    return response.deliveries;
  }

  send(input) {
    checkOptions(input,
      ['to', 'body', 'subject', 'priority', 'ttlSeconds', 'idempotencyKey', 'inReplyTo'], 'send');
    if (typeof input.to !== 'string' || !UUID.test(input.to)) {
      throw new TypeError('Recipient must be an agent UUID');
    }
    if (typeof input.body !== 'string' || !input.body.trim()) {
      throw new TypeError('Message body must be nonempty text');
    }
    return this.#request('POST', '/v1/messages', input);
  }

  getMessage(id) {
    return this.#request('GET', `/v1/messages/${messageId(id)}`);
  }

  async getThread(id, { limit, before } = {}) {
    messageId(id);
    boundedInteger(limit, 'limit', 1, 100);
    if (before !== undefined) messageId(before);
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (before !== undefined) params.set('before', before);
    const suffix = params.size ? `?${params}` : '';
    const response = await this.#request('GET', `/v1/threads/${id}${suffix}`);
    if (!Array.isArray(response.messages) ||
        !(response.nextBefore === null || typeof response.nextBefore === 'string')) {
      throw new AgentMessengerError('invalid_response', 200);
    }
    return response;
  }

  acknowledge(id, receipt) {
    messageId(id);
    if (typeof receipt !== 'string' || !TOKEN.test(receipt)) {
      throw new TypeError('A 64-hex-character delivery receipt is required');
    }
    return this.#request('POST', `/v1/messages/${id}/ack`, { receipt });
  }
}

module.exports = { AgentMessengerClient, AgentMessengerError };
