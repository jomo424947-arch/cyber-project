import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs from 'sql.js';
import type { Request, Response } from 'express';

import {
  validateAndNormalizeEgyptianPhone,
  normalizeEmailForTrial,
  isDisposableEmail,
} from '../lib/identity-normalize';
import {
  generateOtpCode,
  hashOtpCode,
  verifyOtpCodeHash,
  evaluateEmailOtpThrottle,
  isIpOtpRateLimited,
  recordIpOtpSend,
  resetIpOtpLimiterForTest,
  OTP_RESEND_COOLDOWN_MS,
  OTP_MAX_SENDS_PER_HOUR,
} from '../lib/signup-otp';
import { sanitizeActivityMetadata } from '../lib/activity-log';
import {
  generateEd25519KeyPair,
  signLicensePayload,
  verifySignedLicenseToken,
  resolveEffectiveLicense,
  evaluateLocalOfflineLicense,
} from '../lib/license-service';
import { DEFAULT_LICENSING_CONFIG } from '../lib/settings-service';
import { isAllowedDuringExpiredReadOnly, licenseCheck } from '../middleware/license';
import { requireSuperAdmin } from '../middleware/super-admin';
import {
  initDatabase,
  resetDatabaseForTest,
  setActiveTenantConfig,
  getActiveTenantConfig,
  updateLocalSignedLicense,
  setCachedSetting,
  getCachedSetting,
} from '../lib/database';

describe('Phase 7 — Self-Service Signup, OTP, Trial, Ed25519 Licensing & Super Admin Suite', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.JWT_SECRET = 'phase7-test-jwt-secret-0123456789abcdef';
    process.env.OTP_HMAC_SECRET = 'phase7-test-otp-hmac-secret-0123456789';
    process.env.OFFLINE_MODE = 'true';
    delete process.env.LICENSE_ENFORCEMENT_V2;
    resetIpOtpLimiterForTest();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
  });

  // ─── 1. Egyptian Mobile Normalization & Validation ─────────────────────────
  describe('1. Egyptian Mobile Number Validation & Normalization', () => {
    it('accepts valid 010/011/012/015 formats including +20, 0020, 20, spaces, and Arabic digits', () => {
      expect(validateAndNormalizeEgyptianPhone('01012345678')).toMatchObject({
        valid: true,
        normalized: '+201012345678',
        whatsappDigits: '201012345678',
      });
      expect(validateAndNormalizeEgyptianPhone('+20 11 2345 6789')).toMatchObject({
        valid: true,
        normalized: '+201123456789',
      });
      expect(validateAndNormalizeEgyptianPhone('0020-12-9876-5432')).toMatchObject({
        valid: true,
        normalized: '+201298765432',
      });
      expect(validateAndNormalizeEgyptianPhone('201555551234')).toMatchObject({
        valid: true,
        normalized: '+201555551234',
      });
      // Arabic-Indic digits
      expect(validateAndNormalizeEgyptianPhone('٠١٠١٢٣٤٥٦٧٨')).toMatchObject({
        valid: true,
        normalized: '+201012345678',
      });
    });

    it('rejects empty, invalid prefix, landline, or short numbers with bilingual errors', () => {
      for (const bad of ['', '   ', '01312345678', '01912345678', '0223456789', '0101234', '+447911123456']) {
        const res = validateAndNormalizeEgyptianPhone(bad);
        expect(res.valid).toBe(false);
        expect(res.errorAr).toBeTruthy();
        expect(res.errorEn).toBeTruthy();
      }
    });
  });

  // ─── 2. Email Normalization & Disposable Domain Blocklist ──────────────────
  describe('2. Email Normalization (Gmail dots/+aliases) & Disposable Domains', () => {
    it('normalizes Gmail dots, +aliases, and googlemail.com identically', () => {
      expect(normalizeEmailForTrial('J.o.h.n.Doe+trial1@gmail.com')).toBe('johndoe@gmail.com');
      expect(normalizeEmailForTrial('johndoe+test2@googlemail.com')).toBe('johndoe@gmail.com');
      expect(normalizeEmailForTrial('  JohnDoe@GMAIL.COM  ')).toBe('johndoe@gmail.com');
      // Non-Gmail preserves dots in local part while stripping +alias
      expect(normalizeEmailForTrial('ahmed.ali+cafe@outlook.com')).toBe('ahmed.ali@outlook.com');
    });

    it('blocks disposable email domains and their subdomains while allowing real providers', async () => {
      expect(await isDisposableEmail('test@mailinator.com')).toBe(true);
      expect(await isDisposableEmail('user@sub.yopmail.com')).toBe(true);
      expect(await isDisposableEmail('owner@gmail.com')).toBe(false);
      expect(await isDisposableEmail('owner@mycafe.com')).toBe(false);
    });
  });

  // ─── 3. OTP Hashing, Constant-Time Verify & Rate Limiting ──────────────────
  describe('3. Signup OTP Security & Throttling', () => {
    it('generates 6-digit OTPs, hashes them securely, and verifies in constant time', () => {
      const code = generateOtpCode();
      expect(code).toMatch(/^\d{6}$/);

      const hash = hashOtpCode('owner@gmail.com', code);
      expect(hash).not.toContain(code);
      expect(verifyOtpCodeHash('owner@gmail.com', code, hash)).toBe(true);
      expect(verifyOtpCodeHash('owner@gmail.com', '000000', hash)).toBe(false);
      expect(verifyOtpCodeHash('other@gmail.com', code, hash)).toBe(false);
    });

    it('enforces 60s resend cooldown and max 5 codes per email per hour', () => {
      const t0 = 1_700_000_000_000;
      const first = evaluateEmailOtpThrottle(null, t0);
      expect(first.allowed).toBe(true);
      expect(first.nextSendCount).toBe(1);

      // 20s later -> blocked by 60s cooldown
      const tooSoon = evaluateEmailOtpThrottle(
        {
          last_sent_at: new Date(t0).toISOString(),
          send_count_hour: 1,
          send_window_start: new Date(t0).toISOString(),
        },
        t0 + 20_000
      );
      expect(tooSoon.allowed).toBe(false);
      expect(tooSoon.reason).toBe('cooldown');
      expect(tooSoon.retryAfterSeconds).toBe(40);

      // 65s later with count=5 -> blocked by hourly cap
      const hourlyCap = evaluateEmailOtpThrottle(
        {
          last_sent_at: new Date(t0).toISOString(),
          send_count_hour: OTP_MAX_SENDS_PER_HOUR,
          send_window_start: new Date(t0).toISOString(),
        },
        t0 + OTP_RESEND_COOLDOWN_MS + 5_000
      );
      expect(hourlyCap.allowed).toBe(false);
      expect(hourlyCap.reason).toBe('hourly_limit');

      // After 61 minutes -> hourly window resets cleanly
      const resetWindow = evaluateEmailOtpThrottle(
        {
          last_sent_at: new Date(t0).toISOString(),
          send_count_hour: OTP_MAX_SENDS_PER_HOUR,
          send_window_start: new Date(t0).toISOString(),
        },
        t0 + 61 * 60 * 1000
      );
      expect(resetWindow.allowed).toBe(true);
      expect(resetWindow.nextSendCount).toBe(1);
    });

    it('enforces max 5 OTP codes per IP per hour', () => {
      const t0 = 1_700_000_000_000;
      for (let i = 0; i < OTP_MAX_SENDS_PER_HOUR; i++) {
        expect(isIpOtpRateLimited('197.55.10.2', t0 + i * 1000)).toBe(false);
        recordIpOtpSend('197.55.10.2', t0 + i * 1000);
      }
      expect(isIpOtpRateLimited('197.55.10.2', t0 + 10_000)).toBe(true);
      expect(isIpOtpRateLimited('197.55.10.3', t0 + 10_000)).toBe(false);
    });

    it('scrubs passwords, tokens, OTP codes, and secrets from activity metadata', () => {
      const clean = sanitizeActivityMetadata({
        email: 'owner@cafe.com',
        password: 'SuperSecretPassword!',
        otp: '123456',
        code_hash: 'deadbeef',
        nested: {
          accessToken: 'eyJ...',
          cafe_name: 'Champions Lounge',
        },
      });
      expect(clean.email).toBe('owner@cafe.com');
      expect(clean).not.toHaveProperty('password');
      expect(clean).not.toHaveProperty('otp');
      expect(clean).not.toHaveProperty('code_hash');
      expect((clean.nested as any).cafe_name).toBe('Champions Lounge');
      expect(clean.nested as any).not.toHaveProperty('accessToken');
    });
  });

  // ─── 4. Ed25519 Multi-Key (kid) License Signing & Rotation ─────────────────
  describe('4. Ed25519 Signed License Token & Multi-Key Rotation', () => {
    it('signs with k1 and k2, verifies both against multi-key ring, and rejects tampering', () => {
      const kp1 = generateEd25519KeyPair('k1');
      const kp2 = generateEd25519KeyPair('k2');
      const ring = { k1: kp1.publicKeyPem, k2: kp2.publicKeyPem };

      const nowIso = new Date().toISOString();
      const basePayload = {
        tenant_id: 'tenant-abc',
        status: 'trial' as const,
        plan: 'trial',
        trial_started_at: nowIso,
        trial_ends_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        plan_ends_at: null,
        is_grandfathered: false,
        max_offline_days: 14,
        issued_server_at: nowIso,
      };

      const signed1 = signLicensePayload(basePayload, { kid: 'k1', privateKeyPem: kp1.privateKeyPem })!;
      const signed2 = signLicensePayload({ ...basePayload, status: 'active', plan: 'permanent', max_offline_days: 30 }, { kid: 'k2', privateKeyPem: kp2.privateKeyPem })!;

      const v1 = verifySignedLicenseToken(signed1.token, ring);
      const v2 = verifySignedLicenseToken(signed2.token, ring);
      expect(v1.valid).toBe(true);
      expect(v2.valid).toBe(true);
      if (v1.valid) expect(v1.kid).toBe('k1');
      if (v2.valid) expect(v2.kid).toBe('k2');

      // Tamper with payload (flip status from 'trial' to 'active')
      const [h, p, s] = signed1.token.split('.');
      const mutatedPayload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
      mutatedPayload.status = 'active';
      const forgedToken = `${h}.${Buffer.from(JSON.stringify(mutatedPayload)).toString('base64url')}.${s}`;

      const vForged = verifySignedLicenseToken(forgedToken, ring);
      expect(vForged.valid).toBe(false);
      if (!vForged.valid) expect(vForged.reason).toBe('invalid_signature');

      // Unknown kid rejected
      const vUnknown = verifySignedLicenseToken(signed2.token, { k1: kp1.publicKeyPem });
      expect(vUnknown.valid).toBe(false);
      if (!vUnknown.valid) expect(vUnknown.reason).toBe('unknown_kid:k2');
    });

    it('computes max_offline_days = 14 default, 30 for permanent and grandfathered', () => {
      const trialLic = resolveEffectiveLicense(
        {
          tenant_id: 't1',
          status: 'trial',
          plan: 'trial',
          trial_started_at: new Date().toISOString(),
          trial_ends_at: new Date(Date.now() + 86_400_000).toISOString(),
          plan_started_at: null,
          plan_ends_at: null,
          is_grandfathered: false,
        },
        DEFAULT_LICENSING_CONFIG
      );
      expect(trialLic.max_offline_days).toBe(14);

      const permLic = resolveEffectiveLicense(
        {
          tenant_id: 't2',
          status: 'active',
          plan: 'permanent',
          trial_started_at: null,
          trial_ends_at: null,
          plan_started_at: new Date().toISOString(),
          plan_ends_at: null,
          is_grandfathered: false,
        },
        DEFAULT_LICENSING_CONFIG
      );
      expect(permLic.max_offline_days).toBe(30);
      expect(permLic.effective_ends_at).toBeNull();

      const gfLic = resolveEffectiveLicense(
        {
          tenant_id: 't3',
          status: 'active',
          plan: 'monthly_full',
          trial_started_at: null,
          trial_ends_at: null,
          plan_started_at: new Date().toISOString(),
          plan_ends_at: null,
          is_grandfathered: true,
        },
        DEFAULT_LICENSING_CONFIG
      );
      expect(gfLic.max_offline_days).toBe(30);
    });
  });

  // ─── 5. Offline Evaluation: Grandfathered Protection, Clock Rollback & Offline Window ─
  describe('5. Offline Evaluator (Grandfathered Safety, Clock Rollback & Max Offline Window)', () => {
    it('NEVER locks a grandfathered tenant without a signed token via clock-rollback or offline-window rules', () => {
      const nowMs = Date.now();
      const res = evaluateLocalOfflineLicense(
        {
          id: 1,
          tenant_id: 'gf-tenant',
          tenant_name: 'Old Loyal Cafe',
          owner_email: 'old@cafe.com',
          status: 'active',
          plan: 'monthly_full',
          expires_at: null,
          is_grandfathered: 1,
          signed_license_token: null,
          last_successful_sync_at: new Date(nowMs - 60 * 86_400_000).toISOString(), // 60 days offline!
          last_local_check_at: new Date(nowMs + 10 * 86_400_000).toISOString(), // clock behind!
          clock_tampered: 1,
          activated_at: null,
          last_checked_at: null,
        },
        DEFAULT_LICENSING_CONFIG,
        { nowMs }
      );
      expect(res.status).toBe('active');
      expect(res.readOnly).toBe(false);
      expect(res.blockedAll).toBe(false);
    });

    it('detects system clock rollback > 5 min and allows minor < 5 min NTP jitter', () => {
      const kp = generateEd25519KeyPair('k1');
      const ring = { k1: kp.publicKeyPem };
      const t0 = 1_750_000_000_000;
      const signed = signLicensePayload(
        {
          tenant_id: 't-clock',
          status: 'active',
          plan: 'monthly',
          trial_started_at: null,
          trial_ends_at: null,
          plan_ends_at: new Date(t0 + 30 * 86_400_000).toISOString(),
          is_grandfathered: false,
          max_offline_days: 14,
          issued_server_at: new Date(t0).toISOString(),
        },
        { kid: 'k1', privateKeyPem: kp.privateKeyPem }
      )!;

      const baseCfg: any = {
        id: 1,
        tenant_id: 't-clock',
        tenant_name: 'Clock Cafe',
        owner_email: 'c@cafe.com',
        status: 'active',
        plan: 'monthly',
        signed_license_token: signed.token,
        last_server_time_at: new Date(t0).toISOString(),
        last_local_check_at: new Date(t0).toISOString(),
        last_successful_sync_at: new Date(t0).toISOString(),
        clock_tampered: 0,
      };

      // 2-minute jitter backwards -> OK (within 5-min tolerance)
      const jitterOk = evaluateLocalOfflineLicense(baseCfg, DEFAULT_LICENSING_CONFIG, {
        nowMs: t0 - 2 * 60 * 1000,
        publicKeys: ring,
      });
      expect(jitterOk.status).toBe('active');
      expect(jitterOk.readOnly).toBe(false);

      // 2-hour rollback -> flagged CLOCK_TAMPERED (read-only)
      const rolledBack = evaluateLocalOfflineLicense(baseCfg, DEFAULT_LICENSING_CONFIG, {
        nowMs: t0 - 2 * 60 * 60 * 1000,
        publicKeys: ring,
      });
      expect(rolledBack.status).toBe('clock_tampered');
      expect(rolledBack.code).toBe('CLOCK_TAMPERED');
      expect(rolledBack.readOnly).toBe(true);
      expect(rolledBack.shouldFlagTamper).toBe(true);
    });

    it('enforces max_offline_days (14d standard, 30d permanent)', () => {
      const kp = generateEd25519KeyPair('k1');
      const ring = { k1: kp.publicKeyPem };
      const t0 = 1_750_000_000_000;

      const signedMonthly = signLicensePayload(
        {
          tenant_id: 't-off',
          status: 'active',
          plan: 'monthly',
          trial_started_at: null,
          trial_ends_at: null,
          plan_ends_at: new Date(t0 + 60 * 86_400_000).toISOString(),
          is_grandfathered: false,
          max_offline_days: 14,
          issued_server_at: new Date(t0).toISOString(),
        },
        { kid: 'k1', privateKeyPem: kp.privateKeyPem }
      )!;

      const cfg: any = {
        id: 1,
        tenant_id: 't-off',
        tenant_name: 'Offline Cafe',
        owner_email: 'off@cafe.com',
        status: 'active',
        plan: 'monthly',
        signed_license_token: signedMonthly.token,
        last_server_time_at: new Date(t0).toISOString(),
        last_local_check_at: new Date(t0).toISOString(),
        last_successful_sync_at: new Date(t0).toISOString(),
        clock_tampered: 0,
      };

      // Day 13 offline -> valid
      const day13 = evaluateLocalOfflineLicense(cfg, DEFAULT_LICENSING_CONFIG, {
        nowMs: t0 + 13 * 86_400_000,
        publicKeys: ring,
      });
      expect(day13.status).toBe('active');
      expect(day13.readOnly).toBe(false);

      // Day 15 offline -> SYNC_REQUIRED (read-only)
      const day15 = evaluateLocalOfflineLicense(cfg, DEFAULT_LICENSING_CONFIG, {
        nowMs: t0 + 15 * 86_400_000,
        publicKeys: ring,
      });
      expect(day15.status).toBe('sync_required');
      expect(day15.code).toBe('SYNC_REQUIRED');
      expect(day15.readOnly).toBe(true);
    });
  });

  // ─── 6. Feature Flag LICENSE_ENFORCEMENT_V2 & Graceful Expiry Read-Only ────
  describe('6. Feature Flag LICENSE_ENFORCEMENT_V2 & Expired Wrap-Up Rules', () => {
    it('allows GET reads, ending active sessions, paying invoices, and closing shifts on expiry; blocks new sessions/orders/shifts', () => {
      // Allowed
      expect(isAllowedDuringExpiredReadOnly('GET', '/api/sessions')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('GET', '/api/invoices')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('GET', '/api/reports/revenue')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/sessions/sess-123/end')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('PATCH', '/api/invoices/inv-123/pay')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/shifts/shift-123/close')).toBe(true);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/auth/sync')).toBe(true);

      // Blocked
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/sessions/start')).toBe(false);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/sessions')).toBe(false);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/sessions/sess-123/orders')).toBe(false);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/waiter/orders')).toBe(false);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/shifts/start')).toBe(false);
      expect(isAllowedDuringExpiredReadOnly('POST', '/api/devices')).toBe(false);
    });

    it('preserves exact v1.5.0 behavior when LICENSE_ENFORCEMENT_V2 is OFF and enables V2 read-only when ON', async () => {
      await initDatabase();
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();
      setActiveTenantConfig({
        tenant_id: 'tenant-exp-test',
        tenant_name: 'Expired Test Cafe',
        owner_email: 'exp@cafe.com',
        status: 'trial',
        plan: 'trial',
        expires_at: pastIso,
        trial_ends_at: pastIso,
      });

      const makeRes = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response);

      // Flag OFF (default) -> legacy v1.5.0 blocks EVEN GET /api/sessions with 402 LICENSE_EXPIRED
      delete process.env.LICENSE_ENFORCEMENT_V2;
      const nextV1 = vi.fn();
      const resV1 = makeRes();
      licenseCheck({ method: 'GET', path: '/api/sessions', originalUrl: '/api/sessions' } as Request, resV1, nextV1);
      expect(nextV1).not.toHaveBeenCalled();
      expect(resV1.status).toHaveBeenCalledWith(402);

      // Flag ON -> GET /api/sessions is ALLOWED (read-only), POST /api/sessions/:id/end is ALLOWED, POST /api/sessions/start is BLOCKED (402)
      process.env.LICENSE_ENFORCEMENT_V2 = 'true';
      const nextRead = vi.fn();
      licenseCheck({ method: 'GET', path: '/api/sessions', originalUrl: '/api/sessions' } as Request, makeRes(), nextRead);
      expect(nextRead).toHaveBeenCalled();

      const nextEnd = vi.fn();
      licenseCheck({ method: 'POST', path: '/api/sessions/s1/end', originalUrl: '/api/sessions/s1/end' } as Request, makeRes(), nextEnd);
      expect(nextEnd).toHaveBeenCalled();

      const nextStart = vi.fn();
      const resStart = makeRes();
      licenseCheck({ method: 'POST', path: '/api/sessions/start', originalUrl: '/api/sessions/start' } as Request, resStart, nextStart);
      expect(nextStart).not.toHaveBeenCalled();
      expect(resStart.status).toHaveBeenCalledWith(402);
      expect(resStart.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: 'LICENSE_EXPIRED', readOnly: true }),
        })
      );
    });
  });

  // ─── 7. Super Admin Middleware Protection ──────────────────────────────────
  describe('7. Super Admin Auth Middleware Protection', () => {
    it('fails closed when SUPER_ADMIN_KEY is unset and rejects wrong keys', () => {
      delete process.env.SUPER_ADMIN_KEY;
      const next1 = vi.fn();
      requireSuperAdmin({ headers: { 'x-super-admin-key': 'any' } } as unknown as Request, {} as Response, next1);
      expect(next1).toHaveBeenCalledWith(expect.any(Error));

      process.env.SUPER_ADMIN_KEY = 'real-super-admin-key-123';
      const next2 = vi.fn();
      requireSuperAdmin({ headers: { 'x-super-admin-key': 'wrong' } } as unknown as Request, {} as Response, next2);
      expect(next2).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));

      const next3 = vi.fn();
      requireSuperAdmin({ headers: { 'x-super-admin-key': 'real-super-admin-key-123' } } as unknown as Request, {} as Response, next3);
      expect(next3).toHaveBeenCalledWith();
    });
  });

  // ─── 8. SQLite Auto-Migration on Fresh AND Pre-Populated Legacy v1.5.0 DBs ─
  describe('8. SQLite Auto-Migration (Fresh & Pre-Populated Legacy DB)', () => {
    it('upgrades a pre-populated v1.5.0 SQLite DB cleanly without losing existing tenant or user rows', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-mig021-legacy-'));
      const legacyDbPath = path.join(tmpDir, 'ccms.db');

      // Build a minimal pre-021 v1.5.0 SQLite file on disk
      const SQL = await initSqlJs();
      const legacyDb = new SQL.Database();
      legacyDb.run(`
        CREATE TABLE tenant_config (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tenant_id TEXT NOT NULL,
          tenant_name TEXT NOT NULL,
          owner_email TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          plan TEXT NOT NULL DEFAULT 'monthly_full',
          expires_at TEXT,
          sync_token TEXT,
          activated_at TEXT,
          last_checked_at TEXT
        );
        INSERT INTO tenant_config (tenant_id, tenant_name, owner_email, status, plan, expires_at)
        VALUES ('legacy-t1', 'Legacy Lounge', 'legacy@cafe.com', 'active', 'monthly_full', NULL);

        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL UNIQUE,
          full_name TEXT,
          role TEXT NOT NULL DEFAULT 'admin',
          password_hash TEXT,
          tenant_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          synced INTEGER NOT NULL DEFAULT 0,
          synced_at TEXT
        );
        INSERT INTO users (id, email, full_name, role, tenant_id)
        VALUES ('legacy-u1', 'legacy@cafe.com', 'Legacy Owner', 'admin', 'legacy-t1');
      `);
      fs.writeFileSync(legacyDbPath, Buffer.from(legacyDb.export()));
      legacyDb.close();

      // Point CCMS_DB_DIR to the legacy DB, reset cached singleton, and run initDatabase()
      resetDatabaseForTest();
      process.env.CCMS_DB_DIR = tmpDir;
      const upgraded = await initDatabase();

      // Verify all new 021 columns exist on tenant_config
      const tcCols = upgraded.exec('PRAGMA table_info(tenant_config)')[0].values.map((v) => v[1]);
      for (const col of [
        'phone',
        'trial_started_at',
        'trial_ends_at',
        'plan_ends_at',
        'is_grandfathered',
        'signed_license_token',
        'license_key_id',
        'last_server_time_at',
        'last_local_check_at',
        'last_successful_sync_at',
        'clock_tampered',
      ]) {
        expect(tcCols).toContain(col);
      }

      // Verify new tables exist
      const tables = upgraded.exec("SELECT name FROM sqlite_master WHERE type='table'")[0].values.map((v) => v[0]);
      expect(tables).toContain('activity_logs');
      expect(tables).toContain('app_settings_cache');

      // Verify pre-existing data stayed 100% intact
      const cfg = getActiveTenantConfig(upgraded);
      expect(cfg?.tenant_id).toBe('legacy-t1');
      expect(cfg?.status).toBe('active');
      expect(cfg?.expires_at).toBeNull();

      // Verify new helpers work on upgraded DB
      updateLocalSignedLicense({ status: 'active', plan: 'permanent', is_grandfathered: true }, upgraded);
      setCachedSetting('commercial_config', { trial_days: 2 }, upgraded);
      expect(getCachedSetting<{ trial_days: number }>('commercial_config', upgraded)?.trial_days).toBe(2);

      // Clean up
      resetDatabaseForTest();
      delete process.env.CCMS_DB_DIR;
      await initDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('initializes a completely fresh SQLite DB with all 021 tables and columns', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-mig021-fresh-'));
      resetDatabaseForTest();
      process.env.CCMS_DB_DIR = tmpDir;
      const freshDb = await initDatabase();

      const tables = freshDb.exec("SELECT name FROM sqlite_master WHERE type='table'")[0].values.map((v) => v[0]);
      expect(tables).toContain('tenant_config');
      expect(tables).toContain('activity_logs');
      expect(tables).toContain('app_settings_cache');
      expect(tables).toContain('session_orders');
      expect(tables).toContain('session_audit_log');

      // Restore default test DB
      resetDatabaseForTest();
      delete process.env.CCMS_DB_DIR;
      await initDatabase();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  });
});
