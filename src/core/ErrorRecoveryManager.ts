import { EventEmitter } from 'events';
import { logger } from '../utils/logger';
import type { MonitoringService } from './MonitoringService';
import { TelemetryService } from '../observability/TelemetryService';

export interface RetryPolicy {
    maxAttempts: number;
    initialDelay: number; // milliseconds
    maxDelay: number; // milliseconds
    backoffMultiplier: number;
    jitter: boolean;
}

export interface RetryableOperation<T = unknown> {
    id: string;
    type: 'message' | 'task' | 'api_call';
    operation: () => Promise<T>;
    policy: RetryPolicy;
    context: Record<string, unknown>;
    createdAt: Date;
    lastAttemptAt?: Date;
    attemptCount: number;
    lastError?: Error;
    completedAt?: Date;
    result?: T;
}

export interface CircuitBreakerState {
    failures: number;
    lastFailureTime?: Date | undefined;
    state: 'closed' | 'open' | 'half-open';
    nextAttemptTime?: Date | undefined;
}

export interface DeadLetterEntry {
    id: string;
    type: string;
    payload: unknown;
    error: Error;
    timestamp: Date;
    retryCount: number;
    context: Record<string, unknown>;
}

export declare interface ErrorRecoveryManager {
    on(event: 'operation:retry', listener: (operation: RetryableOperation) => void): this;
    on(event: 'operation:failed', listener: (operation: RetryableOperation) => void): this;
    on(event: 'operation:completed', listener: (operation: RetryableOperation, result: unknown) => void): this;
    on(event: 'circuit:opened', listener: (key: string) => void): this;
    on(event: 'circuit:closed', listener: (key: string) => void): this;
    on(event: 'dead_letter', listener: (entry: DeadLetterEntry) => void): this;
    emit(event: string, ...args: unknown[]): boolean;
}

export class ErrorRecoveryManager extends EventEmitter {
    private readonly retryQueue: Map<string, RetryableOperation> = new Map();
    private readonly circuitBreakers: Map<string, CircuitBreakerState> = new Map();
    private readonly deadLetterQueue: DeadLetterEntry[] = [];
    private readonly processingInterval: NodeJS.Timeout;
    private readonly maxDeadLetterSize = 1000;

    // Default retry policies
    private readonly defaultPolicies: Record<string, RetryPolicy> = {
        message: {
            maxAttempts: 5,
            initialDelay: 1000,
            maxDelay: 30000,
            backoffMultiplier: 2,
            jitter: true
        },
        task: {
            maxAttempts: 3,
            initialDelay: 5000,
            maxDelay: 60000,
            backoffMultiplier: 2,
            jitter: false
        },
        api_call: {
            maxAttempts: 3,
            initialDelay: 1000,
            maxDelay: 10000,
            backoffMultiplier: 1.5,
            jitter: true
        }
    };

    constructor(
        private readonly monitoringService?: MonitoringService,
        private readonly telemetry?: TelemetryService
    ) {
        super();

        // Process retry queue every second
        this.processingInterval = setInterval(() => {
            void this.processRetryQueue();
        }, 1000);
        this.processingInterval.unref();
    }

    /**
     * Schedule an operation for retry with automatic backoff
     */
    async scheduleRetry<T>(
        id: string,
        type: RetryableOperation['type'],
        operation: () => Promise<T>,
        context: Record<string, unknown> = {},
        customPolicy?: Partial<RetryPolicy>
    ): Promise<string> {
        const defaultPolicy = this.defaultPolicies[type];
        if (!defaultPolicy) {
            throw new Error(`Unknown operation type: ${type}`);
        }
        const policy: RetryPolicy = {
            maxAttempts: customPolicy?.maxAttempts ?? defaultPolicy.maxAttempts,
            initialDelay: customPolicy?.initialDelay ?? defaultPolicy.initialDelay,
            maxDelay: customPolicy?.maxDelay ?? defaultPolicy.maxDelay,
            backoffMultiplier: customPolicy?.backoffMultiplier ?? defaultPolicy.backoffMultiplier,
            jitter: customPolicy?.jitter ?? defaultPolicy.jitter
        };
        const retryableOp: RetryableOperation<T> = {
            id,
            type,
            operation,
            policy,
            context,
            createdAt: new Date(),
            attemptCount: 0
        };

        this.retryQueue.set(id, retryableOp as RetryableOperation);
        this.monitoringService?.recordEvent('retry_scheduled', {
            operationId: id,
            type,
            maxAttempts: policy.maxAttempts
        });

        logger.info(`Scheduled retry for operation ${id} (${type})`);
        return id;
    }

    /**
     * Execute an operation with circuit breaker protection
     */
    async executeWithCircuitBreaker<T>(
        key: string,
        operation: () => Promise<T>,
        failureThreshold = 5,
        recoveryTimeout = 60000
    ): Promise<T> {
        const breaker = this.getCircuitBreaker(key);

        // Check if circuit is open
        if (breaker.state === 'open') {
            if (breaker.nextAttemptTime && Date.now() < breaker.nextAttemptTime.getTime()) {
                throw new Error(`Circuit breaker open for ${key}`);
            }
            // Transition to half-open
            breaker.state = 'half-open';
        } try {
            const result = await operation();

            // Success - reset circuit breaker
            if (breaker.state === 'half-open') {
                breaker.state = 'closed';
                breaker.failures = 0;
                breaker.lastFailureTime = undefined;
                breaker.nextAttemptTime = undefined;
                this.emit('circuit:closed', key);
                logger.info(`Circuit breaker closed for ${key}`);
            }

            return result;
        } catch (error) {
            // Failure - update circuit breaker
            breaker.failures++;
            breaker.lastFailureTime = new Date();

            if (breaker.failures >= failureThreshold) {
                breaker.state = 'open';
                breaker.nextAttemptTime = new Date(Date.now() + recoveryTimeout);
                this.emit('circuit:opened', key);
                logger.warn(`Circuit breaker opened for ${key} (${breaker.failures} failures)`);
            }

            throw error;
        }
    }

    /**
     * Mark an operation as failed and move to dead letter queue if max retries exceeded
     */
    failOperation(operationId: string, error: Error): void {
        const operation = this.retryQueue.get(operationId);
        if (!operation) {
            logger.warn(`Attempted to fail unknown operation: ${operationId}`);
            return;
        }

        operation.lastError = error;
        operation.attemptCount++;

        if (operation.attemptCount >= operation.policy.maxAttempts) {
            // Move to dead letter queue
            this.moveToDeadLetter(operation, error);
            this.retryQueue.delete(operationId);
        } else {
            // Schedule next retry
            operation.lastAttemptAt = new Date();
            this.emit('operation:retry', operation);
            this.monitoringService?.recordEvent('operation_retry', {
                operationId,
                attempt: operation.attemptCount,
                maxAttempts: operation.policy.maxAttempts
            });
        }
    }

    /**
     * Mark an operation as completed successfully
     */
    completeOperation(operationId: string, result?: unknown): void {
        const operation = this.retryQueue.get(operationId);
        if (!operation) {
            return;
        }

        operation.completedAt = new Date();
        operation.result = result;
        this.retryQueue.delete(operationId);

        this.emit('operation:completed', operation, result);
        this.monitoringService?.recordEvent('operation_completed', {
            operationId,
            attempts: operation.attemptCount
        });

        logger.info(`Operation completed: ${operationId} after ${operation.attemptCount} attempts`);
    }

    /**
     * Get circuit breaker state
     */
    getCircuitBreaker(key: string): CircuitBreakerState {
        let breaker = this.circuitBreakers.get(key);
        if (!breaker) {
            breaker = {
                failures: 0,
                state: 'closed'
            };
            this.circuitBreakers.set(key, breaker);
        }
        return breaker;
    }

    /**
     * Get dead letter queue entries
     */
    getDeadLetterQueue(limit = 100): DeadLetterEntry[] {
        return this.deadLetterQueue.slice(-limit);
    }

    /**
     * Retry operations from dead letter queue
     */
    async retryFromDeadLetter(operationId: string): Promise<boolean> {
        const index = this.deadLetterQueue.findIndex(entry => entry.id === operationId);
        if (index === -1) {
            return false;
        }

        const entries = this.deadLetterQueue.splice(index, 1);
        if (entries.length === 0) {
            return false;
        }

        const entry = entries[0]!; // We know this exists because we checked length

        // Re-schedule the operation
        await this.scheduleRetry(
            entry.id,
            entry.type as RetryableOperation['type'],
            async () => {
                // This would need to be reconstructed from the dead letter entry
                throw new Error('Dead letter retry not implemented for this operation type');
            },
            entry.context
        ); return true;
    }    /**
     * Get retry statistics
     */
    getRetryStats(): {
        queuedOperations: number;
        circuitBreakers: Record<string, CircuitBreakerState>;
        deadLetterCount: number;
    } {
        const circuitBreakers: Record<string, CircuitBreakerState> = {};
        for (const [key, breaker] of this.circuitBreakers) {
            circuitBreakers[key] = { ...breaker };
        }

        return {
            queuedOperations: this.retryQueue.size,
            circuitBreakers,
            deadLetterCount: this.deadLetterQueue.length
        };
    }

    /**
     * Clean up old entries
     */
    cleanup(maxAge = 24 * 60 * 60 * 1000): void {
        const cutoff = Date.now() - maxAge;

        // Clean up old retry operations
        for (const [id, operation] of this.retryQueue) {
            if (operation.createdAt.getTime() < cutoff) {
                this.retryQueue.delete(id);
            }
        }

        // Clean up old dead letter entries
        this.deadLetterQueue.splice(0, this.deadLetterQueue.findIndex(entry => entry.timestamp.getTime() >= cutoff));

        // Clean up old circuit breaker states
        for (const [key, breaker] of this.circuitBreakers) {
            if (breaker.lastFailureTime && breaker.lastFailureTime.getTime() < cutoff) {
                this.circuitBreakers.delete(key);
            }
        }
    }

    /**
     * Stop the error recovery manager
     */
    stop(): void {
        if (this.processingInterval) {
            clearInterval(this.processingInterval);
        }
    }

    isHealthy(): boolean {
        const healthy = this.retryQueue.size < 1000 && this.deadLetterQueue.length < this.maxDeadLetterSize;
        this.telemetry?.setServiceHealth('error_recovery', healthy);
        return healthy;
    }

    private async processRetryQueue(): Promise<void> {
        const now = Date.now();

        for (const [id, operation] of this.retryQueue) {
            if (operation.completedAt || operation.attemptCount >= operation.policy.maxAttempts) {
                continue;
            }

            // Check if it's time to retry
            if (!this.shouldRetry(operation, now)) {
                continue;
            }

            try {
                const result = await operation.operation();
                this.completeOperation(id, result);
            } catch (error) {
                this.failOperation(id, error instanceof Error ? error : new Error(String(error)));
            }
        }
    }

    private shouldRetry(operation: RetryableOperation, now: number): boolean {
        if (!operation.lastAttemptAt) {
            return true; // First attempt
        }

        const delay = this.calculateDelay(operation);
        return now >= operation.lastAttemptAt.getTime() + delay;
    }

    private calculateDelay(operation: RetryableOperation): number {
        const { attemptCount, policy } = operation;
        let delay = policy.initialDelay * Math.pow(policy.backoffMultiplier, attemptCount - 1);
        delay = Math.min(delay, policy.maxDelay);

        if (policy.jitter) {
            // Add random jitter (±25%)
            const jitterRange = delay * 0.25;
            delay += (Math.random() - 0.5) * 2 * jitterRange;
        }

        return Math.max(0, delay);
    }

    private moveToDeadLetter(operation: RetryableOperation, error: Error): void {
        const entry: DeadLetterEntry = {
            id: operation.id,
            type: operation.type,
            payload: operation.context,
            error,
            timestamp: new Date(),
            retryCount: operation.attemptCount,
            context: operation.context
        };

        this.deadLetterQueue.push(entry);

        // Keep dead letter queue size manageable
        if (this.deadLetterQueue.length > this.maxDeadLetterSize) {
            this.deadLetterQueue.shift();
        }

        this.emit('dead_letter', entry);
        this.monitoringService?.recordEvent('operation_dead_lettered', {
            operationId: operation.id,
            type: operation.type,
            attempts: operation.attemptCount,
            error: error.message
        });

        logger.warn(`Operation moved to dead letter queue: ${operation.id} (${operation.type}) - ${error.message}`);
    }
}
