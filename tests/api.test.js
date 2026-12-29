const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');

const { apiRoutes } = require('../dist/api/routes.js');
const { ConversationManager } = require('../dist/core/ConversationManager.js');
const { CommunicationPreferencesManager } = require('../dist/core/CommunicationPreferencesManager.js');
const { ErrorRecoveryManager } = require('../dist/core/ErrorRecoveryManager.js');
const { MessageRouter } = require('../dist/core/MessageRouter.js');
const { CommunicationTemplates } = require('../dist/core/CommunicationTemplates.js');
const { TelemetryService } = require('../dist/observability/TelemetryService.js');
const {
    AgentCommunicationProtocol,
    MockSocket,
    createAgentPayload,
    createCoreServices
} = require('./helpers.js');

const startApiServer = async (services) => {
    const app = express();
    app.use(express.json());
    app.use('/api', apiRoutes(
        services.agentRegistry,
        services.messageProtocol,
        services.taskOrchestrator,
        services.knowledgeSync,
        services.monitoringService,
        services.pluginManager,
        services.communicationPreferencesManager,
        services.conversationManager,
        services.agentCommunicationProtocol,
        services.errorRecoveryManager,
        services.messageRouter,
        services.communicationTemplates
    ));

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    server.keepAliveTimeout = 1;
    server.headersTimeout = 2;
    const address = server.address();
    return {
        baseUrl: `http://127.0.0.1:${address.port}/api`,
        close: () => new Promise(resolve => server.close(resolve))
    };
};

const apiFetch = (url, options = {}) => {
    return fetch(url, {
        ...options,
        headers: {
            Connection: 'close',
            ...options.headers
        }
    });
};

const createApiServices = () => {
    const services = createCoreServices();
    const telemetryService = new TelemetryService();
    const communicationTemplates = new CommunicationTemplates(services.monitoringService, telemetryService);

    return {
        ...services,
        telemetryService,
        communicationPreferencesManager: new CommunicationPreferencesManager(),
        conversationManager: new ConversationManager(services.agentRegistry, undefined, communicationTemplates),
        agentCommunicationProtocol: new AgentCommunicationProtocol(services.agentRegistry, services.securityManager),
        errorRecoveryManager: new ErrorRecoveryManager(services.monitoringService, telemetryService),
        messageRouter: new MessageRouter(services.agentRegistry, services.monitoringService, telemetryService),
        communicationTemplates
    };
};

const createSession = async (services) => {
    const initiator = await services.agentRegistry.registerAgent(
        createAgentPayload({ name: 'api-session-initiator', capabilities: ['messaging'] }),
        new MockSocket('api-session-initiator')
    );
    const target = await services.agentRegistry.registerAgent(
        createAgentPayload({ name: 'api-session-target', capabilities: ['messaging'] }),
        new MockSocket('api-session-target')
    );

    let handshakeRequest;
    services.agentCommunicationProtocol.on('handshake:initiated', request => {
        handshakeRequest = request;
    });

    await services.agentCommunicationProtocol.initiateHandshake(initiator.id, target.id, {
        requiredCapabilities: ['messaging'],
        preferredEncodings: ['json']
    });
    const response = await services.agentCommunicationProtocol.handleHandshakeRequest(handshakeRequest, target.id);
    await services.agentCommunicationProtocol.handleHandshakeResponse(response);

    return response.sessionId;
};

test('api exposes session lifecycle endpoints', async () => {
    const services = createApiServices();
    const sessionId = await createSession(services);
    const server = await startApiServer(services);

    try {
        let response = await apiFetch(`${server.baseUrl}/sessions/stats`);
        assert.equal(response.status, 200);
        let body = await response.json();
        assert.equal(body.total, 1);
        assert.equal(body.activeSessions, 1);

        response = await apiFetch(`${server.baseUrl}/sessions/${sessionId}/activity`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ metadata: { operation: 'api-test' } })
        });
        assert.equal(response.status, 200);
        body = await response.json();
        assert.equal(body.session.status, 'active');
        assert.equal(body.session.metadata.operation, 'api-test');

        response = await apiFetch(`${server.baseUrl}/sessions?status=active`);
        assert.equal(response.status, 200);
        body = await response.json();
        assert.equal(body.count, 1);
        assert.equal(body.sessions[0].id, sessionId);

        response = await apiFetch(`${server.baseUrl}/sessions/${sessionId}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reason: 'test_complete' })
        });
        assert.equal(response.status, 200);
        body = await response.json();
        assert.equal(body.session.status, 'closed');
        assert.equal(body.session.closeReason, 'test_complete');
    } finally {
        await server.close();
    }
});

test('api exposes message routing management endpoints', async () => {
    const services = createApiServices();
    const server = await startApiServer(services);

    try {
        const response = await apiFetch(`${server.baseUrl}/routing/strategies`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(typeof body.currentStrategy, 'string');
        assert.ok(Array.isArray(body.availableStrategies));
        assert.ok(body.availableStrategies.length > 0);
    } finally {
        await server.close();
    }
});

test('api exposes template stats before template id lookup', async () => {
    const services = createApiServices();
    const server = await startApiServer(services);

    try {
        const response = await apiFetch(`${server.baseUrl}/templates/stats`);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(typeof body.totalTemplates, 'number');
        assert.ok(body.totalTemplates > 0);
    } finally {
        await server.close();
    }
});
