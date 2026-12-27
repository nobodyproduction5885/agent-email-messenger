import express, { type Request, type Response, type NextFunction } from 'express';
import { createServer, type Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import { promises as fs } from 'fs';
import path from 'path';
import { AgentRegistry } from './core/AgentRegistry';
import { MessageProtocol } from './core/MessageProtocol';
import { SecurityManager } from './core/SecurityManager';
import { TaskOrchestrator } from './core/TaskOrchestrator';
import { KnowledgeSync } from './core/KnowledgeSync';
import { MonitoringService } from './core/MonitoringService';
import { PluginManager } from './core/PluginManager';
import { ConversationManager } from './core/ConversationManager';
import { PresenceManager } from './core/PresenceManager';
import { ReactionManager } from './core/ReactionManager';
import { MessageHistoryStore } from './core/MessageHistoryStore';
import { AgentCommunicationProtocol } from './core/AgentCommunicationProtocol';
import { CommunicationPreferencesManager } from './core/CommunicationPreferencesManager';
import { ErrorRecoveryManager } from './core/ErrorRecoveryManager';
import { MessageRouter } from './core/MessageRouter';
import { CommunicationTemplates } from './core/CommunicationTemplates';
import { apiRoutes } from './api/routes';
import { logger } from './utils/logger';
import { TelemetryService } from './observability/TelemetryService';
import { ExtensionRegistry } from './extensions';
import { ObservabilityConnector, OBSERVABILITY_CONNECTOR_MANIFEST } from './extensions/connectors/ObservabilityConnector';

class AICommunicationNetwork {
  private app: ReturnType<typeof express>;
  private server: HttpServer;
  private io: Server;
  private agentRegistry!: AgentRegistry;
  private messageProtocol!: MessageProtocol;
  private securityManager!: SecurityManager;
  private taskOrchestrator!: TaskOrchestrator;
  private knowledgeSync!: KnowledgeSync;
  private monitoringService!: MonitoringService;
  private pluginManager!: PluginManager;
  private conversationManager!: ConversationManager;
  private presenceManager!: PresenceManager;
  private reactionManager!: ReactionManager;
  private messageHistoryStore!: MessageHistoryStore;
  private agentCommunicationProtocol!: AgentCommunicationProtocol;
  private communicationPreferencesManager!: CommunicationPreferencesManager;
  private errorRecoveryManager!: ErrorRecoveryManager;
  private telemetryService!: TelemetryService;
  private extensionRegistry: ExtensionRegistry = new ExtensionRegistry();
  private messageRouter!: MessageRouter;
  private communicationTemplates!: CommunicationTemplates;

  constructor() {
    this.app = express();
    this.server = createServer(this.app as unknown as Parameters<typeof createServer>[0]);
    this.io = new Server(this.server, {
      cors: {
        origin: process.env.CORS_ORIGIN || '*',
        methods: ['GET', 'POST']
      }
    });

    this.telemetryService = new TelemetryService();
    this.initializeCoreServices();
    this.setupMiddleware();
    this.setupRoutes();
    this.setupSocketHandlers();
  }

  private initializeCoreServices() {
    this.securityManager = new SecurityManager();
    this.monitoringService = new MonitoringService();
    this.monitoringService.attachTelemetry(this.telemetryService);

    this.pluginManager = new PluginManager(this.telemetryService);
    this.agentRegistry = new AgentRegistry(this.securityManager);

    // Initialize message history store
    this.messageHistoryStore = new MessageHistoryStore();

    this.communicationTemplates = new CommunicationTemplates(this.monitoringService, this.telemetryService);
    this.conversationManager = new ConversationManager(this.agentRegistry, this.messageHistoryStore, this.communicationTemplates);
    this.presenceManager = new PresenceManager(this.agentRegistry);
    this.reactionManager = new ReactionManager();
    this.agentCommunicationProtocol = new AgentCommunicationProtocol(this.agentRegistry, this.securityManager);
    this.communicationPreferencesManager = new CommunicationPreferencesManager();
    this.errorRecoveryManager = new ErrorRecoveryManager(this.monitoringService, this.telemetryService);
    this.messageRouter = new MessageRouter(this.agentRegistry, this.monitoringService, this.telemetryService);
    this.messageProtocol = new MessageProtocol(
      this.agentRegistry,
      this.securityManager,
      this.monitoringService,
      this.pluginManager,
      this.telemetryService,
      this.conversationManager,
      this.communicationPreferencesManager,
      this.errorRecoveryManager,
      this.messageRouter
    );
    this.taskOrchestrator = new TaskOrchestrator(
      this.agentRegistry,
      this.messageProtocol,
      this.monitoringService,
      this.pluginManager,
      this.telemetryService,
      this.errorRecoveryManager
    );
    this.knowledgeSync = new KnowledgeSync(
      this.agentRegistry,
      this.messageProtocol,
      this.pluginManager,
      this.telemetryService
    );

    this.monitoringService.setProviders({
      agentRegistry: this.agentRegistry,
      taskOrchestrator: this.taskOrchestrator,
      knowledgeSync: this.knowledgeSync
    });

    this.agentRegistry.on('agent:registered', agent => {
      void this.pluginManager.executeHook('onAgentRegister', agent);
      this.monitoringService.recordEvent('agent_registered', { agentId: agent.id });
      this.telemetryService.trackActiveAgents(this.agentRegistry.getOnlineAgents().length);
    });

    this.agentRegistry.on('agent:unregistered', agent => {
      this.monitoringService.recordEvent('agent_unregistered', { agentId: agent.id });
      this.telemetryService.trackActiveAgents(this.agentRegistry.getOnlineAgents().length);
    });

    this.agentRegistry.on('agent:online', () => {
      void this.telemetryService.runInSpan('tasks.process_pending', async _span => {
        await this.taskOrchestrator.processPendingTasks();
      }).catch(error => {
        logger.error('Failed to process pending tasks', error);
      });
    });

    this.agentRegistry.on('agent:offline', () => {
      this.telemetryService.trackActiveAgents(this.agentRegistry.getOnlineAgents().length);
    });

    // Set up reaction broadcasting
    this.reactionManager.on('reaction:added', (update) => {
      this.broadcastReactionUpdate(update);
    });

    this.reactionManager.on('reaction:removed', (update) => {
      this.broadcastReactionUpdate(update);
    });

    logger.info('Core services initialized');
  }

  private async registerExtensions() {
    try {
      this.extensionRegistry.registerConnector(OBSERVABILITY_CONNECTOR_MANIFEST, context => new ObservabilityConnector(context));
    } catch (error) {
      logger.error('Failed to register connectors', error);
      return;
    }

    await this.extensionRegistry.activateAll({
      telemetry: this.telemetryService,
      monitoring: this.monitoringService,
      plugins: this.pluginManager
    });
  }

  private setupMiddleware() {
    this.app.use(this.telemetryService.requestMiddleware);
    this.app.use(helmet());
    this.app.use(cors());
    this.app.use(express.json({ limit: '10mb' }));
    this.app.use(express.urlencoded({ extended: true }));

    this.app.use((req: Request, _res: Response, next: NextFunction) => {
      logger.info(`${req.method} ${req.path}`, {
        ip: req.ip,
        userAgent: req.get('User-Agent')
      });
      next();
    });
  }

  private setupRoutes() {
    this.app.use('/api', apiRoutes(
      this.agentRegistry,
      this.messageProtocol,
      this.taskOrchestrator,
      this.knowledgeSync,
      this.monitoringService,
      this.pluginManager,
      this.communicationPreferencesManager,
      this.conversationManager,
      this.agentCommunicationProtocol,
      this.errorRecoveryManager,
      this.messageRouter,
      this.communicationTemplates
    ));

    // Dashboard route
    this.app.get('/dashboard', async (_req: Request, res: Response) => {
      try {
        const dashboardPath = path.join(process.cwd(), 'public', 'dashboard.html');
        const html = await fs.readFile(dashboardPath, 'utf-8');
        res.setHeader('Content-Type', 'text/html');
        res.send(html);
      } catch (error) {
        logger.error('Failed to serve dashboard:', error);
        res.status(500).send('Dashboard not available');
      }
    });

    this.app.get('/health/live', (_req: Request, res: Response) => {
      res.json({ status: 'alive', timestamp: new Date().toISOString() });
    });

    this.app.get('/health/ready', (_req: Request, res: Response) => {
      const readiness = {
        agentRegistry: this.agentRegistry.isHealthy(),
        messageProtocol: this.messageProtocol.isHealthy(),
        taskOrchestrator: this.taskOrchestrator.isHealthy(),
        knowledgeSync: this.knowledgeSync.isHealthy(),
        monitoring: this.monitoringService.isHealthy(),
        plugins: this.pluginManager.isHealthy(),
        conversationManager: this.conversationManager.isHealthy(),
        presenceManager: this.presenceManager.isHealthy(),
        reactionManager: this.reactionManager.isHealthy(),
        messageHistoryStore: this.messageHistoryStore.isHealthy(),
        agentCommunicationProtocol: this.agentCommunicationProtocol.isHealthy(),
        errorRecoveryManager: this.errorRecoveryManager.isHealthy(),
        communicationPreferencesManager: this.communicationPreferencesManager.isHealthy(),
        messageRouter: this.messageRouter.isHealthy(),
        communicationTemplates: this.communicationTemplates.isHealthy()
      };

      const ready = Object.values(readiness).every(Boolean);
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'degraded',
        readiness,
        timestamp: new Date().toISOString()
      });
    });

    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        services: {
          agentRegistry: this.agentRegistry.isHealthy(),
          messageProtocol: this.messageProtocol.isHealthy(),
          taskOrchestrator: this.taskOrchestrator.isHealthy(),
          knowledgeSync: this.knowledgeSync.isHealthy(),
          monitoring: this.monitoringService.isHealthy(),
          conversationManager: this.conversationManager.isHealthy(),
          presenceManager: this.presenceManager.isHealthy(),
          reactionManager: this.reactionManager.isHealthy(),
          messageHistoryStore: this.messageHistoryStore.isHealthy(),
          agentCommunicationProtocol: this.agentCommunicationProtocol.isHealthy(),
          errorRecoveryManager: this.errorRecoveryManager.isHealthy(),
          messageRouter: this.messageRouter.isHealthy(),
          communicationTemplates: this.communicationTemplates.isHealthy()
        },
        telemetry: this.telemetryService.getSnapshot()
      });
    });

    this.app.get('/metrics', this.telemetryService.metricsHandler);

    this.app.get('/observability/events', (req: Request, res: Response) => {
      const { type, since } = req.query;
      let sinceDate: Date | undefined;
      if (typeof since === 'string') {
        const parsed = new Date(since);
        if (!Number.isNaN(parsed.getTime())) {
          sinceDate = parsed;
        }
      }

      const events = this.monitoringService.getEvents(
        typeof type === 'string' ? type : undefined,
        sinceDate
      );
      res.json({ count: events.length, events });
    });

    this.app.get('/observability/dashboard', (_req: Request, res: Response) => {
      res.json(this.monitoringService.getDashboardData());
    });

    this.app.get('/extensions', async (_req: Request, res: Response) => {
      await this.extensionRegistry.refreshHealth();
      res.json({ connectors: this.extensionRegistry.listConnectors() });
    });
  }

  private setupSocketHandlers() {
    this.io.on('connection', (socket) => {
      logger.info(`Agent connected: ${socket.id}`);

      socket.on('register', async (data) => {
        await this.telemetryService.runInSpan('socket.register', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = await this.agentRegistry.registerAgent(data, socket);
            this.telemetryService.trackActiveAgents(this.agentRegistry.getOnlineAgents().length);
            socket.emit('registered', { agentId: agent.id });
          } catch (error) {
            logger.error('Registration failed:', error);
            socket.emit('error', { type: 'registration_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('message', async (data) => {
        await this.telemetryService.runInSpan('socket.message', async span => {
          span.attributes.socketId = socket.id;
          try {
            await this.messageProtocol.handleMessage(data, socket);
          } catch (error) {
            logger.error('Message handling failed:', error);
            socket.emit('error', { type: 'message_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('task_request', async (data) => {
        await this.telemetryService.runInSpan('socket.task_request', async span => {
          span.attributes.socketId = socket.id;
          try {
            const result = await this.taskOrchestrator.handleTaskRequest(data, socket);
            socket.emit('task_response', result);
          } catch (error) {
            logger.error('Task request failed:', error);
            socket.emit('error', { type: 'task_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('knowledge_sync', async (data) => {
        await this.telemetryService.runInSpan('socket.knowledge_sync', async span => {
          span.attributes.socketId = socket.id;
          try {
            await this.knowledgeSync.handleSyncRequest(data, socket);
          } catch (error) {
            logger.error('Knowledge sync failed:', error);
            socket.emit('error', { type: 'sync_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('presence_update', async (data) => {
        await this.telemetryService.runInSpan('socket.presence_update', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent) {
              this.presenceManager.updatePresence(agent.id, data.status, data.customStatus);
            }
          } catch (error) {
            logger.error('Presence update failed:', error);
            socket.emit('error', { type: 'presence_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('typing_start', async (data) => {
        await this.telemetryService.runInSpan('socket.typing_start', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent && data.conversationId) {
              this.presenceManager.setTypingIndicator(agent.id, data.conversationId);
            }
          } catch (error) {
            logger.error('Typing start failed:', error);
            socket.emit('error', { type: 'typing_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('typing_stop', async () => {
        await this.telemetryService.runInSpan('socket.typing_stop', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent) {
              this.presenceManager.clearTypingIndicator(agent.id);
            }
          } catch (error) {
            logger.error('Typing stop failed:', error);
            socket.emit('error', { type: 'typing_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('reaction_add', async (data) => {
        await this.telemetryService.runInSpan('socket.reaction_add', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent && data.messageId && data.emoji) {
              this.reactionManager.addReaction(data.messageId, agent.id, data.emoji);
            }
          } catch (error) {
            logger.error('Reaction add failed:', error);
            socket.emit('error', { type: 'reaction_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('reaction_remove', async (data) => {
        await this.telemetryService.runInSpan('socket.reaction_remove', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent && data.messageId && data.emoji) {
              this.reactionManager.removeReaction(data.messageId, agent.id, data.emoji);
            }
          } catch (error) {
            logger.error('Reaction remove failed:', error);
            socket.emit('error', { type: 'reaction_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('reaction_toggle', async (data) => {
        await this.telemetryService.runInSpan('socket.reaction_toggle', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent && data.messageId && data.emoji) {
              this.reactionManager.toggleReaction(data.messageId, agent.id, data.emoji);
            }
          } catch (error) {
            logger.error('Reaction toggle failed:', error);
            socket.emit('error', { type: 'reaction_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('preference_update', async (data) => {
        await this.telemetryService.runInSpan('socket.preference_update', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent && data.preferences) {
              await this.communicationPreferencesManager.updatePreferences(agent.id, data.preferences);
              socket.emit('preference_updated', { agentId: agent.id });
            }
          } catch (error) {
            logger.error('Preference update failed:', error);
            socket.emit('error', { type: 'preference_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('preference_get', async () => {
        await this.telemetryService.runInSpan('socket.preference_get', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (agent) {
              const preferences = await this.communicationPreferencesManager.getPreferences(agent.id);
              socket.emit('preference_data', { agentId: agent.id, preferences });
            }
          } catch (error) {
            logger.error('Preference get failed:', error);
            socket.emit('error', { type: 'preference_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_create', async (data) => {
        await this.telemetryService.runInSpan('socket.conversation_create', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent) {
              socket.emit('error', { type: 'conversation_failed', message: 'Agent not found' });
              return;
            }

            let conversationId: string;
            if (data.type === 'group') {
              conversationId = this.conversationManager.createGroupConversation(
                agent.id,
                data.title,
                data.participants || [],
                data.settings
              );
            } else if (data.type === 'direct') {
              if (!data.participants || data.participants.length !== 1) {
                socket.emit('error', { type: 'conversation_failed', message: 'Direct conversations require exactly one participant' });
                return;
              }
              conversationId = this.conversationManager.createDirectConversation(agent.id, data.participants[0]);
            } else {
              socket.emit('error', { type: 'conversation_failed', message: 'Invalid conversation type' });
              return;
            }

            socket.emit('conversation_created', { conversationId, agentId: agent.id });
          } catch (error) {
            logger.error('Conversation create failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_join', async (data) => {
        await this.telemetryService.runInSpan('socket.conversation_join', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent || !data.conversationId) {
              socket.emit('error', { type: 'conversation_failed', message: 'Invalid request' });
              return;
            }

            const success = this.conversationManager.addParticipant(data.conversationId, agent.id);
            if (success) {
              socket.emit('conversation_joined', { conversationId: data.conversationId, agentId: agent.id });
            } else {
              socket.emit('error', { type: 'conversation_failed', message: 'Failed to join conversation' });
            }
          } catch (error) {
            logger.error('Conversation join failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_leave', async (data) => {
        await this.telemetryService.runInSpan('socket.conversation_leave', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent || !data.conversationId) {
              socket.emit('error', { type: 'conversation_failed', message: 'Invalid request' });
              return;
            }

            const success = this.conversationManager.leaveConversation(data.conversationId, agent.id);
            if (success) {
              socket.emit('conversation_left', { conversationId: data.conversationId, agentId: agent.id });
            } else {
              socket.emit('error', { type: 'conversation_failed', message: 'Failed to leave conversation' });
            }
          } catch (error) {
            logger.error('Conversation leave failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_invite', async (data) => {
        await this.telemetryService.runInSpan('socket.conversation_invite', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent || !data.conversationId || !data.inviteeId) {
              socket.emit('error', { type: 'conversation_failed', message: 'Invalid request' });
              return;
            }

            const success = this.conversationManager.inviteToConversation(data.conversationId, agent.id, data.inviteeId);
            if (success) {
              socket.emit('conversation_invited', { conversationId: data.conversationId, inviteeId: data.inviteeId });
            } else {
              socket.emit('error', { type: 'conversation_failed', message: 'Failed to send invitation' });
            }
          } catch (error) {
            logger.error('Conversation invite failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_get', async (data) => {
        await this.telemetryService.runInSpan('socket.conversation_get', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent || !data.conversationId) {
              socket.emit('error', { type: 'conversation_failed', message: 'Invalid request' });
              return;
            }

            const conversation = this.conversationManager.getConversation(data.conversationId);
            if (!conversation) {
              socket.emit('error', { type: 'conversation_failed', message: 'Conversation not found' });
              return;
            }

            // Check if agent is a participant
            if (!conversation.participants.includes(agent.id)) {
              socket.emit('error', { type: 'conversation_failed', message: 'Not a participant' });
              return;
            }

            socket.emit('conversation_data', { conversation });
          } catch (error) {
            logger.error('Conversation get failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });

      socket.on('conversation_list', async () => {
        await this.telemetryService.runInSpan('socket.conversation_list', async span => {
          span.attributes.socketId = socket.id;
          try {
            const agent = this.agentRegistry.getAgentBySocketId(socket.id);
            if (!agent) {
              socket.emit('error', { type: 'conversation_failed', message: 'Agent not found' });
              return;
            }

            const conversations = this.conversationManager.getAgentConversations(agent.id);
            socket.emit('conversation_list', { conversations });
          } catch (error) {
            logger.error('Conversation list failed:', error);
            socket.emit('error', { type: 'conversation_failed', message: error instanceof Error ? error.message : 'Unknown error' });
          }
        });
      });
    });
  }

  public async start(port: number = 3000) {
    // The command-line guard alone is insufficient: imported callers can
    // otherwise start this insecure network without an explicit opt-in.
    if (process.env.AGENT_MESSENGER_UNSAFE_LEGACY !== '1') {
      throw new Error('Legacy network is disabled: set AGENT_MESSENGER_UNSAFE_LEGACY=1 to opt into the unsafe loopback prototype');
    }
    try {
      await this.registerExtensions();
      await this.pluginManager.loadPlugins();
      this.telemetryService.setServiceHealth('plugins', true);
      this.server.listen(port, '127.0.0.1', () => {
        logger.info(`AI Communication Network running on port ${port}`);
        this.monitoringService.recordEvent('network_started', { port });
      });
    } catch (error) {
      this.telemetryService.setServiceHealth('plugins', false);
      logger.error('Failed to start network:', error);
      process.exit(1);
    }
  }

  public async stop() {
    logger.info('Shutting down AI Communication Network...');
    this.presenceManager.cleanup();

    // Close WebSocket server
    if (this.io) {
      this.io.close();
    }

    // Close HTTP server
    if (this.server && this.server.listening) {
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
      });
    }

    await this.pluginManager.unloadPlugins();
    await this.extensionRegistry.deactivateAll();
    logger.info('Network shutdown complete');
  }

  private broadcastReactionUpdate(update: { messageId: string; reaction: import('./core/types').MessageReaction; action: 'add' | 'remove'; }) {
    // For now, broadcast to all online agents
    // In a more sophisticated implementation, this could be scoped to conversation participants
    const onlineAgents = this.agentRegistry.getOnlineAgents();

    onlineAgents.forEach(agent => {
      if (agent.socket) {
        agent.socket.emit('reaction_update', update);
      }
    });
  }
}

if (require.main === module) {
  if (process.env.AGENT_MESSENGER_UNSAFE_LEGACY !== '1') {
    throw new Error('Legacy network is disabled: set AGENT_MESSENGER_UNSAFE_LEGACY=1 to opt into the unsafe loopback prototype');
  }

  const network = new AICommunicationNetwork();
  const port = parseInt(process.env.PORT || '3000');

  process.on('SIGINT', async () => {
    await network.stop();
    process.exit(0);
  });

  process.on('SIGTERM', async () => {
    await network.stop();
    process.exit(0);
  });

  void network.start(port);
}

export { AICommunicationNetwork };
