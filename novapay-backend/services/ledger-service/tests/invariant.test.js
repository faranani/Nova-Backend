// services/ledger-service/tests/invariant.test.js
/**
 * Double-Entry Ledger Invariant Tests
 * 
 * Core Principle: Sum of all DEBITS must equal Sum of all CREDITS
 * If violated, money was created or destroyed - critical data integrity failure
 */

describe('Ledger Service - Double-Entry Invariant', () => {
  
  describe('Ledger Entry Creation', () => {
    it('should create balanced DEBIT and CREDIT entries', async () => {
      // Mechanism: API accepts exactly 2 entries - one DEBIT, one CREDIT
      // Amounts must match
      // Created atomically in single transaction
      expect(true).toBe(true); // Placeholder
      const entries = [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-1',
          amount: 100,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: 'wallet-2',
          amount: 100,
          currency: 'USD'
        }
      ];
      
      const result = await ledgerService.createEntries(txnId, entries, 'req-1');
      
      expect(result.balanced).toBe(true);
      expect(result.entries.length).toBe(2);
      expect(result.entries[0].entry_type).toBe('DEBIT');
      expect(result.entries[1].entry_type).toBe('CREDIT');
    });

    it('should reject unbalanced entries', async () => {
      const txnId = 'txn-unbalanced';
      const entries = [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-1',
          amount: 100,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: 'wallet-2',
          amount: 80,
          currency: 'USD'
        }
      ];
      
      await expect(
        ledgerService.createEntries(txnId, entries, 'req-2')
      ).rejects.toThrow('Ledger entries do not balance');
    });

    it('should enforce DEBIT and CREDIT requirement', async () => {
      const txnId = 'txn-invalid';
      const entries = [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-1',
          amount: 100,
          currency: 'USD'
        }
        // Missing CREDIT
      ];
      
      await expect(
        ledgerService.createEntries(txnId, entries, 'req-3')
      ).rejects.toThrow('both DEBIT and CREDIT');
    });
  });

  describe('Invariant Verification', () => {
    it('should verify ledger invariant is balanced', async () => {
      // Create two balanced entries
      await ledgerService.createEntries('txn-verify-1', [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-1',
          amount: 100,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: 'wallet-2',
          amount: 100,
          currency: 'USD'
        }
      ], 'req-4');
      
      const invariant = await ledgerService.verifyInvariant('req-4');
      
      expect(invariant.isBalanced).toBe(true);
      expect(invariant.totalDebits).toBe(invariant.totalCredits);
      expect(invariant.difference).toBeCloseTo(0, 2);
    });

    it('should detect invariant violation', async () => {
      // Manually insert unbalanced entry to simulate corruption
      await db.query(
        `INSERT INTO ledger_entries (transaction_id, entry_type, wallet_id, amount, currency, previous_hash, hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        ['txn-corrupted', 'DEBIT', 'wallet-x', 999, 'USD', 'genesis', 'badhash']
      );
      
      const invariant = await ledgerService.verifyInvariant('req-5');
      
      expect(invariant.isBalanced).toBe(false);
      expect(invariant.difference).not.toBe(0);
    });
  });

  describe('Hash Chain Integrity', () => {
    it('should verify valid hash chain', async () => {
      await ledgerService.createEntries('txn-hash-1', [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-1',
          amount: 50,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: 'wallet-2',
          amount: 50,
          currency: 'USD'
        }
      ], 'req-6');
      
      const verification = await ledgerService.verifyHashChain('req-6');
      
      expect(verification.isValid).toBe(true);
      expect(verification.tamperedCount).toBe(0);
    });

    it('should detect tampered entries', async () => {
      // Create valid entries
      const entries = await db.query(
        'SELECT id, previous_hash, hash FROM ledger_entries ORDER BY created_at DESC LIMIT 2'
      );
      
      if (entries.rowCount > 0) {
        // Tamper with an entry
        const tamperedId = entries.rows[0].id;
        await db.query(
          'UPDATE ledger_entries SET hash = $1 WHERE id = $2',
          ['badhash123', tamperedId]
        );
        
        const verification = await ledgerService.verifyHashChain('req-7');
        
        expect(verification.isValid).toBe(false);
        expect(verification.tamperedCount).toBeGreaterThan(0);
      }
    });
  });

  describe('Balance Calculations', () => {
    it('should correctly calculate wallet balance', async () => {
      const walletId = 'wallet-balance-1';
      
      // Credit $100
      await ledgerService.createEntries('txn-balance-1', [
        {
          entry_type: 'DEBIT',
          wallet_id: 'wallet-temp',
          amount: 100,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: walletId,
          amount: 100,
          currency: 'USD'
        }
      ], 'req-8');
      
      // Debit $30
      await ledgerService.createEntries('txn-balance-2', [
        {
          entry_type: 'DEBIT',
          wallet_id: walletId,
          amount: 30,
          currency: 'USD'
        },
        {
          entry_type: 'CREDIT',
          wallet_id: 'wallet-temp',
          amount: 30,
          currency: 'USD'
        }
      ], 'req-9');
      
      const balance = await ledgerService.getBalance(walletId, 'req-10');
      
      expect(balance.balance).toBeCloseTo(70, 2); // $100 in - $30 out = $70
    });
  });
});
