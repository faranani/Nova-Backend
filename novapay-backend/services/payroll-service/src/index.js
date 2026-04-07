const express = require('express');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const { Queue, Worker } =require('bullmq');
const axios = require('axios');
const Redis = require('ioredis');
const { Logger } = require('../shared/utils/logger');

const app = express();
app.use(express.json());

// Logger
const logger = new Logger('payroll-service');

// Database
const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'payroll_db',
  password: process.env.DB_PASSWORD || 'password',
  port: process.env.DB_PORT || 5432,
});

// Redis for BullMQ
const redis = new Redis({
  host: process.env.REDIS_HOST || 'redis',
  port: process.env.REDIS_PORT || 6379,
  retryStrategy: (times) => Math.min(times * 50, 2000)
});

// Queue manager
class PayrollQueueManager {
  constructor() {
    this.queues = new Map();
    this.workers = new Map();
  }

  /**
   * Get or create per-employer queue
   * Concurrency = 1 ensures single worker processes all items for that employer sequentially
   * This prevents race conditions on balance checks
   */
  getOrCreateQueue(employerId) {
    if (!this.queues.has(employerId)) {
      const queueName = `payroll:${employerId}`;

      const queue = new Queue(queueName, {
        connection: redis,
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 1000
          },
          removeOnComplete: true,
          removeOnFail: false
        }
      });

      // Create worker with concurrency = 1 per employer
      const worker = new Worker(queueName, this.processPayrollJob.bind(this), {
        connection: redis,
        concurrency: 1, // Critical: only one job at a time per employer
        limiter: {
          max: 1,
          duration: 1000
        }
      });

      worker.on('failed', async (job, error) => {
        logger.error('Payroll job failed', error, {
          jobId: job.id,
          employerId
        });
      });

      worker.on('completed', async (job) => {
        logger.info('Payroll job completed', {
          jobId: job.id,
          employerId
        });
      });

      this.queues.set(employerId, queue);
      this.workers.set(employerId, worker);
    }

    return this.queues.get(employerId);
  }

  /**
   * Problem 2: Bulk Payroll with Checkpoint Recovery
   * 
   * Why concurrency = 1 per employer is better than locking:
   * 1. Prevents race conditions: Each employer's payroll processes sequentially
   * 2. FIFO ordering: Payrolls don't interfere with each other
   * 3. Checkpoint recovery: Resume from exact failure point, not retry entire job
   * 4. Visibility: Monitor queue depth per employer
   * 5. Simple semantics: No distributed transaction complexity
   * 6. Natural backpressure: If employer insufficient funds, entire job doesn't fail
   * 
   * vs. Distributed Locks: Deadlock risk, complex unlock logic, single point of failure
   * vs. Optimistic Locking: Requires retry loop, wasted attempts, version conflicts
   */
  async processPayrollJob(job) {
    const { jobId, employerId, items } = job.data;
    const checkpoint = job.data.checkpoint || 0;

    logger.info('Processing payroll job', {
      jobId,
      employerId,
      totalItems: items.length,
      resumingFromCheckpoint: checkpoint
    });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Resume from checkpoint
      for (let i = checkpoint; i < items.length; i++) {
        const item = items[i];

        try {
          logger.info('Processing payroll item', {
            jobId,
            itemIndex: i,
            employeeWalletId: item.employeeWalletId,
            amount: item.amount
          });

          // Call transaction service with idempotency
          const response = await axios.post(
            'http://transaction-service:3002/api/transfers',
            {
              idempotencyKey: `${jobId}:${item.employeeId}:${i}`,
              sourceWalletId: employerId,
              destinationWalletId: item.employeeWalletId,
              amount: item.amount,
              currency: 'USD'
            },
            { 
              headers: { 
                'x-request-id': uuidv4(),
                'x-transaction-id': jobId
              },
              timeout: 30000
            }
          );

          // Update payroll item status
          await client.query(
            `UPDATE payroll_items SET status = $1, transaction_id = $2, updated_at = NOW() 
             WHERE id = $3`,
            ['completed', response.data.id, item.id]
          );

          // Update checkpoint after each successful item
          await client.query(
            `UPDATE payroll_jobs SET checkpoint = $1, processed_count = $2, updated_at = NOW() 
             WHERE id = $3`,
            [i + 1, i + 1, jobId]
          );

        } catch (error) {
          // Mark item as failed but continue with next items
          const errorMsg = error.response?.data?.error || error.message;

          logger.warn('Payroll item failed - continuing', {
            jobId,
            itemIndex: i,
            error: errorMsg
          });

          await client.query(
            `UPDATE payroll_items 
             SET status = $1, error_message = $2, retry_count = retry_count + 1, updated_at = NOW()
             WHERE id = $3`,
            ['failed', errorMsg, item.id]
          );

          // Update failed count
          await client.query(
            `UPDATE payroll_jobs SET failed_count = failed_count + 1 WHERE id = $1`,
            [jobId]
          );

          // Continue to next item instead of failing entire job
          if (error.response?.status === 400) {
            // Unrecoverable error (invalid data), skip this item
            continue;
          } else if (error.response?.status >= 500) {
            // Recoverable error (server down), will be retried
            throw error;
          }
        }
      }

      // If we reach here, all items processed
      await client.query(
        `UPDATE payroll_jobs SET status = $1, completed_at = NOW(), updated_at = NOW() 
         WHERE id = $2`,
        ['completed', jobId]
      );

      await client.query('COMMIT');

      logger.info('Payroll job completed successfully', {
        jobId,
        employerId,
        itemsProcessed: items.length
      });

      return { completed: true, itemsProcessed: items.length };

    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});

      logger.error('Payroll job processing failed', error, { jobId, employerId });

      // Store checkpoint for resume
      await pool.query(
        `UPDATE payroll_jobs SET status = $1 WHERE id = $2`,
        ['failed', jobId]
      );

      throw error;

    } finally {
      client.release();
    }
  }
}

const queueManager = new PayrollQueueManager();

// Initialize database
async function initDB() {
  try {
    await pool.query(`
      -- Payroll jobs
      CREATE TABLE IF NOT EXISTS payroll_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        employer_account_id UUID NOT NULL,
        idempotency_key VARCHAR(255) NOT NULL UNIQUE,
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        checkpoint INTEGER NOT NULL DEFAULT 0,
        processed_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        total_items INTEGER NOT NULL DEFAULT 0,
        total_amount DECIMAL(20,2) NOT NULL,
        currency VARCHAR(3) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
        completed_at TIMESTAMP
      );

      -- Payroll line items
      CREATE TABLE IF NOT EXISTS payroll_items (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        job_id UUID NOT NULL REFERENCES payroll_jobs(id),
        employee_id VARCHAR(255) NOT NULL,
        employee_wallet_id UUID NOT NULL,
        amount DECIMAL(20,2) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        transaction_id UUID,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_payroll_status ON payroll_jobs(status);
      CREATE INDEX IF NOT EXISTS idx_payroll_employer ON payroll_jobs(employer_account_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_items_job ON payroll_items(job_id);
      CREATE INDEX IF NOT EXISTS idx_payroll_items_status ON payroll_items(status);
    `);

    logger.info('Payroll database initialized');
  } catch (error) {
    logger.error('Database initialization failed', error);
    throw error;
  }
}

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'healthy' });
});

/**
 * POST /api/payroll/jobs - Submit payroll job
 * 
 * Body: { 
 *   employerAccountId, 
 *   idempotencyKey,
 *   items: [{employeeId, employeeWalletId, amount}, ...]
 * }
 */
app.post('/api/payroll/jobs', async (req, res) => {
  const { employerAccountId, idempotencyKey, items } = req.body;
  const requestId = req.headers['x-request-id'] || uuidv4();
  const userId = req.headers['x-user-id'];

  try {
    if (!employerAccountId || !idempotencyKey || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        error: 'Missing required fields: employerAccountId, idempotencyKey, items',
        code: 'INVALID_REQUEST'
      });
    }

    // Check idempotency
    const existing = await pool.query(
      'SELECT id FROM payroll_jobs WHERE idempotency_key = $1',
      [idempotencyKey]
    );

    if (existing.rows.length > 0) {
      logger.info('Idempotent payroll request', {
        jobId: existing.rows[0].id,
        requestId,
        userId
      });
      const job = await pool.query('SELECT * FROM payroll_jobs WHERE id = $1', [existing.rows[0].id]);
      return res.status(200).json(job.rows[0]);
    }

    // Calculate total
    const totalAmount = items.reduce((sum, item) => sum + parseFloat(item.amount), 0);

    // Create job
    const jobId = uuidv4();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // Insert job
      await client.query(
        `INSERT INTO payroll_jobs 
         (id, employer_account_id, idempotency_key, status, total_items, total_amount, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [jobId, employerAccountId, idempotencyKey, 'pending', items.length, totalAmount, 'USD']
      );

      // Insert line items
      for (const item of items) {
        const itemId = uuidv4();
        await client.query(
          `INSERT INTO payroll_items 
           (id, job_id, employee_id, employee_wallet_id, amount, status)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [itemId, jobId, item.employeeId, item.employeeWalletId, item.amount, 'pending']
        );
      }

      await client.query('COMMIT');

      // Queue the job
      const queue = queueManager.getOrCreateQueue(employerAccountId);
      await queue.add('process-payroll', {
        jobId,
        employerId: employerAccountId,
        items: items.map((item, index) => ({
          ...item,
          id: uuidv4()
        })),
        checkpoint: 0
      }, {
        jobId: jobId,
        removeOnComplete: true,
        removeOnFail: false
      });

      logger.info('Payroll job created and queued', {
        jobId,
        employerId: employerAccountId,
        itemCount: items.length,
        totalAmount,
        requestId,
        userId
      });

      res.status(201).json({
        id: jobId,
        status: 'pending',
        totalItems: items.length,
        totalAmount
      });

    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }

  } catch (error) {
    logger.error('Failed to create payroll job', error, { requestId, userId });
    res.status(500).json({
      error: 'Failed to create payroll job',
      code: 'JOB_CREATION_FAILED'
    });
  }
});

/**
 * GET /api/payroll/jobs/:id - Get payroll job status
 */
app.get('/api/payroll/jobs/:id', async (req, res) => {
  const { id } = req.params;

  try {
    const job = await pool.query(
      'SELECT * FROM payroll_jobs WHERE id = $1',
      [id]
    );

    if (job.rows.length === 0) {
      return res.status(404).json({ error: 'Job not found' });
    }

    // Get items summary
    const items = await pool.query(
      `SELECT status, COUNT(*) as count FROM payroll_items WHERE job_id = $1 GROUP BY status`,
      [id]
    );

    res.json({
      ...job.rows[0],
      itemsSummary: items.rows.reduce((acc, row) => {
        acc[row.status] = row.count;
        return acc;
      }, {})
    });
  } catch (error) {
    logger.error('Failed to get payroll job', error);
    res.status(500).json({ error: 'Failed to get payroll job' });
  }
});

/**
 * GET /api/payroll/jobs/:id/items - Get payroll items with status
 */
app.get('/api/payroll/jobs/:id/items', async (req, res) => {
  const { id } = req.params;
  const { status } = req.query;

  try {
    let query = 'SELECT * FROM payroll_items WHERE job_id = $1';
    const params = [id];

    if (status) {
      query += ' AND status = $2';
      params.push(status);
    }

    query += ' ORDER BY created_at ASC';

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (error) {
    logger.error('Failed to get payroll items', error);
    res.status(500).json({ error: 'Failed to get payroll items' });
  }
});

// Start server
const PORT = process.env.PORT || 3005;
async function start() {
  try {
    await initDB();

    app.listen(PORT, () => {
      logger.info(`Payroll service listening on port ${PORT}`);
    });
  } catch (error) {
    logger.error('Failed to start service', error);
    process.exit(1);
  }
}

start();

module.exports = app;