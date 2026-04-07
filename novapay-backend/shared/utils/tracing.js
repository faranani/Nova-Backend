// shared/utils/tracing.js
const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { JaegerExporter } = require('@opentelemetry/exporter-jaeger');
const { SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const { registerInstrumentations } = require('@opentelemetry/instrumentation');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');

class TracingManager {
  static initialize(serviceName) {
    const provider = new NodeTracerProvider({
      serviceName
    });

    const jaegerExporter = new JaegerExporter({
      endpoint: process.env.JAEGER_ENDPOINT || 'http://localhost:14268/api/traces',
    });

    provider.addSpanProcessor(new SimpleSpanProcessor(jaegerExporter));
    provider.register();

    registerInstrumentations({
      instrumentations: [
        new HttpInstrumentation(),
        new PgInstrumentation(),
      ],
    });

    return trace.getTracer(serviceName);
  }

  static createSpan(tracer, name, attributes = {}) {
    const span = tracer.startSpan(name, { attributes });
    return span;
  }
}

// Express middleware for tracing
function tracingMiddleware(tracer) {
  return (req, res, next) => {
    const span = tracer.startSpan(`${req.method} ${req.path}`, {
      attributes: {
        'http.method': req.method,
        'http.url': req.url,
        'http.user_agent': req.headers['user-agent'],
        'requestId': req.requestId,
        'userId': req.userId
      }
    });

    req.span = span;

    res.on('finish', () => {
      span.setAttributes({
        'http.status_code': res.statusCode
      });
      
      if (res.statusCode >= 400) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }
      
      span.end();
    });

    next();
  };
}

module.exports = {
  TracingManager,
  tracingMiddleware,
  SpanStatusCode
};
