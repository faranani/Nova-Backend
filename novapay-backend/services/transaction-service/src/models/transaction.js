// services/transaction-service/src/models/transaction.js
const crypto = require('crypto');

class TransactionModel {
  static createPayloadHash(payload) {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  static validatePayload(payload) {
    const required = ['idempotencyKey', 'sourceWalletId', 'destinationWalletId', 'amount', 'currency'];
    for (const field of required) {
      if (!payload[field]) {
        throw new Error(`Missing required field: ${field}`);
      }
    }
    if (payload.amount <= 0) {
      throw new Error('Amount must be positive');
    }
  }

  static getTransactionSchema() {
    return `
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
        error_message TEXT,
        INDEX idx_transactions_status (status),
        INDEX idx_transactions_idempotency (idempotency_key),
        INDEX idx_transactions_source (source_wallet_id),
        INDEX idx_transactions_created (created_at)
      );

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key VARCHAR(255) PRIMARY KEY,
        payload_hash VARCHAR(64) NOT NULL,
        transaction_id UUID NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMP NOT NULL,
        INDEX idx_idempotency_expires (expires_at)
      );

      CREATE TABLE IF NOT EXISTS transaction_events (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        transaction_id UUID NOT NULL REFERENCES transactions(id),
        event_type VARCHAR(50) NOT NULL,
        payload JSONB,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        INDEX idx_events_transaction (transaction_id)
      );
    `;
  }
}

module.exports = TransactionModel;