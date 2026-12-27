import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { logger } from '../utils/logger';
import type { AgentRegistrationPayload, EncryptedPayload } from './types';

interface RegisteredAgentSecret {
  publicKey: string;
  sharedSecret: Buffer;
}

export class SecurityManager {
  private readonly secretKey: string;
  private readonly agentSecrets: Map<string, RegisteredAgentSecret> = new Map();

  constructor(secretKey: string = process.env.JWT_SECRET || '') {
    if (!secretKey || secretKey === 'default-secret-key-change-in-production') {
      this.secretKey = crypto.randomBytes(64).toString('hex');
      logger.warn('SecurityManager initialised with generated ephemeral JWT secret');
    } else {
      this.secretKey = secretKey;
    }
  }

  async verifyAgentIdentity(agentData: AgentRegistrationPayload): Promise<boolean> {
    try {
      if (!agentData.publicKey || !agentData.signature || !agentData.timestamp) {
        logger.warn('Agent verification failed: missing cryptographic fields');
        return false;
      }

      const timeDiff = Math.abs(Date.now() - agentData.timestamp);
      if (timeDiff > 300000) {
        logger.warn('Agent registration timestamp too old');
        return false;
      }

      const canonicalPayload = this.buildCanonicalAgentPayload(agentData);
      const expectedSignature = this.deriveAgentSignature(agentData.publicKey, canonicalPayload);
      const providedSignature = Buffer.from(agentData.signature, 'hex');
      const expectedBuffer = Buffer.from(expectedSignature, 'hex');

      if (providedSignature.length !== expectedBuffer.length) {
        logger.warn('Invalid agent signature length');
        return false;
      }

      if (!crypto.timingSafeEqual(providedSignature, expectedBuffer)) {
        logger.warn('Invalid agent signature');
        return false;
      }

      return true;
    } catch (error) {
      logger.error('Agent identity verification failed:', error);
      return false;
    }
  }

  registerAgentCredentials(agentId: string, publicKey: string): void {
    const sharedSecret = crypto
      .createHash('sha256')
      .update(publicKey + this.secretKey)
      .digest();

    this.agentSecrets.set(agentId, { publicKey, sharedSecret });
  }

  deregisterAgent(agentId: string): void {
    this.agentSecrets.delete(agentId);
  }

  signMessage(agentId: string, payload: string): string {
    const secret = this.agentSecrets.get(agentId);
    if (!secret || secret.publicKey.length === 0) {
      throw new Error(`Cannot sign message for unknown agent: ${agentId}`);
    }

    return crypto.createHmac('sha256', secret.sharedSecret).update(payload).digest('hex');
  }

  verifyMessageSignature(agentId: string, payload: string, signature: string): boolean {
    const secret = this.agentSecrets.get(agentId);
    if (!secret) {
      logger.warn(`Missing secret for agent: ${agentId}`);
      return false;
    }

    try {
      const expected = crypto.createHmac('sha256', secret.sharedSecret).update(payload).digest('hex');
      const providedBuffer = Buffer.from(signature, 'hex');
      const expectedBuffer = Buffer.from(expected, 'hex');

      if (providedBuffer.length !== expectedBuffer.length) {
        return false;
      }

      return crypto.timingSafeEqual(providedBuffer, expectedBuffer);
    } catch (error) {
      logger.warn('Failed to verify message signature', error);
      return false;
    }
  }

  encryptForAgent(agentId: string, message: string): EncryptedPayload {
    const secret = this.agentSecrets.get(agentId);
    if (!secret) {
      throw new Error(`Cannot encrypt for unknown agent: ${agentId}`);
    }

    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', secret.sharedSecret, iv);
    const ciphertext = Buffer.concat([cipher.update(message, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      ciphertext: ciphertext.toString('base64')
    };
  }

  decryptFromAgent(agentId: string, payload: EncryptedPayload): string {
    const secret = this.agentSecrets.get(agentId);
    if (!secret) {
      throw new Error(`Cannot decrypt from unknown agent: ${agentId}`);
    }

    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        secret.sharedSecret,
        Buffer.from(payload.iv, 'base64')
      );
      decipher.setAuthTag(Buffer.from(payload.authTag, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(payload.ciphertext, 'base64')),
        decipher.final()
      ]);
      return decrypted.toString('utf8');
    } catch (error) {
      logger.error('Message decryption failed:', error);
      throw new Error('Failed to decrypt message');
    }
  }

  generateToken(agentId: string): string {
    return jwt.sign(
      { agentId, iat: Math.floor(Date.now() / 1000) },
      this.secretKey,
      { expiresIn: '24h', algorithm: 'HS512' }
    );
  }

  verifyToken(token: string): Record<string, unknown> | null {
    try {
      const decoded = jwt.verify(token, this.secretKey);
      return typeof decoded === 'object' && decoded !== null ? decoded as Record<string, unknown> : null;
    } catch (error) {
      logger.error('Token verification failed:', error);
      return null;
    }
  }

  isHealthy(): boolean {
    return true;
  }

  private buildCanonicalAgentPayload(agentData: AgentRegistrationPayload): string {
    return JSON.stringify({
      name: agentData.name,
      type: agentData.type,
      capabilities: [...agentData.capabilities].sort(),
      timestamp: agentData.timestamp,
      metadata: agentData.metadata ?? {}
    });
  }

  private deriveAgentSignature(publicKey: string, payload: string): string {
    return crypto.createHash('sha256').update(payload + publicKey).digest('hex');
  }
}
