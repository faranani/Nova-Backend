const express = require('express');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { Logger } = require('../shared/utils/logger');

const app = express();
app.use(express.json());

// Logger
const logger = new Logger('ledger-service');

// Database
const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'ledger_db',
  password: process.env.DB_PASSWORD || 'password',
  port: process.env.DB_PORT || 5432,
});

// Initialize database schema
async function initDB() {
  try {
    await pool.query(`
      -- Ledger entries table (immutable double-entry bookkeeping)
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

      -- Control record for invariant checking
      CREATE TABLE IF NOT EXISTS ledger_control (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        total_debits DECIMAL(30,2) NOT NULL DEFAULT 0,
        total_credits DECIMAL(30,2) NOT NULL DEFAULT 0,
        last_entry_hash VARCHAR(64),
        last_checked_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      -- Insert control record if not exists
      INSERT INTO ledger_control (id) VALUES (1) ON CONFLICT DO NOTHING;

      CREATE INDEX IF NOT EXISTS idx_ledger_transaction ON ledger_entries(transaction_id);
      CREATE INDEX IF NOT EXISTS idx_ledger_wallet ON ledger_entries(wallet_id);
      CREATE INDEX IF NOT EXISTS idx_ledger_hash ON ledger_entries(hash);
      CREATE INDEX IF NOT EXISTS idx_ledger_created ON ledger_entries(created_at);
    `);

    logger.info('Ledger database initialized');
  } catch (error) {
    logger.error('Database initialization failed', error);
    throw error;
  }
}

/**
 * Verify double-entry invariant
 * Sum of all debits must equal sum of all credits
 */
async function verifyInvariant() {
  try {
    const result = await pool.query(`
      SELECT
        SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END) as total_debits,
        SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END) as total_credits
      FROM ledger_entries
    `);

    const { total_debits, total_credits } = result.rows[0];
    const isBalanced = parseFloat(total_debits || 0) === parseFloat(total_credits || 0);

    if (!isBalanced) {
      logger.error('CRITICAL: Ledger invariant violation', new Error('Invariant violated'), {
        totalDebits: total_debits,
        totalCredits: total_credits
      });
    }

    return {
      isBalanced,
      totalDebits: parseFloat(total_debits || 0),
      totalCredits: parseFloat(total_credits || 0)
    };
  } catch (error) {
    logger.error('Failed to verify invariant', error);
    throw error;
  }
}

// Periodic invariant check
async function startInvariantCheckTask() {
  setInterval(async () => {
    try {
      const result = await verifyInvariant();
      if (!result.isBalanced) {
        logger.error('CRITICAL: Invariant violation detected', new Error('Ledger unbalanced'));
        // This should trigger immediate alert in production
      }
    } catch (error) {
      logger.error('Invariant check failed', error);
    }
  }, 60 * 1000); // Every minute
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

/**
 * POST /api/entries - Create ledger entries (atomic transaction)
 * Expects: { transactionId, entries: [{walletId, type, amount, currency}, ...] }
 * 
 * Creates exactly 2 entries: one DEBIT, one CREDIT
 * Maintains hash chain for audit trail
 */
app.post('/api/entries', async (req, res) => {
  const { transactionId, entries } = req.body;
  const requestId = req.headers['x-request-id'] || uuidv4();
  const userId = req.headers['x-user-id'];

  const client = await pool.connect();
  try {
    if (!transactionId || !entries || entries.length !== 2) {
      return res.status(400).json({
        error: 'Must provide exactly 2 entries (1 DEBIT, 1 CREDIT)',
        code: 'INVALID_ENTRIES'
      });
    }

    // Validate entries - one must be DEBIT, one CREDIT
    const debits = entries.filter(e => e.type === 'DEBIT');
    const credits = entries.filter(e => e.type === 'CREDIT');

    if (debits.length !== 1 || credits.length !== 1) {
      return res.status(400).json({
        error: 'Entries must contain exactly 1 DEBIT and 1 CREDIT',
        code: 'INVALID_ENTRY_TYPES'
      });
    }

    // Validate amounts match
    if (parseFloat(debits[0].amount) !== parseFloat(credits[0].amount)) {
      return res.status(400).json({
        error: 'DEBIT and CREDIT amounts must match',
        code: 'AMOUNT_MISMATCH'
      });
    }

    await client.query('BEGIN SERIALIZABLE');

    // Get previous hash for audit chain
    const lastEntry = await client.query(
      `SELECT hash FROM ledger_entries 
       ORDER BY created_at DESC LIMIT 1`
    );

    const previousHash = lastEntry.rows[0]?.hash || '0';

    // Create DEBIT entry
    const debitId = uuidv4();
    const debitData = JSON.stringify({
      transactionId,
      walletId: debits[0].walletId,
      amount: debits[0].amount,
      type: 'DEBIT'
    });
    const debitHash = crypto
      .createHash('sha256')
      .update(previousHash + debitData)
      .digest('hex');

    await client.query(
      `INSERT INTO ledger_entries 
       (id, transaction_id, entry_type, wallet_id, amount, currency, previous_hash, hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [debitId, transactionId, 'DEBIT', debits[0].walletId, debits[0].amount, debits[0].currency, previousHash, debitHash]
    );

    // Create CREDIT entry
    const creditId = uuidv4();
    const creditData = JSON.stringify({
      transactionId,
      walletId: credits[0].walletId,
      amount: credits[0].amount,
      type: 'CREDIT'
    });
    const creditHash = crypto
      .createHash('sha256')
      .update(debitHash + creditData)
      .digest('hex');

    await client.query(
      `INSERT INTO ledger_entries 
       (id, transaction_id, entry_type, wallet_id, amount, currency, previous_hash, hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [creditId, transactionId, 'CREDIT', credits[0].walletId, credits[0].amount, credits[0].currency, debitHash, creditHash]
    );

    // Update control record
    await client.query(
      `UPDATE ledger_control 
       SET total_debits = total_debits + $1,
           total_credits = total_credits + $2,
           last_entry_hash = $3,
           last_checked_at = NOW()
       WHERE id = 1`,
      [debits[0].amount, credits[0].amount, creditHash]
    );

    await client.query('COMMIT');

    logger.info('Ledger entries created', {
      transactionId,
      debitEntry: debitId,
      creditEntry: creditId,
      requestId,
      userId
    });

    res.status(201).json({
      debitId,
      creditId,
      hash: creditHash
    });

  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    logger.error('Failed to create ledger entries', error, { requestId, userId });
    res.status(500).json({
      error: 'Failed to create ledger entries',
      code: 'LEDGER_ERROR'
    });
  } finally {
    client.release();
  }
});

/**
 * GET /api/balance/:walletId - Get wallet balance
 * Calculates: sum of credits - sum of debits
 */
app.get('/api/balance/:walletId', async (req, res) => {
  const { walletId } = req.params;
  const requestId = req.headers['x-request-id'] || uuidv4();

  try {
    const result = await pool.query(
      `SELECT
        SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE -amount END) as balance,
        MAX(currency) as currency
       FROM ledger_entries
       WHERE wallet_id = $1
       GROUP BY wallet_id`,
      [walletId]
    );

    if (result.rows.length === 0) {
      return res.json({ balance: 0, walletId });
    }

    res.json({
      balance: parseFloat(result.rows[0].balance || 0),
      currency: result.rows[0].currency || 'USD',
      walletId
    });
  } catch (error) {
    logger.error('Failed to get balance', error, { requestId, walletId });
    res.status(500).json({ error: 'Failed to get balance' });
  }
});

/**
 * GET /api/entries/:transactionId - Get ledger entries for transaction
 */
app.get('/api/entries/:transactionId', async (req, res) => {
  const { transactionId } = req.params;

  try {
    const result = await pool.query(
      `SELECT * FROM ledger_entries 
       WHERE transaction_id = $1 
       ORDER BY created_at ASC`,
      [transactionId]
    );

    res.json(result.rows);
  } catch (error) {
    logger.error('Failed to get entries', error);
    res.status(500).json({ error: 'Failed to get entries' });
  }
});

/**
 * GET /api/invariant - Check double-entry invariant
 * Returns balances and whether debits == credits
 */
app.get('/api/invariant', async (req, res) => {
  try {
    const invariant = await verifyInvariant();
    res.json({
      ...invariant,
      status: invariant.isBalanced ? 'OK' : 'VIOLATION'
    });
  } catch (error) {
    logger.error('Invariant check failed', error);
    res.status(500).json({ error: 'Failed to check invariant' });
  }
});

/**
 * GET /api/audit/:walletId - Get audit trail for wallet
 * Shows all transactions affecting the wallet with hash chain
 */
app.get('/api/audit/:walletId', async (req, res) => {
  const { walletId } = req.params;

  try {
    const result = await pool.query(
      `SELECT 
        transaction_id, entry_type, amount, currency, 
        previous_hash, hash, created_at
       FROM ledger_entries
       WHERE wallet_id = $1
       ORDER BY created_at DESC`,
      [walletId]
    );

    res.json(result.rows);
  } catch (error) {
    logger.error('Failed to get audit trail', error);
    res.status(500).json({ error: 'Failed to get audit trail' });
  }
});

// Start server
const PORT = process.env.PORT || 3003;
async function start() {
  try {
    await initDB();
    startInvariantCheckTask();

    app.listen(PORT, () => {
      logger.info(`Ledger service listening on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start service', error);
    process.exit(1);
  }
}

start();

module.exports = app;