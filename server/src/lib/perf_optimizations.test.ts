import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Request, Response } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  initDatabase,
  resetDatabaseForTest,
  getDbPath,
  pruneSyncedQueue,
} from './database';
import { listDevices } from '../controllers/devices.controller';
import {
  generateEd25519KeyPair,
  signLicensePayload,
  verifySignedLicenseToken,
  getPublicKeyMap,
} from './license-service';
import { naturalCompare } from './natural-sort';

describe('Performance Optimizations & Regression Safeguards', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedEnv.CCMS_DB_DIR = process.env.CCMS_DB_DIR;
    savedEnv.LICENSE_SIGNING_PUBLIC_KEYS = process.env.LICENSE_SIGNING_PUBLIC_KEYS;
    savedEnv.LICENSE_SIGNING_PRIVATE_KEY = process.env.LICENSE_SIGNING_PRIVATE_KEY;
    savedEnv.LICENSE_SIGNING_KEY_ID = process.env.LICENSE_SIGNING_KEY_ID;
  });

  afterEach(() => {
    resetDatabaseForTest();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('fast-boots an already-migrated SQLite DB via PRAGMA user_version without rewriting disk unnecessarily', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-fastboot-'));
    try {
      process.env.CCMS_DB_DIR = tmpDir;
      resetDatabaseForTest();

      // First boot: creates schema, sets user_version = 21, and writes ccms.db
      const db1 = await initDatabase();
      const v1 = db1.exec('PRAGMA user_version;')[0]?.values[0]?.[0];
      expect(Number(v1)).toBeGreaterThanOrEqual(21);

      const dbPath = getDbPath();
      expect(fs.existsSync(dbPath)).toBe(true);
      const mtimeBefore = fs.statSync(dbPath).mtimeMs;

      // Remove clean-shutdown lock to simulate clean exit
      const lockPath = `${dbPath}.lock`;
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);

      // Wait briefly so any disk write would change mtime
      await new Promise((r) => setTimeout(r, 40));

      // Second boot: should take fast-boot path and NOT rewrite ccms.db on disk
      resetDatabaseForTest();
      const db2 = await initDatabase();
      const v2 = db2.exec('PRAGMA user_version;')[0]?.values[0]?.[0];
      expect(Number(v2)).toBeGreaterThanOrEqual(21);

      const mtimeAfter = fs.statSync(dbPath).mtimeMs;
      expect(mtimeAfter).toBe(mtimeBefore);
    } finally {
      resetDatabaseForTest();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
  });

  it('caches Ed25519 verification cleanly while remaining 100% reactive to key rotation & tampering', () => {
    const k1 = generateEd25519KeyPair('rot-k1');
    const k2 = generateEd25519KeyPair('rot-k2');

    process.env.LICENSE_SIGNING_PRIVATE_KEY = k1.privateKeyPem;
    process.env.LICENSE_SIGNING_KEY_ID = k1.kid;
    process.env.LICENSE_SIGNING_PUBLIC_KEYS = JSON.stringify({ [k1.kid]: k1.publicKeyPem });

    const signed = signLicensePayload({
      tenant_id: 'tenant-cache-test',
      status: 'active',
      plan: 'monthly',
      trial_started_at: null,
      trial_ends_at: null,
      plan_ends_at: new Date(Date.now() + 86400_000).toISOString(),
      is_grandfathered: false,
      max_offline_days: 14,
      issued_server_at: new Date().toISOString(),
    });
    expect(signed?.token).toBeTruthy();

    // First verify (cache miss) + second verify (cache hit)
    const r1 = verifySignedLicenseToken(signed!.token);
    const r2 = verifySignedLicenseToken(signed!.token);
    expect(r1.valid).toBe(true);
    expect(r2.valid).toBe(true);

    // Tampered token must be rejected immediately
    const tampered = `${signed!.token.slice(0, -4)}AAAA`;
    const rTampered = verifySignedLicenseToken(tampered);
    expect(rTampered.valid).toBe(false);

    // Rotating env keys to remove k1 must immediately invalidate k1 token despite cache
    delete process.env.LICENSE_SIGNING_PRIVATE_KEY;
    delete process.env.LICENSE_SIGNING_KEY_ID;
    process.env.LICENSE_SIGNING_PUBLIC_KEYS = JSON.stringify({ [k2.kid]: k2.publicKeyPem });

    expect(getPublicKeyMap()[k1.kid]).toBeUndefined();
    const rAfterRotate = verifySignedLicenseToken(signed!.token);
    expect(rAfterRotate.valid).toBe(false);
  });

  it('sorts Arabic & English numbered tables, devices, and rooms in true natural numeric order (1..20)', () => {
    const tables = [
      'طاولة 1', 'طاولة 10', 'طاولة 11', 'طاولة 12', 'طاولة 2', 'طاولة 20', 'طاولة 3', 'طاولة 9',
    ];
    expect([...tables].sort(naturalCompare)).toEqual([
      'طاولة 1', 'طاولة 2', 'طاولة 3', 'طاولة 9', 'طاولة 10', 'طاولة 11', 'طاولة 12', 'طاولة 20',
    ]);

    const arabicDigits = ['طاولة ١١', 'طاولة ٢', 'طاولة ١', 'طاولة ١٠'];
    expect([...arabicDigits].sort(naturalCompare)).toEqual([
      'طاولة ١', 'طاولة ٢', 'طاولة ١٠', 'طاولة ١١',
    ]);

    const devices = ['PC-11', 'PC-2', 'PC-1', 'PC-10', 'PS5 11', 'PS5 2', 'PS5 1'];
    expect([...devices].sort(naturalCompare)).toEqual([
      'PC-1', 'PC-2', 'PC-10', 'PC-11', 'PS5 1', 'PS5 2', 'PS5 11',
    ]);

    const mixedSpaces = ['جهاز11', 'جهاز  2', 'جهاز 1', 'جهاز 10'];
    expect([...mixedSpaces].sort(naturalCompare)).toEqual([
      'جهاز 1', 'جهاز  2', 'جهاز 10', 'جهاز11',
    ]);
  });

  it('creates Migration 022 performance indexes and prunes bloated completed sync_queue rows while preserving pending rows', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-prune-'));
    try {
      process.env.CCMS_DB_DIR = tmpDir;
      resetDatabaseForTest();
      const db = await initDatabase();

      // Verify Migration 022 indexes exist
      const idxRows = db.exec(
        "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_session_orders_session','idx_sessions_tenant_status_started','idx_invoices_tenant_paid_at','idx_sync_queue_synced_id','idx_sync_queue_lookup')"
      );
      const idxNames = (idxRows[0]?.values ?? []).map((r) => String(r[0]));
      expect(idxNames).toContain('idx_session_orders_session');
      expect(idxNames).toContain('idx_sessions_tenant_status_started');
      expect(idxNames).toContain('idx_invoices_tenant_paid_at');
      expect(idxNames).toContain('idx_sync_queue_synced_id');
      expect(idxNames).toContain('idx_sync_queue_lookup');

      // Insert 260 completed rows (synced = 1) + 5 pending rows (synced = 0)
      db.run('BEGIN');
      const stmt = db.prepare(
        "INSERT INTO sync_queue (table_name, record_id, operation, payload, synced) VALUES ('sessions', ?, 'UPDATE', '{}', ?)"
      );
      for (let i = 0; i < 260; i++) {
        stmt.run([`done-${i}`, 1]);
      }
      for (let i = 0; i < 5; i++) {
        stmt.run([`pending-${i}`, 0]);
      }
      stmt.free();
      db.run('COMMIT');

      const pruned = pruneSyncedQueue(db, 100);
      expect(pruned).toBe(160);

      const remainingDone = Number(db.exec('SELECT COUNT(*) FROM sync_queue WHERE synced = 1')[0]?.values[0]?.[0] || 0);
      const remainingPending = Number(db.exec('SELECT COUNT(*) FROM sync_queue WHERE synced = 0')[0]?.values[0]?.[0] || 0);
      expect(remainingDone).toBe(100);
      expect(remainingPending).toBe(5);
    } finally {
      resetDatabaseForTest();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
  });

  it('listDevices computes has_session_history via fast DISTINCT SQL query with strict tenant isolation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-listdev-'));
    const prevOffline = process.env.OFFLINE_MODE;
    try {
      process.env.OFFLINE_MODE = 'true';
      process.env.CCMS_DB_DIR = tmpDir;
      resetDatabaseForTest();
      const db = await initDatabase();

      const tenantA = 'tenant-listdev-a';
      const tenantB = 'tenant-listdev-b';

      db.run(`INSERT INTO devices (id, name, type, status, archived, tenant_id) VALUES ('dev-a-1', 'PC 1', 'pc', 'available', 0, '${tenantA}')`);
      db.run(`INSERT INTO devices (id, name, type, status, archived, tenant_id) VALUES ('dev-a-2', 'PC 2', 'pc', 'available', 0, '${tenantA}')`);
      db.run(`INSERT INTO devices (id, name, type, status, archived, tenant_id) VALUES ('dev-a-10', 'PC 10', 'pc', 'available', 0, '${tenantA}')`);

      // Multiple historical sessions on dev-a-1 for tenantA
      for (let i = 0; i < 15; i++) {
        db.run(`INSERT INTO sessions (id, device_id, started_at, status, tenant_id) VALUES ('s-a-${i}', 'dev-a-1', datetime('now', '-${i + 1} hours'), 'ended', '${tenantA}')`);
      }
      // Session referencing dev-a-2 under a DIFFERENT tenant must NOT leak into tenantA
      db.run(`INSERT INTO sessions (id, device_id, started_at, status, tenant_id) VALUES ('s-b-foreign', 'dev-a-2', datetime('now', '-1 hours'), 'ended', '${tenantB}')`);

      let payload: any = null;
      const req = {
        user: { id: 'u1', email: 'a@b.c', role: 'admin', tenant_id: tenantA },
        query: {},
      } as unknown as Request;
      const res = {
        json: vi.fn().mockImplementation((d) => { payload = d; return res; }),
      } as unknown as Response;

      await listDevices(req, res);

      expect(payload?.data?.map((d: any) => d.name)).toEqual(['PC 1', 'PC 2', 'PC 10']);
      const byId = Object.fromEntries(payload.data.map((d: any) => [d.id, d]));
      expect(byId['dev-a-1'].has_session_history).toBe(true);
      expect(byId['dev-a-2'].has_session_history).toBe(false);
      expect(byId['dev-a-10'].has_session_history).toBe(false);
    } finally {
      if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
      else process.env.OFFLINE_MODE = prevOffline;
      resetDatabaseForTest();
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
  });
});
