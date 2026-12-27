import { promises as fs } from 'fs';
import fsSync from 'fs';
import path from 'path';
import type { Message } from './types';
import { logger } from '../utils/logger';

interface MessageHistoryMetadata {
    conversationId: string;
    lastSaved: Date;
    messageCount: number;
    filePath: string;
}

export class MessageHistoryStore {
    private readonly storageDir: string;
    private readonly maxMessagesPerFile = 1000;
    private metadata: Map<string, MessageHistoryMetadata> = new Map();

    constructor(storageDir = './data/message-history') {
        this.storageDir = storageDir;
        this.initialize();
    }

    private initialize(): void {
        try {
            // Create directory synchronously
            if (!fsSync.existsSync(this.storageDir)) {
                fsSync.mkdirSync(this.storageDir, { recursive: true });
            }

            // Load metadata synchronously
            this.loadMetadataSync();

            // Don't start cleanup in constructor - let it be called explicitly when needed
            logger.info('Message history store initialized');
        } catch (error) {
            logger.error('Failed to initialize message history store', error);
            throw error;
        }
    }

    async saveMessage(conversationId: string, message: Message): Promise<void> {
        try {
            const filePath = this.getFilePath(conversationId);
            const messages = await this.loadMessagesFromFile(filePath);

            // Add new message
            messages.push(message);

            // Keep only recent messages if file gets too large
            if (messages.length > this.maxMessagesPerFile) {
                messages.splice(0, messages.length - this.maxMessagesPerFile);
            }

            // Save to file
            await this.saveMessagesToFile(filePath, messages);

            // Update metadata
            this.updateMetadata(conversationId, filePath, messages.length);

        } catch (error) {
            logger.error(`Failed to save message for conversation ${conversationId}`, error);
            throw error;
        }
    }

    async getMessageHistory(conversationId: string, limit?: number, beforeTimestamp?: number): Promise<Message[]> {
        try {
            const filePath = this.getFilePath(conversationId);
            const messages = await this.loadMessagesFromFile(filePath);

            let filteredMessages = messages;

            // Filter by timestamp if specified
            if (beforeTimestamp) {
                filteredMessages = messages.filter(msg => msg.timestamp < beforeTimestamp);
            }

            // Sort by timestamp (newest first) and apply limit
            filteredMessages.sort((a, b) => b.timestamp - a.timestamp);

            const actualLimit = limit || 50;
            return filteredMessages.slice(0, actualLimit);

        } catch (error) {
            logger.error(`Failed to get message history for conversation ${conversationId}`, error);
            return [];
        }
    }

    async searchMessages(conversationId: string, query: string, limit = 20): Promise<Message[]> {
        try {
            const messages = await this.getMessageHistory(conversationId, 1000); // Get more messages for search
            const lowercaseQuery = query.toLowerCase();

            const matchingMessages = messages.filter(message => {
                const payloadStr = JSON.stringify(message.payload).toLowerCase();
                return payloadStr.includes(lowercaseQuery);
            });

            return matchingMessages.slice(0, limit);

        } catch (error) {
            logger.error(`Failed to search messages for conversation ${conversationId}`, error);
            return [];
        }
    }

    async deleteConversationHistory(conversationId: string): Promise<void> {
        try {
            const filePath = this.getFilePath(conversationId);
            await fs.unlink(filePath).catch(() => { }); // Ignore if file doesn't exist
            this.metadata.delete(conversationId);
            await this.saveMetadata();
            logger.info(`Deleted message history for conversation ${conversationId}`);
        } catch (error) {
            logger.error(`Failed to delete message history for conversation ${conversationId}`, error);
            throw error;
        }
    }

    async getStorageStats(): Promise<{
        totalConversations: number;
        totalMessages: number;
        storageSize: number;
    }> {
        let totalMessages = 0;
        let storageSize = 0;

        for (const metadata of this.metadata.values()) {
            totalMessages += metadata.messageCount;
            try {
                const stats = await fs.stat(metadata.filePath);
                storageSize += stats.size;
            } catch {
                // File might not exist
            }
        }

        return {
            totalConversations: this.metadata.size,
            totalMessages,
            storageSize
        };
    }

    private getFilePath(conversationId: string): string {
        return path.join(this.storageDir, `${conversationId}.json`);
    }

    private async loadMessagesFromFile(filePath: string): Promise<Message[]> {
        try {
            const data = await fs.readFile(filePath, 'utf-8');
            const messages = JSON.parse(data) as Message[];
            return messages;
        } catch {
            // File doesn't exist or is corrupted, return empty array
            return [];
        }
    }

    private async saveMessagesToFile(filePath: string, messages: Message[]): Promise<void> {
        const data = JSON.stringify(messages, null, 2);
        await fs.writeFile(filePath, data, 'utf-8');
    }

    private updateMetadata(conversationId: string, filePath: string, messageCount: number): void {
        this.metadata.set(conversationId, {
            conversationId,
            lastSaved: new Date(),
            messageCount,
            filePath
        });
        this.saveMetadata();
    }

    private loadMetadataSync(): void {
        try {
            const metadataPath = path.join(this.storageDir, 'metadata.json');
            if (fsSync.existsSync(metadataPath)) {
                const data = fsSync.readFileSync(metadataPath, 'utf-8');
                const metadataArray = JSON.parse(data) as MessageHistoryMetadata[];
                this.metadata = new Map(metadataArray.map(meta => [meta.conversationId, meta]));
            } else {
                // Metadata file doesn't exist, start with empty metadata
                this.metadata = new Map();
            }
        } catch (error) {
            logger.error('Failed to load metadata synchronously', error);
            this.metadata = new Map();
        }
    }

    private async saveMetadata(): Promise<void> {
        try {
            const metadataPath = path.join(this.storageDir, 'metadata.json');
            const metadataArray = Array.from(this.metadata.values());
            const data = JSON.stringify(metadataArray, null, 2);
            await fs.writeFile(metadataPath, data, 'utf-8');
        } catch (error) {
            logger.error('Failed to save metadata', error);
        }
    }

    async isHealthy(): Promise<boolean> {
        try {
            await fs.access(this.storageDir);
            return true;
        } catch {
            return false;
        }
    }
}
