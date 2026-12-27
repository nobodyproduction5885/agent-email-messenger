module.exports = {
  name: '__PLUGIN_NAME__',
  version: '0.1.0',
  description: 'Describe the purpose of this plugin',
  author: 'your-team',
  capabilities: ['observability'],
  hooks: {
    async onMessage(event) {
      // TODO(P3, ~1h): handle message events for additional analytics.
      if (process.env.DEBUG_PLUGINS) {
        console.log(`[__PLUGIN_NAME__] observed message`, event);
      }
    },
    async onTaskCreate(task) {
      if (task.priority === 'urgent') {
        console.log(`[__PLUGIN_NAME__] urgent task queued`, task.id);
      }
    },
    async onKnowledgeSync(payload) {
      if (payload.action === 'merge') {
        console.log(`[__PLUGIN_NAME__] knowledge merge from`, payload.agentId);
      }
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
