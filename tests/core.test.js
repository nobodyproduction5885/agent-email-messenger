const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const {
  MockSocket,
  createAgentPayload,
  createCoreServices,
  SecurityManager,
  AgentCommunicationProtocol,
  MonitoringService,
  PluginManager
} = require('./helpers.js');

const delay = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test('security manager rejects stale registrations and invalid signatures', async () => {
  const securityManager = new SecurityManager('deterministic-secret');
  const stalePayload = createAgentPayload({ timestamp: Date.now() - 600_000 });
  const isValid = await securityManager.verifyAgentIdentity(stalePayload);
  assert.equal(isValid, false, 'stale payload should be rejected');

  const tamperedPayload = createAgentPayload();
  tamperedPayload.signature = tamperedPayload.signature.slice(0, -2) + 'ff';
  const validSignature = await securityManager.verifyAgentIdentity(tamperedPayload);
  assert.equal(validSignature, false, 'tampered signature should be rejected');
});

test('queued messages expire after TTL and do not deliver on reconnect', async () => {
  const { agentRegistry, messageProtocol } = createCoreServices();

  const senderSocket = new MockSocket('sender');
  const sender = await agentRegistry.registerAgent(createAgentPayload({ name: 'ttl-sender' }), senderSocket);

  const recipientSocket = new MockSocket('recipient');
  const recipient = await agentRegistry.registerAgent(createAgentPayload({ name: 'ttl-recipient' }), recipientSocket);

  agentRegistry.updateAgentSocket(recipient.id, undefined);
  agentRegistry.updateAgentStatus(recipient.id, 'offline');

  messageProtocol.sendMessage(sender.id, recipient.id, 'direct', { data: 'payload' }, 'normal', 1);
  await delay(10);
  await delay(1100);

  const reconnectedSocket = new MockSocket('recipient-2');
  agentRegistry.updateAgentSocket(recipient.id, reconnectedSocket);
  await delay(10);

  assert.equal(messageProtocol.getMessageQueueLength(), 0, 'expired message should be dropped');
  assert.equal(reconnectedSocket.emitted.message, undefined, 'no message should be delivered');
});

test('task orchestrator queues tasks when no agent available and assigns on availability', async () => {
  const { agentRegistry, taskOrchestrator } = createCoreServices();

  const taskResult = await taskOrchestrator.handleTaskRequest({
    type: 'analysis',
    description: 'Perform analysis',
    requirements: ['analysis']
  });

  assert.equal(taskResult.status, 'pending');
  assert.equal(taskOrchestrator.getPendingTasks().length, 1);

  const capableAgentSocket = new MockSocket('agent-available');
  const agent = await agentRegistry.registerAgent(createAgentPayload({ capabilities: ['analysis'] }), capableAgentSocket);
  await taskOrchestrator.processPendingTasks();

  const updatedTask = taskOrchestrator.getTasksByAgent(agent.id)[0];
  assert.equal(updatedTask.status, 'assigned');
  assert.equal(taskOrchestrator.getPendingTasks().length, 0);
});

test('plugin manager continues execution when a plugin hook fails', async () => {
  const pluginManager = new PluginManager();
  pluginManager.plugins.set('resilient', {
    name: 'resilient',
    version: '1.0.0',
    description: 'test plugin',
    author: 'qa',
    capabilities: [],
    hooks: {
      onMessage: async () => {
        throw new Error('hook failed');
      },
      onTaskCreate: async () => { }
    }
  });

  pluginManager.plugins.set('observer', {
    name: 'observer',
    version: '1.0.0',
    description: 'observer plugin',
    author: 'qa',
    capabilities: [],
    hooks: {
      onMessage: async () => {
        return Promise.resolve();
      }
    }
  });

  await pluginManager.executeHook('onMessage', { id: crypto.randomUUID() });

  assert.ok(pluginManager.getPlugin('resilient'));
  assert.ok(pluginManager.getPlugin('observer'));
});

test('monitoring service tracks metrics and ignores invalid response times', () => {
  const monitoring = new MonitoringService();
  monitoring.recordEvent('message_processed', { id: 'msg-1' });
  monitoring.recordEvent('task_failed', { id: 'task-1' }, 'high');
  monitoring.recordResponseTime(-5);
  monitoring.recordResponseTime(42);

  const metrics = monitoring.getMetrics();
  assert.equal(metrics.totalMessages, 1);
  assert.equal(metrics.totalErrors, 1);
  assert.equal(metrics.responseTimes.length, 1);
  assert.ok(Array.isArray(monitoring.checkAlerts()));
});

test('security manager signs, encrypts, and verifies tokens', () => {
  const securityManager = new SecurityManager('crypto-secret');
  const agentKey = crypto.randomBytes(16).toString('hex');
  securityManager.registerAgentCredentials('agent-secure', agentKey);

  const payload = JSON.stringify({ hello: 'world' });
  const signature = securityManager.signMessage('agent-secure', payload);
  assert.equal(securityManager.verifyMessageSignature('agent-secure', payload, signature), true);

  const encrypted = securityManager.encryptForAgent('agent-secure', payload);
  const decrypted = securityManager.decryptFromAgent('agent-secure', encrypted);
  assert.equal(decrypted, payload);

  const token = securityManager.generateToken('agent-secure');
  const decoded = securityManager.verifyToken(token);
  assert.equal(decoded.agentId, 'agent-secure');
});

test('agent communication protocol tracks session lifecycle and stats', async () => {
  const { agentRegistry, securityManager } = createCoreServices();
  const protocol = new AgentCommunicationProtocol(agentRegistry, securityManager);

  const initiator = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'session-initiator', capabilities: ['messaging'] }),
    new MockSocket('session-initiator')
  );
  const target = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'session-target', capabilities: ['messaging'] }),
    new MockSocket('session-target')
  );

  let handshakeRequest;
  protocol.on('handshake:initiated', request => {
    handshakeRequest = request;
  });

  const handshakeId = await protocol.initiateHandshake(initiator.id, target.id, {
    requiredCapabilities: ['messaging'],
    preferredEncodings: ['json'],
    timeout: 1000
  });

  assert.equal(handshakeRequest.id, handshakeId);

  const response = await protocol.handleHandshakeRequest(handshakeRequest, target.id);
  assert.equal(response.accepted, true);
  assert.ok(response.sessionId);
  await protocol.handleHandshakeResponse(response);

  const session = protocol.getSession(response.sessionId);
  assert.equal(session.status, 'established');
  assert.equal(session.activityCount, 0);
  assert.equal(session.heartbeatCount, 0);

  assert.equal(protocol.updateSessionActivity(session.id, { operation: 'handoff' }), true);
  assert.equal(protocol.recordHeartbeat(session.id), true);

  const activeSession = protocol.getSession(session.id);
  assert.equal(activeSession.status, 'active');
  assert.equal(activeSession.activityCount, 1);
  assert.equal(activeSession.heartbeatCount, 1);
  assert.equal(activeSession.metadata.operation, 'handoff');

  assert.equal(protocol.markSessionIdle(session.id), true);
  assert.equal(protocol.getSession(session.id).status, 'idle');
  assert.equal(protocol.getSessionStats().byStatus.idle, 1);

  protocol.getSession(session.id).expiresAt = new Date(Date.now() - 1);
  const expiredSessionIds = protocol.expireInactiveSessions();
  assert.deepEqual(expiredSessionIds, [session.id]);

  const expiredSession = protocol.getSession(session.id);
  assert.equal(expiredSession.status, 'expired');
  assert.equal(expiredSession.closeReason, 'ttl_expired');
  assert.equal(protocol.updateSessionActivity(session.id), false);

  const stats = protocol.getSessionStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.activeSessions, 0);
  assert.equal(stats.byStatus.expired, 1);
  assert.equal(stats.pendingHandshakes, 0);
});

test('security manager rejects tampered ciphertext and invalid tokens', () => {
  const securityManager = new SecurityManager('reject-secret');
  const agentKey = crypto.randomBytes(16).toString('hex');
  securityManager.registerAgentCredentials('agent-reject', agentKey);

  const payload = JSON.stringify({ code: 42 });
  const encrypted = securityManager.encryptForAgent('agent-reject', payload);
  encrypted.authTag = encrypted.authTag.slice(0, -2) + 'aa';
  assert.throws(() => securityManager.decryptFromAgent('agent-reject', encrypted), /Failed to decrypt message/);

  const token = securityManager.generateToken('agent-reject');
  const tamperedToken = token.replace(/.$/, 'x');
  assert.equal(securityManager.verifyToken(tamperedToken), null);
  assert.equal(securityManager.verifyMessageSignature('unknown', 'payload', 'deadbeef'), false);
});

test('message protocol broadcasts, prevents duplicates, and rejects tampering', async () => {
  const { agentRegistry, messageProtocol } = createCoreServices();

  const senderSocket = new MockSocket('broadcast-sender');
  const sender = await agentRegistry.registerAgent(createAgentPayload({ name: 'broadcaster' }), senderSocket);

  const recipientOne = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'listener-one' }),
    new MockSocket('listener-one')
  );
  const recipientTwoSocket = new MockSocket('listener-two');
  const recipientTwo = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'listener-two' }),
    recipientTwoSocket
  );

  messageProtocol.sendMessage(sender.id, 'broadcast', 'broadcast', { broadcast: true });
  await delay(10);

  const delivered = recipientTwoSocket.emitted.message?.[0]?.[0];
  assert.ok(delivered, 'broadcast should reach recipient');

  await messageProtocol.handleMessage(delivered);

  const tampered = JSON.parse(JSON.stringify(delivered));
  tampered.message.signature = tampered.message.signature.slice(0, -2) + 'aa';
  await assert.rejects(
    () => messageProtocol.handleMessage(tampered, senderSocket),
    /Invalid message signature/
  );
});

test('message protocol only requires signatures when messages skip socket paths', async () => {
  const { agentRegistry, messageProtocol } = createCoreServices();

  const senderSocket = new MockSocket('unsigned-sender');
  const sender = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'unsigned-sender' }),
    senderSocket
  );
  const recipient = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'unsigned-recipient' }),
    new MockSocket('unsigned-recipient')
  );

  const unsignedEnvelope = {
    message: {
      id: crypto.randomUUID(),
      from: sender.id,
      to: recipient.id,
      type: 'direct',
      payload: { text: 'hello' },
      timestamp: Date.now(),
      signature: '',
      priority: 'normal'
    },
    encrypted: false,
    routing: { hops: [sender.id] }
  };

  await assert.doesNotReject(() => messageProtocol.handleMessage(unsignedEnvelope, senderSocket));

  const missingSignatureEnvelope = {
    ...unsignedEnvelope,
    message: {
      ...unsignedEnvelope.message,
      id: crypto.randomUUID(),
      timestamp: Date.now()
    }
  };

  await assert.rejects(
    () => messageProtocol.handleMessage(missingSignatureEnvelope),
    /Missing message signature/
  );
});

test('task orchestrator updates and delegates tasks with messaging', async () => {
  const { agentRegistry, taskOrchestrator, messageProtocol } = createCoreServices();

  const primarySocket = new MockSocket('primary');
  const primary = await agentRegistry.registerAgent(
    createAgentPayload({ capabilities: ['execute'] }),
    primarySocket
  );

  const secondarySocket = new MockSocket('secondary');
  const secondary = await agentRegistry.registerAgent(
    createAgentPayload({ capabilities: ['execute'] }),
    secondarySocket
  );

  const taskResponse = await taskOrchestrator.handleTaskRequest({
    type: 'execute',
    description: 'Do work',
    requirements: ['execute']
  });

  const taskId = taskResponse.taskId;
  await taskOrchestrator.updateTaskStatus(taskId, 'in_progress');

  const messages = [];
  const originalSend = messageProtocol.sendMessage.bind(messageProtocol);
  try {
    messageProtocol.sendMessage = (from, to, type, payload) => {
      messages.push({ from, to, type, payload });
      return originalSend(from, to, type, payload);
    };

    await taskOrchestrator.delegateTask(taskId, primary.id, secondary.id);
    const delegated = taskOrchestrator.getTasksByAgent(secondary.id)[0];
    assert.equal(delegated.assignedTo, secondary.id);

    await taskOrchestrator.updateTaskStatus(taskId, 'completed', { output: true });
    assert.ok(messages.some(msg => msg.payload.action === 'delegate'));
    assert.equal(taskOrchestrator.getTask(taskId).status, 'completed');
  } finally {
    messageProtocol.sendMessage = originalSend;
  }
});

test('agent registry manages lifecycle and discovery metadata', async () => {
  const { agentRegistry } = createCoreServices();
  const socket = new MockSocket('meta');
  const agent = await agentRegistry.registerAgent(createAgentPayload({
    capabilities: ['analysis', 'planning'],
    metadata: { domain: 'science', region: 'eu' }
  }), socket);

  agentRegistry.updateAgentStatus(agent.id, 'busy');
  assert.equal(agentRegistry.getAgentsByCapability('analysis').length, 0);

  agentRegistry.updateAgentStatus(agent.id, 'online');
  const discovered = agentRegistry.discoverAgents({
    capabilities: ['planning'],
    metadata: { domain: 'science' }
  });
  assert.equal(discovered[0].id, agent.id);

  agentRegistry.unregisterAgent(socket.id);
  assert.equal(agentRegistry.getAgentBySocketId(socket.id), undefined);
  assert.equal(agentRegistry.getAgent(agent.id)?.status, 'offline');
});

test('knowledge sync supports pull, query, and merge strategies', async () => {
  const { agentRegistry, knowledgeSync, messageProtocol } = createCoreServices();

  const agentSocket = new MockSocket('knowledge-socket');
  const agent = await agentRegistry.registerAgent(
    createAgentPayload({ name: 'knowledge-agent', capabilities: ['knowledge'] }),
    agentSocket
  );

  const knowledgeItem = {
    id: 'knowledge-merge',
    type: 'fact',
    content: { text: 'Original' },
    metadata: {
      createdBy: agent.id,
      createdAt: new Date(),
      tags: ['baseline'],
      version: 1,
      domain: 'testing'
    },
    relationships: { dependsOn: [], relatedTo: [] }
  };

  const sentMessages = [];
  const originalSend = messageProtocol.sendMessage.bind(messageProtocol);
  try {
    messageProtocol.sendMessage = (from, to, type, payload) => {
      sentMessages.push({ from, to, type, payload });
      return 'sync-message';
    };

    await knowledgeSync.handleSyncRequest({ action: 'push', knowledgeItems: [knowledgeItem] }, agentSocket);
    await knowledgeSync.handleSyncRequest({ action: 'pull', query: { type: 'fact' } }, agentSocket);
    await knowledgeSync.handleSyncRequest({ action: 'query', query: { domain: 'testing' } }, agentSocket);

    const mergeItem = {
      ...knowledgeItem,
      content: { text: 'Merged', extra: true },
      metadata: {
        ...knowledgeItem.metadata,
        tags: [...knowledgeItem.metadata.tags, 'merged'],
        version: 2
      }
    };

    await knowledgeSync.handleSyncRequest({
      action: 'merge',
      knowledgeItems: [mergeItem],
      mergeStrategy: 'merge'
    }, agentSocket);

    const stored = knowledgeSync.getKnowledgeItem('knowledge-merge');
    assert.equal(stored.metadata.version >= 2, true);
    assert.ok(stored.metadata.tags.includes('merged'));

    const actions = sentMessages.map(entry => entry.payload.action);
    assert.deepEqual(actions, ['pull_response', 'query_response', 'merge_response']);
  } finally {
    messageProtocol.sendMessage = originalSend;
  }
});

test('knowledge sync broadcasts updates and handles unknown actions', async () => {
  const { agentRegistry, knowledgeSync } = createCoreServices();
  const sourceSocket = new MockSocket('source');
  const source = await agentRegistry.registerAgent(createAgentPayload({ name: 'source' }), sourceSocket);
  const listenerSocket = new MockSocket('listener');
  await agentRegistry.registerAgent(createAgentPayload({ name: 'listener' }), listenerSocket);

  const knowledge = {
    id: 'shared',
    type: 'fact',
    content: { value: 1 },
    metadata: {
      createdBy: source.id,
      createdAt: new Date(),
      tags: ['share'],
      version: 1
    },
    relationships: { dependsOn: [], relatedTo: [] }
  };

  await knowledgeSync.handleSyncRequest({ action: 'push', knowledgeItems: [knowledge] }, sourceSocket);
  assert.ok(listenerSocket.emitted.knowledge_update?.length);

  assert.equal(knowledgeSync.getKnowledgeGraphSize() >= 1, true);

  const errorEvents = [];
  listenerSocket.on('error', err => errorEvents.push(err));
  await knowledgeSync.handleSyncRequest({ action: 'unknown' }, listenerSocket);
  assert.equal(errorEvents[0].type, 'sync_failed');

  const byDomain = knowledgeSync.getKnowledgeByDomain('science');
  assert.equal(Array.isArray(byDomain), true);
  const byAgent = knowledgeSync.getKnowledgeByAgent(source.id);
  assert.equal(byAgent.length > 0, true);
});

test('knowledge sync supports replace and conflict merge strategies', async () => {
  const { agentRegistry, knowledgeSync } = createCoreServices();
  const agentSocket = new MockSocket('merge-agent');
  const agent = await agentRegistry.registerAgent(createAgentPayload({ name: 'merge-agent' }), agentSocket);

  const baseItem = {
    id: 'merge-item',
    type: 'fact',
    content: { baseline: true },
    metadata: {
      createdBy: agent.id,
      createdAt: new Date(),
      tags: ['base'],
      version: 1
    },
    relationships: { dependsOn: [], relatedTo: [] }
  };

  await knowledgeSync.handleSyncRequest({ action: 'push', knowledgeItems: [baseItem] }, agentSocket);

  const replaceItem = {
    ...baseItem,
    content: { baseline: false },
    metadata: { ...baseItem.metadata, version: 2 }
  };
  await knowledgeSync.handleSyncRequest({ action: 'merge', knowledgeItems: [replaceItem], mergeStrategy: 'replace' }, agentSocket);

  const conflictItem = {
    ...baseItem,
    metadata: { ...baseItem.metadata, version: 0 }
  };
  await knowledgeSync.handleSyncRequest({ action: 'merge', knowledgeItems: [conflictItem], mergeStrategy: 'conflict' }, agentSocket);

  const stored = knowledgeSync.getKnowledgeItem('merge-item');
  assert.equal(stored.metadata.version >= 2, true);
});

test('monitoring service exports metrics and filters events', () => {
  const monitoring = new MonitoringService();
  monitoring.recordEvent('message_processed', { id: 'a' });
  monitoring.recordEvent('message_processed', { id: 'b' });
  monitoring.recordEvent('task_failed', { id: 'c' }, 'critical');
  monitoring.recordResponseTime(10);
  const since = new Date(Date.now() - 1000);
  const events = monitoring.getEvents('message_processed', since);
  assert.equal(events.length, 2);
  const exported = JSON.parse(monitoring.exportMetrics());
  assert.ok(exported.alerts);
});

test('plugin manager gracefully handles invalid operations', async () => {
  const pluginManager = new PluginManager();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bad-plugin-'));
  const badPluginPath = path.join(tempDir, 'bad.js');
  fs.writeFileSync(badPluginPath, 'module.exports = { name: 1 };');

  const installed = await pluginManager.installPlugin(badPluginPath);
  assert.equal(installed, false);
  assert.equal(await pluginManager.uninstallPlugin('missing-plugin'), false);
  fs.rmSync(tempDir, { recursive: true, force: true });
  assert.equal(pluginManager.isHealthy(), true);
});

test('plugin manager creates plugin directory when missing', async () => {
  const pluginsDir = path.join(process.cwd(), 'plugins');
  const backupDir = `${pluginsDir}_backup_${Date.now()}`;
  fs.renameSync(pluginsDir, backupDir);
  try {
    const pluginManager = new PluginManager();
    await pluginManager.loadPlugins();
    assert.ok(fs.existsSync(pluginsDir));
  } finally {
    fs.rmSync(pluginsDir, { recursive: true, force: true });
    fs.renameSync(backupDir, pluginsDir);
  }
});

test('plugin manager loads, installs, and uninstalls plugins from disk', async () => {
  const pluginManager = new PluginManager();
  const pluginsDir = path.join(process.cwd(), 'plugins');
  const fileName = `test-plugin-${Date.now()}.js`;
  const pluginPath = path.join(pluginsDir, fileName);
  const pluginDefinition = `module.exports = {\n  name: 'test-plugin',\n  version: '1.0.0',\n  description: 'fixture plugin',\n  author: 'qa',\n  capabilities: ['analysis'],\n  hooks: {\n    onMessage: async () => {}\n  }\n};\n`;

  fs.writeFileSync(pluginPath, pluginDefinition);
  let tempDir;
  try {
    await pluginManager.loadPlugins();
    assert.ok(pluginManager.getPlugin('test-plugin'));

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-'));
    const externalPath = path.join(tempDir, 'external-plugin.js');
    fs.writeFileSync(externalPath, pluginDefinition.replace('test-plugin', 'external-plugin'));

    const installed = await pluginManager.installPlugin(externalPath);
    assert.equal(installed, true);
    assert.ok(pluginManager.getPlugin('external-plugin'));

    const allPlugins = pluginManager.getAllPlugins();
    assert.ok(allPlugins.length >= 2);
    assert.ok(pluginManager.getPluginsByCapability('analysis').length >= 1);

    const uninstalled = await pluginManager.uninstallPlugin('external-plugin');
    assert.equal(uninstalled, true);
    assert.equal(pluginManager.getPlugin('external-plugin'), undefined);
  } finally {
    await pluginManager.unloadPlugins();
    fs.rmSync(pluginPath, { force: true });
    if (typeof tempDir === 'string') {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  assert.equal(pluginManager.isHealthy(), true);
});
