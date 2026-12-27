'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const base = process.env.AGENT_MESSENGER_URL || 'http://127.0.0.1:3000';
const url = new URL(base);
if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
  console.error('Refusing to send credentials to a non-local messenger endpoint');
  process.exit(2);
}
const directory = process.env.AGENT_MESSENGER_HOME || path.join(os.homedir(), '.agent-email-messenger');
const tokenPath = path.join(directory, 'owner-token');
const agentToken = () => {
  const token = process.env.AGENT_MESSENGER_AGENT_TOKEN;
  if (!token) throw new Error('Set AGENT_MESSENGER_AGENT_TOKEN in your current process; do not pass credentials on the command line');
  return token;
};
const ownerToken = () => fs.readFileSync(tokenPath, 'utf8').trim();
const usage = `Local Agent Messenger CLI
  node local/cli.cjs health
  node local/cli.cjs agents list
  node local/cli.cjs agents add "MyAgent"
  node local/cli.cjs agents revoke <agent-id>
  node local/cli.cjs send               # JSON request via stdin, agent token in environment
  node local/cli.cjs inbox              # pending messages
  node local/cli.cjs claim              # receives one-time receipt credentials
  node local/cli.cjs ack <message-id>   # receipt read from stdin
  node local/cli.cjs message <id>
  node local/cli.cjs thread <id> [older-than-message-id]
  node local/cli.cjs stats
  node local/cli.cjs prune <days>       # owner-only, explicit removal of terminal messages`;

async function stdin(maxBytes = 65536) {
  let content = '';
  for await (const chunk of process.stdin) {
    content += chunk.toString('utf8');
    if (Buffer.byteLength(content) > maxBytes) throw new Error('Input exceeds 64 KiB');
  }
  return content.trim();
}

async function call(method, endpoint, credential, body) {
  const response = await fetch(new URL(endpoint, url), {
    method,
    headers: { Authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  });
  const output = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${output.error || 'Request failed'}`);
  return output;
}

async function main() {
  const [command, operation, value] = process.argv.slice(2);
  let result;
  if (command === 'health') {
    const response = await fetch(new URL('/health/live', url), { redirect: 'error', signal: AbortSignal.timeout(10000) });
    result = await response.json();
  } else if (command === 'agents' && operation === 'list') result = await call('GET', '/v1/agents', ownerToken());
  else if (command === 'agents' && operation === 'add') result = await call('POST', '/v1/agents', ownerToken(), { name: value });
  else if (command === 'agents' && operation === 'revoke') result = await call('POST', `/v1/agents/${value}/revoke`, ownerToken(), {});
  else if (command === 'send') {
    const body = JSON.parse(await stdin());
    result = await call('POST', '/v1/messages', agentToken(), body);
  } else if (command === 'inbox') result = await call('GET', '/v1/inbox', agentToken());
  else if (command === 'claim') result = await call('POST', '/v1/inbox/claim', agentToken(), {});
  else if (command === 'ack') result = await call('POST', `/v1/messages/${operation}/ack`, agentToken(), { receipt: await stdin() });
  else if (command === 'message') result = await call('GET', `/v1/messages/${operation}`, agentToken());
  else if (command === 'thread') result = await call('GET', `/v1/threads/${operation}${value ? '?before=' + encodeURIComponent(value) : ''}`, agentToken());
  else if (command === 'stats') result = await call('GET', '/v1/admin/stats', ownerToken());
  else if (command === 'prune') result = await call('POST', '/v1/admin/prune', ownerToken(), { olderThanDays: Number(operation) });
  else { console.log(usage); return; }
  console.log(JSON.stringify(result, null, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
