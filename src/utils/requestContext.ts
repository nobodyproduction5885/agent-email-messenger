import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export interface RequestContext {
  requestId: string;
  traceId?: string;
  spanId?: string;
  source?: 'http' | 'socket' | 'system';
  metadata?: Record<string, unknown>;
}

const storage = new AsyncLocalStorage<RequestContext>();

export const getRequestContext = (): RequestContext | undefined => {
  return storage.getStore();
};

export const runWithRequestContext = async <T>(
  context: Partial<RequestContext>,
  fn: () => Promise<T>
): Promise<T> => {
  const existing = storage.getStore();
  const merged: RequestContext = {
    requestId: context.requestId ?? existing?.requestId ?? randomUUID(),
    source: context.source ?? existing?.source ?? 'system',
    metadata: { ...(existing?.metadata ?? {}), ...(context.metadata ?? {}) }
  };

  const traceId = context.traceId ?? existing?.traceId;
  if (traceId) {
    merged.traceId = traceId;
  }

  const spanId = context.spanId ?? existing?.spanId;
  if (spanId) {
    merged.spanId = spanId;
  }

  return await new Promise<T>((resolve, reject) => {
    storage.run(merged, () => {
      Promise.resolve(fn()).then(resolve, reject);
    });
  });
};

export const runSyncWithRequestContext = <T>(context: Partial<RequestContext>, fn: () => T): T => {
  const existing = storage.getStore();
  const merged: RequestContext = {
    requestId: context.requestId ?? existing?.requestId ?? randomUUID(),
    source: context.source ?? existing?.source ?? 'system',
    metadata: { ...(existing?.metadata ?? {}), ...(context.metadata ?? {}) }
  };

  const traceId = context.traceId ?? existing?.traceId;
  if (traceId) {
    merged.traceId = traceId;
  }

  const spanId = context.spanId ?? existing?.spanId;
  if (spanId) {
    merged.spanId = spanId;
  }

  return storage.run(merged, fn);
};

export const bindToContext = <T extends (...args: never[]) => unknown>(fn: T): T => {
  const context = storage.getStore();
  if (!context) {
    return fn;
  }

  return ((...args: Parameters<T>) => storage.run(context, () => fn(...args))) as T;
};
