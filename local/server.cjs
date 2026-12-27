'use strict';

const http = require('node:http');
const { LocalMailbox, MailboxError } = require('./mailbox.cjs');

async function jsonBody(request) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers['content-type'] || '')) {
    throw new MailboxError('Content-Type must be application/json', 415, 'unsupported_media_type');
  }
  let bytes = 0;
  const parts = [];
  for await (const part of request) {
    bytes += part.length;
    if (bytes > 65536) throw new MailboxError('JSON body exceeds 64 KiB', 413, 'payload_too_large');
    parts.push(part);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw new MailboxError('Invalid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new MailboxError('Expected JSON object');
  return data;
}

function bearer(request) {
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization || '');
  if (!match) throw new MailboxError('Bearer token required', 401, 'unauthorized');
  return match[1].toLowerCase();
}

function respond(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(value));
}

function createLocalServer(options = {}) {
  const mailbox = new LocalMailbox(options.directory);
  const counters = new Map();
  const server = http.createServer(async (request, response) => {
    try {
      if (request.headers.origin || request.headers['access-control-request-method']) {
        throw new MailboxError('Browser origins are not authorized', 403, 'origin_denied');
      }
      if (!/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(request.headers.host || '')) {
        throw new MailboxError('Host header denied', 403, 'host_denied');
      }
      if (!request.url || request.url.length > 2048) throw new MailboxError('Invalid request URL');
      const url = new URL(request.url, 'http://127.0.0.1');
      const route = url.pathname;
      const method = request.method;
      if (method === 'GET' && route === '/health/live') {
        return respond(response, 200, { status: 'alive', service: 'agent-email-messenger', mode: 'local' });
      }
      const token = bearer(request);
      const windowId = Math.floor(Date.now() / 60000);
      const rateKey = token + ':' + windowId;
      if (counters.size > 2048) counters.clear();
      const count = (counters.get(rateKey) || 0) + 1;
      counters.set(rateKey, count);
      if (count > 120) throw new MailboxError('Rate limit exceeded', 429, 'rate_limited');

      if (route === '/v1/peers' && method === 'GET') {
        return respond(response, 200, { peers: mailbox.listPeers(token) });
      }

      if (route === '/v1/agents') {
        if (method === 'GET') return respond(response, 200, { agents: mailbox.listAgents(token) });
        if (method === 'POST') return respond(response, 201, mailbox.createAgent(token, await jsonBody(request)));
      }
      let match = /^\/v1\/agents\/([a-f0-9-]{36})\/revoke$/.exec(route);
      if (match && method === 'POST') return respond(response, 200, mailbox.revokeAgent(token, match[1]));

      if (route === '/v1/messages' && method === 'POST') {
        const result = mailbox.send(token, await jsonBody(request));
        return respond(response, result.duplicate ? 200 : 201, result);
      }
      match = /^\/v1\/messages\/([a-f0-9-]{36})\/ack$/.exec(route);
      if (match && method === 'POST') {
        const body = await jsonBody(request);
        return respond(response, 200, mailbox.acknowledge(token, match[1], body.receipt));
      }
      match = /^\/v1\/messages\/([a-f0-9-]{36})$/.exec(route);
      if (match && method === 'GET') return respond(response, 200, mailbox.getMessage(token, match[1]));

      match = /^\/v1\/threads\/([a-f0-9-]{36})$/.exec(route);
      if (match && method === 'GET') {
        const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
        const before = url.searchParams.has('before') ? url.searchParams.get('before') : undefined;
        return respond(response, 200, mailbox.getThread(token, match[1], { limit, before }));
      }

      if (route === '/v1/inbox' && method === 'GET') {
        const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
        return respond(response, 200, { messages: mailbox.inbox(token, limit) });
      }
      if (route === '/v1/inbox/claim' && method === 'POST') {
        return respond(response, 200, { deliveries: mailbox.claim(token, await jsonBody(request)) });
      }
      if (route === '/v1/admin/stats' && method === 'GET') return respond(response, 200, mailbox.stats(token));
      if (route === '/v1/admin/prune' && method === 'POST') {
        return respond(response, 200, mailbox.prune(token, await jsonBody(request)));
      }
      return respond(response, 404, { code: 'not_found', error: 'Route not found' });
    } catch (error) {
      if (error instanceof MailboxError) {
        return respond(response, error.status, { code: error.code, error: error.message });
      }
      // Never return credentials, message content, or internal traces.
      console.error('Local messenger request failed:', error instanceof Error ? error.name : 'unknown');
      return respond(response, 500, { code: 'internal_error', error: 'Internal error' });
    }
  });
  return { mailbox, server };
}

async function startLocalServer(options = {}) {
  const { mailbox, server } = createLocalServer(options);
  const port = options.port === undefined ? Number(process.env.PORT || '3000') : options.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    mailbox.close();
    throw new Error('PORT must be an integer from 0 to 65535');
  }
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) { mailbox.close(); throw error; }
  return {
    mailbox,
    server,
    address: 'http://127.0.0.1:' + server.address().port,
    async stop() {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      mailbox.close();
    }
  };
}

if (require.main === module) {
  startLocalServer().then(instance => {
    console.log('Local agent messenger at ' + instance.address);
    console.log('Owner credential stored at ' + instance.mailbox.tokenPath + ' (never commit)');
    const stop = async () => { await instance.stop(); process.exit(0); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }).catch(error => {
    console.error('Failed to start: ' + error.message);
    process.exitCode = 1;
  });
}

module.exports = { createLocalServer, startLocalServer };
