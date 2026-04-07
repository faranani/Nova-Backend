// shared/utils/encryption.js

const crypto = require('crypto');
const { Logger } = require('./logger');

const logger = new Logger('encryption');

class EnvelopeEncryption {
  constructor() {
    // Master key should be stored in KMS/vault in production
    const masterKeyBase64 = process.env.MASTER_ENCRYPTION_KEY;
    if (!masterKeyBase64) {
      throw new Error('MASTER_ENCRYPTION_KEY environment variable is not set');
    }
    
    this.masterKey = Buffer.from(masterKeyBase64, 'base64');
    if (this.masterKey.length !== 32) {
      throw new Error('Master key must be exactly 32 bytes when base64 decoded');
    }

    // Derive KEK and other keys
    this.kek = this.deriveKey(this.masterKey, 'kek-salt');
  }

  deriveKey(masterKey, salt) {
    return crypto.pbkdf2Sync(masterKey, salt, 100000, 32, 'sha256');
  }

  generateDEK() {
    return crypto.randomBytes(32); // 256-bit data key
  }

  encryptDEK(dek) {
    const iv = crypto.randomBytes(12); // GCM requires 12-byte IV
    const cipher = crypto.createCipheriv('aes-256-gcm', this.kek, iv);
    
    const encrypted = Buffer.concat([
      cipher.update(dek),
      cipher.final()
    ]);
    
    const authTag = cipher.getAuthTag();
    
    return {
      encryptedKey: encrypted,
      iv,
      authTag
    };
  }

  decryptDEK(encryptedKey, iv, authTag) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.kek, iv);
    decipher.setAuthTag(authTag);
    
    return Buffer.concat([
      decipher.update(encryptedKey),
      decipher.final()
    ]);
  }

  encryptField(plaintext) {
    try {
      const dek = this.generateDEK();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
      
      const encryptedData = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final()
      ]);
      
      const authTag = cipher.getAuthTag();
      
      const encryptedDEK = this.encryptDEK(dek);
      
      const envelope = {
        data: encryptedData.toString('base64'),
        iv: iv.toString('base64'),
        tag: authTag.toString('base64'),
        encryptedKey: encryptedDEK.encryptedKey.toString('base64'),
        keyIv: encryptedDEK.iv.toString('base64'),
        keyTag: encryptedDEK.authTag.toString('base64'),
        algorithm: 'aes-256-gcm'
      };
      
      return JSON.stringify(envelope);
    } catch (error) {
      logger.error('Field encryption failed', error, { fieldType: 'encrypted' });
      throw error;
    }
  }

  decryptField(encryptedEnvelope) {
    try {
      const envelope = JSON.parse(encryptedEnvelope);
      
      const dek = this.decryptDEK(
        Buffer.from(envelope.encryptedKey, 'base64'),
        Buffer.from(envelope.keyIv, 'base64'),
        Buffer.from(envelope.keyTag, 'base64')
      );
      
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        dek,
        Buffer.from(envelope.iv, 'base64')
      );
      
      decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
      
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(envelope.data, 'base64')),
        decipher.final()
      ]);
      
      return decrypted.toString('utf8');
    } catch (error) {
      logger.error('Field decryption failed', error, { fieldType: 'encrypted' });
      throw error;
    }
  }

  // Hash field for audit trails (never log raw values)
  hashField(plaintext) {
    return crypto.createHash('sha256').update(plaintext).digest('hex');
  }
}

module.exports = new EnvelopeEncryption();
