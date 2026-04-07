// shared/types/index.js

// Common types/interfaces

const TransactionStatus = {
  PENDING: 'pending',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
};

const TransactionType = {
  TRANSFER: 'transfer',
  DISBURSEMENT: 'disbursement',
  FEE: 'fee'
};

const Currency = {
  USD: 'USD',
  EUR: 'EUR',
  GBP: 'GBP'
  // Add more as needed
};

module.exports = {
  TransactionStatus,
  TransactionType,
  Currency
};