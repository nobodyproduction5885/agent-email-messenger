'use strict';

// Explicit one-shot CLI for a cooperating, locally authorized software agent.
// No owner credential, shell, email provider, job scheduler or automatic poller.
const { AgentMessengerClient, AgentMessengerError } = require('./agent-client.cjs');
const {
  InertInboxError, receiveOnce, listRecorded, readRecorded
} = require('./inert-inbox.cjs');

function options(argv) {
  const parsed = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    if (!['--store', '--from', '--id', '--lease-seconds'].includes(flag) ||
        parsed.has(flag) || !value || value.startsWith('--')) {
      throw new InertInboxError('invalid_arguments');
    }
    parsed.set(flag, value);
  }
  return parsed;
}

async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  const values = options(args);
  const store = values.get('--store');
  if (!store) throw new InertInboxError('absolute_store_required');
  const allowed = command === 'receive-once'
    ? ['--store', '--from', '--lease-seconds']
    : command === 'read' ? ['--store', '--id'] : ['--store'];
  if (!['receive-once', 'list', 'read'].includes(command) ||
      [...values.keys()].some(key => !allowed.includes(key))) {
    throw new InertInboxError('invalid_arguments');
  }
  let result;
  if (command === 'receive-once') {
    const sender = values.get('--from');
    if (!sender) throw new InertInboxError('sender_allowlist_required');
    const leaseSeconds = values.has('--lease-seconds')
      ? Number(values.get('--lease-seconds')) : 30;
    const client = new AgentMessengerClient({
      token: process.env.AGENT_MESSENGER_AGENT_TOKEN,
      baseUrl: process.env.AGENT_MESSENGER_URL || 'http://127.0.0.1:3000'
    });
    result = await receiveOnce({
      client, directory: store, allowedSenders: [sender], leaseSeconds
    });
  } else if (command === 'list') {
    result = { status: 'OK', entries: listRecorded(store) };
  } else {
    const id = values.get('--id');
    if (!id) throw new InertInboxError('invalid_message_id');
    // Explicit read emits untrusted, potentially sensitive message contents.
    // It is never invoked by receive-once and never executes the contents.
    result = readRecorded(store, id);
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (require.main === module) {
  main().catch(error => {
    // No raw user-supplied JSON, local path, bearer token, receipt or body.
    const code = error instanceof InertInboxError || error instanceof AgentMessengerError
      ? error.code : 'operation_failed';
    process.stderr.write('INERT_INBOX_FAILED=' + code + '\n');
    process.exitCode = 1;
  });
}

module.exports = { main };
