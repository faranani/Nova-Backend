const express = require('express');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const { Logger } = require('../shared/utils/logger');

const app = express();
app.use(express.json());

// Logger
const logger = new Logger('fx-service');

// Database
const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'fx_db',
  password: process.env.DB_PASSWORD || 'password',
  port: process.env.DB_PORT || 5432,
});

// Mock FX provider rates (in production, call real API)
const FX_RATES = {
  'USD:EUR': 0.92,
  'EUR:USD': 1.08,
  'USD:GBP': 0.79,
  'GBP:USD': 1.27,
  'EUR:GBP': 0.86,
  'GBP:EUR': 1.16
};

const QUOTE_TTL = 60 * 1000; // 60 seconds

// Initialize database
async function initDB() {
  try {
    await pool.query(`
      -- Rate quotes with expiry and single-use enforcement
      CREATE TABLE IF NOT EXISTS rate_quotes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        from_currency VARCHAR(3) NOT NULL,
        to_currency VARCHAR(3) NOT NULL,
        amount DECIMAL(20,2) NOT NULL,
        rate DECIMAL(10,6) NOT NULL,
        converted_amount DECIMAL(20,2) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL,
        used_at TIMESTAMP,
        used_by_transaction_id UUID
      );

      -- Cache for rate history (informational only, not used for processing)
      CREATE TABLE IF NOT EXISTS rate_cache (
        from_currency VARCHAR(3) NOT NULL,
        to_currency VARCHAR(3) NOT NULL,
        rate DECIMAL(10,6) NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        PRIMARY KEY (from_currency, to_currency)
      );

      CREATE INDEX IF NOT EXISTS idx_quotes_expires ON rate_quotes(expires_at);
      CREATE INDEX IF NOT EXISTS idx_quotes_unused ON rate_quotes(used_at) WHERE used_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_quotes_transaction ON rate_quotes(used_by_transaction_id);
    `);

    logger.info('FX database initialized');
  } catch (error) {
    logger.error('Database initialization failed', error);
    throw error;
  }
}

/**
 * Fetch rate from provider
 * In production, this would call an external FX API
 * Simulate provider failure occasionally for testing
 */
async function fetchRateFromProvider(fromCurrency, toCurrency) {
  // Simulate provider failure 5% of the time
  if (Math.random() < 0.05) {
    throw new Error('FX provider temporarily unavailable');
  }

  const key = `${fromCurrency}:${toCurrency}`;
  if (!FX_RATES[key]) {
    throw new Error(`No rate available for ${key}`);
  }

  // Add slight variance to simulate real market
  const baseRate = FX_RATES[key];
  const variance = (Math.random() - 0.5) * 0.01; // ±0.5%
  return baseRate + variance;
}

// Clean up expired quotes periodically
async function startExpiryCleanup() {
  setInterval(async () => {
    try {
      const result = await pool.query(
        `DELETE FROM rate_quotes WHERE expires_at < NOW() AND used_at IS NULL`
      );
      if (result.rowCount > 0) {
        logger.info('Cleaned up expired quotes', { count: result.rowCount });
      }
    } catch (error) {
      logger.error('Expiry cleanup failed', error);
    }
  }, 30 * 1000); // Every 30 seconds
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

/**
 * POST /api/quotes - Issue locked rate quote
 * 
 * Problem 3 Solution:
 * - Fetch fresh rate at quote time
 * - Lock for 60 seconds
 * - Single-use only
 * - Never use cached rate
 * 
 * Returns: { id, rate, amount, convertedAmount, expiresAt, secondsRemaining }
 */
app.post('/api/quotes', async (req, res) => {
  const { fromCurrency, toCurrency, amount } = req.body;
  const requestId = req.headers['x-request-id'] || uuidv4();
  const userId = req.headers['x-user-id'];

  try {
    // Validate input
    if (!fromCurrency || !toCurrency || !amount || amount <= 0) {
      return res.status(400).json({
        error: 'Invalid input: fromCurrency, toCurrency, and amount required',
        code: 'INVALID_REQUEST'
      });
    }

    if (fromCurrency === toCurrency) {
      return res.status(400).json({
        error: 'Cannot quote same-currency transfer',
        code: 'SAME_CURRENCY'
      });
    }

    // Fetch fresh rate from provider
    let rate;
    try {
      rate = await fetchRateFromProvider(fromCurrency, toCurrency);
    } catch (error) {
      logger.error('FX provider error', error, { requestId, userId });
      return res.status(503).json({
        error: 'FX provider unavailable. Please try again.',
        code: 'PROVIDER_ERROR'
      });
    }

    // Create quote
    const quoteId = uuidv4();
    const expiresAt = new Date(Date.now() + QUOTE_TTL);
    const convertedAmount = amount * rate;

    await pool.query(
      `INSERT INTO rate_quotes 
       (id, from_currency, to_currency, amount, rate, converted_amount, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [quoteId, fromCurrency, toCurrency, amount, rate, convertedAmount, expiresAt]
    );

    // Update cache (for analytics, not used for processing)
    await pool.query(
      `INSERT INTO rate_cache (from_currency, to_currency, rate) 
       VALUES ($1, $2, $3)
       ON CONFLICT (from_currency, to_currency) 
       DO UPDATE SET rate = $3, updated_at = NOW()`,
      [fromCurrency, toCurrency, rate]
    );

    logger.info('FX quote issued', {
      quoteId,
      fromCurrency,
      toCurrency,
      rate,
      amount,
      requestId,
      userId
    });

    res.status(201).json({
      id: quoteId,
      fromCurrency,
      toCurrency,
      rate: parseFloat(rate.toFixed(6)),
      amount,
      convertedAmount: parseFloat(convertedAmount.toFixed(2)),
      expiresAt,
      secondsRemaining: 60
    });

  } catch (error) {
    logger.error('Failed to issue quote', error, { requestId, userId });
    res.status(500).json({
      error: 'Failed to issue quote',
      code: 'QUOTE_ERROR'
    });
  }
});

/**
 * GET /api/quotes/:id - Check quote validity and time remaining
 * 
 * Returns: { valid, expired, used, secondsRemaining }
 */
app.get('/api/quotes/:id', async (req, res) => {
  const { id } = req.params;
  const requestId = req.headers['x-request-id'] || uuidv4();

  try {
    const result = await pool.query(
      `SELECT id, expires_at, used_at, rate, converted_amount, 
              EXTRACT(EPOCH FROM (expires_at - NOW())) as seconds_remaining
       FROM rate_quotes
       WHERE id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Quote not found',
        code: 'NOT_FOUND',
        valid: false
      });
    }

    const quote = result.rows[0];
    const secondsRemaining = Math.max(0, Math.floor(quote.seconds_remaining));
    const isExpired = new Date(quote.expires_at) < new Date();
    const isUsed = quote.used_at !== null;
    const isValid = !isExpired && !isUsed;

    res.json({
      id,
      rate: parseFloat(quote.rate),
      convertedAmount: parseFloat(quote.converted_amount),
      valid: isValid,
      expired: isExpired,
      used: isUsed,
      secondsRemaining,
      expiresAt: quote.expires_at
    });

  } catch (error) {
    logger.error('Failed to check quote', error, { requestId });
    res.status(500).json({
      error: 'Failed to check quote',
      code: 'CHECK_FAILED'
    });
  }
});

/**
 * POST /api/quotes/:id/use - Mark quote as used (single-use enforcement)
 * 
 * Called by transaction service before creating international transfer
 * Returns the quote data if valid and unused
 * Prevents replay with database constraint
 */
app.post('/api/quotes/:id/use', async (req, res) => {
  const { id } = req.params;
  const { transactionId } = req.body;
  const requestId = req.headers['x-request-id'] || uuidv4();
  const userId = req.headers['x-user-id'];

  const client = await pool.connect();
  try {
    await client.query('BEGIN SERIALIZABLE');

    // Lock quote row to prevent race conditions
    const result = await client.query(
      `SELECT * FROM rate_quotes WHERE id = $1 FOR UPDATE`,
      [id]
    );

    if (result.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({
        error: 'Quote not found',
        code: 'NOT_FOUND'
      });
    }

    const quote = result.rows[0];

    // Check if already used
    if (quote.used_at !== null) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Quote has already been used',
        code: 'ALREADY_USED'
      });
    }

    // Check if expired
    if (new Date(quote.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      logger.warn('Quote used after expiry', {
        quoteId: id,
        expiresAt: quote.expires_at,
        requestId,
        userId
      });
      return res.status(400).json({
        error: `Quote expired at ${quote.expires_at}. Please request a new quote.`,
        code: 'QUOTE_EXPIRED'
      });
    }

    // Mark as used with transaction ID
    await client.query(
      `UPDATE rate_quotes 
       SET used_at = NOW(), used_by_transaction_id = $1 
       WHERE id = $2`,
      [transactionId, id]
    );

    await client.query('COMMIT');

    logger.info('Quote marked as used', {
      quoteId: id,
      transactionId,
      requestId,
      userId
    });

    res.json({
      id,
      fromCurrency: quote.from_currency,
      toCurrency: quote.to_currency,
      rate: parseFloat(quote.rate),
      convertedAmount: parseFloat(quote.converted_amount),
      usedAt: new Date(),
      usedByTransaction: transactionId
    });

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to use quote', error, { requestId, userId });
    res.status(500).json({
      error: 'Failed to use quote',
      code: 'USE_FAILED'
    });
  } finally {
    client.release();
  }
});

/**
 * GET /api/rates - Get current rates (for display only, never for processing)
 */
app.get('/api/rates', async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT from_currency, to_currency, rate, updated_at 
       FROM rate_cache 
       ORDER BY updated_at DESC`
    );

    res.json(result.rows.map(row => ({
      pair: `${row.from_currency}:${row.to_currency}`,
      rate: parseFloat(row.rate),
      cachedAt: row.updated_at
    })));
  } catch (error) {
    logger.error('Failed to get rates', error);
    res.status(500).json({ error: 'Failed to get rates' });
  }
});

// Start server
const PORT = process.env.PORT || 3004;
async function start() {
  try {
    await initDB();
    startExpiryCleanup();

    app.listen(PORT, () => {
      logger.info(`FX service listening on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start service', error);
    process.exit(1);
  }
}

start();

module.exports = app;