// shared/utils/logger.js
const { v4: uuidv4 } = require('uuid');

class Logger {
  constructor(serviceName) {
    this.serviceName = serviceName;
  }

  formatLog(level, message, context = {}) {
    // Never log sensitive data
    const sanitized = this.sanitizeContext(context);
    return {
      timestamp: new Date().toISOString(),
      level,
      service: this.serviceName,
      message,
      requestId: sanitized.requestId || 'N/A',
      userId: sanitized.userId || 'N/A',
      transactionId: sanitized.transactionId || 'N/A',
      ...sanitized
    };
  }

  sanitizeContext(context) {
    const { password, token, card, email, phone, ...safe } = context;
    return safe;
  }

  info(message, context = {}) {
    console.log(JSON.stringify(this.formatLog('INFO', message, context)));
  }

  error(message, error, context = {}) {
    console.error(JSON.stringify(this.formatLog('ERROR', message, {
      error: error?.message || String(error),
      stack: error?.stack,
      ...context
    })));
  }

  warn(message, context = {}) {
    console.warn(JSON.stringify(this.formatLog('WARN', message, context)));
  }

  debug(message, context = {}) {
    if (process.env.DEBUG === 'true') {
      console.debug(JSON.stringify(this.formatLog('DEBUG', message, context)));
    }
  }
}

// Middleware for Express
function requestLoggingMiddleware(req, res, next) {
  req.requestId = req.headers['x-request-id'] || uuidv4();
  req.userId = req.headers['x-user-id'] || 'anonymous';
  req.transactionId = req.headers['x-transaction-id'];
  
  const logger = new Logger(req.headers['x-service-name'] || 'api-gateway');
  
  const startTime = Date.now();
  
  res.on('finish', () => {
    const duration = Date.now() - startTime;
    logger.info('HTTP request completed', {
      requestId: req.requestId,
      userId: req.userId,
      method: req.method,
      path: req.path,
      status: res.statusCode,
      duration: `${duration}ms`
    });
  });
  
  next();
}

module.exports = { Logger, requestLoggingMiddleware };
