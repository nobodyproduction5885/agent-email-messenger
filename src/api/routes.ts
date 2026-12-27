import express, { type Request, type Response } from 'express';
import { AgentRegistry } from '../core/AgentRegistry';
import { MessageProtocol } from '../core/MessageProtocol';
import { TaskOrchestrator } from '../core/TaskOrchestrator';
import { KnowledgeSync } from '../core/KnowledgeSync';
import { MonitoringService } from '../core/MonitoringService';
import { PluginManager } from '../core/PluginManager';
import { ConversationManager } from '../core/ConversationManager';
import { AgentCommunicationProtocol, type CommunicationSessionStatus } from '../core/AgentCommunicationProtocol';
import { CommunicationPreferencesManager } from '../core/CommunicationPreferencesManager';
import { logger } from '../utils/logger';
import type { MessagePriority, MessageType, TaskRequest, Task } from '../core/types';
import { ErrorRecoveryManager } from '../core/ErrorRecoveryManager';
import { MessageRouter } from '../core/MessageRouter';
import { CommunicationTemplates } from '../core/CommunicationTemplates';
import type { CommunicationTemplate } from '../core/CommunicationTemplates';

interface DiscoverQuery {
  type?: string;
  capabilities?: string[];
  metadata?: Record<string, unknown>;
}

interface MessageRequestBody {
  from: unknown;
  to: unknown;
  type: unknown;
  payload: unknown;
  priority?: unknown;
  ttl?: unknown;
}

interface TaskRequestBody {
  type: unknown;
  description: unknown;
  requirements: unknown;
  priority?: unknown;
  deadline?: unknown;
  dependencies?: unknown;
}

interface UpdateTaskStatusBody {
  status: unknown;
  result?: unknown;
  error?: unknown;
}

const TASK_STATUSES: readonly Task['status'][] = ['pending', 'assigned', 'in_progress', 'completed', 'failed'];
const SESSION_STATUSES: readonly CommunicationSessionStatus[] = ['negotiating', 'established', 'active', 'idle', 'expired', 'closed'];

const isStringArray = (value: unknown): value is string[] => {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
};

const parseCapabilities = (value: unknown): string[] | undefined => {
  if (typeof value === 'string') {
    return value.split(',').map(item => item.trim()).filter(Boolean);
  }
  if (isStringArray(value)) {
    return value;
  }
  return undefined;
};

const parseMetadata = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return parsed as Record<string, unknown>;
      }
    } catch (error) {
      logger.warn('Failed to parse metadata query parameter', error);
      return undefined;
    }
  }
  if (raw && typeof raw === 'object') {
    return raw as Record<string, unknown>;
  }
  return undefined;
};

const isCommunicationSessionStatus = (value: unknown): value is CommunicationSessionStatus => {
  return typeof value === 'string' && SESSION_STATUSES.includes(value as CommunicationSessionStatus);
};

const isMessageRequestBody = (body: MessageRequestBody): body is MessageRequestBody & {
  from: string;
  to: string;
  type: string;
  payload: Record<string, unknown> | unknown[] | string | number | boolean | null;
  priority?: MessagePriority;
  ttl?: number;
} => {
  return (
    typeof body.from === 'string' &&
    typeof body.to === 'string' &&
    typeof body.type === 'string' &&
    body.payload !== undefined
  );
};

const isTaskRequestBody = (body: TaskRequestBody): body is TaskRequestBody & {
  type: string;
  description: string;
  requirements: string[];
  priority?: MessagePriority;
  deadline?: string;
  dependencies?: string[];
} => {
  return (
    typeof body.type === 'string' &&
    typeof body.description === 'string' &&
    (Array.isArray(body.requirements) && body.requirements.every(item => typeof item === 'string'))
  );
};

const isUpdateTaskStatusBody = (body: UpdateTaskStatusBody): body is UpdateTaskStatusBody & {
  status: Task['status'];
} => {
  return typeof body.status === 'string' && TASK_STATUSES.includes(body.status as Task['status']);
};

export function apiRoutes(
  agentRegistry: AgentRegistry,
  messageProtocol: MessageProtocol,
  taskOrchestrator: TaskOrchestrator,
  knowledgeSync: KnowledgeSync,
  monitoringService: MonitoringService,
  pluginManager: PluginManager,
  communicationPreferencesManager: CommunicationPreferencesManager,
  conversationManager: ConversationManager,
  agentCommunicationProtocol: AgentCommunicationProtocol,
  errorRecoveryManager: ErrorRecoveryManager,
  messageRouter: MessageRouter,
  communicationTemplates: CommunicationTemplates
) {
  const router = express.Router();

  // Agent management endpoints
  router.get('/agents', (_req: Request, res: Response) => {
    try {
      const agents = agentRegistry.getAllAgents();
      res.json({
        count: agents.length,
        agents: agents.map(agent => ({
          id: agent.id,
          name: agent.name,
          type: agent.type,
          capabilities: agent.capabilities,
          status: agent.status,
          registeredAt: agent.registeredAt,
          lastSeen: agent.lastSeen
        }))
      });
    } catch (error) {
      logger.error('Failed to get agents:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/agents/:id', (req: Request, res: Response) => {
    try {
      const agentId = req.params.id;
      if (!agentId) {
        return res.status(400).json({ error: 'Agent ID is required' });
      }

      const agent = agentRegistry.getAgent(agentId);
      if (!agent) {
        return res.status(404).json({ error: 'Agent not found' });
      }
      res.json({
        id: agent.id,
        name: agent.name,
        type: agent.type,
        capabilities: agent.capabilities,
        status: agent.status,
        registeredAt: agent.registeredAt,
        lastSeen: agent.lastSeen,
        metadata: agent.metadata
      });
    } catch (error) {
      logger.error('Failed to get agent:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/agents/discover', (req: Request, res: Response) => {
    try {
      const { type, capabilities, metadata } = req.query;
      const query: DiscoverQuery = {};

      if (typeof type === 'string') {
        query.type = type;
      }

      const capabilityFilters = parseCapabilities(capabilities);
      if (capabilityFilters) {
        query.capabilities = capabilityFilters;
      }

      if (metadata !== undefined) {
        const metadataFilters = parseMetadata(metadata);
        if (!metadataFilters) {
          return res.status(400).json({ error: 'Invalid metadata JSON' });
        }
        query.metadata = metadataFilters;
      }

      const agents = agentRegistry.discoverAgents(query);
      res.json({
        count: agents.length,
        agents: agents.map(agent => ({
          id: agent.id,
          name: agent.name,
          type: agent.type,
          capabilities: agent.capabilities,
          status: agent.status
        }))
      });
    } catch (error) {
      logger.error('Failed to discover agents:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Message endpoints
  router.post('/messages/send', (req: Request, res: Response) => {
    try {
      const body = req.body as MessageRequestBody;

      if (!isMessageRequestBody(body)) {
        return res.status(400).json({ error: 'Invalid message payload' });
      }

      const priorityValue = (typeof body.priority === 'string' ? body.priority : undefined) as MessagePriority | undefined;
      const ttlValue = typeof body.ttl === 'number' ? body.ttl : undefined;

      const messageId = messageProtocol.sendMessage(
        body.from,
        body.to,
        body.type as MessageType,
        body.payload,
        priorityValue ?? 'normal',
        ttlValue
      );
      res.json({ messageId });
    } catch (error) {
      logger.error('Failed to send message:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/messages/stats', (_req: Request, res: Response) => {
    try {
      res.json({
        queueLength: messageProtocol.getMessageQueueLength(),
        deliveredCount: messageProtocol.getDeliveredMessageCount()
      });
    } catch (error) {
      logger.error('Failed to get message stats:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Task management endpoints
  router.post('/tasks', async (req: Request, res: Response) => {
    try {
      const body = req.body as TaskRequestBody;

      if (!isTaskRequestBody(body)) {
        return res.status(400).json({ error: 'Invalid task payload' });
      }

      const taskRequest: TaskRequest = {
        type: body.type,
        description: body.description,
        requirements: body.requirements
      };

      if (typeof body.priority === 'string') {
        taskRequest.priority = body.priority as MessagePriority;
      }

      if (typeof body.deadline === 'string') {
        taskRequest.deadline = new Date(body.deadline);
      }

      if (Array.isArray(body.dependencies)) {
        taskRequest.dependencies = body.dependencies.filter((item): item is string => typeof item === 'string');
      }

      const result = await taskOrchestrator.handleTaskRequest(taskRequest);

      res.json(result);
    } catch (error) {
      logger.error('Failed to create task:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/tasks/:id', (req: Request, res: Response) => {
    try {
      const taskId = req.params.id;
      if (!taskId) {
        return res.status(400).json({ error: 'Task ID is required' });
      }

      const task = taskOrchestrator.getTask(taskId);
      if (!task) {
        return res.status(404).json({ error: 'Task not found' });
      }
      res.json(task);
    } catch (error) {
      logger.error('Failed to get task:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/tasks', (req: Request, res: Response) => {
    try {
      const { agentId, status } = req.query;
      let tasks;

      if (agentId) {
        tasks = taskOrchestrator.getTasksByAgent(agentId as string);
      } else if (status === 'pending') {
        tasks = taskOrchestrator.getPendingTasks();
      } else if (status === 'active') {
        tasks = taskOrchestrator.getActiveTasks();
      } else {
        return res.status(400).json({ error: 'Invalid query parameters' });
      }

      res.json({
        count: tasks.length,
        tasks
      });
    } catch (error) {
      logger.error('Failed to get tasks:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/tasks/:id/status', async (req: Request, res: Response) => {
    try {
      const body = req.body as UpdateTaskStatusBody;

      if (!isUpdateTaskStatusBody(body)) {
        return res.status(400).json({ error: 'Status is required' });
      }

      const taskId = req.params.id;
      if (!taskId) {
        return res.status(400).json({ error: 'Task ID is required' });
      }

      await taskOrchestrator.updateTaskStatus(
        taskId,
        body.status,
        body.result,
        typeof body.error === 'string' ? body.error : undefined
      );
      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to update task status:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Knowledge management endpoints
  router.get('/knowledge', (req: Request, res: Response) => {
    try {
      const { domain, agentId } = req.query;
      let knowledge;

      if (domain) {
        knowledge = knowledgeSync.getKnowledgeByDomain(domain as string);
      } else if (agentId) {
        knowledge = knowledgeSync.getKnowledgeByAgent(agentId as string);
      } else {
        return res.status(400).json({ error: 'Domain or agentId required' });
      }

      res.json({
        count: knowledge.length,
        knowledge: knowledge.map(item => ({
          id: item.id,
          type: item.type,
          metadata: item.metadata
        }))
      });
    } catch (error) {
      logger.error('Failed to get knowledge:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/knowledge/:id', (req: Request, res: Response) => {
    try {
      const knowledgeId = req.params.id;
      if (!knowledgeId) {
        return res.status(400).json({ error: 'Knowledge ID is required' });
      }

      const item = knowledgeSync.getKnowledgeItem(knowledgeId);
      if (!item) {
        return res.status(404).json({ error: 'Knowledge item not found' });
      }
      res.json(item);
    } catch (error) {
      logger.error('Failed to get knowledge item:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/knowledge/stats', (_req: Request, res: Response) => {
    try {
      res.json({
        totalItems: knowledgeSync.getKnowledgeGraphSize()
      });
    } catch (error) {
      logger.error('Failed to get knowledge stats:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Plugin management endpoints
  router.get('/plugins', (_req: Request, res: Response) => {
    try {
      const plugins = pluginManager.getAllPlugins();
      res.json({
        count: plugins.length,
        plugins: plugins.map((plugin: any) => ({
          name: plugin.name,
          version: plugin.version,
          description: plugin.description,
          author: plugin.author,
          capabilities: plugin.capabilities
        }))
      });
    } catch (error) {
      logger.error('Failed to get plugins:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/plugins/capabilities/:capability', (req: Request, res: Response) => {
    try {
      const capability = req.params.capability;
      if (!capability) {
        return res.status(400).json({ error: 'Capability is required' });
      }

      const plugins = pluginManager.getPluginsByCapability(capability);
      res.json({
        count: plugins.length,
        plugins: plugins.map((plugin: any) => ({
          name: plugin.name,
          version: plugin.version,
          capabilities: plugin.capabilities
        }))
      });
    } catch (error) {
      logger.error('Failed to get plugins by capability:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Conversation management endpoints
  router.post('/conversations', (req: Request, res: Response) => {
    try {
      const { type, title, participants, settings } = req.body as {
        type: 'direct' | 'group';
        title?: string;
        participants?: string[];
        settings?: any;
      };

      if (!type || !['direct', 'group'].includes(type)) {
        return res.status(400).json({ error: 'Valid conversation type required' });
      }

      let conversationId: string;
      if (type === 'group') {
        if (!title) {
          return res.status(400).json({ error: 'Title required for group conversations' });
        }
        conversationId = conversationManager.createGroupConversation(
          'system', // API calls are from system
          title,
          participants || [],
          settings
        );
      } else {
        if (!participants || participants.length !== 1 || !participants[0]) {
          return res.status(400).json({ error: 'Direct conversations require exactly one participant' });
        }
        conversationId = conversationManager.createDirectConversation('system', participants[0]);
      }

      res.json({ conversationId });
    } catch (error) {
      logger.error('Failed to create conversation:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/conversations/:id', (req: Request, res: Response) => {
    try {
      const conversationId = req.params.id;
      if (!conversationId) {
        return res.status(400).json({ error: 'Conversation ID is required' });
      }

      const conversation = conversationManager.getConversation(conversationId);
      if (!conversation) {
        return res.status(404).json({ error: 'Conversation not found' });
      }

      res.json(conversation);
    } catch (error) {
      logger.error('Failed to get conversation:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/conversations/:id/messages', async (req: Request, res: Response) => {
    try {
      const conversationId = req.params.id;
      const limit = req.query.limit ? parseInt(req.query.limit as string) : undefined;
      const before = req.query.before ? new Date(req.query.before as string) : undefined;

      if (!conversationId) {
        return res.status(400).json({ error: 'Conversation ID is required' });
      }

      const messages = await conversationManager.getConversationMessageHistory(conversationId, limit, before?.getTime());
      res.json({
        count: messages.length,
        messages
      });
    } catch (error) {
      logger.error('Failed to get conversation messages:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/conversations/:id/participants', (req: Request, res: Response) => {
    try {
      const conversationId = req.params.id;
      const { agentId } = req.body as { agentId: string };

      if (!conversationId || !agentId) {
        return res.status(400).json({ error: 'Conversation ID and agent ID are required' });
      }

      const success = conversationManager.addParticipant(conversationId, agentId);
      if (!success) {
        return res.status(400).json({ error: 'Failed to add participant' });
      }

      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to add participant:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  (router as any).delete('/conversations/:id/participants/:agentId', (req: Request, res: Response) => {
    try {
      const { id: conversationId, agentId } = req.params;

      if (!conversationId || !agentId) {
        return res.status(400).json({ error: 'Conversation ID and agent ID are required' });
      }

      const success = conversationManager.removeParticipant(conversationId, agentId);
      if (!success) {
        return res.status(400).json({ error: 'Failed to remove participant' });
      }

      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to remove participant:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/conversations/:id/settings', (req: Request, res: Response) => {
    try {
      const conversationId = req.params.id;
      const settings = req.body as any;

      if (!conversationId || !settings) {
        return res.status(400).json({ error: 'Conversation ID and settings are required' });
      }

      const success = conversationManager.updateConversationSettings(conversationId, settings, 'system');
      if (!success) {
        return res.status(400).json({ error: 'Failed to update settings' });
      }

      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to update conversation settings:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/conversations', (req: Request, res: Response) => {
    try {
      const { type, agentId } = req.query;
      let conversations;

      if (agentId) {
        conversations = conversationManager.getAgentConversations(agentId as string);
      } else if (type === 'group') {
        conversations = conversationManager.getGroupConversations();
      } else if (type === 'public') {
        conversations = conversationManager.getPublicConversations();
      } else {
        conversations = conversationManager.getActiveConversations();
      }

      res.json({
        count: conversations.length,
        conversations
      });
    } catch (error) {
      logger.error('Failed to get conversations:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Communication session lifecycle endpoints
  router.get('/sessions/stats', (_req: Request, res: Response) => {
    try {
      res.json(agentCommunicationProtocol.getSessionStats());
    } catch (error) {
      logger.error('Failed to get session stats:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/sessions/expire', (req: Request, res: Response) => {
    try {
      const body = req.body as { now?: unknown };
      let now = new Date();

      if (typeof body.now === 'string') {
        const parsed = new Date(body.now);
        if (Number.isNaN(parsed.getTime())) {
          return res.status(400).json({ error: 'Invalid now timestamp' });
        }
        now = parsed;
      }

      const expiredSessionIds = agentCommunicationProtocol.expireInactiveSessions(now);
      res.json({ count: expiredSessionIds.length, expiredSessionIds });
    } catch (error) {
      logger.error('Failed to expire inactive sessions:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/sessions', (req: Request, res: Response) => {
    try {
      const { agentId, status } = req.query;
      if (status !== undefined && !isCommunicationSessionStatus(status)) {
        return res.status(400).json({ error: 'Invalid session status' });
      }

      const sessions = typeof agentId === 'string'
        ? agentCommunicationProtocol.getAgentSessions(agentId)
        : agentCommunicationProtocol.getSessions();
      const filteredSessions = isCommunicationSessionStatus(status)
        ? sessions.filter(session => session.status === status)
        : sessions;

      res.json({
        count: filteredSessions.length,
        sessions: filteredSessions
      });
    } catch (error) {
      logger.error('Failed to get sessions:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/sessions/:id', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.id;
      if (!sessionId) {
        return res.status(400).json({ error: 'Session ID is required' });
      }

      const session = agentCommunicationProtocol.getSession(sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }

      res.json(session);
    } catch (error) {
      logger.error('Failed to get session:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/sessions/:id/activity', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.id;
      const body = req.body as { metadata?: unknown };
      const metadata = body.metadata ?? {};

      if (!sessionId) {
        return res.status(400).json({ error: 'Session ID is required' });
      }

      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
        return res.status(400).json({ error: 'Metadata must be an object' });
      }

      const success = agentCommunicationProtocol.updateSessionActivity(sessionId, metadata as Record<string, unknown>);
      if (!success) {
        return res.status(404).json({ error: 'Session not found or inactive' });
      }

      res.json({ success: true, session: agentCommunicationProtocol.getSession(sessionId) });
    } catch (error) {
      logger.error('Failed to update session activity:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/sessions/:id/heartbeat', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.id;
      if (!sessionId) {
        return res.status(400).json({ error: 'Session ID is required' });
      }

      const success = agentCommunicationProtocol.recordHeartbeat(sessionId);
      if (!success) {
        return res.status(404).json({ error: 'Session not found or inactive' });
      }

      res.json({ success: true, session: agentCommunicationProtocol.getSession(sessionId) });
    } catch (error) {
      logger.error('Failed to record session heartbeat:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/sessions/:id/idle', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.id;
      if (!sessionId) {
        return res.status(400).json({ error: 'Session ID is required' });
      }

      const success = agentCommunicationProtocol.markSessionIdle(sessionId);
      if (!success) {
        return res.status(404).json({ error: 'Session not found or inactive' });
      }

      res.json({ success: true, session: agentCommunicationProtocol.getSession(sessionId) });
    } catch (error) {
      logger.error('Failed to mark session idle:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  (router as any).delete('/sessions/:id', (req: Request, res: Response) => {
    try {
      const sessionId = req.params.id;
      if (!sessionId) {
        return res.status(400).json({ error: 'Session ID is required' });
      }

      const body = req.body as { reason?: unknown };
      const reason = typeof body.reason === 'string' ? body.reason : 'api_request';
      const success = agentCommunicationProtocol.closeSession(sessionId, reason);
      if (!success) {
        return res.status(404).json({ error: 'Session not found' });
      }

      res.json({ success: true, session: agentCommunicationProtocol.getSession(sessionId) });
    } catch (error) {
      logger.error('Failed to close session:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Monitoring endpoints
  router.get('/monitoring/dashboard', (_req: Request, res: Response) => {
    try {
      const data = monitoringService.getDashboardData();
      res.json(data);
    } catch (error) {
      logger.error('Failed to get dashboard data:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/monitoring/events', (req: Request, res: Response) => {
    try {
      const { type, since } = req.query;
      const sinceDate = since ? new Date(since as string) : undefined;
      const events = monitoringService.getEvents(type as string, sinceDate);
      res.json({
        count: events.length,
        events
      });
    } catch (error) {
      logger.error('Failed to get monitoring events:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/monitoring/metrics', (_req: Request, res: Response) => {
    try {
      const metrics = monitoringService.getMetrics();
      res.json(metrics);
    } catch (error) {
      logger.error('Failed to get metrics:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/monitoring/alerts', (_req: Request, res: Response) => {
    try {
      const alerts = monitoringService.checkAlerts();
      res.json({
        count: alerts.length,
        alerts
      });
    } catch (error) {
      logger.error('Failed to check alerts:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Communication preferences endpoints
  router.get('/preferences/:agentId', async (req: Request, res: Response) => {
    try {
      const agentId = req.params.agentId;
      if (!agentId) {
        return res.status(400).json({ error: 'Agent ID is required' });
      }

      const preferences = await communicationPreferencesManager.getPreferences(agentId);
      res.json({ agentId, preferences });
    } catch (error) {
      logger.error('Failed to get preferences:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/preferences/:agentId', async (req: Request, res: Response) => {
    try {
      const agentId = req.params.agentId;
      if (!agentId) {
        return res.status(400).json({ error: 'Agent ID is required' });
      }

      const preferences = req.body;
      if (!preferences || typeof preferences !== 'object') {
        return res.status(400).json({ error: 'Preferences object is required' });
      }

      await communicationPreferencesManager.updatePreferences(agentId, preferences);
      res.json({ success: true, agentId });
    } catch (error) {
      logger.error('Failed to update preferences:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/preferences/:agentId/settings/:key', async (req: Request, res: Response) => {
    try {
      const { agentId, key } = req.params;
      if (!agentId || !key) {
        return res.status(400).json({ error: 'Agent ID and setting key are required' });
      }

      const value = await communicationPreferencesManager.getCustomSetting(agentId, key);
      res.json({ agentId, key, value });
    } catch (error) {
      logger.error('Failed to get custom setting:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/preferences/:agentId/settings/:key', async (req: Request, res: Response) => {
    try {
      const { agentId, key } = req.params;
      if (!agentId || !key) {
        return res.status(400).json({ error: 'Agent ID and setting key are required' });
      }

      const body = req.body as { value?: unknown };
      if (body.value === undefined) {
        return res.status(400).json({ error: 'Value is required' });
      }

      await communicationPreferencesManager.setCustomSetting(agentId, key, body.value);
      res.json({ success: true, agentId, key });
    } catch (error) {
      logger.error('Failed to set custom setting:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Error recovery and retry management endpoints
  router.get('/error-recovery/stats', (_req: Request, res: Response) => {
    try {
      const stats = errorRecoveryManager.getRetryStats();
      res.json(stats);
    } catch (error) {
      logger.error('Failed to get error recovery stats:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/error-recovery/dead-letter', (req: Request, res: Response) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 50;
      const deadLetter = errorRecoveryManager.getDeadLetterQueue(limit);
      res.json({
        count: deadLetter.length,
        entries: deadLetter
      });
    } catch (error) {
      logger.error('Failed to get dead letter queue:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/error-recovery/dead-letter/:operationId/retry', async (req: Request, res: Response) => {
    try {
      const { operationId } = req.params;
      if (!operationId) {
        return res.status(400).json({ error: 'Operation ID is required' });
      }

      const success = await errorRecoveryManager.retryFromDeadLetter(operationId);
      if (!success) {
        return res.status(404).json({ error: 'Operation not found in dead letter queue' });
      }

      res.json({ success: true, operationId });
    } catch (error) {
      logger.error('Failed to retry operation from dead letter queue:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/error-recovery/circuit-breakers', (_req: Request, res: Response) => {
    try {
      const stats = errorRecoveryManager.getRetryStats();
      res.json({
        circuitBreakers: stats.circuitBreakers,
        totalCircuits: Object.keys(stats.circuitBreakers).length
      });
    } catch (error) {
      logger.error('Failed to get circuit breaker status:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/error-recovery/cleanup', (_req: Request, res: Response) => {
    try {
      errorRecoveryManager.cleanup();
      res.json({ success: true, message: 'Error recovery cleanup completed' });
    } catch (error) {
      logger.error('Failed to cleanup error recovery:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Communication templates endpoints
  router.get('/templates', (req: Request, res: Response) => {
    try {
      const category = req.query.category as string;
      const templates = communicationTemplates.getTemplates(category);
      res.json({
        count: templates.length,
        templates: templates.map(template => ({
          id: template.id,
          name: template.name,
          description: template.description,
          category: template.category,
          tags: template.tags,
          version: template.version,
          author: template.author,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
          metadata: template.metadata
        }))
      });
    } catch (error) {
      logger.error('Failed to get templates:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/templates/search', (req: Request, res: Response) => {
    try {
      const query = req.query.q as string;
      if (!query) {
        return res.status(400).json({ error: 'Search query is required' });
      }

      const templates = communicationTemplates.searchTemplates(query);
      res.json({
        count: templates.length,
        templates: templates.map(template => ({
          id: template.id,
          name: template.name,
          description: template.description,
          category: template.category,
          tags: template.tags,
          metadata: template.metadata
        }))
      });
    } catch (error) {
      logger.error('Failed to search templates:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/templates/stats', (_req: Request, res: Response) => {
    try {
      const stats = communicationTemplates.getTemplateStats();
      res.json(stats);
    } catch (error) {
      logger.error('Failed to get template stats:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/templates/:id', (req: Request, res: Response) => {
    try {
      const templateId = req.params.id;
      if (!templateId) {
        return res.status(400).json({ error: 'Template ID is required' });
      }

      const template = communicationTemplates.getTemplate(templateId);
      if (!template) {
        return res.status(404).json({ error: 'Template not found' });
      }

      res.json(template);
    } catch (error) {
      logger.error('Failed to get template:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/templates', (req: Request, res: Response) => {
    try {
      const templateData = req.body as Omit<CommunicationTemplate, 'id' | 'createdAt' | 'updatedAt'>;
      const templateId = communicationTemplates.createTemplate(templateData);
      res.status(201).json({ templateId });
    } catch (error) {
      logger.error('Failed to create template:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/templates/:id', (req: Request, res: Response) => {
    try {
      const templateId = req.params.id;
      if (!templateId) {
        return res.status(400).json({ error: 'Template ID is required' });
      }

      const updates = req.body as Partial<CommunicationTemplate>;
      const success = communicationTemplates.updateTemplate(templateId, updates);
      if (!success) {
        return res.status(404).json({ error: 'Template not found' });
      }

      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to update template:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  (router as any).delete('/templates/:id', (req: Request, res: Response) => {
    try {
      const templateId = req.params.id;
      if (!templateId) {
        return res.status(400).json({ error: 'Template ID is required' });
      }

      const success = communicationTemplates.deleteTemplate(templateId);
      if (!success) {
        return res.status(404).json({ error: 'Template not found' });
      }

      res.json({ success: true });
    } catch (error) {
      logger.error('Failed to delete template:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/conversations/from-template', (req: Request, res: Response) => {
    try {
      const { templateId, participants, variables } = req.body as {
        templateId: string;
        participants: string[];
        variables?: Record<string, unknown>;
      };

      if (!templateId || !participants || !Array.isArray(participants)) {
        return res.status(400).json({ error: 'Template ID and participants array are required' });
      }

      // Use 'system' as the initiator for API calls
      const result = conversationManager.createConversationFromTemplate(
        templateId,
        'system',
        participants,
        variables || {}
      );

      if (!result) {
        return res.status(400).json({ error: 'Failed to create conversation from template' });
      }

      res.status(201).json(result);
    } catch (error) {
      logger.error('Failed to create conversation from template:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Message routing management endpoints
  router.get('/routing/strategies', (_req: Request, res: Response) => {
    try {
      const strategies = messageRouter.getAvailableStrategies();
      const current = messageRouter.getCurrentStrategy();
      res.json({
        currentStrategy: current,
        availableStrategies: strategies
      });
    } catch (error) {
      logger.error('Failed to get routing strategies:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.put('/routing/strategy', (req: Request, res: Response) => {
    try {
      const { strategy } = req.body as { strategy: string };
      if (!strategy) {
        return res.status(400).json({ error: 'Strategy name is required' });
      }

      messageRouter.setStrategy(strategy);
      res.json({ success: true, currentStrategy: strategy });
    } catch (error) {
      logger.error('Failed to set routing strategy:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/routing/metrics', (_req: Request, res: Response) => {
    try {
      const metrics = messageRouter.getMetrics();
      res.json(metrics);
    } catch (error) {
      logger.error('Failed to get routing metrics:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.get('/routing/history', (req: Request, res: Response) => {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string) : 100;
      const history = messageRouter.getRouteHistory(limit);
      res.json({
        count: history.length,
        history
      });
    } catch (error) {
      logger.error('Failed to get routing history:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  router.post('/routing/reset-metrics', (_req: Request, res: Response) => {
    try {
      messageRouter.resetLoadMetrics();
      res.json({ success: true, message: 'Load metrics reset' });
    } catch (error) {
      logger.error('Failed to reset routing metrics:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}
