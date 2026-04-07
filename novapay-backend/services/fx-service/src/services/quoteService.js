// services/fx-service/src/services/quoteService.js

const crypto = require('crypto');
const db = require('../../shared/config/database');
const { Logger } = require('../../shared/utils/logger');
const metrics = require('../../shared/utils/metrics');

const logger = new Logger('fx-service');

class FXQuoteService {
  constructor() {
    this.quoteTTL = 60 * 1000; // 60 seconds
    this.minQuoteTTL = 5 * 1000; // 5 seconds minimum
  }

  /**
   * Create a new locked rate quote
   * Issues a quote with 60-second TTL
   * Never caches if provider is unavailable
   */
  async createQuote(fromCurrency, toCurrency, amount, requestId) {
    logger.info('Creating FX quote', {
      requestId,
      fromCurrency,
      toCurrency,
      amount
    });

    try {
      // Fetch fresh rate from provider (never cached)
      const rate = await this.fetchRateFromProvider(fromCurrency, toCurrency);
      
      if (!rate) {
        metrics.fxProviderErrors.labels('unknown').inc();
        logger.error('FX provider unavailable', new Error('No rate received'), {
          requestId,
          fromCurrency,
          toCurrency
        });
        throw new Error(
          'FX provider is currently unavailable. Please try again in a few moments. ' +
          'We do not use cached rates for accuracy.'
        );
      }

      const quoteId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + this.quoteTTL);
      const convertedAmount = amount * rate.bid;

      // Store quote atomically
      await db.query(
        `INSERT INTO rate_quotes (id, from_currency, to_currency, rate, amount, converted_amount, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [quoteId, fromCurrency, toCurrency, rate.bid, amount, convertedAmount, expiresAt]
      );

      metrics.fxQuotesCreated.inc();

      const quote = {
        id: quoteId,
        fromCurrency,
        toCurrency,
        rate: rate.bid,
        amount,
        convertedAmount,
        expiresAt,
        ttlSeconds: 60
      };

      logger.info('FX quote created', {
        requestId,
        quoteId,
        rate: rate.bid,
        convertedAmount,
        expiresAt
      });

      return quote;
    } catch (error) {
      logger.error('Quote creation failed', error, { requestId });
      throw error;
    }
  }

  /**
   * Validate and use quote for transfer
   * Ensures: not expired, not already used, single-use only
   */
  async validateAndUseQuote(quoteId, transactionId, requestId) {
    logger.debug('Validating FX quote', {
      requestId,
      quoteId,
      transactionId
    });

    return await db.transaction(async (client) => {
      try {
        // Lock quote for exclusive access
        const result = await client.query(
          `SELECT id, expires_at, used_at, from_currency, to_currency, rate, converted_amount
           FROM rate_quotes 
           WHERE id = $1 
           FOR UPDATE`,
          [quoteId]
        );

        if (result.rows.length === 0) {
          logger.warn('Quote not found', {
            requestId,
            quoteId
          });
          throw new Error(
            `Quote ID "${quoteId}" not found. Please request a new quote.`
          );
        }

        const quote = result.rows[0];
        const now = new Date();
        const expiresAt = new Date(quote.expires_at);

        // Check expiration
        if (expiresAt < now) {
          metrics.fxQuoteExpirations.inc();
          logger.warn('Quote expired', {
            requestId,
            quoteId,
            expiredAt: quote.expires_at,
            requestedAt: now
          });
          throw new Error(
            `Quote expired at ${expiresAt.toISOString()}. ` +
            `Quotes are valid for 60 seconds only. Please request a new quote.`
          );
        }

        // Check single-use constraint
        if (quote.used_at !== null) {
          logger.warn('Quote already used', {
            requestId,
            quoteId,
            usedAt: quote.used_at
          });
          throw new Error(
            `Quote has already been used. Each quote can only be used for one transfer. ` +
            `Please request a new quote.`
          );
        }

        // Mark as used (single-use enforcement)
        await client.query(
          `UPDATE rate_quotes 
           SET used_at = NOW(), used_by_transaction_id = $1 
           WHERE id = $2`,
          [transactionId, quoteId]
        );

        const secondsRemaining = Math.floor((expiresAt - now) / 1000);

        logger.info('Quote validated and used', {
          requestId,
          quoteId,
          transactionId,
          rate: parseFloat(quote.rate),
          secondsRemaining
        });

        return {
          valid: true,
          quoteId,
          fromCurrency: quote.from_currency,
          toCurrency: quote.to_currency,
          rate: parseFloat(quote.rate),
          convertedAmount: parseFloat(quote.converted_amount),
          expiresAt: quote.expires_at,
          secondsRemaining
        };
      } catch (error) {
        logger.error('Quote validation failed', error, {
          requestId,
          quoteId
        });
        throw error;
      }
    });
  }

  /**
   * Get quote status without using it
   */
  async getQuoteStatus(quoteId, requestId) {
    try {
      const result = await db.query(
        `SELECT id, from_currency, to_currency, rate, expires_at, used_at, used_by_transaction_id,
                EXTRACT(EPOCH FROM (expires_at - NOW())) as seconds_remaining
         FROM rate_quotes 
         WHERE id = $1`,
        [quoteId]
      );

      if (result.rows.length === 0) {
        return {
          valid: false,
          error: `Quote not found: ${quoteId}`
        };
      }

      const quote = result.rows[0];
      const now = new Date();
      const expiresAt = new Date(quote.expires_at);
      const isValid = !quote.used_at && expiresAt > now;
      const secondsRemaining = Math.max(0, quote.seconds_remaining);

      logger.debug('Quote status retrieved', {
        requestId,
        quoteId,
        valid: isValid,
        secondsRemaining
      });

      return {
        valid: isValid,
        quoteId,
        fromCurrency: quote.from_currency,
        toCurrency: quote.to_currency,
        rate: parseFloat(quote.rate),
        expiresAt: quote.expires_at,
        used: quote.used_at !== null,
        usedByTransaction: quote.used_by_transaction_id,
        secondsRemaining
      };
    } catch (error) {
      logger.error('Failed to get quote status', error, {
        requestId,
        quoteId
      });
      throw error;
    }
  }

  /**
   * Fetch rate from external provider
   * This should integrate with real FX providers (e.g., XE.com, OpenFX)
   * Never caches rates
   */
  async fetchRateFromProvider(fromCurrency, toCurrency) {
    try {
      logger.debug('Fetching rate from provider', {
        fromCurrency,
        toCurrency
      });

      // Mock implementation - replace with real provider
      const mockRates = {
        'USD-EUR': { bid: 0.9234, ask: 0.9235 },
        'EUR-USD': { bid: 1.0831, ask: 1.0832 },
        'USD-GBP': { bid: 0.7934, ask: 0.7935 },
        'GBP-USD': { bid: 1.2603, ask: 1.2605 },
        'EUR-GBP': { bid: 0.8587, ask: 0.8589 },
        'GBP-EUR': { bid: 1.1645, ask: 1.1648 }
      };

      const key = `${fromCurrency}-${toCurrency}`;
      if (!mockRates[key]) {
        return null;
      }

      // Simulate network delay
      await new Promise(resolve => setTimeout(resolve, 100));

      return mockRates[key];
    } catch (error) {
      logger.error('FX provider fetch failed', error, {
        fromCurrency,
        toCurrency
      });
      metrics.fxProviderErrors.labels('network').inc();
      return null;
    }
  }

  /**
   * Cleanup expired quotes
   */
  async cleanupExpiredQuotes() {
    try {
      const result = await db.query(
        'DELETE FROM rate_quotes WHERE expires_at < NOW() AND used_at IS NULL'
      );
      logger.info('Cleaned up expired quotes', {
        deletedCount: result.rowCount
      });
    } catch (error) {
      logger.error('Quote cleanup failed', error);
    }
  }
}

module.exports = new FXQuoteService();
