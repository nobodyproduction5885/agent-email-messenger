import type { ConnectorInstance, ExtensionContext, ExtensionHealth, ExtensionManifest } from '../src/extensions';

export const CONNECTOR_MANIFEST: ExtensionManifest = {
  id: 'sample.connector.__PLUGIN_NAME__',
  kind: 'connector',
  version: '0.1.0',
  description: 'Starter connector implementation',
  owner: 'your-team',
  tags: ['starter']
};

export class SampleConnector implements ConnectorInstance {
  readonly manifest: ExtensionManifest = CONNECTOR_MANIFEST;

  constructor(private readonly context: ExtensionContext) {}

  async activate(): Promise<void> {
    this.context.telemetry.trackTaskQueue(0);
  }

  async deactivate(): Promise<void> {
    // tidy up resources
  }

  async health(): Promise<ExtensionHealth> {
    return {
      status: 'ready',
      lastCheckedAt: new Date()
    };
  }

  describeCapabilities(): Record<string, unknown> {
    return {
      exportedMetrics: this.context.telemetry.getSnapshot()
    };
  }
}
