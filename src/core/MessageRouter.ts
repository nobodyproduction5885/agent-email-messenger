import { EventEmitter } from 'events';
import { logger } from '../utils/logger';
import type { Agent, Message } from './types';
import type { AgentRegistry } from './AgentRegistry';
import type { MonitoringService } from './MonitoringService';
import { TelemetryService } from '../observability/TelemetryService';

export interface RoutingStrategy {
    name: string;
    selectRecipients(message: Message, candidates: Agent[]): Agent[];
}

export interface RoutingMetrics {
    totalRoutes: number;
    successfulRoutes: number;
    failedRoutes: number;
    averageResponseTime: number;
    loadDistribution: Record<string, number>;
}

export interface RouteAttempt {
    messageId: string;
    strategy: string;
    recipients: string[];
    timestamp: Date;
    success: boolean;
    responseTime?: number;
    error?: string;
}

export declare interface MessageRouter {
    on(event: 'route:success', listener: (attempt: RouteAttempt) => void): this;
    on(event: 'route:failed', listener: (attempt: RouteAttempt) => void): this;
    on(event: 'strategy:changed', listener: (strategy: string) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
}

export class MessageRouter extends EventEmitter {
    private readonly strategies: Map<string, RoutingStrategy> = new Map();
    private readonly routeHistory: RouteAttempt[] = [];
    private readonly maxHistorySize = 10000;
    private currentStrategy: string = 'round-robin';
    private readonly loadMetrics: Map<string, number> = new Map();

    constructor(
        private readonly agentRegistry: AgentRegistry,
        private readonly monitoringService?: MonitoringService,
        private readonly telemetry?: TelemetryService
    ) {
        super();
        this.initializeStrategies();
    }

    /**
     * Route a message using the current strategy
     */
    async routeMessage(message: Message): Promise<Agent[]> {
        const startTime = Date.now();
        const strategy = this.strategies.get(this.currentStrategy);

        if (!strategy) {
            throw new Error(`Unknown routing strategy: ${this.currentStrategy}`);
        }

        // Get candidate recipients
        const candidates = this.getCandidateRecipients(message);
        if (candidates.length === 0) {
            throw new Error(`No suitable recipients found for message ${message.id}`);
        }

        // Select recipients using strategy
        const recipients = strategy.selectRecipients(message, candidates);

        if (recipients.length === 0) {
            const attempt: RouteAttempt = {
                messageId: message.id,
                strategy: this.currentStrategy,
                recipients: [],
                timestamp: new Date(),
                success: false,
                error: 'No recipients selected by strategy'
            };

            this.recordRouteAttempt(attempt);
            this.emit('route:failed', attempt);
            throw new Error('No recipients selected by routing strategy');
        }

        // Update load metrics
        recipients.forEach(recipient => {
            this.loadMetrics.set(recipient.id, (this.loadMetrics.get(recipient.id) ?? 0) + 1);
        });

        const attempt: RouteAttempt = {
            messageId: message.id,
            strategy: this.currentStrategy,
            recipients: recipients.map(r => r.id),
            timestamp: new Date(),
            success: true,
            responseTime: Date.now() - startTime
        };

        this.recordRouteAttempt(attempt);
        this.emit('route:success', attempt);

        this.monitoringService?.recordEvent('message_routed', {
            messageId: message.id,
            strategy: this.currentStrategy,
            recipientCount: recipients.length,
            candidatesCount: candidates.length
        });

        return recipients;
    }

    /**
     * Set the current routing strategy
     */
    setStrategy(strategyName: string): void {
        if (!this.strategies.has(strategyName)) {
            throw new Error(`Unknown routing strategy: ${strategyName}`);
        }

        const oldStrategy = this.currentStrategy;
        this.currentStrategy = strategyName;

        this.emit('strategy:changed', strategyName);
        this.monitoringService?.recordEvent('routing_strategy_changed', {
            from: oldStrategy,
            to: strategyName
        });

        logger.info(`Routing strategy changed: ${oldStrategy} -> ${strategyName}`);
    }

    /**
     * Get available routing strategies
     */
    getAvailableStrategies(): string[] {
        return Array.from(this.strategies.keys());
    }

    /**
     * Get current routing strategy
     */
    getCurrentStrategy(): string {
        return this.currentStrategy;
    }

    /**
     * Add a custom routing strategy
     */
    addStrategy(name: string, strategy: RoutingStrategy): void {
        this.strategies.set(name, strategy);
        logger.info(`Added routing strategy: ${name}`);
    }

    /**
     * Get routing metrics
     */
    getMetrics(): RoutingMetrics {
        const history = this.routeHistory.slice(-1000); // Last 1000 attempts
        const successful = history.filter(h => h.success);
        const totalResponseTime = successful.reduce((sum, h) => sum + (h.responseTime ?? 0), 0);

        const loadDistribution: Record<string, number> = {};
        for (const [agentId, load] of this.loadMetrics) {
            loadDistribution[agentId] = load;
        }

        return {
            totalRoutes: history.length,
            successfulRoutes: successful.length,
            failedRoutes: history.length - successful.length,
            averageResponseTime: successful.length > 0 ? totalResponseTime / successful.length : 0,
            loadDistribution
        };
    }

    /**
     * Get recent route attempts
     */
    getRouteHistory(limit = 100): RouteAttempt[] {
        return this.routeHistory.slice(-limit);
    }

    /**
     * Reset load metrics
     */
    resetLoadMetrics(): void {
        this.loadMetrics.clear();
        logger.info('Load metrics reset');
    }

    /**
     * Handle route failure for failover
     */
    async handleRouteFailure(message: Message, failedRecipients: Agent[], error?: Error): Promise<Agent[]> {
        const attempt: RouteAttempt = {
            messageId: message.id,
            strategy: this.currentStrategy,
            recipients: failedRecipients.map(r => r.id),
            timestamp: new Date(),
            success: false,
            error: error?.message || 'Unknown routing error'
        };

        this.recordRouteAttempt(attempt);
        this.emit('route:failed', attempt);

        // Try failover strategy
        const failoverStrategy = this.getFailoverStrategy();
        if (failoverStrategy && failoverStrategy !== this.currentStrategy) {
            logger.info(`Attempting failover routing for message ${message.id} using ${failoverStrategy}`);

            const oldStrategy = this.currentStrategy;
            this.currentStrategy = failoverStrategy;

            try {
                const failoverRecipients = await this.routeMessage(message);
                return failoverRecipients;
            } catch (failoverError) {
                logger.error(`Failover routing also failed for message ${message.id}:`, failoverError);
                throw failoverError;
            } finally {
                this.currentStrategy = oldStrategy;
            }
        }

        throw error ?? new Error('Routing failed with no failover available');
    }

    isHealthy(): boolean {
        const healthy = this.strategies.size > 0 && this.routeHistory.length >= 0;
        this.telemetry?.setServiceHealth('message_router', healthy);
        return healthy;
    }

    private initializeStrategies(): void {
        // Round-robin strategy
        this.addStrategy('round-robin', {
            name: 'round-robin',
            selectRecipients: (message, candidates) => {
                if (candidates.length === 0) return [];

                // For single recipient messages, use round-robin
                if (message.to !== 'broadcast') {
                    const sorted = candidates.sort((a, b) => (this.loadMetrics.get(a.id) ?? 0) - (this.loadMetrics.get(b.id) ?? 0));
                    return [sorted[0]!];
                }

                // For broadcasts, return all candidates
                return candidates;
            }
        });

        // Least-loaded strategy
        this.addStrategy('least-loaded', {
            name: 'least-loaded',
            selectRecipients: (message, candidates) => {
                if (candidates.length === 0) return [];

                const sorted = candidates.sort((a, b) => (this.loadMetrics.get(a.id) ?? 0) - (this.loadMetrics.get(b.id) ?? 0));

                if (message.to !== 'broadcast') {
                    return [sorted[0]!];
                }

                return sorted;
            }
        });

        // Random strategy
        this.addStrategy('random', {
            name: 'random',
            selectRecipients: (message, candidates) => {
                if (candidates.length === 0) return [];

                if (message.to !== 'broadcast') {
                    const randomIndex = Math.floor(Math.random() * candidates.length);
                    return [candidates[randomIndex]!];
                }

                // For broadcasts, shuffle and return all
                const shuffled = [...candidates].sort(() => Math.random() - 0.5);
                return shuffled;
            }
        });

        // Priority-based strategy (prefers agents with higher priority scores)
        this.addStrategy('priority-based', {
            name: 'priority-based',
            selectRecipients: (message, candidates) => {
                if (candidates.length === 0) return [];

                // Sort by agent priority (assuming higher priority number = higher priority)
                // This could be extended to use agent capabilities or other metrics
                const sorted = candidates.sort((a, b) => {
                    const aPriority = a.capabilities?.length ?? 0;
                    const bPriority = b.capabilities?.length ?? 0;
                    return bPriority - aPriority;
                });

                if (message.to !== 'broadcast') {
                    return [sorted[0]!];
                }

                return sorted;
            }
        });

        logger.info(`Initialized ${this.strategies.size} routing strategies`);
    }

    private getCandidateRecipients(message: Message): Agent[] {
        if (message.to === 'broadcast') {
            // For broadcasts, get all online agents except sender
            return this.agentRegistry.getOnlineAgents()
                .filter(agent => agent.id !== message.from);
        }

        // For direct messages, try to find the specific recipient
        const recipient = this.agentRegistry.getAgent(message.to);
        if (recipient && recipient.status === 'online') {
            return [recipient];
        }

        // If recipient not found or offline, return empty array
        // This will trigger the error recovery system
        return [];
    }

    private recordRouteAttempt(attempt: RouteAttempt): void {
        this.routeHistory.push(attempt);

        // Keep history size manageable
        if (this.routeHistory.length > this.maxHistorySize) {
            this.routeHistory.shift();
        }
    }

    private getFailoverStrategy(): string | null {
        const strategies = this.getAvailableStrategies();
        const currentIndex = strategies.indexOf(this.currentStrategy);

        // Try the next strategy in the list
        if (currentIndex >= 0 && currentIndex < strategies.length - 1) {
            return strategies[currentIndex + 1]!;
        }

        // If we're at the end, try the first strategy
        if (strategies.length > 1) {
            return strategies[0]!;
        }

        return null;
    }
}
