# NovaPay Backend - Design Decisions & Implementation Details

## Checkpoint 1: Architecture Overview

### Service Topology
- **API Gateway** (Port 3000): Single entry point, rate limiting, auth
- **Account Service** (Port 3001): User accounts, wallets, encrypted user data
- **Transaction Service** (Port 3002): Transfer orchestration, idempotency, crash recovery
- **Ledger Service** (Port 3003): Double-entry bookkeeping, invariant enforcement
- **FX Service** (Port 3004): Rate quotes with locking, single-use enforcement
- **Payroll Service** (Port 3005): Bulk disbursement with checkpoint recovery
- **Admin Service** (Port 3006): Operations, compliance, incident response

### No Shared Databases
Each service owns its database, ensuring:
- No cross-service locking deadlocks
- Service independence and scaling
- Clear data ownership boundaries
- Easier failure isolation

Communication via HTTP APIs with idempotency on every cross-service call.

---

## Checkpoint 2: Core Implementation

### Problem 1: Idempotent Disbursement (All 5 Scenarios)

#### Scenario A: Same key arrives twice. Second is discarded.

**Mechanism:**
1. First request arrives with idempotency_key = "abc123"
2. System inserts record into `idempotency_keys` table with UNIQUE constraint
3. INSERT succeeds, transaction processes
4. Second request arrives with same key
5. SELECT on idempotency_keys finds existing record
6. Return cached transaction result without re-processing

**Database Level:**
- UNIQUE constraint on `idempotency_keys.key` prevents duplicate inserts
- Successful first INSERT, second INSERT violates constraint (handled gracefully)
- Row-level locking ensures atomicity

**Code Location:** `services/transaction-service/src/services/idempotencyService.js` - Line ~73-85

---

#### Scenario B: Three identical requests within 100ms. Exactly one processes.

**Mechanism:**
1. All three requests arrive nearly simultaneously
2. Database transaction begins with `FOR UPDATE` lock on the key row
3. Request #1 acquires lock, begins processing
4. Requests #2 & #3 wait for lock to be released
5. Request #1 completes, commits transaction (lock released)
6. Requests #2 & #3 acquire lock in sequence, find existing record, return cached result
7. All three requests receive same transaction ID

**Database Level (PostgreSQL):**
```sql
SELECT * FROM idempotency_keys 
WHERE key = $1 
FOR UPDATE;  -- Row-level exclusive lock
```
- Lock prevents phantom reads
- Ensures only one writer at a time
- Other readers wait until lock released
- Queue forms naturally at database level

**Why This Works:**
- No application-level locks needed
- Database handles serialization
- Automatic deadlock prevention
- Lost requests don't error out—they get cached result

**Code Location:** `services/transaction-service/src/services/idempotencyService.js` - Line ~50-90

---

#### Scenario C: Sender debited, server crashes before recipient credited

**The Atomicity Problem:**
- Ledger entries must be ALL-OR-NOTHING
- If debit succeeds but credit fails/crashes, ledger is unbalanced
- Must detect and complete or reverse on recovery

**Recovery Mechanism:**
1. Transaction created with status = 'pending'
2. First ledger entry created (DEBIT)
3. Server crashes before second entry (CREDIT)
4. Recovery service runs every 5 minutes
5. Finds transactions in state 'pending' > 5 minutes old
6. Checks ledger_entries count:
   - 0 entries: Reverse transaction (money never left)
   - 1 entry: Create compensating entry to reverse the partial entry
   - 2 entries: Mark as completed (already balanced)

**Detection & Recovery:**
```javascript
// Recovery logic
if (ledgerEntryCount === 0) {
  // Never processed - safe to reverse
  UPDATE transactions SET status = 'reversed'
} else if (ledgerEntryCount === 1) {
  // Partial - create compensating
  INSERT INTO ledger_entries (CREDIT against the DEBIT)
  UPDATE transactions SET status = 'reversed'
} else if (ledgerEntryCount === 2) {
  // Complete - just mark done
  UPDATE transactions SET status = 'completed'
}
```

**Why This Works:**
- Ledger is the source of truth
- Number of entries tells us exactly what happened
- Compensating entries ensure invariant holds
- System self-heals without manual intervention

**Code Location:** `services/transaction-service/src/services/idempotencyService.js` - Line ~154-220

---

#### Scenario D: Idempotency key expires after 24 hours

**Timeline:**
- Day 1, 10:00 AM: Client sends request with key = "retry-abc", system processes
- Day 2, 10:00 AM: Client retries same request (exactly 24 hours later)
- System checks: `expires_at < NOW()` — TRUE
- System rejects with error: "Idempotency key expired after 24 hours"

**What Happens:**
```
Client retries with same key after 24+ hours
↓
idempotency_keys.expires_at < NOW()
↓
Return Error 400: "Key expired"
↓
Client must:
  1. Verify transaction was processed (check history)
  2. Use NEW idempotency key for re-send attempt
  3. If no transaction found, it failed and needs retry with new key
```

**Why 24 Hours?**
- Balances retry window with storage
- Sufficient for typical network failure recovery
- If client hasn't recovered in 24 hours, likely a real failure
- Prevents accidental reprocessing of old idempotency keys after extended downtime

**Code Location:** `services/transaction-service/src/services/idempotencyService.js` - Line ~92-104

---

#### Scenario E: Client sends key-abc for $500, then key-abc for $800

**The Payload Mismatch:**
1. First request: `{key: "abc", amount: 500}`
   - Payload hash = SHA256("abc" + "500") = "hash1"
   - Stored: idempotency_key["abc"].payload_hash = "hash1"
2. Second request: `{key: "abc", amount: 800}`
   - Payload hash = SHA256("abc" + "800") = "hash2"
   - Retrieve: idempotency_key["abc"].payload_hash = "hash1"
   - MISMATCH: hash1 ≠ hash2

**Error Response:**
```json
{
  "error": "Idempotency key mismatch",
  "message": "Key 'abc' was previously used with different payload",
  "originalHash": "hash1",
  "currentHash": "hash2",
  "resolution": "Use a different idempotency key"
}
```

**Why This Works:**
- Detects accidental payload changes (bugs in client retry logic)
- Prevents silent data corruption
- Forces client to be intentional about re-sends

**Code Location:** `services/transaction-service/src/services/idempotencyService.js` - Line ~105-118

---

### Problem 2: Bulk Payroll with Concurrency = 1 per Employer

#### Why Concurrency = 1 Per Employer (Not Global, Not Locks)

**Scenario:** Employer processes 14,000 disbursements simultaneously

**Option A: Global Concurrency = 1** ❌
```
Employer A: 14,000 items in queue
Employer B: 1 item in queue
  ↓
Employer B waits 14,000+ items (TERRIBLE)
```
—Unfair, employer B starves

**Option B: Distributed Locking** ❌
```
14,000 concurrent threads trying to acquire lock on employer account
  ↓
Thundering herd problem
Lock contention = CPU waste
Deadlock risk with multiple accounts
```

**Option C: Per-Employer Queue + Concurrency = 1** ✅
```
Queue "payroll:employer-a" → Worker[concurrency: 1]
  ↓ (processes 14,000 items sequentially)
  Item 1: Debit $X, Credit employee 1
  Item 2: Debit $X, Credit employee 2
  ...
  Item 14,000: Complete

Queue "payroll:employer-b" → Worker[concurrency: 1]
  ↓ (processes in parallel with A)
  Item 1: Debit $X, Credit employee Z
```

**Why This Solves It:**
1. **Fairness:** Each employer gets own queue, no starvation
2. **Sequential:** Items for same employer process in order (no race conditions)
3. **Parallelism:** Different employers process in parallel
4. **Checkpoint Recovery:** Failed at item #5000? Resume from 5000 (no replay)
5. **No Locks:** Database doesn't need distributed locks (simpler)
6. **Fair Distribution:** BullMQ distributes workers based on queue depth

**Checkpoint Pattern:**
```javascript
for (let i = checkpoint; i < items.length; i++) {
  const item = items[i];
  await processDisbursement(item);
  // CRITICAL: Update checkpoint after each success
  await db.query('UPDATE payroll_jobs SET checkpoint = $1', [i + 1]);
}
```
- If crash at item #5000: Resume from checkpoint #5000
- No missed items, no replays
- Self-healing architecture

**Code Location:** `services/payroll-service/src/services/payrollService.js` - Line ~30-75, Line ~110-200

---

### Problem 3: FX Rate Locking

#### The Stale Rate Problem

**Original Issue:**
```
9:00 AM: User initiates $2,000 transfer
         Rate fetched: 1 USD = 0.92 EUR
9:45 AM: Transfer executed
         Market moved to: 1 USD = 0.88 EUR (4% drop)
         User loses: 2,000 × (0.92 - 0.88) = $80 loss!
```

#### Solution: Time-Locked Quotes

**Step 1: Issue Quote (60-second TTL)**
```
POST /fx/quote
{
  "fromCurrency": "USD",
  "toCurrency": "EUR",
  "amount": 2000
}
↓
Response:
{
  "id": "quote-abc123",
  "rate": 0.9234,
  "convertedAmount": 1846.80,
  "expiresAt": "2024-04-06T10:15:30Z",
  "ttlSeconds": 60
}
```

**Step 2: Execute Transfer (before quote expires)**
```
POST /transfers/international
{
  "quoteId": "quote-abc123",
  "amount": 2000
}
↓
Transaction Service:
  1. Call FX Service: validateAndUseQuote("quote-abc123")
  2. FX returns: {valid: true, rate: 0.9234}
  3. Create ledger entries WITH LOCKED RATE
  4. DEBIT sender: $2,000
  5. CREDIT receiver: €1,846.80 (exactly as quoted)
```

**Step 3: Quote Enforcement (After 60s)**
```
POST /transfers/international (60+ seconds later)
{
  "quoteId": "quote-abc123",
  "amount": 2000
}
↓
Error 400:
{
  "error": "Quote expired",
  "expiredAt": "2024-04-06T10:15:30Z",
  "message": "Please request a new quote"
}
```

#### Single-Use Enforcement

**Why Single-Use?**
```
User gets quote: quote-abc at 0.92
↓
If quote is reusable:
  - Send $1,000 to Alice (uses quote-abc)
  - Send $500 to Bob (reuses same quote-abc)
  - Bob also gets 0.92 (intended for different rate lock)
  - WRONG! Each transfer is separate event with separate rate

Solution: Each quote = one transfer ONLY
  UPDATE rate_quotes SET used_at = NOW() WHERE id = $1
```

**Code Location:** `services/fx-service/src/services/quoteService.js` - Line ~118-170

#### Provider Failure Handling

**Never Cache Rates:**
```javascript
if (!rate) {
  return {
    error: "FX provider unavailable",
    message: "We do not use cached rates for accuracy",
    status: 503
  };
}
```

**Why?**
- Cached rate could be hours old
- User expects current market rate
- Better to fail loudly than lose user money silently
- Forces client to retry when provider recovers

**Code Location:** `services/fx-service/src/services/quoteService.js` - Line ~199-220

#### Locked Rate Recording

Every ledger entry for international transfers includes the exact locked rate:
```sql
INSERT INTO ledger_entries (
  transaction_id, entry_type, wallet_id, amount, currency, locked_rate, ...
) VALUES (
  $1, 'DEBIT', $2, 2000, 'USD', 0.9234, ...
)
```

**Purpose:**
- Audit trail of what rate was used
- Prove to customer exactly what rate was locked
- Regulatory compliance (PCI-DSS, GDPR audit)

**Code Location:** `services/ledger-service/src/services/ledgerService.js` - Line ~40-50

---

### Problem 4: Field-Level Encryption

#### Envelope Encryption Pattern

**Two-Key Hierarchy:**

```
Master Key (32 bytes) 
  ↓ (stored in KMS/vault)
  ↓ PBKDF2(salt='kek-salt')
Derived KEK (Key Encryption Key, 32 bytes)

For each field:
  1. Generate random DEK (Data Encryption Key, 32 bytes)
  2. Encrypt DEK with KEK (AES-256-GCM)
  3. Encrypt data with DEK (AES-256-GCM)
  4. Store: {encryptedData, encryptedDEK}
```

**Why This Design?**

- **Master Key**: Single point of control (rotate entire system)
- **KEK**: Derived, never stored in code
- **DEK per field**: Each field has unique encryption key (breaks patterns)
- **GCM**: Authentication prevents tampering

**Encryption Flow:**

```javascript
encryptField("user@example.com")
↓
1. Generate DEK = random 32 bytes
2. iv = random 12 bytes
3. cipher = AES256-GCM(DEK, iv)
4. encryptedData = cipher.update("user@example.com") + cipher.final()
5. authTag = cipher.getAuthTag()
6. encryptedDEK = AES256-GCM(KEK, random_iv)
7. Return: {
     data: base64(encryptedData),
     iv: base64(iv),
     tag: base64(authTag),
     encryptedKey: base64(encryptedDEK),
     ...
   }
```

**Database Storage:**

```sql
INSERT INTO accounts (id, encrypted_email)
VALUES ('user-123', '{"data":"..base64..","iv":"..base64.."}')
```

- Raw email never written to DB
- JSON envelope stored in BYTEA column
- Envelope includes all needed for decryption

**Code Location:** `shared/utils/encryption.js` - Line ~1-100

---

## Checkpoint 3: Observability & Monitoring

### Logging: Structured JSON with Context

**Every log includes:**
- `timestamp`: ISO 8601
- `level`: INFO, ERROR, WARN, DEBUG
- `service`: Which service logged
- `requestId`: Trace across services
- `userId`: Which user (PII protected)
- `transactionId`: Which transaction
- **NEVER logs**: Passwords, raw email, raw card data

**Example:**
```json
{
  "timestamp": "2024-04-06T10:15:30.123Z",
  "level": "INFO",
  "service": "transaction-service",
  "message": "Transfer completed",
  "requestId": "req-xyz",
  "userId": "user-123",
  "transactionId": "txn-abc",
  "amount": 1000,
  "status": "completed"
}
```

**Code Location:** `shared/utils/logger.js` - Line ~1-50

### Metrics: Prometheus Instrumentation

**Key Metrics:**

1. **Transaction Throughput**
   ```
   transactions_total{type="transfer", status="completed"}
   transactions_total{type="disbursement", status="failed"}
   ```

2. **Failed Transaction Rate**
   ```
   transactions_total{status="failed"} / transactions_total
   = Early warning of system issues
   ```

3. **Ledger Invariant Violations** (CRITICAL ALERT)
   ```
   ledger_invariant_violations_total
   = Must always be 0
   = If > 0: IMMEDIATE ALERT = Money created or destroyed
   ```

4. **API Latency P95/P99**
   ```
   api_request_duration_seconds_bucket{endpoint="/transfers", le="1"}
   = 95% of transfers complete in <1s
   = 99% of transfers complete in <2s
   ```

5. **FX Provider Errors**
   ```
   fx_provider_errors_total{provider="xe.com"}
   = Alerts for rate fetch failures
   ```

**Alerting Rule (Prometheus):**
```yaml
groups:
  - name: critical_alerts
    rules:
      - alert: LedgerInvariantViolation
        expr: ledger_invariant_violations_total > 0
        for: 0s  # NO DELAY - immediate alert
        labels:
          severity: critical
        annotations:
          summary: "CRITICAL: Ledger invariant violated"
          description: "Money created or destroyed in ledger"
```

**Code Location:** `shared/utils/metrics.js` - Line ~1-120

### Tracing: OpenTelemetry to Jaeger

**Full Transfer Trace (End-to-End):**

```
GET /transfers/{id}
│
├─ span: validate-quote
│  ├─ span: check-quote-expiry
│  └─ span: check-quote-used
│
├─ span: check-balance
│  └─ span: query-ledger
│
├─ span: create-debit-entry
│  ├─ span: hash-calculation
│  └─ span: database-insert
│
├─ span: create-credit-entry
│  ├─ span: hash-calculation
│  └─ span: database-insert
│
└─ span: verify-invariant
   └─ span: query-sum-debits-credits
```

**FX Provider Down (Failure Scenario):**

```
POST /transfers/international
│
├─ span: validate-quote ✓
│
├─ span: check-balance ✓
│
├─ span: fetch-current-rate
│  │
│  └─ SERVICE DOWN (Jaeger shows timeout)
│     Trace terminates here
│     Status: ERROR
│     Exception: Connection refused
│
└─ Trace is recorded with ERROR status
   Jaeger UI shows exact failure point
   No guess work - exact stack trace
```

**Code Location:** `shared/utils/tracing.js` - Line ~1-60

---

## Checkpoint 4: CI/CD Pipeline

### GitHub Actions: Intelligent Service Detection

**Problem:** Don't rebuild entire monorepo on every change

**Solution:** Path-based service detection

```yaml
jobs:
  detect-changes:
    strategy:
      matrix:
        service: 
          - account-service
          - transaction-service
          - ledger-service
          - fx-service
          - payroll-service
          - admin-service
```

**For each changed service:**
1. Run tests
2. Block merge if tests fail
3. Build Docker image
4. Tag with semantic version from package.json
5. Push to registry

**Semantic Versioning:**
```
services/transaction-service/package.json
{
  "name": "transaction-service",
  "version": "1.2.3"  ← Tag image as transaction-service:1.2.3
}
```

**Every code change requires version bump** (enforced by CI)

**Code Location:** `.github/workflows/ci.yml` - Line ~1-80

---

## Trade-offs Made Under Time Pressure

1. **Single API Gateway** vs. API per Service
   - Pro: Centralized auth, rate limiting
   - Con: Single point of failure
   - Decision: Document, plan failover

2. **PostgreSQL** vs. NoSQL
   - Pro: ACID, transactions, integrity
   - Con: Less horizontal scaling
   - Decision: Financial data demands consistency over scale

3. **BullMQ** vs. Kafka
   - Pro: Simpler setup, Redis-backed
   - Con: Less durable, in-memory risk
   - Decision: Sufficient for current load, can migrate

4. **Synchronous FX Quotes** vs. Async
   - Pro: Simple request/response
   - Con: Added API latency
   - Decision: 60ms acceptable, prevents rate gaming

5. **No Full Observability** yet
   - Missing: Full Jaeger integration, Prometheus scraping
   - Decision: Scaffolding in place, easy to enable

---

## Before Production: Critical Additions

1. **Circuit Breakers** for external providers (FX rates)
   - Fail gracefully when provider is down
   - Auto-recovery with exponential backoff

2. **Database Read Replicas**
   - Balance queries for transaction history
   - Prevent reporting crashes DB

3. **KMS Integration**
   - Move master key to AWS KMS / Azure Key Vault
   - Automatic key rotation
   - Audit logging of key access

4. **Rate Limiting**
   - Per API key
   - Per IP address
   - Sliding window (prevent burst abuses)

5. **Load Testing**
   - 10x expected traffic
   - Chaos engineering
   - Failure scenarios

6. **Disaster Recovery**
   - Automated backups
   - Cross-region replication
   - RTO = 15 minutes
   - RPO = 5 minutes

7. **Compliance & Security Audit**
   - PCI-DSS (if handling payments)
   - GDPR (user data)
   - SOC 2 (operations)

8. **SLA Monitoring**
   - 99.95% uptime target
   - SLO per endpoint
   - Error budget tracking