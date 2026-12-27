import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import type { Agent, Message } from './types';
import { logger } from '../utils/logger';
import type { AgentRegistry } from './AgentRegistry';
import { MessageHistoryStore } from './MessageHistoryStore';
import type { CommunicationTemplates } from './CommunicationTemplates';

interface Conversation {
    id: string;
    title?: string;
    type: 'direct' | 'group' | 'broadcast';
    participants: string[];
    participantRoles: Map<string, 'admin' | 'moderator' | 'member'>;
    createdAt: Date;
    updatedAt: Date;
    lastMessageAt: Date;
    messageCount: number;
    status: 'active' | 'archived' | 'closed';
    metadata: Record<string, unknown>;
    settings: {
        isPublic: boolean;
        allowInvites: boolean;
        maxParticipants?: number;
        topic?: string;
        description?: string;
    };
}

interface ConversationContext {
    conversationId: string;
    recentMessages: Message[];
    participants: Agent[];
    summary?: string;
}

type ConversationEvent =
    | 'conversation:created'
    | 'conversation:updated'
    | 'conversation:archived'
    | 'participant:added'
    | 'participant:removed'
    | 'participant:role_changed'
    | 'settings:updated'
    | 'message:added';

export declare interface ConversationManager {
    on(event: 'conversation:created', listener: (conversation: Conversation) => void): this;
    on(event: 'conversation:updated', listener: (conversation: Conversation) => void): this;
    on(event: 'conversation:archived', listener: (conversation: Conversation) => void): this;
    on(event: 'participant:added', listener: (conversationId: string, agentId: string) => void): this;
    on(event: 'participant:removed', listener: (conversationId: string, agentId: string) => void): this;
    on(event: 'participant:role_changed', listener: (conversationId: string, agentId: string, newRole: string) => void): this;
    on(event: 'settings:updated', listener: (conversationId: string, settings: Conversation['settings']) => void): this;
    on(event: 'message:added', listener: (conversationId: string, message: Message) => void): this;
    emit(event: ConversationEvent, ...args: unknown[]): boolean;
}

export class ConversationManager extends EventEmitter {
    private conversations: Map<string, Conversation> = new Map();
    private conversationMessages: Map<string, Message[]> = new Map();
    private readonly maxMessagesPerConversation = 100;
    private readonly maxRecentMessages = 10;

    constructor(
        private readonly agentRegistry: AgentRegistry,
        private readonly messageHistoryStore?: MessageHistoryStore,
        private readonly communicationTemplates?: CommunicationTemplates
    ) {
        super();
    }

    createConversation(
        initiatorId: string,
        title?: string,
        initialParticipants: string[] = [],
        type: 'direct' | 'group' | 'broadcast' = 'direct'
    ): string {
        const conversationId = uuidv4();
        const participants = [initiatorId, ...initialParticipants].filter(
            (id, index, arr) => arr.indexOf(id) === index // deduplicate
        );

        const participantRoles = new Map<string, 'admin' | 'moderator' | 'member'>();
        participants.forEach(id => {
            participantRoles.set(id, id === initiatorId ? 'admin' : 'member');
        });

        const conversation: Conversation = {
            id: conversationId,
            type,
            participants,
            participantRoles,
            createdAt: new Date(),
            updatedAt: new Date(),
            lastMessageAt: new Date(),
            messageCount: 0,
            status: 'active',
            metadata: {},
            settings: {
                isPublic: type === 'broadcast',
                allowInvites: type !== 'direct',
                ...(type === 'direct' && { maxParticipants: 2 })
            }
        };

        if (title) {
            conversation.title = title;
        }

        this.conversations.set(conversationId, conversation);
        this.conversationMessages.set(conversationId, []);

        logger.info(`Conversation created: ${conversationId} by ${initiatorId} (type: ${type})`);
        this.emit('conversation:created', conversation);

        return conversationId;
    }

    addMessageToConversation(message: Message): void {
        let conversationId = message.conversationId;

        // If no conversation ID, this might be the start of a new conversation
        if (!conversationId) {
            if (message.type === 'direct') {
                // For direct messages, create a direct conversation between sender and receiver
                conversationId = this.createConversation(message.from, undefined, [message.to], 'direct');
            } else if (message.type === 'broadcast') {
                // For broadcasts, create a broadcast conversation with all online agents
                const onlineAgents = this.agentRegistry.getOnlineAgents().map(a => a.id);
                conversationId = this.createConversation(message.from, 'Broadcast Discussion', onlineAgents, 'broadcast');
            } else {
                // For other message types, don't create conversations automatically
                return;
            }
            // Update the message with the conversation ID
            message.conversationId = conversationId;
        }

        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            logger.warn(`Conversation not found: ${conversationId}`);
            return;
        }

        // Update conversation participants if needed
        if (message.threadParticipants) {
            this.updateConversationParticipants(conversationId, message.threadParticipants);
        }

        // Add message to conversation
        const messages = this.conversationMessages.get(conversationId) || [];
        messages.push(message);

        // Keep only the most recent messages in memory
        if (messages.length > this.maxMessagesPerConversation) {
            messages.splice(0, messages.length - this.maxMessagesPerConversation);
        }

        this.conversationMessages.set(conversationId, messages);

        // Persist message to history store if available
        if (this.messageHistoryStore) {
            void this.messageHistoryStore.saveMessage(conversationId, message).catch(error => {
                logger.error(`Failed to persist message for conversation ${conversationId}`, error);
            });
        }

        // Update conversation metadata
        conversation.messageCount++;
        conversation.lastMessageAt = new Date();
        conversation.updatedAt = new Date();

        this.emit('message:added', conversationId, message);
        this.emit('conversation:updated', conversation);
    }

    getConversation(conversationId: string): Conversation | undefined {
        return this.conversations.get(conversationId);
    }

    getConversationMessages(conversationId: string, limit?: number): Message[] {
        const messages = this.conversationMessages.get(conversationId) || [];
        const actualLimit = limit || this.maxRecentMessages;
        return messages.slice(-actualLimit);
    }

    async getConversationMessageHistory(conversationId: string, limit?: number, beforeTimestamp?: number): Promise<Message[]> {
        if (!this.messageHistoryStore) {
            return this.getConversationMessages(conversationId, limit);
        }

        try {
            const historyMessages = await this.messageHistoryStore.getMessageHistory(conversationId, limit, beforeTimestamp);
            return historyMessages;
        } catch (error) {
            logger.error(`Failed to load message history for conversation ${conversationId}`, error);
            return this.getConversationMessages(conversationId, limit);
        }
    }

    async searchConversationMessages(conversationId: string, query: string, limit = 20): Promise<Message[]> {
        if (!this.messageHistoryStore) {
            // Fallback to in-memory search
            const messages = this.getConversationMessages(conversationId, 1000);
            const lowercaseQuery = query.toLowerCase();
            return messages.filter(message => {
                const payloadStr = JSON.stringify(message.payload).toLowerCase();
                return payloadStr.includes(lowercaseQuery);
            }).slice(0, limit);
        }

        return this.messageHistoryStore.searchMessages(conversationId, query, limit);
    }

    getConversationContext(conversationId: string): ConversationContext | null {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return null;
        }

        const recentMessages = this.getConversationMessages(conversationId);
        const participants = conversation.participants
            .map(id => this.agentRegistry.getAgent(id))
            .filter((agent): agent is NonNullable<typeof agent> => Boolean(agent));

        return {
            conversationId,
            recentMessages,
            participants,
            summary: this.generateConversationSummary(conversation, recentMessages)
        };
    }

    addParticipant(conversationId: string, agentId: string, inviterId?: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Check if inviter has permission to add participants
        if (inviterId && !this.canManageParticipants(conversationId, inviterId)) {
            logger.warn(`Agent ${inviterId} does not have permission to add participants to conversation ${conversationId}`);
            return false;
        }

        // Check participant limit for direct conversations
        if (conversation.type === 'direct' && conversation.participants.length >= 2) {
            logger.warn(`Cannot add participant to direct conversation ${conversationId}`);
            return false;
        }

        // Check max participants setting
        if (conversation.settings.maxParticipants && conversation.participants.length >= conversation.settings.maxParticipants) {
            logger.warn(`Conversation ${conversationId} has reached maximum participants`);
            return false;
        }

        if (conversation.participants.includes(agentId)) {
            return true; // Already a participant
        }

        conversation.participants.push(agentId);
        conversation.participantRoles.set(agentId, 'member');
        conversation.updatedAt = new Date();

        this.emit('participant:added', conversationId, agentId);
        this.emit('conversation:updated', conversation);

        logger.info(`Agent ${agentId} added to conversation ${conversationId}`);
        return true;
    }

    removeParticipant(conversationId: string, agentId: string, removerId?: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Check if remover has permission to remove participants
        if (removerId && !this.canManageParticipants(conversationId, removerId)) {
            logger.warn(`Agent ${removerId} does not have permission to remove participants from conversation ${conversationId}`);
            return false;
        }

        // Cannot remove the last admin
        const adminCount = Array.from(conversation.participantRoles.values()).filter(role => role === 'admin').length;
        if (conversation.participantRoles.get(agentId) === 'admin' && adminCount <= 1) {
            logger.warn(`Cannot remove the last admin from conversation ${conversationId}`);
            return false;
        }

        const index = conversation.participants.indexOf(agentId);
        if (index === -1) {
            return false;
        }

        conversation.participants.splice(index, 1);
        conversation.participantRoles.delete(agentId);
        conversation.updatedAt = new Date();

        this.emit('participant:removed', conversationId, agentId);
        this.emit('conversation:updated', conversation);

        logger.info(`Agent ${agentId} removed from conversation ${conversationId}`);
        return true;
    }

    updateParticipantRole(conversationId: string, agentId: string, newRole: 'admin' | 'moderator' | 'member', updaterId: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Only admins can change roles
        if (!this.isAdmin(conversationId, updaterId)) {
            logger.warn(`Agent ${updaterId} does not have permission to change roles in conversation ${conversationId}`);
            return false;
        }

        if (!conversation.participants.includes(agentId)) {
            return false;
        }

        conversation.participantRoles.set(agentId, newRole);
        conversation.updatedAt = new Date();

        this.emit('participant:role_changed', conversationId, agentId, newRole);
        this.emit('conversation:updated', conversation);
        logger.info(`Agent ${agentId} role updated to ${newRole} in conversation ${conversationId}`);
        return true;
    }

    updateConversationSettings(conversationId: string, settings: Partial<Conversation['settings']>, updaterId: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Only admins can change settings
        if (!this.isAdmin(conversationId, updaterId)) {
            logger.warn(`Agent ${updaterId} does not have permission to change settings in conversation ${conversationId}`);
            return false;
        }

        conversation.settings = { ...conversation.settings, ...settings };
        conversation.updatedAt = new Date();

        this.emit('settings:updated', conversationId, conversation.settings);
        this.emit('conversation:updated', conversation);
        logger.info(`Conversation ${conversationId} settings updated`);
        return true;
    }

    inviteToConversation(conversationId: string, inviterId: string, inviteeId: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Check if inviter can invite participants
        if (!conversation.settings.allowInvites && !this.canManageParticipants(conversationId, inviterId)) {
            logger.warn(`Agent ${inviterId} does not have permission to invite to conversation ${conversationId}`);
            return false;
        }

        // For now, just add the participant directly
        // In a more sophisticated implementation, this could send an invitation that needs to be accepted
        return this.addParticipant(conversationId, inviteeId, inviterId);
    }

    leaveConversation(conversationId: string, agentId: string): boolean {
        return this.removeParticipant(conversationId, agentId, agentId);
    }

    getParticipantRole(conversationId: string, agentId: string): 'admin' | 'moderator' | 'member' | null {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return null;
        }
        return conversation.participantRoles.get(agentId) || null;
    }

    canManageParticipants(conversationId: string, agentId: string): boolean {
        const role = this.getParticipantRole(conversationId, agentId);
        return role === 'admin' || role === 'moderator';
    }

    isAdmin(conversationId: string, agentId: string): boolean {
        return this.getParticipantRole(conversationId, agentId) === 'admin';
    }

    getGroupConversations(): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(conv => conv.type === 'group')
            .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    }

    getPublicConversations(): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(conv => conv.settings.isPublic)
            .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    }

    updateConversationParticipants(conversationId: string, participants: string[]): void {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return;
        }

        const newParticipants = [...new Set([...conversation.participants, ...participants])];
        if (newParticipants.length !== conversation.participants.length) {
            conversation.participants = newParticipants;
            conversation.updatedAt = new Date();
            this.emit('conversation:updated', conversation);
        }
    }

    archiveConversation(conversationId: string): boolean {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        conversation.status = 'archived';
        conversation.updatedAt = new Date();

        // Clean up in-memory messages for archived conversations
        this.conversationMessages.delete(conversationId);

        this.emit('conversation:archived', conversation);
        logger.info(`Conversation archived: ${conversationId}`);
        return true;
    }

    async deleteConversation(conversationId: string): Promise<boolean> {
        const conversation = this.conversations.get(conversationId);
        if (!conversation) {
            return false;
        }

        // Remove from memory
        this.conversations.delete(conversationId);
        this.conversationMessages.delete(conversationId);

        // Remove from persistent storage
        if (this.messageHistoryStore) {
            try {
                await this.messageHistoryStore.deleteConversationHistory(conversationId);
            } catch (error) {
                logger.error(`Failed to delete message history for conversation ${conversationId}`, error);
            }
        }

        logger.info(`Conversation deleted: ${conversationId}`);
        return true;
    }

    getAgentConversations(agentId: string): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(conv => conv.participants.includes(agentId))
            .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    }

    getActiveConversations(): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(conv => conv.status === 'active')
            .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    }

    private generateConversationSummary(conversation: Conversation, messages: Message[]): string {
        if (messages.length === 0) {
            return 'Empty conversation';
        }

        const participantNames = conversation.participants
            .map(id => this.agentRegistry.getAgent(id)?.name || id)
            .join(', ');

        const lastMessage = messages[messages.length - 1];
        if (!lastMessage) {
            return `${conversation.messageCount} messages between ${participantNames}`;
        }

        const timeAgo = Math.floor((Date.now() - lastMessage.timestamp) / 1000 / 60); // minutes ago

        let summary = '';
        switch (conversation.type) {
            case 'direct':
                summary = `${conversation.messageCount} messages, last activity ${timeAgo} minutes ago`;
                break;
            case 'group':
                summary = `${conversation.messageCount} messages in group with ${conversation.participants.length} participants, last activity ${timeAgo} minutes ago`;
                break;
            case 'broadcast':
                summary = `${conversation.messageCount} broadcast messages, last activity ${timeAgo} minutes ago`;
                break;
        }

        if (conversation.title) {
            summary = `${conversation.title}: ${summary}`;
        }

        return summary;
    }

    createGroupConversation(
        creatorId: string,
        title: string,
        initialParticipants: string[] = [],
        settings?: Partial<Conversation['settings']>
    ): string {
        const conversationId = this.createConversation(creatorId, title, initialParticipants, 'group');

        if (settings) {
            const conversation = this.conversations.get(conversationId);
            if (conversation) {
                conversation.settings = { ...conversation.settings, ...settings };
            }
        }

        return conversationId;
    }

    createDirectConversation(participant1: string, participant2: string): string {
        // Check if a direct conversation already exists between these participants
        const existingConversation = Array.from(this.conversations.values())
            .find(conv =>
                conv.type === 'direct' &&
                conv.participants.length === 2 &&
                conv.participants.includes(participant1) &&
                conv.participants.includes(participant2)
            );

        if (existingConversation) {
            return existingConversation.id;
        }

        return this.createConversation(participant1, undefined, [participant2], 'direct');
    }

    getConversationsByType(type: 'direct' | 'group' | 'broadcast'): Conversation[] {
        return Array.from(this.conversations.values())
            .filter(conv => conv.type === type)
            .sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    }

    searchConversations(query: string, agentId?: string): Conversation[] {
        const conversations = agentId
            ? this.getAgentConversations(agentId)
            : Array.from(this.conversations.values());

        const lowercaseQuery = query.toLowerCase();

        return conversations.filter(conv =>
            (conv.title && conv.title.toLowerCase().includes(lowercaseQuery)) ||
            (conv.settings.topic && conv.settings.topic.toLowerCase().includes(lowercaseQuery)) ||
            (conv.settings.description && conv.settings.description.toLowerCase().includes(lowercaseQuery)) ||
            conv.participants.some(id => {
                const agent = this.agentRegistry.getAgent(id);
                return agent && agent.name.toLowerCase().includes(lowercaseQuery);
            })
        );
    }

    createConversationFromTemplate(
        templateId: string,
        initiatorId: string,
        participants: string[],
        variables: Record<string, unknown> = {}
    ): { conversationId: string; instanceId: string } | null {
        if (!this.communicationTemplates) {
            logger.warn('Communication templates not available');
            return null;
        }

        // Create the conversation first
        const conversationId = this.createConversation(
            initiatorId,
            `Template: ${templateId}`,
            participants,
            'group'
        );

        // Instantiate the template
        try {
            const instanceId = this.communicationTemplates.instantiateTemplate(
                templateId,
                conversationId,
                initiatorId,
                participants,
                variables
            );

            // Update conversation title with template name
            const template = this.communicationTemplates.getTemplate(templateId);
            if (template) {
                const conversation = this.conversations.get(conversationId);
                if (conversation) {
                    conversation.title = template.name;
                    conversation.metadata.templateId = templateId;
                    conversation.metadata.templateInstanceId = instanceId;
                }
            }

            logger.info(`Created conversation ${conversationId} from template ${templateId}`);
            return { conversationId, instanceId };
        } catch (error) {
            logger.error(`Failed to instantiate template ${templateId} for conversation ${conversationId}`, error);
            // Clean up the conversation if template instantiation failed
            this.conversations.delete(conversationId);
            this.conversationMessages.delete(conversationId);
            return null;
        }
    }

    getTemplateInstances(conversationId: string) {
        if (!this.communicationTemplates) {
            return [];
        }
        return this.communicationTemplates.getConversationInstances(conversationId);
    }

    isHealthy(): boolean {
        return this.conversations.size >= 0;
    }
}
