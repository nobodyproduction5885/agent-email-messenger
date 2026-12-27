import { logger } from '../utils/logger';
import type { AgentRegistry } from './AgentRegistry';
import type { TaskOrchestrator } from './TaskOrchestrator';
import type { KnowledgeSync } from './KnowledgeSync';
import { TelemetryService } from '../observability/TelemetryService';

export interface MonitoringEvent {
  id: string;
  type: string;
  timestamp: Date;
  data: Record<string, unknown>;
  severity: 'low' | 'medium' | 'high' | 'critical';
}

export interface DashboardData {
  uptime: number;
  totalAgents: number;
  onlineAgents: number;
  totalMessages: number;
  messagesPerSecond: number;
  activeTasks: number;
  knowledgeItems: number;
  recentEvents: MonitoringEvent[];
  performance: {
    averageResponseTime: number;
    errorRate: number;
    throughput: number;
  };
  telemetrySnapshot: ReturnType<TelemetryService['getSnapshot']> | null;
}

export class MonitoringService {
  private events: MonitoringEvent[] = [];
  private startTime: Date = new Date();
  private metrics: {
    totalMessages: number;
    totalErrors: number;
    responseTimes: number[];
  } = {
    totalMessages: 0,
    totalErrors: 0,
    responseTimes: []
  };
  private providers: {
    agentRegistry?: Pick<AgentRegistry, 'getAllAgents' | 'getOnlineAgents'>;
    taskOrchestrator?: Pick<TaskOrchestrator, 'getActiveTasks' | 'getPendingTasks'>;
    knowledgeSync?: Pick<KnowledgeSync, 'getKnowledgeGraphSize'>;
  } = {};
  private telemetry: TelemetryService | null = null;

  setProviders(providers: {
    agentRegistry?: Pick<AgentRegistry, 'getAllAgents' | 'getOnlineAgents'>;
    taskOrchestrator?: Pick<TaskOrchestrator, 'getActiveTasks' | 'getPendingTasks'>;
    knowledgeSync?: Pick<KnowledgeSync, 'getKnowledgeGraphSize'>;
  }): void {
    this.providers = providers;
    this.syncTelemetryGauges();
  }

  attachTelemetry(telemetry: TelemetryService): void {
    this.telemetry = telemetry;
    this.syncTelemetryGauges();
  }

  recordEvent(type: string, data: Record<string, unknown>, severity: MonitoringEvent['severity'] = 'low'): void {
    const event: MonitoringEvent = {
      id: `evt_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      type,
      timestamp: new Date(),
      data,
      severity
    };

    this.events.push(event);

    if (type === 'message_processed') {
      this.metrics.totalMessages++;
    } else if (type.includes('error') || type.includes('failed')) {
      this.metrics.totalErrors++;
    }

    if (this.events.length > 1000) {
      this.events = this.events.slice(-1000);
    }

    if (severity === 'high' || severity === 'critical') {
      logger.warn(`Monitoring event: ${type}`, data);
    } else {
      logger.debug(`Monitoring event: ${type}`, data);
    }
  }

  recordResponseTime(responseTime: number): void {
    if (!Number.isFinite(responseTime) || responseTime < 0) {
      logger.warn('Ignoring invalid response time metric', { responseTime });
      return;
    }

    this.metrics.responseTimes.push(responseTime);

    if (this.metrics.responseTimes.length > 100) {
      this.metrics.responseTimes = this.metrics.responseTimes.slice(-100);
    }
  }

  getDashboardData(): DashboardData {
    const now = new Date();
    const uptime = now.getTime() - this.startTime.getTime();

    const recentEvents = this.events.filter(e =>
      e.timestamp.getTime() > now.getTime() - 60000
    );
    const messagesPerSecond = recentEvents.filter(e => e.type === 'message_processed').length / 60;

    const avgResponseTime = this.metrics.responseTimes.length > 0
      ? this.metrics.responseTimes.reduce((a, b) => a + b, 0) / this.metrics.responseTimes.length
      : 0;

    const totalEvents = this.metrics.totalMessages + this.metrics.totalErrors;
    const errorRate = totalEvents > 0 ? (this.metrics.totalErrors / totalEvents) * 100 : 0;

    const totalAgents = this.providers.agentRegistry?.getAllAgents().length ?? 0;
    const onlineAgents = this.providers.agentRegistry?.getOnlineAgents().length ?? 0;
    const activeTasks = this.providers.taskOrchestrator?.getActiveTasks().length ?? 0;
    const knowledgeItems = this.providers.knowledgeSync?.getKnowledgeGraphSize() ?? 0;

    this.telemetry?.trackActiveAgents(onlineAgents);
    this.telemetry?.trackTaskQueue(this.providers.taskOrchestrator?.getPendingTasks().length ?? 0);

    return {
      uptime,
      totalAgents,
      onlineAgents,
      totalMessages: this.metrics.totalMessages,
      messagesPerSecond,
      activeTasks,
      knowledgeItems,
      recentEvents: this.events.slice(-10),
      performance: {
        averageResponseTime: avgResponseTime,
        errorRate,
        throughput: messagesPerSecond
      },
      telemetrySnapshot: this.telemetry ? this.telemetry.getSnapshot() : null
    };
  }

  getEvents(type?: string, since?: Date): MonitoringEvent[] {
    let filteredEvents = this.events;

    if (type) {
      filteredEvents = filteredEvents.filter(event => event.type === type);
    }

    if (since) {
      filteredEvents = filteredEvents.filter(event => event.timestamp >= since);
    }

    return filteredEvents;
  }

  getMetrics(): { totalMessages: number; totalErrors: number; responseTimes: number[]; uptime: number; eventsCount: number } {
    return {
      ...this.metrics,
      uptime: new Date().getTime() - this.startTime.getTime(),
      eventsCount: this.events.length
    };
  }

  checkAlerts(): string[] {
    const alerts: string[] = [];

    const errorRate = this.getDashboardData().performance.errorRate;
    if (errorRate > 10) {
      alerts.push(`High error rate: ${errorRate.toFixed(2)}%`);
    }

    const recentMessages = this.events.filter(e =>
      e.type === 'message_processed' &&
      e.timestamp.getTime() > Date.now() - 300000
    );
    if (recentMessages.length === 0 && this.metrics.totalMessages > 0) {
      alerts.push('No messages processed in the last 5 minutes');
    }

    return alerts;
  }

  isHealthy(): boolean {
    const alerts = this.checkAlerts();
    const healthy = alerts.length === 0;
    this.telemetry?.setServiceHealth('monitoring', healthy);
    return healthy;
  }

  exportMetrics(): string {
    const data = this.getDashboardData();
    return JSON.stringify({
      timestamp: new Date().toISOString(),
      ...data,
      alerts: this.checkAlerts()
    }, null, 2);
  }

  private syncTelemetryGauges(): void {
    if (!this.telemetry) {
      return;
    }

    const onlineAgents = this.providers.agentRegistry?.getOnlineAgents().length ?? 0;
    const pendingTasks = this.providers.taskOrchestrator?.getPendingTasks().length ?? 0;

    this.telemetry.trackActiveAgents(onlineAgents);
    this.telemetry.trackTaskQueue(pendingTasks);
  }
}
