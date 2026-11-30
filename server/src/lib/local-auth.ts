import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      'FATAL: JWT_SECRET environment variable is not set. ' +
      'The server cannot start without it. Set JWT_SECRET in your .env file.'
    );
  }
  return secret;
}

/** Constant-time string comparison safe against timing attacks and length leaks. */
export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function hashPassword(password: string): string {
  const salt = bcrypt.genSaltSync(10);
  return bcrypt.hashSync(password, salt);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export interface AccessTokenPayload {
  id: string;
  email: string;
  role: string;
  tenant_id?: string | null;
  token_type?: 'access' | 'refresh';
}

export interface RefreshTokenPayload {
  id: string;
  token_type?: 'refresh';
}

/**
 * Signs a short-lived access token (1h) tagged with token_type: 'access'.
 */
export function signToken(payload: { id: string; email: string; role: string; tenant_id?: string | null }): string {
  return jwt.sign({ ...payload, token_type: 'access' }, getJwtSecret(), { expiresIn: '1h' });
}

/**
 * Signs a long-lived desktop sync token (180d) used by packaged Electron clients
 * to authenticate against /api/auth/cloud-sync/* without bundling service-role keys.
 */
export function signSyncToken(payload: { id: string; email: string; role: string; tenant_id?: string | null }): string {
  return jwt.sign({ ...payload, token_type: 'access' }, getJwtSecret(), { expiresIn: '180d' });
}

/**
 * Verifies an access token and explicitly rejects refresh tokens used as access tokens.
 */
export function verifyToken(token: string): AccessTokenPayload {
  const decoded = jwt.verify(token, getJwtSecret()) as AccessTokenPayload;
  if (decoded.token_type === 'refresh') {
    throw new Error('Invalid token type: refresh token cannot be used as access token');
  }
  return decoded;
}

/**
 * Signs a refresh token (7d) tagged with token_type: 'refresh'.
 */
export function signRefreshToken(payload: { id: string }): string {
  return jwt.sign({ ...payload, token_type: 'refresh' }, getJwtSecret(), { expiresIn: '7d' });
}

/**
 * Verifies a refresh token and explicitly rejects access tokens used for refresh.
 */
export function verifyRefreshToken(token: string): RefreshTokenPayload {
  const decoded = jwt.verify(token, getJwtSecret()) as RefreshTokenPayload & { token_type?: string };
  if (decoded.token_type !== 'refresh') {
    throw new Error('Invalid token type: expected refresh token');
  }
  return decoded;
}
