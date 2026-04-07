# NovaPay Backend

Rebuilt transaction backend to prevent duplicate disbursements, unbalanced ledgers, stale FX rates, and DB crashes.

## Setup

1. Clone repo
2. `docker-compose up --build`
3. For observability: `docker-compose -f docker-compose.observability.yml up`

## Data Models

### Account Service
- User: id (UUID, PK), encrypted_email (TEXT), encrypted_email_key (TEXT), created_at (TIMESTAMP)
- Wallet: id (UUID, PK), user_id (UUID, FK), currency (VARCHAR(3)), created_at (TIMESTAMP)

### Transaction Service
- Transaction: id (UUID, PK), idempotency_key (VARCHAR(255), UNIQUE), type (VARCHAR(50)), amount (DECIMAL(15,2)), currency (VARCHAR(3)), from_account (UUID), to_account (UUID), status (VARCHAR(20)), created_at (TIMESTAMP), updated_at (TIMESTAMP)
- IdempotencyKey: key (VARCHAR(255), PK), transaction_id (UUID), expires_at (TIMESTAMP)

### Ledger Service
- LedgerEntry: id (UUID, PK), transaction_id (UUID), account_id (UUID), amount (DECIMAL(15,2)), currency (VARCHAR(3)), created_at (TIMESTAMP)
- Indexes: account_id, transaction_id

### FX Service
- FxQuote: id (UUID, PK), from_currency (VARCHAR(3)), to_currency (VARCHAR(3)), rate (DECIMAL(10,4)), expires_at (TIMESTAMP), used (BOOLEAN), created_at (TIMESTAMP)

### Payroll Service
- PayrollJob: id (UUID, PK), employer_id (UUID), total_amount (DECIMAL(15,2)), status (VARCHAR(20)), created_at (TIMESTAMP)
- PayrollItem: id (UUID, PK), job_id (UUID, FK), employee_wallet_id (UUID), amount (DECIMAL(15,2)), status (VARCHAR(20))

Constraints: All IDs UUID, amounts DECIMAL for precision, timestamps with DEFAULT NOW().

## Idempotency Scenarios Explained

See decisions.md

## Double-Entry Invariant

Ledger ensures every debit has credit, sum=0.

## FX Strategy

Quotes lock rate for 60s, single-use.

## Payroll

BullMQ queue, concurrency 1 per employer.

## Production Additions

- Full observability with OpenTelemetry
- Better cross-service consistency (saga pattern)
- Security audits
- Scalability tests