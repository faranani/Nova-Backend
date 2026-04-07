const express = require('express');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const axios = require('axios');
const { IdempotencyService, IdempotencyError } = require('./services/idempotencyService');
const TransactionModel = require('./models/transaction');
const { Logger } = require('../shared/utils/logger');

const app = express();
app.use(express.json());

// Logger
const logger = new Logger('transaction-service');

// Database
const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'transaction_db',
  password: process.env.DB_PASSWORD || 'password',
  port: process.env.DB_PORT || 5432,
});

// Idempotency service
const idempotencyService = new IdempotencyService(pool);

// Initialize database schema
async function initDB() {
  try {
    // Create tables with proper schema
    await pool.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        idempotency_key VARCHAR(255) NOT NULL UNIQUE,
        payload_hash VARCHAR(64) NOT NULL,
        type VARCHAR(50) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        source_wallet_id UUID NOT NULL,
        destination_wallet_id UUID,
        amount DECIMAL(20,2) NOT NULL,
        currency VARCHAR(3) NOT NULL,
        fx_quote_id UUID,
        locked_rate DECIMAL(10,4),
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMP,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key VARCHAR(255) PRIMARY KEY,
        payload_hash VARCHAR(64) NOT NULL,
        transaction_id UUID NOT NULL REFERENCES transactions(id),
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transaction_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id UUID NOT NULL REFERENCES transactions(id),
        event_type VARCHAR(50) NOT NULL,
        payload JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ledger_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id UUID NOT NULL,
        entry_type VARCHAR(10) NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT')),
        wallet_id UUID NOT NULL,
        amount DECIMAL(20,2) NOT NULL,
        currency VARCHAR(3) NOT NULL,
        previous_hash VARCHAR(64) NOT NULL,
        hash VARCHAR(64) NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_status ON transactions(status);
      CREATE INDEX IF NOT EXISTS idx_transactions_idempotency ON transactions(idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_transactions_source ON transactions(source_wallet_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions(created_at);
      CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);
      CREATE INDEX IF NOT EXISTS idx_ledger_transaction ON ledger_entries(transaction_id);
      CREATE INDEX IF NOT EXISTS idx_ledger_wallet ON ledger_entries(wallet_id);
    `);

    logger.info('Database initialized successfully');
  } catch (error) {
    logger.error('Database initialization failed', error);
    throw error;
  }
}

// Recovery task - runs periodically
async function startRecoveryTask() {
  setInterval(async () => {
    try {
      await idempotencyService.recoverIncompleteTransactions();
    } catch (error) {
      logger.error('Recovery task failed', error);
    }
  }, 5 * 60 * 1000); // Every 5 minutes
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

// POST /api/transfers - Create transfer with idempotency
app.post('/api/transfers', async (req, res) => {
  const { idempotencyKey, sourceWalletId, destinationWalletId, amount, currency, fxQuoteId } = req.body;
  const requestId = req.headers['x-request-id'] || uuidv4();
  const userId = req.headers['x-user-id'];

  try {
    // Validate input
    if (!idempotencyKey || !sourceWalletId || !destinationWalletId || !amount || !currency) {
      return res.status(400).json({ 
        error: 'Missing required fields',
        code: 'INVALID_REQUEST'
      });
    }

    if (amount <= 0) {
      return res.status(400).json({ 
        error: 'Amount must be positive',
        code: 'INVALID_AMOUNT'
      });
    }

    if (sourceWalletId === destinationWalletId) {
      return res.status(400).json({ 
        error: 'Cannot transfer to same wallet',
        code: 'INVALID_TRANSFER'
      });
    }

    // Check balance before processing
    const balanceRes = await axios.get(
      `http://account-service:3001/api/wallets/${sourceWalletId}/balance`,
      { headers: { 'x-request-id': requestId } }
    ).catch(err => {
      throw new Error(`Cannot verify balance: ${err.message}`);
    });

    if (balanceRes.data.balance < amount) {
      return res.status(400).json({ 
        error: 'Insufficient balance',
        code: 'INSUFFICIENT_BALANCE'
      });
    }

    // Validate FX quote if present
    let lockedRate = null;
    if (fxQuoteId) {
      const quoteRes = await axios.get(
        `http://fx-service:3004/api/quotes/${fxQuoteId}`,
        { headers: { 'x-request-id': requestId } }
      ).catch(err => {
        throw new Error(`FX quote validation failed: ${err.message}`);
      });

      if (!quoteRes.data.valid) {
        return res.status(400).json({ 
          error: 'FX quote is invalid or expired',
          code: 'INVALID_QUOTE'
        });
      }

      lockedRate = quoteRes.data.rate;
    }

    // Processor function for idempotency
    const processor = async (client) => {
      // Create transaction record
      const txId = uuidv4();
      await client.query(
        `INSERT INTO transactions 
         (id, idempotency_key, payload_hash, type, status, source_wallet_id, 
          destination_wallet_id, amount, currency, fx_quote_id, locked_rate)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          txId,
          idempotencyKey,
          idempotencyService.generatePayloadHash({ idempotencyKey, sourceWalletId, destinationWalletId, amount, currency }),
          'transfer',
          'pending',
          sourceWalletId,
          destinationWalletId,
          amount,
          currency,
          fxQuoteId || null,
          lockedRate
        ]
      );

      // Create ledger entries
      await axios.post(
        'http://ledger-service:3003/api/entries',
        {
          transactionId: txId,
          entries: [
            { walletId: sourceWalletId, type: 'DEBIT', amount, currency },
            { walletId: destinationWalletId, type: 'CREDIT', amount: lockedRate ? amount * lockedRate : amount, currency }
          ]
        },
        { headers: { 'x-request-id': requestId } }
      );

      // Mark quote as used if present
      if (fxQuoteId) {
        await axios.post(
          `http://fx-service:3004/api/quotes/${fxQuoteId}/use`,
          { transactionId: txId },
          { headers: { 'x-request-id': requestId } }
        );
      }

      // Update transaction status
      await client.query(
        'UPDATE transactions SET status = $1, completed_at = NOW() WHERE id = $2',
        ['completed', txId]
      );

      return { id: txId };
    };

    // Process with idempotency
    const result = await idempotencyService.processWithIdempotency(
      idempotencyKey,
      { sourceWalletId, destinationWalletId, amount, currency },
      processor,
      { requestId, userId }
    );

    logger.info('Transfer processed', {
      transactionId: result.transaction.id,
      isIdempotent: result.isIdempotent,
      requestId,
      userId
    });

    res.status(result.isIdempotent ? 200 : 201).json(result.transaction);

  } catch (error) {
    if (error instanceof IdempotencyError) {
      logger.warn(`Idempotency error: ${error.message}`, { requestId, userId });
      return res.status(error.statusCode).json({
        error: error.message,
        code: error.code
      });
    }

    logger.error('Transfer failed', error, { requestId, userId });
    res.status(500).json({ 
      error: error.message,
      code: 'TRANSFER_FAILED'
    });
  }
});

// GET /api/transactions/:id - Get transaction details
app.get('/api/transactions/:id', async (req, res) => {
  const { id } = req.params;
  const requestId = req.headers['x-request-id'] || uuidv4();

  try {
    const result = await pool.query(
      'SELECT * FROM transactions WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    logger.error('Failed to get transaction', error, { requestId });
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/transactions/:id/status - Get transaction status
app.get('/api/transactions/:id/status', async (req, res) => {
  const { id } = req.params;

  try {
    const result = await pool.query(
      'SELECT id, status, created_at, completed_at FROM transactions WHERE id = $1',
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    logger.error('Failed to get transaction status', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Start server
const PORT = process.env.PORT || 3002;
async function start() {
  try {
    await initDB();
    startRecoveryTask();
    
    app.listen(PORT, () => {
      logger.info(`Transaction service listening on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start service', error);
    process.exit(1);
  }
}

start();

module.exports = app;
app.listen(PORT, () => console.log(`Transaction service listening on port ${PORT}`));