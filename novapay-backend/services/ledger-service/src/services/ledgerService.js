// services/ledger-service/src/services/ledgerService.js

const crypto = require('crypto');
const db = require('../../shared/config/database');
const { Logger } = require('../../shared/utils/logger');
const metrics = require('../../shared/utils/metrics');

const logger = new Logger('ledger-service');

class LedgerService {
  /**
   * Create double-entry ledger entries
   * Ensures DEBIT and CREDIT are created atomically
   */
  async createEntries(transactionId, entries, requestId) {
    logger.info('Creating ledger entries', {
      requestId,
      transactionId,
      entryCount: entries.length
    });

    return await db.transaction(async (client) => {
      try {
        // Validate entries before creating
        this.validateEntries(entries);

        // Get previous hash for audit chain
        const lastEntry = await client.query(
          `SELECT hash FROM ledger_entries 
           ORDER BY created_at DESC 
           LIMIT 1`
        );
        
        let previousHash = 'genesis';
        if (lastEntry.rows.length > 0) {
          previousHash = lastEntry.rows[0].hash;
        }

        let totalDebits = 0;
        let totalCredits = 0;

        const createdEntries = [];

        // Create entries atomically
        for (const entry of entries) {
          const entryId = crypto.randomUUID();

          // Create hash for audit chain
          const hash = this.createEntryHash(previousHash, {
            transactionId,
            entryId,
            type: entry.entry_type,
            walletId: entry.wallet_id,
            amount: entry.amount,
            currency: entry.currency
          });

          await client.query(
            `INSERT INTO ledger_entries (
              id, transaction_id, entry_type, wallet_id, amount, currency, previous_hash, hash
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [entryId, transactionId, entry.entry_type, entry.wallet_id, entry.amount, entry.currency, previousHash, hash]
          );

          createdEntries.push({
            id: entryId,
            hash,
            ...entry
          });

          if (entry.entry_type === 'DEBIT') {
            totalDebits += parseFloat(entry.amount);
          } else {
            totalCredits += parseFloat(entry.amount);
          }

          previousHash = hash;
        }

        // Verify invariant within transaction
        const invariantValid = Math.abs(totalDebits - totalCredits) < 0.01; // Account for floating point
        if (!invariantValid) {
          logger.error('Ledger invariant violation detected', new Error('Unbalanced entries'), {
            requestId,
            transactionId,
            totalDebits,
            totalCredits
          });
          metrics.ledgerInvariantViolations.labels('creation').inc();
          throw new Error('Ledger entries do not balance. DEBIT and CREDIT must be equal.');
        }

        logger.info('Ledger entries created successfully', {
          requestId,
          transactionId,
          entries: createdEntries.length,
          totalDebits,
          totalCredits
        });

        return {
          transactionId,
          entries: createdEntries,
          balanced: true
        };
      } catch (error) {
        logger.error('Ledger entry creation failed', error, {
          requestId,
          transactionId
        });
        throw error;
      }
    });
  }

  /**
   * Get balance for an account
   */
  async getBalance(walletId, requestId) {
    try {
      const result = await db.query(
        `SELECT 
          SUM(CASE WHEN entry_type = 'DEBIT' THEN -amount WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END) as balance
         FROM ledger_entries 
         WHERE wallet_id = $1`,
        [walletId]
      );

      const balance = parseFloat(result.rows[0].balance || 0);

      logger.debug('Balance retrieved', {
        requestId,
        walletId,
        balance
      });

      return {
        walletId,
        balance,
        currency: 'USD' // Should be derived from actual wallet
      };
    } catch (error) {
      logger.error('Failed to get balance', error, {
        requestId,
        walletId
      });
      throw error;
    }
  }

  /**
   * Get entries for a transaction
   */
  async getTransactionEntries(transactionId, requestId) {
    try {
      const result = await db.query(
        `SELECT id, entry_type, wallet_id, amount, currency, created_at, hash
         FROM ledger_entries 
         WHERE transaction_id = $1 
         ORDER BY created_at ASC`,
        [transactionId]
      );

      logger.debug('Transaction entries retrieved', {
        requestId,
        transactionId,
        entryCount: result.rowCount
      });

      return result.rows;
    } catch (error) {
      logger.error('Failed to get transaction entries', error, {
        requestId,
        transactionId
      });
      throw error;
    }
  }

  /**
   * Verify ledger invariant (critical check)
   * Sum of all debits must equal sum of all credits
   */
  async verifyInvariant(requestId) {
    try {
      const result = await db.query(
        `SELECT 
          SUM(CASE WHEN entry_type = 'DEBIT' THEN amount ELSE 0 END) as total_debits,
          SUM(CASE WHEN entry_type = 'CREDIT' THEN amount ELSE 0 END) as total_credits,
          COUNT(*) as total_entries
         FROM ledger_entries`
      );

      const { total_debits, total_credits, total_entries } = result.rows[0];
      const debits = parseFloat(total_debits || 0);
      const credits = parseFloat(total_credits || 0);
      const isBalanced = Math.abs(debits - credits) < 0.01; // Account for floating point

      if (!isBalanced) {
        logger.error('CRITICAL: Ledger invariant violated', new Error('Unbalanced ledger'), {
          requestId,
          totalDebits: debits,
          totalCredits: credits,
          difference: debits - credits,
          totalEntries
        });
        metrics.ledgerInvariantViolations.labels('verification').inc();
      }

      logger.info('Ledger invariant verified', {
        requestId,
        isBalanced,
        totalDebits: debits,
        totalCredits: credits,
        totalEntries,
        difference: debits - credits
      });

      return {
        isBalanced,
        totalDebits: debits,
        totalCredits: credits,
        totalEntries,
        difference: debits - credits,
        status: isBalanced ? 'OK' : 'CRITICAL'
      };
    } catch (error) {
      logger.error('Invariant verification failed', error, { requestId });
      throw error;
    }
  }

  /**
   * Verify hash chain integrity (audit trail)
   */
  async verifyHashChain(requestId) {
    try {
      const entries = await db.query(
        `SELECT id, transaction_id, previous_hash, hash, entry_type, amount, currency, wallet_id
         FROM ledger_entries 
         ORDER BY created_at ASC`
      );

      let previousHash = 'genesis';
      let tamperedEntries = [];

      for (const entry of entries.rows) {
        if (entry.previous_hash !== previousHash) {
          tamperedEntries.push({
            entryId: entry.id,
            transactionId: entry.transaction_id,
            expectedPreviousHash: previousHash,
            actualPreviousHash: entry.previous_hash
          });
        }

        // Verify current hash
        const expectedHash = this.createEntryHash(previousHash, {
          transactionId: entry.transaction_id,
          entryId: entry.id,
          type: entry.entry_type,
          walletId: entry.wallet_id,
          amount: entry.amount,
          currency: entry.currency
        });

        if (expectedHash !== entry.hash) {
          tamperedEntries.push({
            entryId: entry.id,
            transactionId: entry.transaction_id,
            expectedHash,
            actualHash: entry.hash,
            tamperedData: true
          });
        }

        previousHash = entry.hash;
      }

      const isValid = tamperedEntries.length === 0;

      if (!isValid) {
        logger.error('Hash chain integrity violation', new Error('Tampered entries detected'), {
          requestId,
          tamperedCount: tamperedEntries.length,
          tamperedEntries
        });
      }

      logger.info('Hash chain verified', {
        requestId,
        isValid,
        totalEntries: entries.rowCount,
        tamperedCount: tamperedEntries.length
      });

      return {
        isValid,
        totalEntries: entries.rowCount,
        tamperedCount: tamperedEntries.length,
        tamperedEntries: isValid ? [] : tamperedEntries
      };
    } catch (error) {
      logger.error('Hash chain verification failed', error, { requestId });
      throw error;
    }
  }

  /**
   * Create hash for audit trail
   */
  createEntryHash(previousHash, data) {
    return crypto
      .createHash('sha256')
      .update(previousHash + JSON.stringify(data))
      .digest('hex');
  }

  /**
   * Validate entries before creation
   */
  validateEntries(entries) {
    if (!entries || entries.length === 0) {
      throw new Error('At least one entry is required');
    }

    let totalAmount = 0;
    let hasDebit = false;
    let hasCredit = false;

    for (const entry of entries) {
      if (!entry.entry_type || !['DEBIT', 'CREDIT'].includes(entry.entry_type)) {
        throw new Error(`Invalid entry type: ${entry.entry_type}`);
      }

      if (!entry.wallet_id) {
        throw new Error('wallet_id is required');
      }

      if (parseFloat(entry.amount) <= 0) {
        throw new Error(`Amount must be positive, got: ${entry.amount}`);
      }

      if (!entry.currency) {
        throw new Error('currency is required');
      }

      if (entry.entry_type === 'DEBIT') {
        hasDebit = true;
        totalAmount -= parseFloat(entry.amount);
      } else {
        hasCredit = true;
        totalAmount += parseFloat(entry.amount);
      }
    }

    if (!hasDebit || !hasCredit) {
      throw new Error('Entries must have both DEBIT and CREDIT');
    }

    if (Math.abs(totalAmount) > 0.01) {
      throw new Error(`Entries do not balance. Total: ${totalAmount}`);
    }
  }
}

module.exports = new LedgerService();
