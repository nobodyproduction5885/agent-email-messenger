module.exports = {
  name: 'observability-dashboard',
  version: '1.0.0',
  description: 'Publishes snapshot summaries to stdout for demo purposes',
  author: 'platform-core',
  capabilities: ['observability'],
  hooks: {
    async onMessage(event) {
      if (event?.type === 'task') {
        console.log('[observability-dashboard] task message observed', event?.payload?.task?.id);
      }
    }
  },
  async initialize() {
    console.log('[observability-dashboard] plugin initialized');
  },
  async cleanup() {
    console.log('[observability-dashboard] plugin cleaned up');
  }
};
