import { logger } from '../utils/logger';
import type { ConnectorFactory, ConnectorInstance, ExtensionContext, ExtensionHealth, ExtensionManifest } from './contracts';

interface RegisteredConnector {
  manifest: ExtensionManifest;
  factory: ConnectorFactory;
  instance?: ConnectorInstance;
  health?: ExtensionHealth;
}

export class ExtensionRegistry {
  private readonly connectors = new Map<string, RegisteredConnector>();

  registerConnector(manifest: ExtensionManifest, factory: ConnectorFactory): void {
    if (this.connectors.has(manifest.id)) {
      throw new Error(`Connector with id ${manifest.id} already registered`);
    }

    this.connectors.set(manifest.id, { manifest, factory });
  }

  async activateAll(context: ExtensionContext): Promise<void> {
    for (const [id, registration] of this.connectors) {
      try {
        const instance = registration.factory(context);
        await instance.activate();
        registration.instance = instance;
        registration.health = await instance.health();
        logger.info(`Connector activated: ${id}`);
      } catch (error) {
        logger.error(`Failed to activate connector ${id}`, error);
        registration.health = {
          status: 'degraded',
          issues: [error instanceof Error ? error.message : 'Unknown error'],
          lastCheckedAt: new Date()
        };
      }
    }
  }

  async deactivateAll(): Promise<void> {
    for (const registration of this.connectors.values()) {
      if (registration.instance) {
        await registration.instance.deactivate();
      }
    }
  }

  listConnectors(): Array<{ manifest: ExtensionManifest; health?: ExtensionHealth; capabilities: Record<string, unknown> }> {
    const connectors: Array<{ manifest: ExtensionManifest; health?: ExtensionHealth; capabilities: Record<string, unknown> }> = [];
    for (const registration of this.connectors.values()) {
      const connectorInfo: { manifest: ExtensionManifest; health?: ExtensionHealth; capabilities: Record<string, unknown> } = {
        manifest: registration.manifest,
        capabilities: registration.instance?.describeCapabilities() ?? {}
      };
      if (registration.health) {
        connectorInfo.health = registration.health;
      }
      connectors.push(connectorInfo);
    }
    return connectors;
  }

  async refreshHealth(id?: string): Promise<void> {
    const entries = id ? [[id, this.connectors.get(id)] as const] : [...this.connectors.entries()];
    for (const [connectorId, registration] of entries) {
      if (!registration || !registration.instance) {
        continue;
      }
      try {
        registration.health = await registration.instance.health();
      } catch (error) {
        registration.health = {
          status: 'degraded',
          issues: [error instanceof Error ? error.message : 'Unknown error'],
          lastCheckedAt: new Date()
        };
        logger.error(`Connector health check failed: ${connectorId}`, error);
      }
    }
  }
}
