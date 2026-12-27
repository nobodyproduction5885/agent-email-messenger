import type { Plugin } from '../src/core/PluginManager';

const plugin: Plugin = {
  name: '__PLUGIN_NAME__',
  version: '0.1.0',
  description: 'Describe the purpose of this plugin',
  author: 'your-team',
  capabilities: ['observability'],
  hooks: {
    async onMessage(event) {
      // TODO(P3, ~1h): extend analytics for specific message types.
      if (process.env.DEBUG_PLUGINS) {
        console.log(`[__PLUGIN_NAME__] observed message`, event);
      }
    },
    async onTaskCreate(task) {
      console.log(`[__PLUGIN_NAME__] task created`, task.id);
    },
    async onKnowledgeSync(payload) {
      console.log(`[__PLUGIN_NAME__] knowledge sync`, payload.action);
    },
    async onAgentRegister(agent) {
      console.log(`[__PLUGIN_NAME__] agent registered`, agent.id);
    }
  },
  async initialize() {
    console.log('[__PLUGIN_NAME__] initialized');
  },
  async cleanup() {
    console.log('[__PLUGIN_NAME__] cleaned up');
  }
};

export default plugin;
