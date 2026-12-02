import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  initDatabase,
  resetDatabaseForTest,
  getDbPath,
} from './database';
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
});
