import type { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { getRequestContext, runSyncWithRequestContext } from '../utils/requestContext';
import { logger } from '../utils/logger';

export interface SpanOptions {
  attributes?: Record<string, unknown>;
}

export interface MetricsSnapshot {
  httpRequests: number;
  activeAgents: number;
  queuedTasks: number;
  lastUpdated: number;
}

interface MetricLabels {
  [key: string]: string;
}

interface CounterMetric {
  name: string;
  help: string;
  values: Map<string, number>;
}

interface HistogramMetric {
  name: string;
  help: string;
  buckets: number[];
  values: Map<string, number[]>;
}

interface GaugeMetric {
  name: string;
  help: string;
  values: Map<string, number>;
}

export interface TelemetrySpan {
  id: string;
  name: string;
  startTime: number;
  attributes: Record<string, unknown>;
  status: 'ok' | 'error';
  errorMessage?: string;
}

const serializeLabels = (labels: MetricLabels): string => {
  return Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(',');
};

export class TelemetryService {
  private readonly counters = new Map<string, CounterMetric>();
  private readonly histograms = new Map<string, HistogramMetric>();
  private readonly gauges = new Map<string, GaugeMetric>();
  private readonly activeSpans: Map<string, TelemetrySpan> = new Map();
  private readonly finishedSpans: TelemetrySpan[] = [];
  private metricsSnapshot: MetricsSnapshot = {
    httpRequests: 0,
    activeAgents: 0,
    queuedTasks: 0,
    lastUpdated: Date.now()
  };

  constructor() {
    this.createCounter('ai_network_http_requests_total', 'Total number of HTTP requests processed by the API gateway');
    this.createHistogram('ai_network_http_request_duration_seconds', 'HTTP request duration in seconds', [0.05, 0.1, 0.2, 0.5, 1, 2, 5]);
    this.createCounter('ai_network_messages_total', 'Total number of messages processed by the message protocol');
    this.createHistogram('ai_network_message_duration_seconds', 'Message processing latency in seconds', [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2]);
    this.createGauge('ai_network_tasks_queued', 'Current number of queued tasks awaiting assignment');
    this.createGauge('ai_network_agents_online', 'Current number of online agents in the registry');
    this.createCounter('ai_network_plugin_hook_failures_total', 'Total number of plugin hook execution failures');
    this.createGauge('ai_network_service_health', 'Readiness/health indicator (1 healthy, 0 unhealthy) for core services');
  }

  public requestMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    const startTime = performance.now();
    const method = req.method.toUpperCase();
    const requestWithRoute = req as Request & { route?: { path?: string } };
    const route = requestWithRoute.route?.path ?? req.path;
    const requestId = (req.headers['x-request-id'] as string | undefined) ?? randomUUID();

    res.setHeader('x-request-id', requestId);

    const span = this.startSpan(`http ${method}`, {
      'http.method': method,
      'http.route': route,
      'http.target': (req as Request & { originalUrl?: string }).originalUrl ?? req.url,
      'http.request_id': requestId
    });

    runSyncWithRequestContext({
      requestId,
      traceId: span.id,
      spanId: span.id,
      source: 'http'
    }, () => {
      res.once('finish', () => {
        const durationSeconds = (performance.now() - startTime) / 1000;
        this.incrementCounter('ai_network_http_requests_total', { method, route, status: res.statusCode.toString() });
        this.observeHistogram('ai_network_http_request_duration_seconds', durationSeconds, { method, route });
        this.metricsSnapshot.httpRequests++;
        this.metricsSnapshot.lastUpdated = Date.now();

        span.attributes['http.status_code'] = res.statusCode;
        span.attributes['http.response_time_seconds'] = durationSeconds;
        this.endSpan(span.id, res.statusCode >= 400 ? 'error' : 'ok', res.statusMessage);
      });

      next();
    });
  };

  public metricsHandler = async (_req: Request, res: Response): Promise<void> => {
    res.setHeader('Content-Type', 'text/plain');
    res.end(this.serializeMetrics());
  };

  public async runInSpan<T>(name: string, fn: (span: TelemetrySpan) => Promise<T>, options: SpanOptions = {}): Promise<T> {
    const span = this.startSpan(name, options.attributes ?? {});

    return await runSyncWithRequestContext({
      traceId: span.id,
      spanId: span.id,
      source: getRequestContext()?.source ?? 'system'
    }, async () => {
      try {
        const result = await fn(span);
        this.endSpan(span.id, 'ok');
        return result;
      } catch (error) {
        this.endSpan(span.id, 'error', error instanceof Error ? error.message : 'Unknown error');
        logger.error(`Telemetry span ${name} failed`, error);
        throw error;
      }
    });
  }

  public recordMessageProcessing(params: { type: string; priority: string; status: 'success' | 'error'; durationMs?: number }): void {
    this.incrementCounter('ai_network_messages_total', {
      type: params.type,
      priority: params.priority,
      status: params.status
    });

    if (params.durationMs !== undefined) {
      this.observeHistogram('ai_network_message_duration_seconds', params.durationMs / 1000, { type: params.type });
    }
  }

  public trackTaskQueue(size: number): void {
    this.setGauge('ai_network_tasks_queued', size);
    this.metricsSnapshot.queuedTasks = size;
    this.metricsSnapshot.lastUpdated = Date.now();
  }

  public trackActiveAgents(count: number): void {
    this.setGauge('ai_network_agents_online', count);
    this.metricsSnapshot.activeAgents = count;
    this.metricsSnapshot.lastUpdated = Date.now();
  }

  public recordPluginFailure(pluginName: string, hook: string): void {
    this.incrementCounter('ai_network_plugin_hook_failures_total', { plugin: pluginName, hook });
  }

  public setServiceHealth(service: string, healthy: boolean): void {
    this.setGauge('ai_network_service_health', healthy ? 1 : 0, { service });
  }

  public getSnapshot(): MetricsSnapshot {
    return { ...this.metricsSnapshot };
  }

  public getRecentSpans(limit = 50): TelemetrySpan[] {
    return this.finishedSpans.slice(-limit);
  }

  private createCounter(name: string, help: string): void {
    if (!this.counters.has(name)) {
      this.counters.set(name, { name, help, values: new Map() });
    }
  }

  private createHistogram(name: string, help: string, buckets: number[]): void {
    if (!this.histograms.has(name)) {
      this.histograms.set(name, { name, help, buckets: [...buckets].sort((a, b) => a - b), values: new Map() });
    }
  }

  private createGauge(name: string, help: string): void {
    if (!this.gauges.has(name)) {
      this.gauges.set(name, { name, help, values: new Map() });
    }
  }

  private incrementCounter(name: string, labels: MetricLabels = {}): void {
    const counter = this.counters.get(name);
    if (!counter) return;
    const key = serializeLabels(labels);
    counter.values.set(key, (counter.values.get(key) ?? 0) + 1);
  }

  private observeHistogram(name: string, value: number, labels: MetricLabels = {}): void {
    const histogram = this.histograms.get(name);
    if (!histogram) return;
    const key = serializeLabels(labels);
    const counts = histogram.values.get(key) ?? new Array(histogram.buckets.length + 1).fill(0);
    for (let i = 0; i < histogram.buckets.length; i++) {
      const bucket = histogram.buckets[i];
      if (bucket !== undefined && value <= bucket) {
        counts[i] = (counts[i] ?? 0) + 1;
      }
    }
    const tailIndex = counts.length - 1;
    counts[tailIndex] = (counts[tailIndex] ?? 0) + 1; // +Inf bucket
    histogram.values.set(key, counts);
  }

  private setGauge(name: string, value: number, labels: MetricLabels = {}): void {
    const gauge = this.gauges.get(name);
    if (!gauge) return;
    const key = serializeLabels(labels);
    gauge.values.set(key, value);
  }

  private serializeMetrics(): string {
    const lines: string[] = [];

    for (const counter of this.counters.values()) {
      lines.push(`# HELP ${counter.name} ${counter.help}`);
      lines.push(`# TYPE ${counter.name} counter`);
      for (const [labels, value] of counter.values) {
        const labelString = labels ? `{${labels}}` : '';
        lines.push(`${counter.name}${labelString} ${value}`);
      }
    }

    for (const histogram of this.histograms.values()) {
      lines.push(`# HELP ${histogram.name} ${histogram.help}`);
      lines.push(`# TYPE ${histogram.name} histogram`);
      for (const [labels, counts] of histogram.values) {
        let cumulative = 0;
        histogram.buckets.forEach((bucket, index) => {
          if (bucket === undefined) {
            return;
          }
          const bucketCount = counts[index] ?? 0;
          cumulative += bucketCount;
          const baseLabels = labels ? `${labels},` : '';
          lines.push(`${histogram.name}_bucket{${baseLabels}le="${bucket}"} ${cumulative}`);
        });
        cumulative += counts[counts.length - 1] ?? 0;
        const infBase = labels ? `${labels},` : '';
        lines.push(`${histogram.name}_bucket{${infBase}le="+Inf"} ${cumulative}`);
        const countLabels = labels ? `{${labels}}` : '';
        const total = counts.reduce((sum, value) => sum + (value ?? 0), 0);
        lines.push(`${histogram.name}_count${countLabels} ${total}`);
      }
    }

    for (const gauge of this.gauges.values()) {
      lines.push(`# HELP ${gauge.name} ${gauge.help}`);
      lines.push(`# TYPE ${gauge.name} gauge`);
      for (const [labels, value] of gauge.values) {
        const labelString = labels ? `{${labels}}` : '';
        lines.push(`${gauge.name}${labelString} ${value}`);
      }
    }

    return lines.join('\n');
  }

  private startSpan(name: string, attributes: Record<string, unknown>): TelemetrySpan {
    const span: TelemetrySpan = {
      id: randomUUID(),
      name,
      startTime: performance.now(),
      attributes: { ...attributes },
      status: 'ok'
    };
    this.activeSpans.set(span.id, span);
    return span;
  }

  private endSpan(id: string, status: 'ok' | 'error', errorMessage?: string): void {
    const span = this.activeSpans.get(id);
    if (!span) {
      return;
    }

    span.status = status;
    if (errorMessage) {
      span.errorMessage = errorMessage;
    }

    this.activeSpans.delete(id);
    this.finishedSpans.push(span);

    if (this.finishedSpans.length > 200) {
      this.finishedSpans.splice(0, this.finishedSpans.length - 200);
    }
  }
}
