import type { Socket } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { AgentRegistry } from './AgentRegistry';
import { MessageProtocol } from './MessageProtocol';
import { logger } from '../utils/logger';
import type { MessagePriority, Task, TaskRequest } from './types';
import type { MonitoringService } from './MonitoringService';
import type { PluginManager } from './PluginManager';
import { TelemetryService } from '../observability/TelemetryService';
import type { ErrorRecoveryManager } from './ErrorRecoveryManager';

type RegisteredAgent = NonNullable<ReturnType<AgentRegistry['getAgent']>>;

export class TaskOrchestrator {
  private readonly tasks: Map<string, Task> = new Map();
  private readonly taskAssignments: Map<string, string> = new Map();
  private readonly activeTasks: Map<string, Task> = new Map();

  constructor(
    private readonly agentRegistry: AgentRegistry,
    private readonly messageProtocol: MessageProtocol,
    private readonly monitoringService?: MonitoringService,
    private readonly pluginManager?: PluginManager,
    private readonly telemetry?: TelemetryService,
    private readonly errorRecoveryManager?: ErrorRecoveryManager
  ) { }

  async handleTaskRequest(request: TaskRequest, socket?: Socket): Promise<{
    taskId: string;
    status: Task['status'];
    assignedTo?: string | undefined;
  }> {
    const spanName = `task.request.${request.type}`;
    if (this.telemetry) {
      return await this.telemetry.runInSpan(spanName, async span => {
        span.attributes['task.priority'] = request.priority ?? 'normal';
        const result = await this.processTaskRequest(request, socket);
        span.attributes['task.status'] = result.status;
        return result;
      });
    }

    return await this.processTaskRequest(request, socket);
  }

  private async processTaskRequest(request: TaskRequest, socket?: Socket): Promise<{
    taskId: string;
    status: Task['status'];
    assignedTo?: string | undefined;
  }> {
    const creatorId = socket
      ? this.agentRegistry.getAgentBySocketId(socket.id)?.id ?? 'system'
      : 'system';

    const task: Task = {
      id: uuidv4(),
      type: request.type,
      description: request.description,
      requirements: [...new Set(request.requirements)],
      priority: request.priority ?? 'normal',
      status: 'pending',
      createdBy: creatorId,
      createdAt: new Date(),
      updatedAt: new Date(),
      deadline: request.deadline,
      dependencies: request.dependencies ?? [],
      subtasks: []
    };

    this.tasks.set(task.id, task);
    this.telemetry?.trackTaskQueue(this.getPendingTasks().length);
    await this.pluginManager?.executeHook('onTaskCreate', task);

    const suitableAgent = await this.findSuitableAgent(task);
    if (suitableAgent) {
      await this.assignTask(task, suitableAgent);
    } else {
      logger.info(`Task queued - no suitable agent available: ${task.id}`);
      this.monitoringService?.recordEvent('task_queued', { taskId: task.id });
    }

    return {
      taskId: task.id,
      status: task.status,
      assignedTo: task.assignedTo
    };
  }

  private async findSuitableAgent(task: Task) {
    const candidates = new Map<string, ReturnType<AgentRegistry['getAgent']>>();

    for (const requirement of task.requirements) {
      for (const agent of this.agentRegistry.getAgentsByCapability(requirement)) {
        candidates.set(agent.id, agent);
      }
    }

    const availableAgents = [...candidates.values()].filter(
      (agent): agent is NonNullable<typeof agent> => Boolean(agent && agent.status === 'online')
    );

    return availableAgents.length > 0 ? availableAgents[0] : null;
  }

  private async assignTask(task: Task, agent: RegisteredAgent): Promise<void> {
    const circuitKey = `task_assignment_${agent.id}`;

    try {
      const assign = async () => {
        this.applyTaskAssignment(task, agent);
        logger.info(`Task assigned: ${task.id} -> ${agent.name} (${agent.id})`);
        this.monitoringService?.recordEvent('task_assigned', { taskId: task.id, agentId: agent.id });
        this.telemetry?.trackTaskQueue(this.getPendingTasks().length);
      };

      if (this.errorRecoveryManager) {
        await this.errorRecoveryManager.executeWithCircuitBreaker(
          circuitKey,
          assign,
          2, // failure threshold
          60000 // recovery timeout (1 minute)
        );
      } else {
        await assign();
      }
    } catch (error) {
      // Circuit breaker open or assignment failed - schedule retry
      if (this.errorRecoveryManager) {
        await this.errorRecoveryManager.scheduleRetry(
          `task_assignment_${task.id}`,
          'task',
          async () => {
            const currentAgent = this.agentRegistry.getAgent(agent.id);
            if (!currentAgent || currentAgent.status !== 'online') {
              throw new Error(`Agent no longer available: ${agent.id}`);
            }

            this.applyTaskAssignment(task, currentAgent);
            logger.info(`Task re-assigned after retry: ${task.id} -> ${currentAgent.name} (${currentAgent.id})`);
          },
          {
            taskId: task.id,
            agentId: agent.id,
            originalError: error instanceof Error ? error.message : String(error)
          }
        );
      }

      // Keep task as pending for now
      logger.warn(`Task assignment failed for ${task.id}, keeping as pending`);
    }
  }

  async updateTaskStatus(taskId: string, status: Task['status'], result?: unknown, error?: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    task.status = status;
    task.updatedAt = new Date();
    if (result !== undefined) {
      task.result = result;
    }
    if (error) {
      task.error = error;
    }

    if (status === 'completed' || status === 'failed') {
      this.activeTasks.delete(taskId);
      this.taskAssignments.delete(taskId);

      this.sendTaskMessage('system', task.createdBy, 'complete', task, 'normal');
      this.monitoringService?.recordEvent('task_completed', {
        taskId,
        status,
        assignedTo: task.assignedTo
      });
    }

    this.telemetry?.trackTaskQueue(this.getPendingTasks().length);
    logger.info(`Task status updated: ${taskId} -> ${status}`);
  }

  async delegateTask(taskId: string, fromAgentId: string, toAgentId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.assignedTo !== fromAgentId) {
      throw new Error('Task not found or not assigned to requesting agent');
    }

    const newAgent = this.agentRegistry.getAgent(toAgentId);
    if (!newAgent || newAgent.status !== 'online') {
      throw new Error('Target agent not available');
    }

    this.taskAssignments.set(taskId, toAgentId);
    task.assignedTo = toAgentId;
    task.updatedAt = new Date();

    this.sendTaskMessage(fromAgentId, toAgentId, 'delegate', task, task.priority);
    logger.info(`Task delegated: ${taskId} from ${fromAgentId} to ${toAgentId}`);
    this.monitoringService?.recordEvent('task_delegated', {
      taskId,
      from: fromAgentId,
      to: toAgentId
    });
  }

  getTask(taskId: string): Task | undefined {
    return this.tasks.get(taskId);
  }

  getTasksByAgent(agentId: string): Task[] {
    return [...this.tasks.values()].filter(task => task.assignedTo === agentId);
  }

  getPendingTasks(): Task[] {
    return [...this.tasks.values()].filter(task => task.status === 'pending');
  }

  getActiveTasks(): Task[] {
    return [...this.activeTasks.values()];
  }

  async processPendingTasks(): Promise<void> {
    const pending = this.getPendingTasks();
    for (const task of pending) {
      const agent = await this.findSuitableAgent(task);
      if (agent) {
        await this.assignTask(task, agent);
      }
    }
    this.telemetry?.trackTaskQueue(this.getPendingTasks().length);
  }

  isHealthy(): boolean {
    const healthy = this.tasks.size >= 0 && this.activeTasks.size >= 0;
    this.telemetry?.setServiceHealth('task_orchestrator', healthy);
    return healthy;
  }

  private sendTaskMessage(
    from: string,
    to: string,
    action: 'assign' | 'delegate' | 'complete',
    task: Task,
    priority: MessagePriority
  ): void {
    if (to === 'system') {
      return;
    }

    try {
      this.messageProtocol.sendMessage(
        from,
        to,
        'task',
        {
          action,
          task: {
            id: task.id,
            type: task.type,
            description: task.description,
            requirements: task.requirements,
            priority: task.priority,
            deadline: task.deadline,
            result: task.result,
            error: task.error
          }
        },
        priority
      );
    } catch (error) {
      logger.error('Failed to send task message:', error);
    }
  }

  private applyTaskAssignment(task: Task, agent: RegisteredAgent): void {
    task.assignedTo = agent.id;
    task.status = 'assigned';
    task.updatedAt = new Date();

    this.taskAssignments.set(task.id, agent.id);
    this.activeTasks.set(task.id, task);

    this.sendTaskMessage('system', agent.id, 'assign', task, task.priority);
  }
}
