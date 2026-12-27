const test = require('node:test');
const assert = require('node:assert/strict');

const { TelemetryService } = require('../dist/observability/TelemetryService.js');

const createMockResponse = () => {
  const res = {
    headers: {},
    body: '',
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(payload) {
      this.body = payload;
    }
  };
  return res;
};

test('telemetry metrics stream includes counters and gauges', async () => {
  const telemetry = new TelemetryService();
  telemetry.recordMessageProcessing({ type: 'direct', priority: 'normal', status: 'success', durationMs: 12 });
  telemetry.trackTaskQueue(4);
  telemetry.trackActiveAgents(3);
  telemetry.setServiceHealth('message_protocol', true);

  const res = createMockResponse();
  await telemetry.metricsHandler({}, res);

  assert.equal(res.headers['Content-Type'], 'text/plain');
  assert.match(res.body, /ai_network_messages_total/);
  assert.match(res.body, /ai_network_tasks_queued/);
  assert.match(res.body, /ai_network_service_health/);
});

test('runInSpan captures span attributes and status', async () => {
  const telemetry = new TelemetryService();

  await telemetry.runInSpan('test.operation', async span => {
    span.attributes['test.attr'] = 'value';
  });

  const spans = telemetry.getRecentSpans();
  assert.ok(spans.find(span => span.name === 'test.operation' && span.attributes['test.attr'] === 'value'));
});
