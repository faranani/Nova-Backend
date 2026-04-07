// shared/utils/metrics.js
const client = require('prom-client');

const register = new client.Registry();

// Default metrics
client.collectDefaultMetrics({ register });

// Transaction metrics
const transactionCounter = new client.Counter({
  name: 'transactions_total',
  help: 'Total number of transactions',
  labelNames: ['type', 'status'],
  registers: [register]
});

const transactionDuration = new client.Histogram({
  name: 'transaction_duration_seconds',
  help: 'Transaction duration in seconds',
  labelNames: ['type'],
  buckets: [0.1, 0.5, 1, 2, 5, 10],
  registers: [register]
});

// Ledger invariant violations (critical alert)
const ledgerInvariantViolations = new client.Counter({
  name: 'ledger_invariant_violations_total',
  help: 'Number of ledger invariant violations (MUST BE ZERO)',
  labelNames: ['type'],
  registers: [register]
});

// API metrics
const apiRequestDuration = new client.Histogram({
  name: 'api_request_duration_seconds',
  help: 'API request duration',
  labelNames: ['method', 'endpoint', 'status'],
  buckets: [0.05, 0.1, 0.5, 1, 2],
  registers: [register]
});

const apiRequestTotal = new client.Counter({
  name: 'api_requests_total',
  help: 'Total API requests',
  labelNames: ['method', 'endpoint', 'status'],
  registers: [register]
});

// FX metrics
const fxQuoteExpirations = new client.Counter({
  name: 'fx_quote_expirations_total',
  help: 'Number of expired FX quotes',
  registers: [register]
});

const fxProviderErrors = new client.Counter({
  name: 'fx_provider_errors_total',
  help: 'Number of FX provider errors',
  labelNames: ['provider'],
  registers: [register]
});

const fxQuotesCreated = new client.Counter({
  name: 'fx_quotes_created_total',
  help: 'Number of FX quotes created',
  registers: [register]
});

// Idempotency metrics
const idempotencyHits = new client.Counter({
  name: 'idempotency_hits_total',
  help: 'Number of idempotency cache hits',
  registers: [register]
});

const idempotencyMisses = new client.Counter({
  name: 'idempotency_misses_total',
  help: 'Number of idempotency cache misses',
  registers: [register]
});

const idempotencyMismatches = new client.Counter({
  name: 'idempotency_mismatches_total',
  help: 'Number of idempotency payload mismatches',
  registers: [register]
});

// Payroll metrics
const payrollJobsProcessed = new client.Counter({
  name: 'payroll_jobs_processed_total',
  help: 'Total payroll jobs processed',
  labelNames: ['status'],
  registers: [register]
});

const payrollItemsProcessed = new client.Counter({
  name: 'payroll_items_processed_total',
  help: 'Total payroll items processed',
  labelNames: ['status'],
  registers: [register]
});

// Middleware for Express
function metricsMiddleware(req, res, next) {
  const startTime = Date.now();
  
  res.on('finish', () => {
    const duration = (Date.now() - startTime) / 1000;
    const method = req.method;
    const endpoint = req.baseUrl || req.path;
    const status = res.statusCode;
    
    apiRequestDuration.labels(method, endpoint, status).observe(duration);
    apiRequestTotal.labels(method, endpoint, status).inc();
  });
  
  next();
}

// Metrics endpoint
function metricsEndpoint(req, res) {
  res.set('Content-Type', register.contentType);
  res.end(register.metrics());
}

module.exports = {
  register,
  transactionCounter,
  transactionDuration,
  ledgerInvariantViolations,
  apiRequestDuration,
  apiRequestTotal,
  fxQuoteExpirations,
  fxProviderErrors,
  fxQuotesCreated,
  idempotencyHits,
  idempotencyMisses,
  idempotencyMismatches,
  payrollJobsProcessed,
  payrollItemsProcessed,
  metricsMiddleware,
  metricsEndpoint
};
