import { EventEmitter } from 'events';
import type { MessageReaction } from './types';
import { logger } from '../utils/logger';

interface ReactionUpdate {
    messageId: string;
    reaction: MessageReaction;
    action: 'add' | 'remove';
}

type ReactionEvent =
    | 'reaction:added'
    | 'reaction:removed';

export declare interface ReactionManager {
    on(event: 'reaction:added', listener: (update: ReactionUpdate) => void): this;
    on(event: 'reaction:removed', listener: (update: ReactionUpdate) => void): this;
    emit(event: ReactionEvent, update: ReactionUpdate): boolean;
}

export class ReactionManager extends EventEmitter {
    private messageReactions: Map<string, MessageReaction[]> = new Map();

    constructor() {
        super();
    }

    addReaction(messageId: string, agentId: string, emoji: string): boolean {
        // Validate emoji (basic validation - could be expanded)
        if (!emoji || emoji.length > 10) {
            logger.warn(`Invalid emoji for reaction: ${emoji}`);
            return false;
        }

        const reactions = this.messageReactions.get(messageId) || [];

        // Check if agent already reacted with this emoji
        const existingReaction = reactions.find(r => r.agentId === agentId && r.emoji === emoji);
        if (existingReaction) {
            logger.debug(`Agent ${agentId} already reacted with ${emoji} to message ${messageId}`);
            return true; // Already reacted, consider it successful
        }

        const reaction: MessageReaction = {
            emoji,
            agentId,
            timestamp: Date.now()
        };

        reactions.push(reaction);
        this.messageReactions.set(messageId, reactions);

        const update: ReactionUpdate = {
            messageId,
            reaction,
            action: 'add'
        };

        this.emit('reaction:added', update);
        logger.debug(`Reaction added: ${emoji} by ${agentId} to message ${messageId}`);
        return true;
    }

    removeReaction(messageId: string, agentId: string, emoji: string): boolean {
        const reactions = this.messageReactions.get(messageId);
        if (!reactions) {
            return false;
        }

        const reactionIndex = reactions.findIndex(r => r.agentId === agentId && r.emoji === emoji);
        if (reactionIndex === -1) {
            return false;
        }

        const removedReactions = reactions.splice(reactionIndex, 1);
        const removedReaction = removedReactions[0];
        if (!removedReaction) {
            return false;
        }
        if (reactions.length === 0) {
            this.messageReactions.delete(messageId);
        } else {
            this.messageReactions.set(messageId, reactions);
        }

        const update: ReactionUpdate = {
            messageId,
            reaction: removedReaction,
            action: 'remove'
        };

        this.emit('reaction:removed', update);
        logger.debug(`Reaction removed: ${emoji} by ${agentId} from message ${messageId}`);
        return true;
    }

    getMessageReactions(messageId: string): MessageReaction[] {
        return this.messageReactions.get(messageId) || [];
    }

    getReactionCounts(messageId: string): Map<string, number> {
        const reactions = this.messageReactions.get(messageId) || [];
        const counts = new Map<string, number>();

        for (const reaction of reactions) {
            counts.set(reaction.emoji, (counts.get(reaction.emoji) || 0) + 1);
        }

        return counts;
    }

    getAgentReactions(messageId: string, agentId: string): MessageReaction[] {
        const reactions = this.messageReactions.get(messageId) || [];
        return reactions.filter(r => r.agentId === agentId);
    }

    hasAgentReacted(messageId: string, agentId: string, emoji: string): boolean {
        const reactions = this.messageReactions.get(messageId) || [];
        return reactions.some(r => r.agentId === agentId && r.emoji === emoji);
    }

    toggleReaction(messageId: string, agentId: string, emoji: string): boolean {
        if (this.hasAgentReacted(messageId, agentId, emoji)) {
            return this.removeReaction(messageId, agentId, emoji);
        } else {
            return this.addReaction(messageId, agentId, emoji);
        }
    }

    clearMessageReactions(messageId: string): boolean {
        const hadReactions = this.messageReactions.has(messageId);
        this.messageReactions.delete(messageId);

        if (hadReactions) {
            logger.debug(`Cleared all reactions from message ${messageId}`);
        }

        return hadReactions;
    }

    getAllMessageIdsWithReactions(): string[] {
        return Array.from(this.messageReactions.keys());
    }

    isHealthy(): boolean {
        return this.messageReactions.size >= 0;
    }

    // Clean up reactions for deleted/archived messages
    cleanupMessageReactions(messageIds: string[]): number {
        let cleanedCount = 0;
        for (const messageId of messageIds) {
            if (this.messageReactions.has(messageId)) {
                this.messageReactions.delete(messageId);
                cleanedCount++;
            }
        }

        if (cleanedCount > 0) {
            logger.info(`Cleaned up reactions for ${cleanedCount} messages`);
        }

        return cleanedCount;
    }
}
