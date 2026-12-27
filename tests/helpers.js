const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const { AgentRegistry } = require('../dist/core/AgentRegistry.js');
const { SecurityManager } = require('../dist/core/SecurityManager.js');
const { MessageProtocol } = require('../dist/core/MessageProtocol.js');
const { AgentCommunicationProtocol } = require('../dist/core/AgentCommunicationProtocol.js');
const { MonitoringService } = require('../dist/core/MonitoringService.js');
const { PluginManager } = require('../dist/core/PluginManager.js');
const { TaskOrchestrator } = require('../dist/core/TaskOrchestrator.js');
const { KnowledgeSync } = require('../dist/core/KnowledgeSync.js');

class MockSocket extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.emitted = {};
  }

  emit(event, ...args) {
    if (!this.emitted[event]) {
      this.emitted[event] = [];
    }
    this.emitted[event].push(args);
    return super.emit(event, ...args);
  }
}

const createAgentPayload = (overrides = {}) => {
  const payload = {
    name: overrides.name || `Agent-${crypto.randomUUID()}`,
    type: overrides.type || 'agent',
    capabilities: overrides.capabilities || ['analysis'],
    publicKey: overrides.publicKey || crypto.randomBytes(16).toString('hex'),
    timestamp: overrides.timestamp || Date.now(),
    metadata: overrides.metadata || {},
    signature: ''
  };

  const canonical = JSON.stringify({
    name: payload.name,
    type: payload.type,
    capabilities: [...payload.capabilities].sort(),
    timestamp: payload.timestamp,
    metadata: payload.metadata
  });

  payload.signature = crypto
    .createHash('sha256')
    .update(canonical + payload.publicKey)
    .digest('hex');

  return payload;
};

const createCoreServices = (secret = 'test-secret-key') => {
  const securityManager = new SecurityManager(secret);
  const monitoringService = new MonitoringService();
  const pluginManager = new PluginManager();
  const agentRegistry = new AgentRegistry(securityManager);
  const messageProtocol = new MessageProtocol(
    agentRegistry,
    securityManager,
    monitoringService,
    pluginManager
  );
  const taskOrchestrator = new TaskOrchestrator(
    agentRegistry,
    messageProtocol,
    monitoringService,
    pluginManager
  );
  const knowledgeSync = new KnowledgeSync(
    agentRegistry,
    messageProtocol,
    pluginManager
  );

  monitoringService.setProviders({
    agentRegistry,
    taskOrchestrator,
    knowledgeSync
  });

  return {
    agentRegistry,
    securityManager,
    messageProtocol,
    monitoringService,
    pluginManager,
    taskOrchestrator,
    knowledgeSync
  };
};

module.exports = {
  MockSocket,
  createAgentPayload,
  createCoreServices,
  AgentRegistry,
  SecurityManager,
  AgentCommunicationProtocol,
  MessageProtocol,
  MonitoringService,
  PluginManager,
  TaskOrchestrator,
  KnowledgeSync
};
