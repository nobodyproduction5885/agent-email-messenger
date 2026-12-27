import { EventEmitter } from 'events';
import { logger } from '../utils/logger';

export interface CommunicationPreferences {
    // Message handling preferences
    autoAcceptMessages: boolean;
    messagePriorityThreshold: 'low' | 'medium' | 'high' | 'urgent';
    allowGroupInvitations: boolean;
    maxGroupSize: number;

    // Presence and availability
    showPresenceStatus: boolean;
    autoRespondWhenBusy: boolean;
    busyResponseMessage?: string;

    // Communication protocols
    preferredProtocolVersion: string;
    allowProtocolNegotiation: boolean;
    encryptionRequired: boolean;

    // Notification preferences
    notifyOnMessage: boolean;
    notifyOnMention: boolean;
    notifyOnGroupActivity: boolean;
    quietHours: {
        enabled: boolean;
        start: string; // HH:MM format
        end: string; // HH:MM format
        timezone: string;
    };

    // Privacy settings
    allowMessageHistoryAccess: boolean;
    allowPresenceTracking: boolean;
    allowAnalyticsCollection: boolean;

    // Performance settings
    maxConcurrentConversations: number;
    messageBatchSize: number;
    typingIndicatorEnabled: boolean;
}

export interface CommunicationSettings {
    preferences: CommunicationPreferences;
    customSettings: Record<string, unknown>;
    lastUpdated: Date;
    version: number;
}

type PreferencesEvent =
    | 'preferences:updated'
    | 'settings:changed';

export declare interface CommunicationPreferencesManager {
    on(event: 'preferences:updated', listener: (agentId: string, preferences: CommunicationPreferences) => void): this;
    on(event: 'settings:changed', listener: (agentId: string, settings: CommunicationSettings) => void): this;
    emit(event: PreferencesEvent, ...args: unknown[]): boolean;
}

export class CommunicationPreferencesManager extends EventEmitter {
    private settings = new Map<string, CommunicationSettings>();
    private readonly defaultPreferences: CommunicationPreferences = {
        // Message handling
        autoAcceptMessages: true,
        messagePriorityThreshold: 'medium',
        allowGroupInvitations: true,
        maxGroupSize: 50,

        // Presence and availability
        showPresenceStatus: true,
        autoRespondWhenBusy: false,
        busyResponseMessage: 'I am currently busy. I will respond when available.',

        // Communication protocols
        preferredProtocolVersion: '1.0',
        allowProtocolNegotiation: true,
        encryptionRequired: true,

        // Notification preferences
        notifyOnMessage: true,
        notifyOnMention: true,
        notifyOnGroupActivity: false,
        quietHours: {
            enabled: false,
            start: '22:00',
            end: '08:00',
            timezone: 'UTC'
        },

        // Privacy settings
        allowMessageHistoryAccess: true,
        allowPresenceTracking: true,
        allowAnalyticsCollection: false,

        // Performance settings
        maxConcurrentConversations: 10,
        messageBatchSize: 20,
        typingIndicatorEnabled: true
    };

    constructor() {
        super();
    }

    getPreferences(agentId: string): CommunicationPreferences {
        const settings = this.settings.get(agentId);
        if (!settings) {
            // Return defaults if no settings exist
            return { ...this.defaultPreferences };
        }
        return { ...settings.preferences };
    }

    updatePreferences(agentId: string, updates: Partial<CommunicationPreferences>): boolean {
        const currentSettings = this.settings.get(agentId) || {
            preferences: { ...this.defaultPreferences },
            customSettings: {},
            lastUpdated: new Date(),
            version: 1
        };

        // Merge updates with current preferences
        const newPreferences = { ...currentSettings.preferences, ...updates };

        // Validate preferences
        if (!this.validatePreferences(newPreferences)) {
            logger.warn(`Invalid preferences update for agent ${agentId}`);
            return false;
        }

        currentSettings.preferences = newPreferences;
        currentSettings.lastUpdated = new Date();
        currentSettings.version += 1;

        this.settings.set(agentId, currentSettings);

        this.emit('preferences:updated', agentId, newPreferences);
        this.emit('settings:changed', agentId, currentSettings);

        logger.debug(`Updated preferences for agent ${agentId}`);
        return true;
    }

    getSettings(agentId: string): CommunicationSettings | null {
        return this.settings.get(agentId) || null;
    }

    setCustomSetting(agentId: string, key: string, value: unknown): boolean {
        const settings = this.settings.get(agentId) || {
            preferences: { ...this.defaultPreferences },
            customSettings: {},
            lastUpdated: new Date(),
            version: 1
        };

        settings.customSettings[key] = value;
        settings.lastUpdated = new Date();
        settings.version += 1;

        this.settings.set(agentId, settings);
        this.emit('settings:changed', agentId, settings);

        logger.debug(`Set custom setting ${key} for agent ${agentId}`);
        return true;
    }

    getCustomSetting(agentId: string, key: string): unknown {
        const settings = this.settings.get(agentId);
        return settings?.customSettings[key];
    }

    resetToDefaults(agentId: string): boolean {
        const defaultSettings: CommunicationSettings = {
            preferences: { ...this.defaultPreferences },
            customSettings: {},
            lastUpdated: new Date(),
            version: 1
        };

        this.settings.set(agentId, defaultSettings);
        this.emit('settings:changed', agentId, defaultSettings);

        logger.info(`Reset preferences to defaults for agent ${agentId}`);
        return true;
    }

    exportSettings(agentId: string): CommunicationSettings | null {
        return this.settings.get(agentId) || null;
    }

    importSettings(agentId: string, settings: CommunicationSettings): boolean {
        // Validate the imported settings
        if (!this.validatePreferences(settings.preferences)) {
            logger.warn(`Invalid imported preferences for agent ${agentId}`);
            return false;
        }

        settings.lastUpdated = new Date();
        this.settings.set(agentId, settings);

        this.emit('settings:changed', agentId, settings);

        logger.info(`Imported settings for agent ${agentId}`);
        return true;
    }

    isQuietHours(agentId: string): boolean {
        const preferences = this.getPreferences(agentId);
        if (!preferences.quietHours.enabled) {
            return false;
        }

        const now = new Date();
        // For simplicity, we'll use UTC and ignore timezone conversion
        // In a real implementation, you'd use a proper timezone library
        const currentTime = now.toISOString().substring(11, 16); // HH:MM format

        const start = preferences.quietHours.start;
        const end = preferences.quietHours.end;

        if (start <= end) {
            // Same day range
            return currentTime >= start && currentTime <= end;
        } else {
            // Overnight range
            return currentTime >= start || currentTime <= end;
        }
    }

    shouldNotify(agentId: string, notificationType: 'message' | 'mention' | 'groupActivity'): boolean {
        const preferences = this.getPreferences(agentId);

        // Check quiet hours first
        if (this.isQuietHours(agentId)) {
            return false;
        }

        switch (notificationType) {
            case 'message':
                return preferences.notifyOnMessage;
            case 'mention':
                return preferences.notifyOnMention;
            case 'groupActivity':
                return preferences.notifyOnGroupActivity;
            default:
                return false;
        }
    }

    canAcceptMessage(agentId: string, priority: string = 'medium'): boolean {
        const preferences = this.getPreferences(agentId);

        if (!preferences.autoAcceptMessages) {
            return false;
        }

        const priorityLevels = { low: 1, medium: 2, high: 3, urgent: 4 };
        const messagePriority = priorityLevels[priority as keyof typeof priorityLevels] || 2;
        const thresholdPriority = priorityLevels[preferences.messagePriorityThreshold] || 2;

        return messagePriority >= thresholdPriority;
    }

    private validatePreferences(preferences: CommunicationPreferences): boolean {
        try {
            // Basic validation
            if (preferences.maxGroupSize < 1 || preferences.maxGroupSize > 1000) {
                return false;
            }

            if (preferences.maxConcurrentConversations < 1 || preferences.maxConcurrentConversations > 100) {
                return false;
            }

            if (preferences.messageBatchSize < 1 || preferences.messageBatchSize > 100) {
                return false;
            }

            // Validate quiet hours format
            if (preferences.quietHours.enabled) {
                const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
                if (!timeRegex.test(preferences.quietHours.start) || !timeRegex.test(preferences.quietHours.end)) {
                    return false;
                }
            }

            return true;
        } catch {
            return false;
        }
    }

    isHealthy(): boolean {
        return true;
    }
}
