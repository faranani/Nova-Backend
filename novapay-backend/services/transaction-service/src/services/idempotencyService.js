// services/transaction-service/src/services/idempotencyService.js

const crypto = require('crypto');
const { Logger } = require('../../shared/utils/logger');

const logger = new Logger('transaction-service');

class IdempotencyService {
  constructor(pool) {
    this.pool = pool;
    this.keyTTL = 24 * 60 * 60 * 1000; // 24 hours
  }

  /**
   * Generate hash of payload for mismatch detection (Scenario E)
   */
  generatePayloadHash(payload) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  /**
   * Main idempotency processor
   * Handles Scenarios A, B, D, and E
   */
  async processWithIdempotency(idempotencyKey, payload, processor, requestContext) {
    const payloadHash = this.generatePayloadHash(payload);
    
    return await db.transaction(async (client) => {
      try {
        // Scenario A & B: Row-level locking ensures atomicity
        // FOR UPDATE locks the row, preventing concurrent access
        const result = await client.query(
          `SELECT key, payload_hash, transaction_id, expires_at, 
                  EXTRACT(EPOCH FROM (expires_at - NOW())) as seconds_remaining
           FROM idempotency_keys 
           WHERE key = $1 
           FOR UPDATE`,
          [idempotencyKey]
        );

        if (result.rows.length > 0) {
          const existing = result.rows[0];

          // Scenario D: Check expiration (24 hours)
          const now = new Date();
          if (new Date(existing.expires_at) < now) {
            metrics.idempotencyMisses.inc();
            logger.info('Idempotency key expired', {
              idempotencyKey,
              expiredAt: existing.expires_at,
              requiredAfter: '24 hours'
            });
            throw new Error(
              `Idempotency key expired at ${existing.expires_at}. ` +
              `Keys are valid for 24 hours only. Please generate a new key.`
            );
          }

          // Scenario E: Payload mismatch detection
          if (existing.payload_hash !== payloadHash) {
            metrics.idempotencyMismatches.inc();
            logger.warn('Idempotency payload mismatch detected', {
              idempotencyKey,
              originalHash: existing.payload_hash,
              currentHash: payloadHash,
              scenario: 'E'
            });
            throw new Error(
              `Idempotency key "${idempotencyKey}" was previously used with different payload. ` +
              `Original hash: ${existing.payload_hash}, ` +
              `Current hash: ${payloadHash}. ` +
              `Please use a different idempotency key.`
            );
          }

          // Scenario A: Same key, same payload - return cached result
          metrics.idempotencyHits.inc();
          logger.info('Idempotency cache hit', {
            idempotencyKey,
            transactionId: existing.transaction_id,
            scenario: 'A'
          });

          const transaction = await client.query(
            'SELECT * FROM transactions WHERE id = $1',
            [existing.transaction_id]
          );
          
          return {
            idempotent: true,
            transaction: transaction.rows[0],
            cached: true
          };
        }

        // Scenario B: First request to process
        // The lock is released after transaction commits
        metrics.idempotencyMisses.inc();
        
        logger.debug('Processing new idempotent request', {
          idempotencyKey,
          scenario: 'B'
        });

        const transaction = await processor(client);
        
        // Store idempotency record
        const expiresAt = new Date(Date.now() + this.keyTTL);
        await client.query(
          `INSERT INTO idempotency_keys (key, payload_hash, transaction_id, expires_at)
           VALUES ($1, $2, $3, $4)`,
          [idempotencyKey, payloadHash, transaction.id, expiresAt]
        );
        
        logger.info('Idempotency key recorded', {
          idempotencyKey,
          transactionId: transaction.id,
          expiresAt
        });

        return {
          idempotent: false,
          transaction,
          cached: false
        };
      } catch (error) {
        logger.error('Idempotency processing failed', error, {
          idempotencyKey,
          scenario: 'unknown'
        });
        throw error;
      }
    });
  }

  /**
   * Scenario C: Crash recovery mechanism
   * Detects incomplete transactions and completes or reverses them
   */
  async recoverIncompleteTransactions() {
    logger.info('Starting transaction recovery scan');
    
    try {
      const incompleteTransactions = await db.query(
        `SELECT id, source_wallet_id, destination_wallet_id, amount, currency, 
                created_at, status
         FROM transactions 
         WHERE status = 'pending' 
         AND created_at < NOW() - INTERVAL '5 minutes'
         LIMIT 100`
      );

      logger.info('Found incomplete transactions for recovery', {
        count: incompleteTransactions.rowCount
      });

      for (const tx of incompleteTransactions.rows) {
        await this.recoverTransaction(tx);
      }

      return {
        recovered: incompleteTransactions.rowCount,
        timestamp: new Date()
      };
    } catch (error) {
      logger.error('Recovery scan failed', error);
      throw error;
    }
  }

  /**
   * Recover individual transaction
   */
  async recoverTransaction(transaction) {
    try {
      logger.info('Attempting to recover transaction', {
        transactionId: transaction.id,
        status: transaction.status
      });

      const ledgerEntries = await db.query(
        `SELECT id, entry_type, amount FROM ledger_entries 
         WHERE transaction_id = $1 
         ORDER BY created_at ASC`,
        [transaction.id]
      );

      const entryCount = ledgerEntries.rowCount;

      if (entryCount === 0) {
        // No entries created - reverse transaction
        await this.reverseTransaction(transaction);
        logger.info('Transaction reversed (no ledger entries)', {
          transactionId: transaction.id,
          scenario: 'C-reverse'
        });
      } else if (entryCount === 1) {
        // Partial entry - reverse and create compensating entry
        const entry = ledgerEntries.rows[0];
        await this.reverseTransaction(transaction);
        await this.createCompensatingEntry(transaction, entry);
        logger.info('Transaction recovered (partial, compensated)', {
          transactionId: transaction.id,
          partialEntry: entry.entry_type,
          scenario: 'C-compensate'
        });
      } else if (entryCount === 2) {
        // Complete - mark as completed
        await db.query(
          'UPDATE transactions SET status = $1, completed_at = NOW() WHERE id = $2',
          ['completed', transaction.id]
        );
        logger.info('Transaction recovered (ledger complete)', {
          transactionId: transaction.id,
          entries: entryCount,
          scenario: 'C-complete'
        });
      }
    } catch (error) {
      logger.error('Transaction recovery failed', error, {
        transactionId: transaction.id
      });
      throw error;
    }
  }

  async reverseTransaction(transaction) {
    await db.query(
      'UPDATE transactions SET status = $1, updated_at = NOW() WHERE id = $2',
      ['reversed', transaction.id]
    );
  }

  async createCompensatingEntry(transaction, partialEntry) {
    // Create compensating entry to reverse the partial entry
    const compensatingType = partialEntry.entry_type === 'DEBIT' ? 'CREDIT' : 'DEBIT';
    const compensatingWalletId = partialEntry.entry_type === 'DEBIT' 
      ? transaction.source_wallet_id 
      : transaction.destination_wallet_id;

    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        transactionId: transaction.id,
        type: 'COMPENSATING',
        amount: partialEntry.amount,
        timestamp: new Date().toISOString()
      }))
      .digest('hex');

    await db.query(
      `INSERT INTO ledger_entries (transaction_id, entry_type, wallet_id, amount, currency, previous_hash, hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        transaction.id,
        compensatingType,
        compensatingWalletId,
        partialEntry.amount,
        transaction.currency,
        'compensating',
        hash
      ]
    );
  }

  /**
   * Cleanup expired idempotency keys
   */
  async cleanupExpiredKeys() {
    try {
      const result = await db.query(
        'DELETE FROM idempotency_keys WHERE expires_at < NOW()'
      );
      logger.info('Cleaned up expired idempotency keys', {
        deletedCount: result.rowCount
      });
    } catch (error) {
      logger.error('Idempotency cleanup failed', error);
    }
  }
}

module.exports = new IdempotencyService();
