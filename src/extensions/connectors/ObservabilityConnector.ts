import { logger } from '../../utils/logger';
import type { ConnectorInstance, ExtensionContext, ExtensionHealth, ExtensionManifest } from '../contracts';

export const OBSERVABILITY_CONNECTOR_MANIFEST: ExtensionManifest = {
  id: 'observability.connector',
  kind: 'connector',
  version: '1.0.0',
  description: 'Provides telemetry snapshots and recent spans for monitoring pipelines.',
  owner: 'platform-core',
  tags: ['observability', 'metrics'],
  outputs: ['metrics.prometheus', 'telemetry.spans']
};

export class ObservabilityConnector implements ConnectorInstance {
  readonly manifest: ExtensionManifest = OBSERVABILITY_CONNECTOR_MANIFEST;

  private lastHealth: ExtensionHealth = {
    status: 'ready',
    lastCheckedAt: new Date()
  };

  constructor(private readonly context: ExtensionContext) {}

  async activate(): Promise<void> {
    logger.info('[observability.connector] activated');
  }

  async deactivate(): Promise<void> {
    logger.info('[observability.connector] deactivated');
  }

  async health(): Promise<ExtensionHealth> {
    this.lastHealth = {
      status: 'ready',
      lastCheckedAt: new Date()
    };
    return this.lastHealth;
  }

  describeCapabilities(): Record<string, unknown> {
    return {
      latestSnapshot: this.context.telemetry.getSnapshot(),
      recentSpans: this.context.telemetry.getRecentSpans(10)
    };
  }
}
