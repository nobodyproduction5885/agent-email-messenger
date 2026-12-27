import crypto from 'crypto';
import { performance } from 'node:perf_hooks';
import type { Socket } from 'socket.io';
import { AgentRegistry } from './AgentRegistry';
import { SecurityManager } from './SecurityManager';
import { logger } from '../utils/logger';
import type {
  Agent,
  Message,
  MessageEnvelope,
  MessagePriority,
  MessageType,
  EncryptedPayload
} from './types';
import type { MonitoringService } from './MonitoringService';
import type { PluginManager } from './PluginManager';
import { TelemetryService } from '../observability/TelemetryService';
import type { ConversationManager } from './ConversationManager';
import type { CommunicationPreferencesManager } from './CommunicationPreferencesManager';
import type { ErrorRecoveryManager } from './ErrorRecoveryManager';
import type { MessageRouter } from './MessageRouter';

interface QueuedMessage {
  message: Message;
  expiresAt?: number | undefined;
}

export class MessageProtocol {
  private readonly messageQueue: Map<string, QueuedMessage[]> = new Map();
  private readonly deliveredMessages: Map<string, number> = new Map();
  private static readonly VALID_PRIORITIES: readonly MessagePriority[] = ['low', 'normal', 'high', 'urgent'];
  private static readonly VALID_TYPES: readonly MessageType[] = ['direct', 'broadcast', 'task', 'sync', 'control'];
  private static readonly MAX_TTL_SECONDS = 60 * 60;

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly securityManager: SecurityManager,
    private readonly monitoringService?: MonitoringService,
    private readonly pluginManager?: PluginManager,
    private readonly telemetry?: TelemetryService,
    private readonly conversationManager?: ConversationManager,
    private readonly communicationPreferencesManager?: CommunicationPreferencesManager,
    private readonly errorRecoveryManager?: ErrorRecoveryManager,
    private readonly messageRouter?: MessageRouter
  ) {
    this.agentRegistry.on('agent:online', agent => this.flushQueueForAgent(agent.id));
    this.ensureSystemIdentity();
  }

  async handleMessage(envelope: MessageEnvelope, socket?: Socket): Promise<void> {
    const spanName = `message.handle.${envelope.message.type}`;
    const start = performance.now();
    const process = async () => {
      const { message } = envelope;
      if (!this.validateMessage(message)) {
        throw new Error('Invalid message format');
      }

      const isSystemMessage = message.from === 'system';
      const sender = isSystemMessage ? undefined : this.agentRegistry.getAgent(message.from);
      if (!isSystemMessage && !sender) {
        throw new Error('Unknown sender');
      }

      if (socket && !isSystemMessage) {
        const socketAgent = this.agentRegistry.getAgentBySocketId(socket.id);
        if (!socketAgent || socketAgent.id !== message.from) {
          throw new Error('Sender socket does not match agent');
        }
      }

      const signature = (message.signature ?? '').trim();
      const hasSignature = signature.length > 0;
      const requiresSignature = !socket || isSystemMessage;

      if (requiresSignature) {
        if (!hasSignature) {
          throw new Error('Missing message signature');
        }
        if (!this.verifySignature(message)) {
          throw new Error('Invalid message signature');
        }
      } else if (hasSignature && !this.verifySignature(message)) {
        throw new Error('Invalid message signature');
      }

      if (this.deliveredMessages.has(message.id)) {
        logger.debug(`Duplicate message ignored: ${message.id}`);
        return;
      }

      // Add message to conversation tracking
      this.conversationManager?.addMessageToConversation(message);

      await this.routeMessage(message);
      this.markDelivered(message.id);

      await this.pluginManager?.executeHook('onMessage', message);
      this.monitoringService?.recordEvent('message_processed', {
        from: message.from,
        to: message.to,
        type: message.type,
        priority: message.priority
      });
    };

    const telemetryService: TelemetryService | undefined = this.telemetry;
    if (telemetryService) {
      await telemetryService.runInSpan(spanName, async span => {
        span.attributes['message.from'] = envelope.message.from;
        span.attributes['message.to'] = envelope.message.to;
        span.attributes['message.type'] = envelope.message.type;
        span.attributes['message.priority'] = envelope.message.priority;
        try {
          await process();
          const duration = performance.now() - start;
          telemetryService.recordMessageProcessing({
            type: envelope.message.type,
            priority: envelope.message.priority,
            status: 'success',
            durationMs: duration
          });
        } catch (error) {
          const duration = performance.now() - start;
          telemetryService.recordMessageProcessing({
            type: envelope.message.type,
            priority: envelope.message.priority,
            status: 'error',
            durationMs: duration
          });
          throw error;
        }
      });
      return;
    }

    try {
      await process();
      const duration = performance.now() - start;
      this.telemetry?.recordMessageProcessing({
        type: envelope.message.type,
        priority: envelope.message.priority,
        status: 'success',
        durationMs: duration
      });
    } catch (error) {
      const duration = performance.now() - start;
      this.telemetry?.recordMessageProcessing({
        type: envelope.message.type,
        priority: envelope.message.priority,
        status: 'error',
        durationMs: duration
      });
      logger.error('Message handling failed:', error);
      socket?.emit('error', {
        type: 'message_processing_failed',
        message: error instanceof Error ? error.message : 'Unknown error'
      });
      throw error;
    }
  }

  sendMessage(
    from: string,
    to: string,
    type: MessageType,
    payload: unknown,
    priority: MessagePriority = 'normal',
    ttl?: number
  ): string {
    const isSystemMessage = from === 'system';
    if (!isSystemMessage) {
      const sender = this.agentRegistry.getAgent(from);
      if (!sender) {
        throw new Error(`Unknown sender: ${from}`);
      }
    }

    const safePriority = MessageProtocol.VALID_PRIORITIES.includes(priority) ? priority : 'normal';
    const boundedTtl = typeof ttl === 'number'
      ? Math.max(0, Math.min(ttl, MessageProtocol.MAX_TTL_SECONDS))
      : undefined;

    const message: Message = {
      id: this.generateMessageId(),
      from,
      to,
      type,
      payload,
      timestamp: Date.now(),
      signature: '',
      priority: safePriority,
      ttl: boundedTtl
    };

    const signaturePayload = this.createSignaturePayload(message);
    message.signature = this.securityManager.signMessage(from, signaturePayload);

    setImmediate(() => {
      void this.handleMessage({
        message,
        encrypted: false,
        routing: { hops: [from] }
      }).catch(err => {
        logger.error('Failed to process queued message', err);
      });
    });

    return message.id;
  }

  getMessageQueueLength(): number {
    let total = 0;
    for (const queue of this.messageQueue.values()) {
      total += queue.length;
    }
    return total;
  }

  getDeliveredMessageCount(): number {
    return this.deliveredMessages.size;
  }

  isHealthy(): boolean {
    const healthy = this.getMessageQueueLength() < 1000;
    this.telemetry?.setServiceHealth('message_protocol', healthy);
    return healthy;
  }

  private async routeMessage(message: Message): Promise<void> {
    if (message.type === 'broadcast') {
      await this.handleBroadcast(message);
      return;
    }

    // Use intelligent routing if router is available
    if (this.messageRouter) {
      try {
        const recipients = await this.messageRouter.routeMessage(message);

        for (const recipient of recipients) {
          // Check recipient preferences before delivering
          if (!this.shouldDeliverMessage(message, recipient.id)) {
            logger.debug(`Message ${message.id} filtered by recipient preferences for ${recipient.id}`);
            this.monitoringService?.recordEvent('message_filtered', {
              messageId: message.id,
              recipient: recipient.id,
              reason: 'preferences'
            });
            continue;
          }

          // Use circuit breaker for message delivery
          const circuitKey = `message_delivery_${recipient.id}`;
          try {
            if (this.errorRecoveryManager) {
              await this.errorRecoveryManager.executeWithCircuitBreaker(
                circuitKey,
                async () => {
                  this.deliverOrQueueMessage(message, recipient);
                },
                3, // failure threshold
                30000 // recovery timeout (30 seconds)
              );
            } else {
              this.deliverOrQueueMessage(message, recipient);
            }
          } catch (error) {
            // Circuit breaker open or delivery failed - handle with router failover
            if (this.messageRouter) {
              try {
                await this.messageRouter.handleRouteFailure(message, [recipient], error instanceof Error ? error : new Error(String(error)));
              } catch (failoverError) {
                // Schedule for retry if failover also fails
                if (this.errorRecoveryManager) {
                  await this.errorRecoveryManager.scheduleRetry(
                    `message_${message.id}_${recipient.id}`,
                    'message',
                    async () => {
                      const currentRecipient = this.agentRegistry.getAgent(recipient.id);
                      if (!currentRecipient) {
                        throw new Error(`Recipient no longer exists: ${recipient.id}`);
                      }

                      if (currentRecipient.status === 'online' && currentRecipient.socket) {
                        this.deliverMessage(currentRecipient, message);
                      } else {
                        throw new Error(`Recipient still offline: ${recipient.id}`);
                      }
                    },
                    {
                      messageId: message.id,
                      recipientId: recipient.id,
                      originalError: error instanceof Error ? error.message : String(error)
                    }
                  );
                } else {
                  // Fallback to simple queuing
                  this.queueMessage(message);
                }
              }
            }
          }
        }
      } catch (routingError) {
        // If intelligent routing fails, fall back to simple routing
        logger.warn(`Intelligent routing failed for message ${message.id}, falling back to simple routing:`, routingError);
        await this.fallbackRouteMessage(message);
      }
    } else {
      // No router available, use simple routing
      await this.fallbackRouteMessage(message);
    }
  }

  private async fallbackRouteMessage(message: Message): Promise<void> {
    const recipient = this.agentRegistry.getAgent(message.to);
    if (!recipient) {
      throw new Error(`Recipient not found: ${message.to}`);
    }

    // Check recipient preferences before routing
    if (!this.shouldDeliverMessage(message, recipient.id)) {
      logger.debug(`Message ${message.id} filtered by recipient preferences`);
      this.monitoringService?.recordEvent('message_filtered', {
        messageId: message.id,
        recipient: message.to,
        reason: 'preferences'
      });
      return;
    }

    // Use circuit breaker for message delivery
    const circuitKey = `message_delivery_${recipient.id}`;
    try {
      if (this.errorRecoveryManager) {
        await this.errorRecoveryManager.executeWithCircuitBreaker(
          circuitKey,
          async () => {
            this.deliverOrQueueMessage(message, recipient);
          },
          3, // failure threshold
          30000 // recovery timeout (30 seconds)
        );
      } else {
        this.deliverOrQueueMessage(message, recipient);
      }
    } catch (error) {
      // Circuit breaker open or delivery failed - schedule for retry
      if (this.errorRecoveryManager) {
        await this.errorRecoveryManager.scheduleRetry(
          `message_${message.id}`,
          'message',
          async () => {
            const currentRecipient = this.agentRegistry.getAgent(message.to);
            if (!currentRecipient) {
              throw new Error(`Recipient no longer exists: ${message.to}`);
            }

            if (currentRecipient.status === 'online' && currentRecipient.socket) {
              this.deliverMessage(currentRecipient, message);
            } else {
              throw new Error(`Recipient still offline: ${message.to}`);
            }
          },
          {
            messageId: message.id,
            recipientId: message.to,
            originalError: error instanceof Error ? error.message : String(error)
          }
        );
      } else {
        // Fallback to simple queuing
        this.queueMessage(message);
      }
    }
  }

  private async handleBroadcast(message: Message): Promise<void> {
    const onlineAgents = this.agentRegistry
      .getOnlineAgents()
      .filter(agent => agent.id !== message.from);

    const envelope: MessageEnvelope = {
      message,
      encrypted: false,
      routing: { hops: [message.from] }
    };

    for (const agent of onlineAgents) {
      agent.socket?.emit('message', envelope);
    }

    logger.debug(`Broadcast message sent to ${onlineAgents.length} agents`);
  }

  private deliverOrQueueMessage(message: Message, recipient: Agent): void {
    if (recipient.status === 'online' && recipient.socket) {
      this.deliverMessage(recipient, message);
      return;
    }

    this.queueMessage(message);
    logger.info(`Recipient offline, queued message ${message.id} for ${recipient.name}`);
    this.monitoringService?.recordEvent('message_queued', {
      messageId: message.id,
      recipient: recipient.id
    });
  }

  private deliverMessage(recipient: Agent, message: Message): void {
    const sanitizedMessage: Message = {
      ...message,
      payload: null
    };

    let encryptedPayload: EncryptedPayload | undefined;
    try {
      encryptedPayload = this.securityManager.encryptForAgent(recipient.id, JSON.stringify(message.payload ?? null));
    } catch (error) {
      logger.error('Failed to encrypt message payload:', error);
      encryptedPayload = undefined;
    }

    const envelope: MessageEnvelope = {
      message: sanitizedMessage,
      encrypted: true,
      routing: { hops: [message.from, recipient.id] },
      encryptedPayload
    };

    recipient.socket?.emit('message', envelope);
  }

  private queueMessage(message: Message): void {
    const queue = this.messageQueue.get(message.to) ?? [];
    const expiresAt = message.ttl ? Date.now() + message.ttl * 1000 : undefined;
    queue.push({ message, expiresAt });
    this.messageQueue.set(message.to, queue);
    const telemetry = this.telemetry;
    if (telemetry) {
      telemetry.recordMessageProcessing({
        type: message.type,
        priority: message.priority,
        status: 'success'
      });
    }
  }

  private flushQueueForAgent(agentId: string): void {
    const queue = this.messageQueue.get(agentId);
    if (!queue || queue.length === 0) {
      return;
    }

    const agent = this.agentRegistry.getAgent(agentId);
    if (!agent || !agent.socket) {
      return;
    }

    const now = Date.now();

    for (const entry of queue) {
      if (entry.expiresAt && entry.expiresAt < now) {
        logger.warn(`Expired message dropped for agent ${agentId}`);
        this.monitoringService?.recordEvent('message_expired', {
          agentId,
          messageId: entry.message.id
        });
        continue;
      }

      this.deliverMessage(agent, entry.message);
    }

    this.messageQueue.delete(agentId);
  }

  private shouldDeliverMessage(message: Message, recipientId: string): boolean {
    // If no preferences manager is configured, deliver all messages
    if (!this.communicationPreferencesManager) {
      return true;
    }

    const preferences = this.communicationPreferencesManager.getPreferences(recipientId);

    // Check if agent auto-accepts messages
    if (!preferences.autoAcceptMessages) {
      return false;
    }

    // Check message priority threshold
    const priorityLevels: Record<string, number> = { low: 0, normal: 1, medium: 1, high: 2, urgent: 3 };
    const messagePriorityLevel = priorityLevels[message.priority] ?? 1; // default to normal
    const thresholdLevel = priorityLevels[preferences.messagePriorityThreshold] ?? 1; // default to normal

    if (messagePriorityLevel < thresholdLevel) {
      return false;
    }

    // Check quiet hours
    if (this.communicationPreferencesManager.isQuietHours(recipientId)) {
      return false;
    }

    // Check notification preferences for different message types
    if (message.type === 'direct' && !preferences.notifyOnMessage) {
      return false;
    }

    // For broadcast messages, check if they should be notified
    if (message.type === 'broadcast' && !preferences.notifyOnGroupActivity) {
      return false;
    }

    return true;
  }

  private markDelivered(messageId: string): void {
    this.deliveredMessages.set(messageId, Date.now());
    if (this.deliveredMessages.size > 10000) {
      const entries = [...this.deliveredMessages.entries()].sort((a, b) => a[1] - b[1]);
      for (const [id] of entries.slice(0, entries.length - 1000)) {
        this.deliveredMessages.delete(id);
      }
    }
  }

  private ensureSystemIdentity(): void {
    try {
      this.securityManager.signMessage('system', 'bootstrap');
    } catch (error) {
      logger.debug('Registering system credentials for message protocol', error instanceof Error ? { message: error.message } : undefined);
      this.securityManager.registerAgentCredentials('system', 'system');
    }
  }

  private generateMessageId(): string {
    return crypto.randomUUID();
  }

  private createSignaturePayload(message: Message): string {
    const { id, signature, ...rest } = message;
    return JSON.stringify(rest);
  }

  private validateMessage(message: Message): boolean {
    if (!MessageProtocol.VALID_TYPES.includes(message.type)) {
      return false;
    }

    if (!MessageProtocol.VALID_PRIORITIES.includes(message.priority)) {
      return false;
    }

    if (typeof message.from !== 'string' || typeof message.to !== 'string') {
      return false;
    }

    return true;
  }

  private verifySignature(message: Message): boolean {
    const payload = this.createSignaturePayload(message);
    return this.securityManager.verifyMessageSignature(message.from, payload, message.signature);
  }
}
