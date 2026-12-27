import { Plugin } from '../src/core/PluginManager';

const loggingPlugin: Plugin = {
  name: 'logging-plugin',
  version: '1.0.0',
  description: 'Example plugin that logs network events',
  author: 'AI Communication Network',
  capabilities: ['logging', 'monitoring'],
  hooks: {
    onMessage: async (message: any) => {
      console.log(`[LOG] Message received: ${message.type} from ${message.from} to ${message.to}`);
    },
    onTaskCreate: async (task: any) => {
      console.log(`[LOG] Task created: ${task.type} - ${task.description}`);
    },
    onKnowledgeSync: async (sync: any) => {
      console.log(`[LOG] Knowledge sync: ${sync.action} with ${sync.knowledgeItems?.length || 0} items`);
    },
    onAgentRegister: async (agent: any) => {
      console.log(`[LOG] Agent registered: ${agent.name} (${agent.type})`);
    }
  },
  initialize: async () => {
    console.log('[LOG] Logging plugin initialized');
  },
  cleanup: async () => {
    console.log('[LOG] Logging plugin cleaned up');
  }
};

export default loggingPlugin;
