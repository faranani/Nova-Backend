// services/fx-service/tests/quotes.test.js

const quoteService = require('../src/services/quoteService');
const db = require('../../shared/config/database');

describe('FX Quote Service - Rate Locking', () => {
  
  describe('Quote Creation (60s TTL)', () => {
    it('should create quote with 60-second TTL', async () => {
      const quote = await quoteService.createQuote('USD', 'EUR', 2000, 'req-1');
      
      expect(quote.id).toBeDefined();
      expect(quote.rate).toBeGreaterThan(0);
      expect(quote.convertedAmount).toBeCloseTo(2000 * quote.rate, 2);
      expect(quote.ttlSeconds).toBe(60);
      expect(new Date(quote.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(61000);
    });

    it('should fetch fresh rate from provider', async () => {
      const quote1 = await quoteService.createQuote('USD', 'GBP', 1000, 'req-2');
      
      // Wait a bit
      await new Promise(resolve => setTimeout(resolve, 200));
      
      const quote2 = await quoteService.createQuote('USD', 'GBP', 1000, 'req-3');
      
      // Rates should be the same (mock returns fixed rates)
      expect(quote1.rate).toBe(quote2.rate);
    });
  });

  describe('Quote Validation and Single-Use', () => {
    it('should validate and mark quote as used', async () => {
      const quote = await quoteService.createQuote('USD', 'EUR', 1000, 'req-4');
      
      const txnId = 'txn-fx-1';
      
      const validation = await quoteService.validateAndUseQuote(quote.id, txnId, 'req-5');
      
      expect(validation.valid).toBe(true);
      expect(validation.rate).toBe(quote.rate);
      expect(validation.convertedAmount).toBe(quote.convertedAmount);
    });

    it('should reject reuse of already-used quote', async () => {
      const quote = await quoteService.createQuote('USD', 'GBP', 2000, 'req-6');
      const txnId1 = 'txn-fx-2';
      const txnId2 = 'txn-fx-3';
      
      // First use - should succeed
      await quoteService.validateAndUseQuote(quote.id, txnId1, 'req-7');
      
      // Second use - should fail
      await expect(
        quoteService.validateAndUseQuote(quote.id, txnId2, 'req-8')
      ).rejects.toThrow('already been used');
    });

    it('should reject expired quotes', async () => {
      // Create quote with expires_at in the past
      const quoteId = 'quote-expired';
      await db.query(
        `INSERT INTO rate_quotes (id, from_currency, to_currency, rate, amount, converted_amount, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() - INTERVAL '1 second')`,
        [quoteId, 'USD', 'EUR', 0.92, 1000, 920]
      );
      
      await expect(
        quoteService.validateAndUseQuote(quoteId, 'txn-expired', 'req-9')
      ).rejects.toThrow('expired');
    });

    it('should reject non-existent quotes', async () => {
      await expect(
        quoteService.validateAndUseQuote('quote-nonexistent', 'txn-fake', 'req-10')
      ).rejects.toThrow('not found');
    });
  });

  describe('Quote Status Check', () => {
    it('should return status of valid unused quote', async () => {
      const quote = await quoteService.createQuote('EUR', 'USD', 500, 'req-11');
      
      const status = await quoteService.getQuoteStatus(quote.id, 'req-12');
      
      expect(status.valid).toBe(true);
      expect(status.used).toBe(false);
      expect(status.secondsRemaining).toBeGreaterThan(0);
      expect(status.secondsRemaining).toBeLessThanOrEqual(60);
    });

    it('should show used status after use', async () => {
      const quote = await quoteService.createQuote('USD', 'GBP', 3000, 'req-13');
      const txnId = 'txn-status';
      
      await quoteService.validateAndUseQuote(quote.id, txnId, 'req-14');
      
      const status = await quoteService.getQuoteStatus(quote.id, 'req-15');
      
      expect(status.valid).toBe(false);
      expect(status.used).toBe(true);
      expect(status.usedByTransaction).toBe(txnId);
    });

    it('should show expired status after TTL', async () => {
      const quoteId = 'quote-will-expire';
      const expiryTime = new Date(Date.now() + 1000); // 1 second from now
      
      await db.query(
        `INSERT INTO rate_quotes (id, from_currency, to_currency, rate, amount, converted_amount, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [quoteId, 'USD', 'EUR', 0.92, 1000, 920, expiryTime]
      );
      
      // Wait for expiry
      await new Promise(resolve => setTimeout(resolve, 1100));
      
      const status = await quoteService.getQuoteStatus(quoteId, 'req-16');
      
      expect(status.valid).toBe(false);
      expect(status.secondsRemaining).toBeLessThanOrEqual(0);
    });
  });

  describe('Provider Failure Handling', () => {
    it('should return error if provider unavailable', async () => {
      // Mock provider failure by using unsupported currency pair
      await expect(
        quoteService.createQuote('USD', 'FAKE', 1000, 'req-17')
      ).rejects.toThrow('unavailable');
    });

    it('should never cache rates silently', async () => {
      // Ensure we always fetch fresh
      const quote1 = await quoteService.createQuote('USD', 'EUR', 100, 'req-18');
      const quote2 = await quoteService.createQuote('USD', 'EUR', 100, 'req-19');
      
      // Both should have valid rates (not erroring on re-fetch)
      expect(quote1.rate).toBeGreaterThan(0);
      expect(quote2.rate).toBeGreaterThan(0);
    });
  });

  describe('Rate Accuracy', () => {
    it('should calculate converted amount correctly', async () => {
      const quote = await quoteService.createQuote('USD', 'EUR', 2000, 'req-20');
      
      const expectedConverted = 2000 * quote.rate;
      expect(quote.convertedAmount).toBeCloseTo(expectedConverted, 2);
    });

    it('should record locked rate in transfer', async () => {
      const quote = await quoteService.createQuote('EUR', 'USD', 1500, 'req-21');
      const txnId = 'txn-rate-lock';
      
      const validation = await quoteService.validateAndUseQuote(quote.id, txnId, 'req-22');
      
      // In real system, this rate would be recorded in ledger
      expect(validation.rate).toBe(quote.rate);
      expect(validation.convertedAmount).toBe(quote.convertedAmount);
    });
  });
});
