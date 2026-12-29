import { Counter, collectDefaultMetrics, Histogram, Registry } from 'prom-client';

/** Labels stay low-cardinality: route templates and outcomes, never IDs. */
export function createMetrics() {
  const registry = new Registry();
  const registers = [registry];
  collectDefaultMetrics({ register: registry });
  return {
    registry,
    httpRequests: new Counter({
      name: 'http_requests_total',
      help: 'HTTP requests by route and status',
      labelNames: ['method', 'route', 'status'] as const,
      registers,
    }),
    httpDuration: new Histogram({
      name: 'http_request_duration_seconds',
      help: 'HTTP request duration',
      labelNames: ['method', 'route'] as const,
      registers,
    }),
    claims: new Counter({
      name: 'claims_total',
      help: 'Claim requests by outcome',
      labelNames: ['outcome'] as const,
      registers,
    }),
    uploads: new Counter({
      name: 'uploads_total',
      help: 'Photo upload lifecycle events',
      labelNames: ['event'] as const,
      registers,
    }),
    uploadBytes: new Counter({
      name: 'upload_bytes_received_total',
      help: 'Photo bytes received, including retried parts',
      registers,
    }),
    databaseErrors: new Counter({
      name: 'database_errors_total',
      help: 'Requests that failed with a database error',
      registers,
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
