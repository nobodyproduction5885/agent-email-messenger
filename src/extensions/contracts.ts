import type { TelemetryService } from '../observability/TelemetryService';
import type { MonitoringService } from '../core/MonitoringService';
import type { PluginManager } from '../core/PluginManager';

export interface ExtensionManifest {
  id: string;
  kind: 'connector' | 'adapter' | 'automation';
  version: string;
  description: string;
  owner: string;
  tags?: string[];
  inputs?: string[];
  outputs?: string[];
}

export interface ExtensionHealth {
  status: 'ready' | 'degraded' | 'offline';
  issues?: string[];
  lastCheckedAt: Date;
}

export interface ExtensionContext {
  telemetry: TelemetryService;
  monitoring: MonitoringService;
  plugins: PluginManager;
}

export interface ConnectorInstance {
  readonly manifest: ExtensionManifest;
  activate(): Promise<void>;
  deactivate(): Promise<void>;
  health(): Promise<ExtensionHealth>;
  describeCapabilities(): Record<string, unknown>;
}

export type ConnectorFactory = (context: ExtensionContext) => ConnectorInstance;
