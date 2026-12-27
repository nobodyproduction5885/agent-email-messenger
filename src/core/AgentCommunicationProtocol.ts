import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../utils/logger';
import type { AgentRegistry } from './AgentRegistry';
import type { SecurityManager } from './SecurityManager';

export interface CommunicationProtocol {
    version: string;
    capabilities: string[];
    supportedEncodings: string[];
    maxMessageSize: number;
    heartbeatInterval: number;
}

export interface HandshakeRequest {
    id: string;
    fromAgent: string;
    toAgent: string;
    protocol: CommunicationProtocol;
    timestamp: number;
    signature: string;
}

export interface HandshakeResponse {
    id: string;
    requestId: string;
    fromAgent: string;
    toAgent: string;
    accepted: boolean;
    negotiatedProtocol?: CommunicationProtocol;
    sessionId?: string;
    error?: string;
    timestamp: number;
    signature: string;
}

export type CommunicationSessionStatus = 'negotiating' | 'established' | 'active' | 'idle' | 'expired' | 'closed';

export interface CommunicationSession {
    id: string;
    participants: string[];
    protocol: CommunicationProtocol;
    status: CommunicationSessionStatus;
    createdAt: Date;
    establishedAt: Date;
    lastActivity: Date;
    expiresAt: Date;
    heartbeatCount: number;
    activityCount: number;
    closedAt?: Date;
    closeReason?: string;
    metadata: Record<string, unknown>;
}

export interface CommunicationSessionStats {
    total: number;
    byStatus: Record<CommunicationSessionStatus, number>;
    activeSessions: number;
    averageAgeMs: number;
    averageIdleMs: number;
    pendingHandshakes: number;
}

interface NegotiationOptions {
    requiredCapabilities?: string[];
    preferredEncodings?: string[];
    maxMessageSize?: number;
    timeout?: number;
}

type ProtocolEvent =
    | 'handshake:initiated'
    | 'handshake:received'
    | 'handshake:accepted'
    | 'handshake:rejected'
    | 'session:established'
    | 'session:activity'
    | 'session:heartbeat'
    | 'session:idle'
    | 'session:expired'
    | 'session:closed'
    | 'protocol:negotiated';

export declare interface AgentCommunicationProtocol {
    on(event: 'handshake:initiated', listener: (request: HandshakeRequest) => void): this;
    on(event: 'handshake:received', listener: (request: HandshakeRequest) => void): this;
    on(event: 'handshake:accepted', listener: (response: HandshakeResponse) => void): this;
    on(event: 'handshake:rejected', listener: (response: HandshakeResponse) => void): this;
    on(event: 'session:established', listener: (session: CommunicationSession) => void): this;
    on(event: 'session:activity', listener: (session: CommunicationSession) => void): this;
    on(event: 'session:heartbeat', listener: (session: CommunicationSession) => void): this;
    on(event: 'session:idle', listener: (session: CommunicationSession) => void): this;
    on(event: 'session:expired', listener: (session: CommunicationSession) => void): this;
    on(event: 'session:closed', listener: (sessionId: string, session: CommunicationSession) => void): this;
    on(event: 'protocol:negotiated', listener: (sessionId: string, protocol: CommunicationProtocol) => void): this;
    emit(event: ProtocolEvent, ...args: unknown[]): boolean;
}

export class AgentCommunicationProtocol extends EventEmitter {
    private sessions: Map<string, CommunicationSession> = new Map();
    private pendingHandshakes: Map<string, HandshakeRequest> = new Map();
    private readonly defaultProtocol: CommunicationProtocol = {
        version: '1.0.0',
        capabilities: ['messaging', 'task_orchestration', 'knowledge_sync'],
        supportedEncodings: ['json', 'msgpack'],
        maxMessageSize: 1024 * 1024, // 1MB
        heartbeatInterval: 30000 // 30 seconds
    };
    private readonly handshakeTimeout = 30000; // 30 seconds
    private readonly sessionTtl = 30 * 60 * 1000; // 30 minutes

    constructor(
        private readonly agentRegistry: AgentRegistry,
        private readonly securityManager: SecurityManager
    ) {
        super();
        this.startHandshakeCleanup();
    }

    async initiateHandshake(
        initiatorId: string,
        targetAgentId: string,
        options: NegotiationOptions = {}
    ): Promise<string> {
        const targetAgent = this.agentRegistry.getAgent(targetAgentId);
        if (!targetAgent) {
            throw new Error(`Target agent ${targetAgentId} not found`);
        }

        const request: HandshakeRequest = {
            id: uuidv4(),
            fromAgent: initiatorId,
            toAgent: targetAgentId,
            protocol: this.negotiateProtocol(options),
            timestamp: Date.now(),
            signature: '' // Will be signed
        };

        // Sign the request
        const requestData = JSON.stringify({
            id: request.id,
            fromAgent: request.fromAgent,
            toAgent: request.toAgent,
            protocol: request.protocol,
            timestamp: request.timestamp
        });
        request.signature = this.securityManager.signMessage(initiatorId, requestData);

        // Store pending handshake
        this.pendingHandshakes.set(request.id, request);

        // Set timeout for handshake
        const handshakeTimer = setTimeout(() => {
            if (this.pendingHandshakes.has(request.id)) {
                this.pendingHandshakes.delete(request.id);
                logger.warn(`Handshake ${request.id} timed out`);
            }
        }, options.timeout || this.handshakeTimeout);
        if (typeof handshakeTimer === 'object' && 'unref' in handshakeTimer) {
            (handshakeTimer as { unref: () => void }).unref();
        }

        this.emit('handshake:initiated', request);
        logger.info(`Handshake initiated: ${initiatorId} -> ${targetAgentId}`);

        return request.id;
    }

    async handleHandshakeRequest(request: HandshakeRequest, currentAgentId: string): Promise<HandshakeResponse> {
        this.emit('handshake:received', request);

        // Verify signature
        const requestData = JSON.stringify({
            id: request.id,
            fromAgent: request.fromAgent,
            toAgent: request.toAgent,
            protocol: request.protocol,
            timestamp: request.timestamp
        });

        const isValidSignature = this.securityManager.verifyMessageSignature(
            request.fromAgent,
            requestData,
            request.signature
        );

        if (!isValidSignature) {
            const response: HandshakeResponse = {
                id: uuidv4(),
                requestId: request.id,
                fromAgent: currentAgentId,
                toAgent: request.fromAgent,
                accepted: false,
                error: 'Invalid signature',
                timestamp: Date.now(),
                signature: ''
            };

            const responseData = JSON.stringify({
                id: response.id,
                requestId: response.requestId,
                fromAgent: response.fromAgent,
                toAgent: response.toAgent,
                accepted: response.accepted,
                error: response.error,
                timestamp: response.timestamp
            });
            response.signature = this.securityManager.signMessage(currentAgentId, responseData);

            this.emit('handshake:rejected', response);
            return response;
        }

        // Check if we can accept this handshake
        if (!this.canAcceptHandshake(request, currentAgentId)) {
            const response: HandshakeResponse = {
                id: uuidv4(),
                requestId: request.id,
                fromAgent: currentAgentId,
                toAgent: request.fromAgent,
                accepted: false,
                error: 'Incompatible protocol or capabilities',
                timestamp: Date.now(),
                signature: ''
            };

            const responseData = JSON.stringify({
                id: response.id,
                requestId: response.requestId,
                fromAgent: response.fromAgent,
                toAgent: response.toAgent,
                accepted: response.accepted,
                error: response.error,
                timestamp: response.timestamp
            });
            response.signature = this.securityManager.signMessage(currentAgentId, responseData);

            this.emit('handshake:rejected', response);
            return response;
        }

        // Accept handshake and create session
        const sessionId = uuidv4();
        const negotiatedProtocol = this.negotiateProtocolWithRequest(request);

        const session: CommunicationSession = {
            id: sessionId,
            participants: [request.fromAgent, request.toAgent],
            protocol: negotiatedProtocol,
            status: 'established',
            createdAt: new Date(),
            establishedAt: new Date(),
            lastActivity: new Date(),
            expiresAt: new Date(Date.now() + this.sessionTtl),
            heartbeatCount: 0,
            activityCount: 0,
            metadata: {}
        };

        this.sessions.set(sessionId, session);

        const response: HandshakeResponse = {
            id: uuidv4(),
            requestId: request.id,
            fromAgent: currentAgentId,
            toAgent: request.fromAgent,
            accepted: true,
            negotiatedProtocol,
            sessionId,
            timestamp: Date.now(),
            signature: ''
        };

        const responseData = JSON.stringify({
            id: response.id,
            requestId: response.requestId,
            fromAgent: response.fromAgent,
            toAgent: response.toAgent,
            accepted: response.accepted,
            negotiatedProtocol: response.negotiatedProtocol,
            sessionId: response.sessionId,
            timestamp: response.timestamp
        });
        response.signature = this.securityManager.signMessage(currentAgentId, responseData);

        this.emit('handshake:accepted', response);
        this.emit('session:established', session);
        this.emit('protocol:negotiated', sessionId, negotiatedProtocol);

        logger.info(`Handshake accepted: ${request.fromAgent} <-> ${request.toAgent}, session: ${sessionId}`);

        return response;
    }

    async handleHandshakeResponse(response: HandshakeResponse): Promise<void> {
        // Verify signature
        const responseData = JSON.stringify({
            id: response.id,
            requestId: response.requestId,
            fromAgent: response.fromAgent,
            toAgent: response.toAgent,
            accepted: response.accepted,
            negotiatedProtocol: response.negotiatedProtocol,
            sessionId: response.sessionId,
            error: response.error,
            timestamp: response.timestamp
        });

        const isValidSignature = this.securityManager.verifyMessageSignature(
            response.fromAgent,
            responseData,
            response.signature
        );

        if (!isValidSignature) {
            logger.error(`Invalid handshake response signature from ${response.fromAgent}`);
            return;
        }

        // Remove from pending handshakes
        const request = this.pendingHandshakes.get(response.requestId);
        if (!request) {
            logger.warn(`Received response for unknown handshake ${response.requestId}`);
            return;
        }

        this.pendingHandshakes.delete(response.requestId);

        if (response.accepted && response.sessionId && response.negotiatedProtocol) {
            // Create session
            const session: CommunicationSession = {
                id: response.sessionId,
                participants: [request.fromAgent, request.toAgent],
                protocol: response.negotiatedProtocol,
                status: 'established',
                createdAt: new Date(),
                establishedAt: new Date(),
                lastActivity: new Date(),
                expiresAt: new Date(Date.now() + this.sessionTtl),
                heartbeatCount: 0,
                activityCount: 0,
                metadata: {}
            };

            this.sessions.set(response.sessionId, session);

            this.emit('handshake:accepted', response);
            this.emit('session:established', session);
            this.emit('protocol:negotiated', response.sessionId, response.negotiatedProtocol);

            logger.info(`Handshake completed: ${request.fromAgent} <-> ${request.toAgent}, session: ${response.sessionId}`);
        } else {
            this.emit('handshake:rejected', response);
            logger.warn(`Handshake rejected by ${response.fromAgent}: ${response.error || 'Unknown error'}`);
        }
    }

    getSession(sessionId: string): CommunicationSession | undefined {
        return this.sessions.get(sessionId);
    }

    getSessions(status?: CommunicationSessionStatus): CommunicationSession[] {
        const sessions = Array.from(this.sessions.values());
        if (!status) {
            return sessions;
        }

        return sessions.filter(session => session.status === status);
    }

    getAgentSessions(agentId: string): CommunicationSession[] {
        return Array.from(this.sessions.values())
            .filter(session => session.participants.includes(agentId));
    }

    getActiveSessions(): CommunicationSession[] {
        return Array.from(this.sessions.values())
            .filter(session => session.status === 'established' || session.status === 'active');
    }

    getSessionStats(): CommunicationSessionStats {
        const sessions = Array.from(this.sessions.values());
        const now = Date.now();
        const byStatus: Record<CommunicationSessionStatus, number> = {
            negotiating: 0,
            established: 0,
            active: 0,
            idle: 0,
            expired: 0,
            closed: 0
        };

        let totalAgeMs = 0;
        let totalIdleMs = 0;

        sessions.forEach(session => {
            byStatus[session.status]++;
            totalAgeMs += now - session.createdAt.getTime();
            totalIdleMs += now - session.lastActivity.getTime();
        });

        return {
            total: sessions.length,
            byStatus,
            activeSessions: byStatus.established + byStatus.active,
            averageAgeMs: sessions.length > 0 ? Math.round(totalAgeMs / sessions.length) : 0,
            averageIdleMs: sessions.length > 0 ? Math.round(totalIdleMs / sessions.length) : 0,
            pendingHandshakes: this.pendingHandshakes.size
        };
    }

    closeSession(sessionId: string, reason = 'manual'): boolean {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return false;
        }

        session.status = 'closed';
        session.lastActivity = new Date();
        session.closedAt = new Date();
        session.closeReason = reason;

        this.emit('session:closed', sessionId, session);
        logger.info(`Communication session closed: ${sessionId}`);

        return true;
    }

    updateSessionActivity(sessionId: string, metadata: Record<string, unknown> = {}): boolean {
        const session = this.sessions.get(sessionId);
        if (!session || session.status === 'closed' || session.status === 'expired') {
            return false;
        }

        session.status = 'active';
        session.lastActivity = new Date();
        session.expiresAt = new Date(Date.now() + this.sessionTtl);
        session.activityCount++;
        session.metadata = { ...session.metadata, ...metadata };
        this.emit('session:activity', session);

        return true;
    }

    recordHeartbeat(sessionId: string): boolean {
        const session = this.sessions.get(sessionId);
        if (!session || session.status === 'closed' || session.status === 'expired') {
            return false;
        }

        session.lastActivity = new Date();
        session.expiresAt = new Date(Date.now() + this.sessionTtl);
        session.heartbeatCount++;
        if (session.status === 'idle') {
            session.status = 'active';
        }
        this.emit('session:heartbeat', session);

        return true;
    }

    markSessionIdle(sessionId: string): boolean {
        const session = this.sessions.get(sessionId);
        if (!session || session.status === 'closed' || session.status === 'expired') {
            return false;
        }

        session.status = 'idle';
        this.emit('session:idle', session);

        return true;
    }

    expireInactiveSessions(now = new Date()): string[] {
        const expiredSessionIds: string[] = [];

        for (const session of this.sessions.values()) {
            if (session.status === 'closed' || session.status === 'expired') {
                continue;
            }

            if (session.expiresAt.getTime() <= now.getTime()) {
                session.status = 'expired';
                session.closedAt = now;
                session.closeReason = 'ttl_expired';
                expiredSessionIds.push(session.id);
                this.emit('session:expired', session);
                this.emit('session:closed', session.id, session);
            }
        }

        return expiredSessionIds;
    }

    private negotiateProtocol(options: NegotiationOptions): CommunicationProtocol {
        return {
            ...this.defaultProtocol,
            maxMessageSize: options.maxMessageSize || this.defaultProtocol.maxMessageSize,
            supportedEncodings: options.preferredEncodings || this.defaultProtocol.supportedEncodings,
            capabilities: options.requiredCapabilities || this.defaultProtocol.capabilities
        };
    }

    private negotiateProtocolWithRequest(request: HandshakeRequest): CommunicationProtocol {
        // Simple negotiation - in a more sophisticated implementation,
        // this would find the best common protocol version and capabilities
        const ourProtocol = this.defaultProtocol;

        return {
            version: ourProtocol.version,
            capabilities: request.protocol.capabilities.filter(cap =>
                ourProtocol.capabilities.includes(cap)
            ),
            supportedEncodings: request.protocol.supportedEncodings.filter(enc =>
                ourProtocol.supportedEncodings.includes(enc)
            ),
            maxMessageSize: Math.min(request.protocol.maxMessageSize, ourProtocol.maxMessageSize),
            heartbeatInterval: Math.max(request.protocol.heartbeatInterval, ourProtocol.heartbeatInterval)
        };
    }

    private canAcceptHandshake(request: HandshakeRequest, currentAgentId: string): boolean {
        // Check if target agent is us
        if (request.toAgent !== currentAgentId) {
            return false;
        }

        // Check protocol compatibility
        const ourProtocol = this.defaultProtocol;

        // Must have at least one common capability
        const hasCommonCapabilities = request.protocol.capabilities.some(cap =>
            ourProtocol.capabilities.includes(cap)
        );

        // Must have at least one common encoding
        const hasCommonEncodings = request.protocol.supportedEncodings.some(enc =>
            ourProtocol.supportedEncodings.includes(enc)
        );

        return hasCommonCapabilities && hasCommonEncodings;
    }

    private startHandshakeCleanup(): void {
        // Clean up expired handshakes every minute
        const cleanupTimer = setInterval(() => {
            const now = Date.now();
            const expiredIds: string[] = [];

            for (const [id, request] of this.pendingHandshakes) {
                if (now - request.timestamp > this.handshakeTimeout) {
                    expiredIds.push(id);
                }
            }

            expiredIds.forEach(id => {
                this.pendingHandshakes.delete(id);
                logger.debug(`Cleaned up expired handshake: ${id}`);
            });

            this.expireInactiveSessions(new Date(now));
        }, 60000); // 1 minute

        if (typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
            (cleanupTimer as { unref: () => void }).unref();
        }
    }

    isHealthy(): boolean {
        return this.sessions.size >= 0;
    }
}
