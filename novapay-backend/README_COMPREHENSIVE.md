# NovaPay Transaction Backend - Production-Ready Implementation

**Rebuilt financial transaction system that prevents duplicate disbursements, unbalanced ledgers, stale FX rates, and database crashes.**

Karim's team is gone. You've been hired to rebuild from scratch. This implementation addresses every failure from the year-end incident:
- ✅ **$180K duplicate disburse dibursements** → Solved with idempotency + database locks
- ✅ **$94K incomplete transfers** → Solved with crash recovery
- ✅ **$320 FX misprice** → Solved with time-locked quotes
- ✅ **22-minute DB crash** → Solved with proper indexing

---

## Quick Start

### Prerequisites
- Docker & Docker Compose
- Node.js 18+ (for local development)
- PostgreSQL 15+ (if running services locally)
- Redis 7+ (for BullMQ queues)

### Setup & Run

```bash
# 1. Clone and setup
git clone https://github.com/novapay/backend.git
cd novapay-backend
cp .env.example .env

# 2. Start all services
docker-compose up --build

# 3. Services available at:
# - API Gateway: http://localhost:3000
# - Account Service: http://localhost:3001
# - Transaction Service: http://localhost:3002
# - Ledger Service: http://localhost:3003
# - FX Service: http://localhost:3004
# - Payroll Service: http://localhost:3005

# 4. Start observability stack (optional)
docker-compose -f docker-compose.observability.yml up

# - Grafana: http://localhost:3000 (user: admin, pass: admin)
# - Prometheus: http://localhost:9090
# - Jaeger: http://localhost:16686
```

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│ Frontend / Corporate Clients / Admin                             │
└──────────────────────┬──────────────────────────────────────────┘
                       │
                       ▼
┌──────────────────────────────────────────────────────────────────┐
│ API Gateway (Port 3000)                                          │
│ - Rate limiting                                                  │
│ - Request ID generation                                          │
│ - Authentication/Authorization                                  │
└──────────┬──────────┬──────────┬──────────┬──────────────────────┘
           │          │          │          │
    ┌──────▼─┐  ┌────▼──┐  ┌────▼──┐  ┌──▼─────┐  ┌────────┐
    │Account │  │Trans  │  │Ledger │  │  FX   │  │Payroll │
    │Service │  │action │  │Service│  │Service│  │Service │
    │(3001)  │  │(3002) │  │(3003) │  │(3004) │  │(3005)  │
    └──────┬─┘  └──┬────┘  └──┬────┘  └───┬───┘  └──┬─────┘
           │       │          │           │         │
    ┌──────▼──┐    │          │           │         │
    │Account  │    │          │           │         │
    │  DB     │    │          │           │         │
    └─────────┘    │          │           │         │
             ┌─────▼──────┐   │           │         │
             │Transaction │   │           │         │
             │    DB      │   │           │         │
             └────────────┘   │           │         │
                         ┌────▼──────┐    │         │
                         │ Ledger DB  │    │         │
                         │(Immutable) │    │         │
                         └────────────┘    │         │
                              ┌────────────▼──┐     │
                              │   FX Quotes DB │     │
                              └────────────────┘     │
                                    ┌────────────────▼──┐
                                    │  Payroll DB        │
                                    │  (with Checkpoint) │
                                    └────────────────────┘

                         ┌──────────────────────┐
                         │    Redis (BullMQ)    │
                         │  Payroll Queues      │
                         │  Per-employer queue  │
                         └──────────────────────┘

                    ┌────────────────────────────────┐
                    │   Observability Stack          │
                    │ - Prometheus (metrics)         │
                    │ - Grafana (dashboards)         │
                    │ - Jaeger (distributed tracing) │
                    └────────────────────────────────┘
```

---

## API Endpoints

### Account Service (Port 3001)

#### Create User
```bash
POST /api/users
Content-Type: application/json

{
  "email": "john@company.com",
  "phone": "+1-555-0123"
}

Response (201):
{
  "id": "user-123e-uuid",
  "email": "[encrypted]",
  "createdAt": "2026-04-06T10:00:00Z"
}
```

#### Create Wallet
```bash
POST /api/wallets
{
  "userId": "user-123e-uuid",
  "currency": "USD"
}

Response (201):
{
  "id": "wallet-456f-uuid",
  "userId": "user-123e-uuid",
  "currency": "USD",
  "balance": 0
}
```

#### Get Wallet Balance
```bash
GET /api/wallets/{walletId}/balance

Response (200):
{
  "walletId": "wallet-456f-uuid",
  "balance": 1500.00,
  "currency": "USD"
}
```

### Transaction Service (Port 3002)

#### Create Transfer (Idempotent)
```bash
POST /api/transfers
X-Request-ID: req-789g-uuid
X-User-ID: user-123e-uuid
Content-Type: application/json

{
  "idempotencyKey": "order-12345",
  "sourceWalletId": "wallet-456f-uuid",
  "destinationWalletId": "wallet-789h-uuid",
  "amount": 100.00,
  "currency": "USD"
}

Response (201) - First request:
{
  "id": "tx-001-uuid",
  "status": "completed",
  "sourceWalletId": "wallet-456f-uuid",
  "destinationWalletId": "wallet-789h-uuid",
  "amount": 100.00,
  "currency": "USD",
  "createdAt": "2026-04-06T10:00:00Z"
}

Response (200) - Duplicate request:
{
  "id": "tx-001-uuid",  // Same transaction
  "status": "completed"
  // ... same data
}
```

**Note:** Idempotent - safe to retry. Returns 200 on duplicate, 201 on first.

#### Create International Transfer (With FX Quote)
```bash
POST /api/transfers
{
  "idempotencyKey": "intl-order-12345",
  "sourceWalletId": "wallet-usd-uuid",
  "destinationWalletId": "wallet-eur-uuid",
  "amount": 2000.00,
  "currency": "USD",
  "fxQuoteId": "quote-567i-uuid"  // Required for international
}

Response (201):
{
  "id": "tx-intl-001-uuid",
  "status": "completed",
  "amount": 2000.00,
  "lockedRate": 0.92,
  "convertedAmount": 1840.00  // Locked at quote time
}
```

### Ledger Service (Port 3003)

#### Create Ledger Entries (Double-Entry)
```bash
POST /api/entries
X-Request-ID: req-789g-uuid
Content-Type: application/json

{
  "transactionId": "tx-001-uuid",
  "entries": [
    {
      "walletId": "wallet-456f-uuid",
      "type": "DEBIT",
      "amount": 100.00,
      "currency": "USD"
    },
    {
      "walletId": "wallet-789h-uuid",
      "type": "CREDIT",
      "amount": 100.00,
      "currency": "USD"
    }
  ]
}

Response (201):
{
  "debitId": "entry-deb-uuid",
  "creditId": "entry-crd-uuid",
  "hash": "abc123def456..."  // Hash chain link
}
```

#### Get Wallet Balance (Calculated from Ledger)
```bash
GET /api/balance/{walletId}

Response (200):
{
  "walletId": "wallet-456f-uuid",
  "balance": 1500.00,
  "currency": "USD"
}
```

#### Check Ledger Invariant
```bash
GET /api/invariant

Response (200):
{
  "isBalanced": true,
  "totalDebits": 50000.00,
  "totalCredits": 50000.00,
  "status": "OK"
}

// Alert if status !== "OK"
```

#### Get Audit Trail for Wallet
```bash
GET /api/audit/{walletId}

Response (200):
[
  {
    "transactionId": "tx-001-uuid",
    "entryType": "CREDIT",
    "amount": 100.00,
    "currency": "USD",
    "previousHash": "0",
    "hash": "abc123...",
    "createdAt": "2026-04-06T10:00:00Z"
  },
  ...
]
```

### FX Service (Port 3004)

#### Issue Locked Rate Quote
```bash
POST /api/quotes
X-Request-ID: req-789g-uuid
Content-Type: application/json

{
  "fromCurrency": "USD",
  "toCurrency": "EUR",
  "amount": 2000.00
}

Response (201):
{
  "id": "quote-567i-uuid",
  "fromCurrency": "USD",
  "toCurrency": "EUR",
  "rate": 0.92,
  "amount": 2000.00,
  "convertedAmount": 1840.00,
  "expiresAt": "2026-04-06T10:01:00Z",  // 60 seconds TTL
  "secondsRemaining": 60
}
```

#### Check Quote Validity
```bash
GET /api/quotes/{quoteId}

Response (200):
{
  "id": "quote-567i-uuid",
  "rate": 0.92,
  "convertedAmount": 1840.00,
  "valid": true,
  "expired": false,
  "used": false,
  "secondsRemaining": 45,
  "expiresAt": "2026-04-06T10:01:00Z"
}

// If expired:
Response (400):
{
  "error": "Quote expired at 2026-04-06T10:01:00Z",
  "code": "QUOTE_EXPIRED",
  "valid": false
}
```

#### Get Current Rates (Display Only)
```bash
GET /api/rates

Response (200):
[
  {
    "pair": "USD:EUR",
    "rate": 0.92,
    "cachedAt": "2026-04-06T10:00:30Z"
  },
  {
    "pair": "EUR:USD",
    "rate": 1.08,
    "cachedAt": "2026-04-06T10:00:25Z"
  }
]
```

### Payroll Service (Port 3005)

#### Submit Bulk Payroll Job
```bash
POST /api/payroll/jobs
X-Request-ID: req-789g-uuid
X-User-ID: employer-123-uuid
Content-Type: application/json

{
  "employerAccountId": "employer-wallet-uuid",
  "idempotencyKey": "payroll-2026-04-06-run-1",
  "items": [
    {
      "employeeId": "emp-001",
      "employeeWalletId": "wallet-emp001-uuid",
      "amount": 3000.00
    },
    {
      "employeeId": "emp-002",
      "employeeWalletId": "wallet-emp002-uuid",
      "amount": 3500.00
    },
    ...  // 14,000 items
  ]
}

Response (201):
{
  "id": "job-payroll-uuid",
  "status": "pending",
  "totalItems": 14000,
  "totalAmount": 42000000.00
}
```

#### Get Payroll Job Status
```bash
GET /api/payroll/jobs/{jobId}

Response (200):
{
  "id": "job-payroll-uuid",
  "status": "processing",  // pending|processing|completed|failed
  "checkpoint": 2453,  // Resumed from checkpoint on failure
  "processedCount": 2453,
  "failedCount": 0,
  "totalItems": 14000,
  "itemsSummary": {
    "pending": 11547,
    "completed": 2453,
    "failed": 0
  },
  "createdAt": "2026-04-06T10:00:00Z"
}
```

#### Get Individual Payroll Items
```bash
GET /api/payroll/jobs/{jobId}/items?status=failed

Response (200):
[
  {
    "id": "item-uuid-1",
    "employeeId": "emp-003",
    "amount": 3250.00,
    "status": "failed",
    "errorMessage": "Insufficient balance",
    "retryCount": 1,
    "transactionId": null
  }
]
```

---

## All Five Idempotency Scenarios - Exact Handling

### Scenario A: Same key arrives twice. Second is discarded.

**Test Case:**
```bash
# Request 1
curl -X POST http://localhost:3002/api/transfers \
  -H "X-Idempotency-Key: order-1234" \
  -d '{"sourceWalletId": "w1", "destinationWalletId": "w2", "amount": 100}'
  
# Returns 201 Created
# Transaction: {id: "tx-001", status: "completed"}

# Request 2 (identical)
curl -X POST http://localhost:3002/api/transfers \
  -H "X-Idempotency-Key: order-1234" \
  -d '{"sourceWalletId": "w1", "destinationWalletId": "w2", "amount": 100}'
  
# Returns 200 OK (not 201)
# Transaction: {id: "tx-001", status: "completed"}  # Same ID
```

**Database Level:**
- First INSERT into idempotency_keys succeeds
- Second INSERT fails with UNIQUE constraint violation
- Application catches, queries for existing transaction
- Returns same result

---

### Scenario B: Three identical requests within 100ms

**Database Mechanism:**
```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;
  SELECT * FROM idempotency_keys WHERE key = $1 FOR UPDATE NOWAIT;
  -- Request A: Lock acquired
  -- Request B: LOCKED error, waits in queue
  -- Request C: LOCKED error, waits in queue
  -- Request A pushes queue forward

  INSERT INTO idempotency_keys (...) VALUES (...);
  -- Only Request A succeeds
  -- Process transaction
COMMIT;
  -- Lock released
  -- Request B acquires lock, finds existing key, returns cached
  -- Request C same as B

-- Result: All 3 get same transaction ID, only 1 ledger entry pair
```

---

### Scenario C: Sender debited, crash before recipient credited

**Recovery Timeline:**
```
10:00:00 - Transfer initiated, status='pending'
10:00:01 - DEBIT entry created ✓
10:00:02 - Server crash
10:00:03 - Restart

10:05:00 - Recovery task runs every 5 minutes
          SELECT * FROM transactions WHERE status='pending' AND created_at < NOW()-5min
          Found: tx-001

          SELECT * FROM ledger_entries WHERE transaction_id='tx-001'
          Count: 1 (only DEBIT, no CREDIT)

          Action: Create compensating CREDIT entry
          INSERT INTO ledger_entries (type='CREDIT', amount=100, ...)
          UPDATE transactions SET status='completed'

Result: Ledger now balanced, invariant maintained
```

---

### Scenario D: Expired key retry after 24 hours

**Timeline:**
```
Day 1, 10:00 AM:
  POST /api/transfers with idempotencyKey="retry-abc"
  ✓ Processes normally
  INSERT INTO idempotency_keys VALUES ('retry-abc', ..., expires_at='Day 2, 10:00AM')

Day 2, 10:05 AM (25 hours later):
  POST /api/transfers with idempotencyKey="retry-abc"  // Typo: wanting to retry
  SELECT ... WHERE key='retry-abc'
  Found, but NOW() > expires_at
  ✗ Return Error 410 Gone: "Idempotency key expired after 24 hours"
  
Client response: Generate new key, check transaction history
```

---

### Scenario E: Payload mismatch on same key

**Timeline:**
```
Request 1:
  POST /api/transfers
  Body: {idempotencyKey: "order-1", amount: 500, ...}
  payloadHash = SHA256('{"idempotencyKey":"order-1","amount":500,...}')
  INSERT INTO idempotency_keys VALUES ('order-1', payloadHash, ...)
  ✓ Transaction processed

Request 2:
  POST /api/transfers
  Body: {idempotencyKey: "order-1", amount: 800, ...}  // Different!
  newPayloadHash = SHA256('{"idempotencyKey":"order-1","amount":800,...}')
  
  SELECT * FROM idempotency_keys WHERE key='order-1' FOR UPDATE
  Found existing record
  
  if (record.payloadHash !== newPayloadHash) {
    ✗ Return Error 422 Unprocessable Entity
    "Idempotency key was used with different payload"
    originalHash: abc123...
    currentHash: def456...
  }
```

---

## Double-Entry Ledger & Invariant

### Core Principle
**Every transaction consists of exactly 2 ledger entries:**
1. **DEBIT**: Money leaves account
2. **CREDIT**: Money arrives at account
3. **Invariant**: SUM(DEBIT) = SUM(CREDIT) at ALL times

### Example
```
Transfer $100 from Alice to Bob:
  Entry 1: DEBIT alice_wallet, $100
  Entry 2: CREDIT bob_wallet, $100
  Invariant check: $100 = $100 ✓

Fee collection $2:
  Entry 1: DEBIT alice_wallet, $2
  Entry 2: CREDIT novapay_fee_account, $2
  Invariant check: All debits still = All credits ✓
```

### Verification
```sql
SELECT
  SUM(CASE WHEN entry_type='DEBIT' THEN amount ELSE 0 END) as total_debits,
  SUM(CASE WHEN entry_type='CREDIT' THEN amount ELSE 0 END) as total_credits
FROM ledger_entries;

-- Must always return: total_debits = total_credits
```

### Critical Alert
**If invariant is violated (debits ≠ credits):**
- Status: **CRITICAL**
- Action: **IMMEDIATE PAGE**
- Reason: Money was created or destroyed inside the system
- Threshold: ANY violation triggers alert (not > 0, but ≥ 0 violation exists)

---

## FX Quote Strategy: Expiry, Single-Use, Provider Failure

### Flow
```
Step 1: Client requests quote
  POST /fx/quote {fromCurrency: "USD", toCurrency: "EUR", amount: 2000}
  ✓ Fetch FRESH rate from provider
  ✓ Create quote with 60-second TTL
  ✓ Return {id, rate, expiresAt}

Step 2: Client initiates transfer with quote
  POST /api/transfers {..., fxQuoteId: "quote-123"}
  ✓ Validate quote hasn't expired (NOW < expires_at)
  ✓ Validate quote hasn't been used (used_at IS NULL)
  ✓ Mark quote as used (used_at = NOW)
  ✓ Lock rate on ledger entries
  ✓ Complete transfer

Step 3: If quote expired or used
  ✗ Return Error 400: "Quote expired" or "Quote already used"
  ✗ Force client to request new quote
```

### Single-Use Enforcement
```sql
BEGIN SERIALIZABLE;
  SELECT * FROM rate_quotes WHERE id=$1 FOR UPDATE;
  
  if (quote.used_at IS NOT NULL) {
    ROLLBACK;
    throw "Quote already used - single use only";
  }
  
  if (NOW() > quote.expires_at) {
    ROLLBACK;
    throw "Quote expired - request new quote";
  }
  
  UPDATE rate_quotes SET used_at=NOW() WHERE id=$1;
COMMIT;
```

### Provider Failure Handling
```javascript
// NEVER use cached rate
try {
  rateFeed_price = fetchFromProvider(USD, EUR);
} catch (ProviderDown) {
  return HTTP 503 "FX provider unavailable"
  // Do NOT fall back to cached rate
  // Client must retry when provider recovers
}

// Caching is ONLY for display
INSERT INTO rate_cache (pair, rate, updated_at) 
  VALUES ('USD:EUR', freshRate, NOW());
```

---

## Payroll Resumability: Checkpoint Pattern

### Checkpoint Mechanism
```
Job: Process 14,000 employee disbursements
Status: {checkpoint: 0}

Loop iteration 0:
  Process employee 0
  ✓ Success
  UPDATE payroll_jobs SET checkpoint=1

Loop iteration 1:
  Process employee 1
  ✓ Success
  UPDATE payroll_jobs SET checkpoint=2

... (iterations 2-2500) all ✓

Loop iteration 2501:
  Process employee 2501
  CRASH! (host dies)

Recovery (starts at next boot):
  SELECT checkpoint FROM payroll_jobs WHERE id='job-123'
  → Returns 2501
  Resume loop at i = 2501
  Employees 0-2500 already processed (idempotent, safe)
  Employees 2501-13999 still need processing
```

### Why Concurrency=1 Per Employer Works
```
Employer A: 14,000 items @ $50 each = $700k total
Employer B: 50 items @ $100 each = $5k total

Without per-employer queue:
  Queue: [A-item1, A-item2, ..., A-item14000, B-item1, ..., B-item50]
  Worker processes A-items for hours
  B-items starve, massive delays ✗

With per-employer queue:
  Queue-A: [A-item1, A-item2, ..., A-item14000] concurrency=1
  Queue-B: [B-item1, ..., B-item50] concurrency=1
  Worker-A processes A's items
  Worker-B processes B's items IN PARALLEL ✓
  Both employers get fair treatment
```

---

## Data Security: Field-Level Encryption

### Envelope Encryption
```
Master Key (stored in KMS, 256-bit)
  ↓
Derive Key Encryption Key (KEK) via PBKDF2
  ↓
Generate random Data Encryption Key (DEK, 256-bit) for each field
  ↓
Encrypt plaintext with DEK (AES256-GCM)
  ↓
Encrypt DEK with KEK (AES256-GCM)
  ↓
Store envelope (encrypted data + encrypted key + IVs + auth tags)
```

### Storage in Database
```json
{
  "encryptedData": "base64(...)",   // plaintext encrypted with DEK
  "iv": "base64(...)",               // AES IV for DEK encryption
  "tag": "base64(...)",              // Authentication tag for DEK
  "encryptedKey": "base64(...)",     // DEK encrypted with KEK
  "keyIv": "base64(...)",            // AES IV for KEK encryption
  "keyTag": "base64(...)"            // Authentication tag for KEK
}
```

### Logging Safety
```javascript
// Raw email NEVER logged
logger.error('User creation failed', {
  userId,              // ✓ Safe to log (identifier)
  // email,            // ✗ NEVER log raw
  emailHash: SHA256(email),  // ✓ Safe (non-reversible hash)
  error: err.message   // ✓ Safe
});

// API responses only show decrypted data to authorized user
GET /api/users/{userId}
  // Only show decrypted email if requestingUserId === userId
  if (requestingUserId !== userId) {
    return 401 Unauthorized
  }
  return { email: decrypt(user.encryptedEmail) }
```

---

## Audit Hash Chain & Tamper Detection

### Hash Chain Structure
```
Entry 1 (DEBIT): hash = SHA256(previousHash="0" + debit_data)
                      = SHA256("0{walletId, amount, ...}")
                      = "abc123..."

Entry 2 (CREDIT): hash = SHA256(previousHash="abc123..." + credit_data)
                       = SHA256("abc123...{walletId, amount, ...}")
                       = "def456..."

Entry 3 (next TX): hash = SHA256(previousHash="def456..." + next_data)
                        = SHA256("def456...{...}")
                        = "ghi789..."

Ledger: [
  {hash: "abc123...", previousHash: "0"},
  {hash: "def456...", previousHash: "abc123..."},
  {hash: "ghi789...", previousHash: "def456..."},
  ...
]
```

### Tamper Detection
```javascript
// Verification at any time
async function verifyAuditChain() {
  let previousHash = "0";
  
  for (const entry of ledger_entries) {
    const expectedHash = SHA256(previousHash + JSON.stringify(entry));
    
    if (entry.hash !== expectedHash) {
      // TAMPERED! This entry or previous modified
      alert("CRITICAL: Audit chain tampered");
      return false;
    }
    
    previousHash = entry.hash;
  }
  
  return true; // Chain intact
}
```

### What Tamper Detection Means
- **If one entry is modified:** Its hash changes
- **If an entry's hash changes:** Previous hash linkage breaks
- **If linkage breaks:** All subsequent hashes are invalid
- **Practical effect:** Any tampering is detectable upon verification

---

## CI/CD Pipeline

### Smart Service Detection
```yaml
# Only run tests/build for changed services

On push:
  Compare HEAD with HEAD~1
  Find changed file paths
  Map to service directories
  
  Example:
    Changed files:
      - services/transaction-service/src/index.js
      - services/transaction-service/tests/idempotency.test.js
      - README.md
    
    Affected services:
      - transaction-service (matched by path)
      - README (not a service, skip)
```

### Docker Image Tagging with Version
```bash
# From package.json version
VERSION=$(node -p "require('./package.json').version")
# e.g., "1.2.3"

docker build -t novapay/transaction-service:${VERSION} .
docker build -t novapay/transaction-service:latest .

# Push only if tests pass
npm test && docker push novapay/transaction-service:${VERSION}
```

---

## Tradeoffs Made Under Time Pressure

| Decision | Why | Tradeoff |
|----------|-----|----------|
| **No shared DB** | Service isolation, prevents cascading failures | Complexity in cross-service consistency |
| **HTTP APIs** | Simple, observable, standard | Latency vs direct DB access |
| **BullMQ (not Kafka)** | Simpler setup, sufficient scale | Lower throughput, less durable |
| **Per-employer queues** | Fair scheduling, simple recovery | Memory for many queues |
| **Synchronous FX quotes** | Simpler than async | Added latency to transfer flow |
| **Mock FX provider** | Faster development | Not real-world rates |
| **PostgreSQL only** | ACID guarantees, financial data | Less horizontally scalable |
| **Field-level encryption** (not DB encryption) | Better granularity | Slower queries, bigger payloads |
| **SHA256 hashes** (not HMAC) | Simpler audit chain | No authenticity verification |

---

## Before Production Deployment

Add these before going live:

- [ ] **KMS Integration** - Master key in AWS KMS or HashiCorp Vault
- [ ] **Circuit Breakers** - Fail gracefully when FX provider/external services down
- [ ] **Rate Limiting** - Per API key, per user, per IP
- [ ] **Database Read Replicas** - Historical queries don't hit write DB
- [ ] **PCI Compliance** - Tokenize card data, never store raw
- [ ] **Chaos Engineering** - Kill random instances, verify recovery
- [ ] **Load Testing** - 10x expected traffic, measure latency p99
- [ ] **Disaster Recovery** - RTO/RPO targets, practice failover
- [ ] **Canary Deployments** - Roll out to 5% traffic first
- [ ] **SLA Monitoring** - Define SLOs, track error budgets
- [ ] **Architecture Review** - External security audit
- [ ] **Incident Playbooks** - Document response procedures
- [ ] **Data Retention Policies** - GDPR compliance
- [ ] **Backup Strategy** - Test restore procedures monthly

---

## Contact & Support

- **On-call:** #oncall Slack channel
- **Incident Response:** runbook-* in Confluence
- **Architecture Questions:** @backend-team
- **Database Issues:** @dba-team

---

**Last Updated:** 2026-04-06  
**Incident Date Reference:** Year-end payroll 2025 - $180K duplicate, $94K incomplete, $320 FX loss, 22min crash
