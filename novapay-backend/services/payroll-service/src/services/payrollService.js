// services/payroll-service/src/services/payrollService.js

const { Queue, Worker } = require('bullmq');
const Redis = require('ioredis');
const crypto = require('crypto');
const db = require('../../shared/config/database');
const { Logger } = require('../../shared/utils/logger');
const metrics = require('../../shared/utils/metrics');
const axios = require('axios');

const logger = new Logger('payroll-service');

class PayrollService {
  constructor() {
    const redisUrl = process.env.REDIS_URL || 'redis://redis:6379';
    this.redis = new Redis(redisUrl);
    this.queues = new Map(); // employerId -> Queue
    this.workers = new Map(); // employerId -> Worker
    this.processingJobs = new Map(); // jobId -> status
  }

  /**
   * Get or create queue for employer
   * Concurrency = 1 ensures sequential processing per employer
   */
  getOrCreateQueue(employerId) {
    if (!this.queues.has(employerId)) {
      const queueName = `payroll:${employerId}`;
      
      const queue = new Queue(queueName, {
        connection: this.redis,
        defaultJobOptions: {
          attempts: 3,
          backoff: {
            type: 'exponential',
            delay: 2000
          },
          removeOnComplete: true,
          removeOnFail: false,
          timeout: 300000 // 5 minutes
        }
      });

      const worker = new Worker(
        queueName,
        (job) => this.processPayrollJob(job),
        {
          connection: this.redis,
          concurrency: 1, // CRITICAL: Only one job per employer
          limiter: {
            max: 1,
            duration: 1000
          }
        }
      );

      // Event listeners
      worker.on('completed', (job) => {
        logger.info('Payroll job completed', {
          employerId,
          jobId: job.id,
          attemptsMade: job.attemptsMade
        });
      });

      worker.on('failed', (job, err) => {
        logger.error('Payroll job failed', err, {
          employerId,
          jobId: job.id,
          attempts: job.attemptsMade
        });
      });

      this.queues.set(employerId, queue);
      this.workers.set(employerId, worker);
    }
    
    return this.queues.get(employerId);
  }

  /**
   * Submit payroll job
   */
  async submitPayrollJob(employerId, idempotencyKey, items, requestId) {
    logger.info('Submitting payroll job', {
      requestId,
      employerId,
      itemCount: items.length,
      idempotencyKey
    });

    try {
      // Check idempotency
      const existing = await db.query(
        'SELECT id FROM payroll_jobs WHERE employer_account_id = $1 AND idempotency_key = $2',
        [employerId, idempotencyKey]
      );

      if (existing.rows.length > 0) {
        logger.info('Payroll job already exists', {
          requestId,
          jobId: existing.rows[0].id,
          idempotencyKey
        });
        return {
          jobId: existing.rows[0].id,
          existing: true
        };
      }

      // Create job record
      const jobId = crypto.randomUUID();
      const totalAmount = items.reduce((sum, item) => sum + parseFloat(item.amount), 0);

      await db.query(
        `INSERT INTO payroll_jobs (id, employer_account_id, idempotency_key, total_amount, currency, status)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [jobId, employerId, idempotencyKey, totalAmount, 'USD', 'pending']
      );

      // Create item records
      for (const item of items) {
        const itemId = crypto.randomUUID();
        await db.query(
          `INSERT INTO payroll_items (id, job_id, employee_wallet_id, amount, status)
           VALUES ($1, $2, $3, $4, $5)`,
          [itemId, jobId, item.employeeWalletId, item.amount, 'pending']
        );
      }

      // Submit to queue
      const queue = this.getOrCreateQueue(employerId);
      const queueJob = await queue.add('payroll-disbursement', {
        jobId,
        employerId,
        itemCount: items.length,
        checkpoint: 0
      });

      metrics.payrollJobsProcessed.labels('submitted').inc();

      logger.info('Payroll job submitted to queue', {
        requestId,
        jobId,
        queueJobId: queueJob.id,
        itemCount: items.length
      });

      return {
        jobId,
        queueJobId: queueJob.id,
        existing: false
      };
    } catch (error) {
      logger.error('Failed to submit payroll job', error, {
        requestId,
        employerId
      });
      metrics.payrollJobsProcessed.labels('failed').inc();
      throw error;
    }
  }

  /**
   * Process payroll job with checkpoint recovery
   * THIS IS THE CRITICAL RESUMABILITY MECHANISM
   */
  async processPayrollJob(job) {
    const { jobId, employerId, checkpoint } = job.data;

    logger.info('Processing payroll job', {
      jobId,
      employerId,
      checkpoint,
      attempt: job.attemptsMade
    });

    try {
      // Get all items for job
      const itemsResult = await db.query(
        `SELECT id, employee_wallet_id, amount FROM payroll_items 
         WHERE job_id = $1 
         ORDER BY created_at ASC`,
        [jobId]
      );

      const items = itemsResult.rows;
      let processedCount = checkpoint;

      // Update job status
      await db.query(
        'UPDATE payroll_jobs SET status = $1, checkpoint = $2 WHERE id = $3',
        ['processing', checkpoint, jobId]
      );

      // Resume from checkpoint
      for (let i = checkpoint; i < items.length; i++) {
        const item = items[i];

        try {
          // Process single disbursement with idempotency
          const result = await this.processSingleDisbursement(
            employerId,
            jobId,
            item,
            i
          );

          // Update item status
          await db.query(
            `UPDATE payroll_items SET status = $1, transaction_id = $2 WHERE id = $3`,
            ['completed', result.transactionId, item.id]
          );

          // CRITICAL: Update checkpoint after EACH successful item
          // This ensures resume point is known
          await db.query(
            'UPDATE payroll_jobs SET checkpoint = $1, processed_count = $2, updated_at = NOW() WHERE id = $3',
            [i + 1, i + 1, jobId]
          );

          processedCount = i + 1;

          logger.info('Payroll item processed', {
            jobId,
            itemId: item.id,
            checkpoint: i + 1,
            employeeWalletId: item.employee_wallet_id
          });

          metrics.payrollItemsProcessed.labels('completed').inc();

        } catch (error) {
          logger.error('Failed to process payroll item', error, {
            jobId,
            itemId: item.id,
            employeeWalletId: item.employee_wallet_id
          });

          // Mark item as failed but continue with next item
          await db.query(
            `UPDATE payroll_items SET status = $1, error_message = $2, retry_count = retry_count + 1 
             WHERE id = $3`,
            ['failed', error.message, item.id]
          );

          await db.query(
            'UPDATE payroll_jobs SET failed_count = failed_count + 1 WHERE id = $1',
            [jobId]
          );

          metrics.payrollItemsProcessed.labels('failed').inc();

          // Continue with next item (don't block entire payroll)
          continue;
        }
      }

      // Mark job as completed
      await db.query(
        `UPDATE payroll_jobs 
         SET status = $1, completed_at = NOW(), checkpoint = $2 
         WHERE id = $3`,
        ['completed', items.length, jobId]
      );

      metrics.payrollJobsProcessed.labels('completed').inc();

      logger.info('Payroll job completed', {
        jobId,
        totalItems: items.length,
        processedCount,
        failedCount: items.length - processedCount
      });

      return {
        jobId,
        processed: processedCount,
        failed: items.length - processedCount,
        total: items.length
      };

    } catch (error) {
      logger.error('Payroll job processing failed', error, {
        jobId,
        employerId,
        attempt: job.attemptsMade
      });

      // Update job status to failed (or pending if retrying)
      const status = job.attemptsMade >= job.opts.attempts ? 'failed' : 'pending';
      await db.query(
        'UPDATE payroll_jobs SET status = $1 WHERE id = $2',
        [status, jobId]
      );

      throw error;
    }
  }

  /**
   * Process single disbursement
   */
  async processSingleDisbursement(employerId, jobId, item, itemIndex) {
    const idempotencyKey = `${jobId}:${item.id}:${itemIndex}`;

    try {
      const response = await axios.post(
        `${process.env.TRANSACTION_SERVICE_URL || 'http://localhost:3002'}/api/transfers`,
        {
          idempotencyKey,
          sourceAccountId: employerId,
          destinationWalletId: item.employee_wallet_id,
          amount: parseFloat(item.amount),
          currency: 'USD',
          type: 'disbursement',
          metadata: {
            payrollJobId: jobId
          }
        },
        {
          timeout: 30000,
          headers: {
            'X-Request-Id': crypto.randomUUID()
          }
        }
      );

      if (!response.data || !response.data.id) {
        throw new Error('Invalid transaction response');
      }

      return {
        transactionId: response.data.id,
        amount: item.amount
      };
    } catch (error) {
      logger.error('Disbursement transaction failed', error, {
        employeeWalletId: item.employee_wallet_id,
        amount: item.amount,
        idempotencyKey
      });
      throw error;
    }
  }

  /**
   * Get job status
   */
  async getJobStatus(jobId, requestId) {
    try {
      const jobResult = await db.query(
        'SELECT * FROM payroll_jobs WHERE id = $1',
        [jobId]
      );

      if (jobResult.rows.length === 0) {
        throw new Error(`Payroll job not found: ${jobId}`);
      }

      const job = jobResult.rows[0];

      const itemsResult = await db.query(
        `SELECT status, COUNT(*) as count FROM payroll_items 
         WHERE job_id = $1 
         GROUP BY status`,
        [jobId]
      );

      const itemsByStatus = {};
      for (const row of itemsResult.rows) {
        itemsByStatus[row.status] = row.count;
      }

      logger.info('Job status retrieved', {
        requestId,
        jobId,
        status: job.status,
        checkpoint: job.checkpoint,
        processedCount: job.processed_count
      });

      return {
        jobId,
        status: job.status,
        totalAmount: parseFloat(job.total_amount),
        checkpoint: job.checkpoint,
        processedCount: job.processed_count,
        failedCount: job.failed_count,
        itemsByStatus,
        createdAt: job.created_at,
        completedAt: job.completed_at
      };
    } catch (error) {
      logger.error('Failed to get job status', error, {
        requestId,
        jobId
      });
      throw error;
    }
  }

  /**
   * Cleanup - close connections
   */
  async close() {
    for (const [, queue] of this.queues) {
      await queue.close();
    }
    for (const [, worker] of this.workers) {
      await worker.close();
    }
    await this.redis.quit();
  }
}

module.exports = new PayrollService();
