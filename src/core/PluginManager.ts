import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import { TelemetryService } from '../observability/TelemetryService';

export interface Plugin {
  name: string;
  version: string;
  description: string;
  author: string;
  capabilities: string[];
  hooks: {
    onMessage?: (payload: unknown) => Promise<void>;
    onTaskCreate?: (payload: unknown) => Promise<void>;
    onKnowledgeSync?: (payload: unknown) => Promise<void>;
    onAgentRegister?: (payload: unknown) => Promise<void>;
  };
  initialize?: () => Promise<void>;
  cleanup?: () => Promise<void>;
}

export class PluginManager {
  readonly plugins: Map<string, Plugin> = new Map();
  private readonly pluginPath: string;

  constructor(private readonly telemetry?: TelemetryService) {
    this.pluginPath = path.join(process.cwd(), 'plugins');
  }

  async loadPlugins(): Promise<void> {
    try {
      if (!fs.existsSync(this.pluginPath)) {
        fs.mkdirSync(this.pluginPath, { recursive: true });
        logger.info('Created plugins directory');
        return;
      }

      const pluginFiles = fs.readdirSync(this.pluginPath)
        .filter(file => file.endsWith('.js') || file.endsWith('.ts'));

      for (const file of pluginFiles) {
        try {
          const pluginPath = path.join(this.pluginPath, file);
          const pluginModule = require(pluginPath);
          const plugin = this.extractPlugin(pluginModule);

          if (plugin) {
            await this.registerPlugin(plugin);
          } else {
            logger.warn(`Invalid plugin: ${file}`);
          }
        } catch (error) {
          logger.error(`Failed to load plugin ${file}:`, error);
        }
      }

      logger.info(`Loaded ${this.plugins.size} plugins`);
    } catch (error) {
      logger.error('Failed to load plugins:', error);
    }
  }

  private extractPlugin(pluginModule: unknown): Plugin | null {
    const candidate =
      (pluginModule && typeof pluginModule === 'object' && 'default' in pluginModule)
        ? (pluginModule as { default: unknown }).default
        : pluginModule;

    if (!candidate || typeof candidate !== 'object') {
      return null;
    }

    const maybePlugin = candidate as Partial<Plugin>;

    if (
      typeof maybePlugin.name === 'string' &&
      typeof maybePlugin.version === 'string' &&
      Array.isArray(maybePlugin.capabilities) &&
      typeof maybePlugin.hooks === 'object'
    ) {
      return maybePlugin as Plugin;
    }

    return null;
  }

  private async registerPlugin(plugin: Plugin): Promise<void> {
    if (this.plugins.has(plugin.name)) {
      logger.warn(`Plugin ${plugin.name} already registered, skipping`);
      return;
    }

    try {
      if (plugin.initialize) {
        await plugin.initialize();
      }

      this.plugins.set(plugin.name, plugin);
      logger.info(`Plugin registered: ${plugin.name} v${plugin.version}`);
    } catch (error) {
      logger.error(`Failed to initialize plugin ${plugin.name}:`, error);
      this.telemetry?.recordPluginFailure(plugin.name, 'initialize');
    }
  }

  async unloadPlugins(): Promise<void> {
    for (const [name, plugin] of this.plugins) {
      try {
        if (plugin.cleanup) {
          await plugin.cleanup();
        }
        logger.info(`Plugin unloaded: ${name}`);
      } catch (error) {
        logger.error(`Failed to cleanup plugin ${name}:`, error);
        this.telemetry?.recordPluginFailure(name, 'cleanup');
      }
    }

    this.plugins.clear();
  }

  async executeHook(hookName: keyof Plugin['hooks'], payload: unknown): Promise<void> {
    const promises: Promise<void>[] = [];

    for (const plugin of this.plugins.values()) {
      const hook = plugin.hooks[hookName];
      if (hook) {
        promises.push(
          hook(payload).catch((error: unknown) => {
            logger.error(`Plugin ${plugin.name} hook ${hookName} failed:`, error);
            this.telemetry?.recordPluginFailure(plugin.name, hookName as string);
          })
        );
      }
    }

    await Promise.all(promises);
  }

  getPlugin(name: string): Plugin | undefined {
    return this.plugins.get(name);
  }

  getAllPlugins(): Plugin[] {
    return Array.from(this.plugins.values());
  }

  getPluginsByCapability(capability: string): Plugin[] {
    return Array.from(this.plugins.values())
      .filter(plugin => plugin.capabilities.includes(capability));
  }

  async installPlugin(pluginPath: string): Promise<boolean> {
    try {
      const fileName = path.basename(pluginPath);
      const destPath = path.join(this.pluginPath, fileName);

      fs.copyFileSync(pluginPath, destPath);

      const pluginModule = require(destPath);
      const plugin = this.extractPlugin(pluginModule);
      if (plugin) {
        await this.registerPlugin(plugin);
        logger.info(`Plugin installed: ${plugin.name}`);
        return true;
      }

      return false;
    } catch (error) {
      logger.error('Failed to install plugin:', error);
      return false;
    }
  }

  async uninstallPlugin(pluginName: string): Promise<boolean> {
    try {
      const plugin = this.plugins.get(pluginName);
      if (!plugin) {
        return false;
      }

      if (plugin.cleanup) {
        await plugin.cleanup();
      }

      this.plugins.delete(pluginName);

      const pluginFiles = fs.readdirSync(this.pluginPath);
      for (const file of pluginFiles) {
        try {
          const pluginModule = require(path.join(this.pluginPath, file));
          const resolvedPlugin = this.extractPlugin(pluginModule);
          if (resolvedPlugin?.name === pluginName) {
            fs.unlinkSync(path.join(this.pluginPath, file));
            break;
          }
        } catch (error) {
          // ignore errors while removing files
        }
      }

      logger.info(`Plugin uninstalled: ${pluginName}`);
      return true;
    } catch (error) {
      logger.error(`Failed to uninstall plugin ${pluginName}:`, error);
      this.telemetry?.recordPluginFailure(pluginName, 'uninstall');
      return false;
    }
  }

  isHealthy(): boolean {
    return true;
  }
}
