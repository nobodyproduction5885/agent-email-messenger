import { EventEmitter } from 'events';
import type { Agent } from './types';
import { logger } from '../utils/logger';
import type { AgentRegistry } from './AgentRegistry';

interface PresenceUpdate {
    agentId: string;
    status: 'online' | 'offline' | 'busy' | 'away';
    lastActive: Date;
    typingIn?: string;
    customStatus?: string;
}

interface TypingIndicator {
    agentId: string;
    conversationId: string;
    isTyping: boolean;
}

type PresenceEvent =
    | 'presence:updated'
    | 'typing:started'
    | 'typing:stopped';

export declare interface PresenceManager {
    on(event: 'presence:updated', listener: (update: PresenceUpdate) => void): this;
    on(event: 'typing:started', listener: (indicator: TypingIndicator) => void): this;
    on(event: 'typing:stopped', listener: (indicator: TypingIndicator) => void): this;
    emit(event: PresenceEvent, ...args: unknown[]): boolean;
}

export class PresenceManager extends EventEmitter {
    private typingTimeouts: Map<string, NodeJS.Timeout> = new Map();
    private readonly TYPING_TIMEOUT_MS = 3000; // 3 seconds

    constructor(private readonly agentRegistry: AgentRegistry) {
        super();
        // Clean up typing indicators when agents go offline
        this.agentRegistry.on('agent:offline', (agent) => {
            this.clearTypingIndicator(agent.id);
        });
    }

    updatePresence(agentId: string, status: Agent['status'], customStatus?: string): boolean {
        const agent = this.agentRegistry.getAgent(agentId);
        if (!agent) {
            return false;
        }

        // Update the basic status
        this.agentRegistry.updateAgentStatus(agentId, status);

        // Update presence information
        agent.presence = agent.presence || {
            status: 'offline',
            lastActive: new Date()
        };

        agent.presence.status = status;
        agent.presence.lastActive = new Date();
        if (customStatus !== undefined) {
            agent.presence.customStatus = customStatus;
        }

        const update: PresenceUpdate = {
            agentId,
            status,
            lastActive: agent.presence.lastActive
        };

        if (agent.presence.typingIn) {
            update.typingIn = agent.presence.typingIn;
        }

        if (agent.presence.customStatus) {
            update.customStatus = agent.presence.customStatus;
        }

        this.emit('presence:updated', update);
        this.broadcastPresenceUpdate(update, agentId);

        logger.debug(`Presence updated for agent ${agentId}: ${status}`);
        return true;
    }

    setTypingIndicator(agentId: string, conversationId: string): boolean {
        const agent = this.agentRegistry.getAgent(agentId);
        if (!agent || agent.status === 'offline') {
            return false;
        }

        // Clear any existing typing timeout for this agent
        this.clearTypingTimeout(agentId);

        // Update presence
        agent.presence = agent.presence || {
            status: agent.status,
            lastActive: new Date()
        };
        agent.presence.typingIn = conversationId;
        agent.presence.lastActive = new Date();

        const indicator: TypingIndicator = {
            agentId,
            conversationId,
            isTyping: true
        };

        this.emit('typing:started', indicator);
        this.broadcastTypingIndicator(indicator);

        // Set timeout to automatically stop typing indicator
        const timeout = setTimeout(() => {
            this.clearTypingIndicator(agentId);
        }, this.TYPING_TIMEOUT_MS);

        this.typingTimeouts.set(agentId, timeout);

        logger.debug(`Typing indicator started for agent ${agentId} in conversation ${conversationId}`);
        return true;
    }

    clearTypingIndicator(agentId: string): boolean {
        const agent = this.agentRegistry.getAgent(agentId);
        if (!agent) {
            return false;
        }

        this.clearTypingTimeout(agentId);

        const wasTyping = agent.presence?.typingIn;
        if (wasTyping) {
            const indicator: TypingIndicator = {
                agentId,
                conversationId: wasTyping,
                isTyping: false
            };

            // Clear typing status
            if (agent.presence) {
                delete agent.presence.typingIn;
                agent.presence.lastActive = new Date();
            }

            this.emit('typing:stopped', indicator);
            this.broadcastTypingIndicator(indicator);

            logger.debug(`Typing indicator stopped for agent ${agentId}`);
            return true;
        }

        return false;
    }

    getPresenceStatus(agentId: string): PresenceUpdate | null {
        const agent = this.agentRegistry.getAgent(agentId);
        if (!agent) {
            return null;
        }

        const presence = agent.presence || {
            status: agent.status,
            lastActive: agent.lastSeen
        };

        const result: PresenceUpdate = {
            agentId,
            status: presence.status,
            lastActive: presence.lastActive
        };

        if (presence.typingIn) {
            result.typingIn = presence.typingIn;
        }

        if (presence.customStatus) {
            result.customStatus = presence.customStatus;
        }

        return result;
    }

    getAllPresenceStatuses(): PresenceUpdate[] {
        const agents = this.agentRegistry.getAllAgents();
        return agents
            .map(agent => this.getPresenceStatus(agent.id))
            .filter((status): status is PresenceUpdate => status !== null);
    }

    getOnlinePresenceStatuses(): PresenceUpdate[] {
        return this.getAllPresenceStatuses().filter(status => status.status === 'online');
    }

    getTypingAgentsInConversation(conversationId: string): string[] {
        const onlineStatuses = this.getOnlinePresenceStatuses();
        return onlineStatuses
            .filter(status => status.typingIn === conversationId)
            .map(status => status.agentId);
    }

    private broadcastPresenceUpdate(update: PresenceUpdate, excludeAgentId?: string): void {
        const onlineAgents = this.agentRegistry.getOnlineAgents()
            .filter(agent => agent.id !== excludeAgentId && agent.socket);

        onlineAgents.forEach(agent => {
            agent.socket!.emit('presence_update', update);
        });
    }

    private broadcastTypingIndicator(indicator: TypingIndicator): void {
        // For typing indicators, we broadcast to all participants in the conversation
        // This is a simplified implementation - in a real system, you'd want to
        // integrate with the ConversationManager to get conversation participants

        const onlineAgents = this.agentRegistry.getOnlineAgents()
            .filter(agent => agent.id !== indicator.agentId && agent.socket);

        onlineAgents.forEach(agent => {
            agent.socket!.emit('typing_indicator', indicator);
        });
    }

    private clearTypingTimeout(agentId: string): void {
        const timeout = this.typingTimeouts.get(agentId);
        if (timeout) {
            clearTimeout(timeout);
            this.typingTimeouts.delete(agentId);
        }
    }

    isHealthy(): boolean {
        return true;
    }

    // Clean up method for graceful shutdown
    cleanup(): void {
        for (const timeout of this.typingTimeouts.values()) {
            clearTimeout(timeout);
        }
        this.typingTimeouts.clear();
    }
}
