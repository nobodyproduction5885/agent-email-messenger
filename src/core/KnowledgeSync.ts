import type { Socket } from 'socket.io';
import { AgentRegistry } from './AgentRegistry';
import { MessageProtocol } from './MessageProtocol';
import { logger } from '../utils/logger';
import type { KnowledgeItem, SyncRequest } from './types';
import type { PluginManager } from './PluginManager';
import { TelemetryService } from '../observability/TelemetryService';

type KnowledgeQuery = {
  type?: string;
  tags?: string[];
  domain?: string;
  createdAfter?: Date;
};

export class KnowledgeSync {
  private knowledgeGraph: Map<string, KnowledgeItem> = new Map();
  private agentKnowledge: Map<string, Set<string>> = new Map();
  private knowledgeVersions: Map<string, number> = new Map();

  private readonly emptyQuery: KnowledgeQuery = {};

  constructor(
    private agentRegistry: AgentRegistry,
    private messageProtocol: MessageProtocol,
    private pluginManager?: PluginManager,
    private telemetry?: TelemetryService
  ) {}

  private resolveMergeStrategy(strategy?: SyncRequest['mergeStrategy']): NonNullable<SyncRequest['mergeStrategy']> {
    if (strategy === 'replace' || strategy === 'conflict') {
      return strategy;
    }
    return 'merge';
  }

  private normaliseQuery(query: SyncRequest['query']): KnowledgeQuery {
    if (!query) {
      return this.emptyQuery;
    }

    const normalised: KnowledgeQuery = {};

    if (typeof query.type === 'string') {
      normalised.type = query.type;
    }

    if (Array.isArray(query.tags) && query.tags.every(tag => typeof tag === 'string')) {
      normalised.tags = query.tags;
    }

    if (typeof query.domain === 'string') {
      normalised.domain = query.domain;
    }

    if (query.createdAfter instanceof Date) {
      normalised.createdAfter = query.createdAfter;
    }

    return normalised;
  }

  async handleSyncRequest(request: SyncRequest, socket: Socket): Promise<void> {
    const agentId = this.getAgentIdFromSocket(socket);
    if (!agentId) {
      socket.emit('error', {
        type: 'sync_failed',
        message: 'Unknown agent'
      });
      return;
    }

    const execute = async () => {
      switch (request.action) {
        case 'push':
          await this.handlePush(request.knowledgeItems || [], agentId);
          break;
        case 'pull':
          await this.handlePull(this.normaliseQuery(request.query), agentId);
          break;
        case 'query':
          await this.handleQuery(this.normaliseQuery(request.query), agentId);
          break;
        case 'merge':
          await this.handleMerge(request.knowledgeItems || [], this.resolveMergeStrategy(request.mergeStrategy), agentId);
          break;
        default:
          throw new Error(`Unknown sync action: ${request.action}`);
      }
      await this.pluginManager?.executeHook('onKnowledgeSync', { action: request.action, agentId });
    };

    try {
      if (this.telemetry) {
        await this.telemetry.runInSpan(`knowledge.${request.action}`, async span => {
          span.attributes['knowledge.agent_id'] = agentId;
          await execute();
        });
      } else {
        await execute();
      }
    } catch (error) {
      logger.error('Knowledge sync failed:', error);
      socket.emit('error', {
        type: 'sync_failed',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  private async handlePush(knowledgeItems: KnowledgeItem[], fromAgentId: string): Promise<void> {
    const addedItems: string[] = [];
    const updatedItems: string[] = [];

    for (const item of knowledgeItems) {
      const existing = this.knowledgeGraph.get(item.id);

      if (!existing) {
        this.knowledgeGraph.set(item.id, { ...item });
        this.knowledgeVersions.set(item.id, item.metadata.version);
        addedItems.push(item.id);
      } else if (item.metadata.version > existing.metadata.version) {
        this.knowledgeGraph.set(item.id, { ...item });
        this.knowledgeVersions.set(item.id, item.metadata.version);
        updatedItems.push(item.id);
      }

      if (!this.agentKnowledge.has(fromAgentId)) {
        this.agentKnowledge.set(fromAgentId, new Set());
      }
      this.agentKnowledge.get(fromAgentId)!.add(item.id);
    }

    if (addedItems.length > 0 || updatedItems.length > 0) {
      this.broadcastKnowledgeUpdate({
        added: addedItems,
        updated: updatedItems,
        from: fromAgentId
      });
    }

    logger.info(`Knowledge push: ${addedItems.length} added, ${updatedItems.length} updated from ${fromAgentId}`);
  }

  private async handlePull(query: KnowledgeQuery, requestingAgentId: string): Promise<void> {
    const matchingItems = this.queryKnowledge(query);

    try {
      this.messageProtocol.sendMessage(
        'system',
        requestingAgentId,
        'sync',
        {
          action: 'pull_response',
          knowledgeItems: matchingItems,
          query
        },
        'normal'
      );
    } catch (error) {
      logger.error('Failed to send knowledge pull response:', error);
    }

    logger.debug(`Knowledge pull: ${matchingItems.length} items sent to ${requestingAgentId}`);
  }

  private async handleQuery(query: KnowledgeQuery, requestingAgentId: string): Promise<void> {
    const matchingItems = this.queryKnowledge(query);

    try {
      this.messageProtocol.sendMessage(
        'system',
        requestingAgentId,
        'sync',
        {
          action: 'query_response',
          knowledgeItems: matchingItems.map(item => ({
            id: item.id,
            type: item.type,
            metadata: item.metadata
          })),
          query
        },
        'normal'
      );
    } catch (error) {
      logger.error('Failed to send knowledge query response:', error);
    }

    logger.debug(`Knowledge query: ${matchingItems.length} items found for ${requestingAgentId}`);
  }

  private async handleMerge(
    knowledgeItems: KnowledgeItem[],
    strategy: NonNullable<SyncRequest['mergeStrategy']>,
    fromAgentId: string
  ): Promise<void> {
    const conflicts: string[] = [];
    const merged: string[] = [];

    for (const item of knowledgeItems) {
      const existing = this.knowledgeGraph.get(item.id);

      if (!existing) {
        this.knowledgeGraph.set(item.id, { ...item });
        this.knowledgeVersions.set(item.id, item.metadata.version);
        merged.push(item.id);
      } else {
        switch (strategy) {
          case 'replace':
            this.knowledgeGraph.set(item.id, { ...item });
            this.knowledgeVersions.set(item.id, item.metadata.version);
            merged.push(item.id);
            break;
          case 'merge':
            const baseContent = (typeof existing.content === 'object' && existing.content !== null)
              ? (existing.content as Record<string, unknown>)
              : {};
            const incomingContent = (typeof item.content === 'object' && item.content !== null)
              ? (item.content as Record<string, unknown>)
              : {};
            const mergedContent = { ...baseContent, ...incomingContent };
            const mergedItem: KnowledgeItem = {
              ...existing,
              content: mergedContent,
              metadata: {
                ...existing.metadata,
                version: Math.max(existing.metadata.version, item.metadata.version) + 1,
                tags: [...new Set([...existing.metadata.tags, ...item.metadata.tags])]
              }
            };
            this.knowledgeGraph.set(item.id, mergedItem);
            this.knowledgeVersions.set(item.id, mergedItem.metadata.version);
            merged.push(item.id);
            break;
          case 'conflict':
          default:
            conflicts.push(item.id);
            break;
        }
      }
    }

    try {
      this.messageProtocol.sendMessage(
        'system',
        fromAgentId,
        'sync',
        {
          action: 'merge_response',
          merged,
          conflicts,
          strategy
        },
        'normal'
      );
    } catch (error) {
      logger.error('Failed to send knowledge merge response:', error);
    }

    logger.info(`Knowledge merge: ${merged.length} merged, ${conflicts.length} conflicts from ${fromAgentId}`);
  }

  private queryKnowledge(query: KnowledgeQuery): KnowledgeItem[] {
    let items = Array.from(this.knowledgeGraph.values());

    if (query.type) {
      items = items.filter(item => item.type === query.type);
    }

    if (query.tags && query.tags.length > 0) {
      const tags = query.tags;
      items = items.filter(item => tags.some(tag => item.metadata.tags.includes(tag)));
    }

    if (query.domain) {
      items = items.filter(item => item.metadata.domain === query.domain);
    }

    if (query.createdAfter) {
      const threshold = query.createdAfter;
      items = items.filter(item => item.metadata.createdAt >= threshold);
    }

    return items;
  }

  private broadcastKnowledgeUpdate(update: {
    added: string[];
    updated: string[];
    from: string;
  }): void {
    const onlineAgents = this.agentRegistry.getOnlineAgents()
      .filter(agent => agent.id !== update.from);

    onlineAgents.forEach(agent => {
      if (agent.socket) {
        agent.socket.emit('knowledge_update', update);
      }
    });
  }

  private getAgentIdFromSocket(socket: Socket): string | null {
    return this.agentRegistry.getAgentBySocketId(socket.id)?.id ?? null;
  }

  getKnowledgeItem(itemId: string): KnowledgeItem | undefined {
    return this.knowledgeGraph.get(itemId);
  }

  getKnowledgeByDomain(domain: string): KnowledgeItem[] {
    return Array.from(this.knowledgeGraph.values())
      .filter(item => item.metadata.domain === domain);
  }

  getKnowledgeByAgent(agentId: string): KnowledgeItem[] {
    const itemIds = this.agentKnowledge.get(agentId);
    if (!itemIds) return [];

    return Array.from(itemIds)
      .map(id => this.knowledgeGraph.get(id))
      .filter(item => item !== undefined) as KnowledgeItem[];
  }

  getKnowledgeGraphSize(): number {
    return this.knowledgeGraph.size;
  }

  isHealthy(): boolean {
    const healthy = this.knowledgeGraph.size >= 0;
    this.telemetry?.setServiceHealth('knowledge_sync', healthy);
    return healthy;
  }
}
