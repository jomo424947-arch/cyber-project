import { describe, it, expect, afterEach } from 'vitest';
import {
  generateEd25519KeyPair,
  signLicensePayload,
  signCompactOfflineLicense,
  verifySignedLicenseToken,
  evaluateLocalOfflineLicense,
  verifyOfflineHardwareBinding,
} from './license-service';
import { formatMachineId, normalizeMachineId } from './machine-id';
import { isCloudSyncDisabled } from './sync-engine';
import { DEFAULT_LICENSING_CONFIG } from './settings-service';
import type { TenantConfig } from './database';

describe('Offline LAN Edition — Ed25519 Hardware-Bound Licensing & Air-Gap Guards', () => {
  const origOfflineEd = process.env.OFFLINE_EDITION;
  const origSyncDisabled = process.env.CLOUD_SYNC_DISABLED;

  afterEach(() => {
    if (origOfflineEd === undefined) delete process.env.OFFLINE_EDITION;
    else process.env.OFFLINE_EDITION = origOfflineEd;
    if (origSyncDisabled === undefined) delete process.env.CLOUD_SYNC_DISABLED;
    else process.env.CLOUD_SYNC_DISABLED = origSyncDisabled;
  });

  it('normalizes and formats hardware Machine IDs consistently', () => {
    const formatted = formatMachineId('a1b2c3d4e5f60708');
    expect(formatted).toBe('CCMS-A1B2-C3D4-E5F6-0708');
    expect(normalizeMachineId('ccms-a1b2-c3d4-e5f6-0708')).toBe('A1B2C3D4E5F60708');
    expect(normalizeMachineId('A1B2 C3D4 E5F6 0708')).toBe('A1B2C3D4E5F60708');
  });

  it('verifies CCMS-OFFLINE- prefixed Ed25519 tokens and rejects tampered keys', () => {
    const kp = generateEd25519KeyPair('k-offline-test');
    const pubRing = { [kp.kid]: kp.publicKeyPem };
    const machineId = 'CCMS-1122-3344-5566-7788';

    const signed = signLicensePayload(
      {
        tenant_id: 'tenant-lan-1',
        tenant_name: 'Al-Ahram Lounge',
        status: 'active',
        plan: 'permanent',
        trial_started_at: null,
        trial_ends_at: null,
        plan_ends_at: null,
        is_grandfathered: false,
        max_offline_days: 36500,
        issued_server_at: '2026-01-01T00:00:00.000Z',
        machine_id: machineId,
        offline_only: true,
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    );

    expect(signed).not.toBeNull();
    const prefixed = `CCMS-OFFLINE-${signed!.token}`;
    const verified = verifySignedLicenseToken(prefixed, pubRing);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.payload.machine_id).toBe(machineId);
      expect(verified.payload.offline_only).toBe(true);
      expect(verified.payload.tenant_name).toBe('Al-Ahram Lounge');
    }

    // Tamper middle character of signature (avoids unused base64url trailing padding bits)
    const parts = signed!.token.split('.');
    const sigChars = parts[2].split('');
    sigChars[10] = sigChars[10] === 'A' ? 'B' : 'A';
    const tampered = `CCMS-OFFLINE-${parts[0]}.${parts[1]}.${sigChars.join('')}`;
    const bad = verifySignedLicenseToken(tampered, pubRing);
    expect(bad.valid).toBe(false);
  });

  it('allows permanent offline-only Lifetime license to run for 10+ years without online sync on the bound machine', () => {
    const kp = generateEd25519KeyPair('k1');
    const pubRing = { [kp.kid]: kp.publicKeyPem };
    const machineId = 'CCMS-AAAA-BBBB-CCCC-DDDD';
    const issuedIso = '2026-01-01T00:00:00.000Z';

    const signed = signLicensePayload(
      {
        tenant_id: 'tenant-lifetime',
        tenant_name: 'Lifetime Cafe',
        status: 'active',
        plan: 'permanent',
        trial_started_at: null,
        trial_ends_at: null,
        plan_ends_at: null,
        is_grandfathered: false,
        max_offline_days: 30, // even if 30, offline_only + permanent is exempt from cloud sync lock
        issued_server_at: issuedIso,
        machine_id: machineId,
        offline_only: true,
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    )!;

    const cfg: TenantConfig = {
      id: 1,
      tenant_id: 'tenant-lifetime',
      tenant_name: 'Lifetime Cafe',
      owner_email: 'owner@cafe.local',
      status: 'active',
      plan: 'permanent',
      signed_license_token: signed.token,
      license_key_id: kp.kid,
      last_server_time_at: issuedIso,
      last_successful_sync_at: issuedIso,
      activated_at: issuedIso,
      last_checked_at: issuedIso,
    };

    // Simulate 10 years later with zero internet sync
    const tenYearsLaterMs = new Date('2036-01-01T00:00:00.000Z').getTime();
    const ev = evaluateLocalOfflineLicense(cfg, DEFAULT_LICENSING_CONFIG, {
      nowMs: tenYearsLaterMs,
      publicKeys: pubRing,
      currentMachineId: machineId,
    });

    expect(ev.status).toBe('active');
    expect(ev.readOnly).toBe(false);
    expect(ev.blockedAll).toBe(false);

    // V1 hardware binding helper also passes on same machine
    const v1Check = verifyOfflineHardwareBinding(cfg, {
      publicKeys: pubRing,
      currentMachineId: machineId,
    });
    expect(v1Check.ok).toBe(true);
  });

  it('blocks cloned SQLite DB when copied onto a different PC (Anti-Piracy Machine ID check)', () => {
    const kp = generateEd25519KeyPair('k1');
    const pubRing = { [kp.kid]: kp.publicKeyPem };
    const originalMachine = 'CCMS-AAAA-BBBB-CCCC-DDDD';
    const clonedMachine = 'CCMS-9999-8888-7777-6666';
    const issuedIso = '2026-01-01T00:00:00.000Z';

    const signed = signLicensePayload(
      {
        tenant_id: 'tenant-lifetime',
        status: 'active',
        plan: 'permanent',
        trial_started_at: null,
        trial_ends_at: null,
        plan_ends_at: null,
        is_grandfathered: false,
        max_offline_days: 36500,
        issued_server_at: issuedIso,
        machine_id: originalMachine,
        offline_only: true,
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    )!;

    const cfg: TenantConfig = {
      id: 1,
      tenant_id: 'tenant-lifetime',
      tenant_name: 'Lifetime Cafe',
      owner_email: 'owner@cafe.local',
      status: 'active',
      plan: 'permanent',
      signed_license_token: signed.token,
      license_key_id: kp.kid,
      last_server_time_at: issuedIso,
      last_successful_sync_at: issuedIso,
      activated_at: issuedIso,
      last_checked_at: issuedIso,
    };

    // V2 blocks cloned PC immediately
    const ev = evaluateLocalOfflineLicense(cfg, DEFAULT_LICENSING_CONFIG, {
      nowMs: new Date('2026-01-02T00:00:00.000Z').getTime(),
      publicKeys: pubRing,
      currentMachineId: clonedMachine,
    });
    expect(ev.blockedAll).toBe(true);
    expect(ev.code).toBe('LICENSE_MACHINE_MISMATCH');

    // V1 ALSO blocks cloned PC immediately
    const v1Check = verifyOfflineHardwareBinding(cfg, {
      publicKeys: pubRing,
      currentMachineId: clonedMachine,
    });
    expect(v1Check.ok).toBe(false);
    if (!v1Check.ok) {
      expect(v1Check.code).toBe('LICENSE_MACHINE_MISMATCH');
    }
  });

  it('preserves strict maxOfflineDays & expiry enforcement for monthly cloud plans', () => {
    delete process.env.OFFLINE_EDITION;
    delete process.env.CLOUD_SYNC_DISABLED;

    const kp = generateEd25519KeyPair('k1');
    const pubRing = { [kp.kid]: kp.publicKeyPem };
    const issuedIso = '2026-01-01T00:00:00.000Z';

    const signed = signLicensePayload(
      {
        tenant_id: 'tenant-monthly',
        status: 'active',
        plan: 'monthly',
        trial_started_at: null,
        trial_ends_at: null,
        plan_ends_at: '2026-06-01T00:00:00.000Z',
        is_grandfathered: false,
        max_offline_days: 14,
        issued_server_at: issuedIso,
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    )!;

    const cfg: TenantConfig = {
      id: 1,
      tenant_id: 'tenant-monthly',
      tenant_name: 'Cloud Cafe',
      owner_email: 'cloud@cafe.com',
      status: 'active',
      plan: 'monthly',
      signed_license_token: signed.token,
      license_key_id: kp.kid,
      last_server_time_at: issuedIso,
      last_successful_sync_at: issuedIso,
      activated_at: issuedIso,
      last_checked_at: issuedIso,
    };

    // 20 days offline -> must require sync (zero regression for cloud subscribers!)
    const ev = evaluateLocalOfflineLicense(cfg, DEFAULT_LICENSING_CONFIG, {
      nowMs: new Date('2026-01-21T00:00:00.000Z').getTime(),
      publicKeys: pubRing,
    });
    expect(ev.status).toBe('sync_required');
    expect(ev.readOnly).toBe(true);
    expect(ev.code).toBe('SYNC_REQUIRED');
  });

  it('disables cloud sync completely when OFFLINE_EDITION or CLOUD_SYNC_DISABLED is set', () => {
    delete process.env.OFFLINE_EDITION;
    delete process.env.CLOUD_SYNC_DISABLED;
    expect(isCloudSyncDisabled()).toBe(false);

    process.env.CLOUD_SYNC_DISABLED = 'true';
    expect(isCloudSyncDisabled()).toBe(true);

    delete process.env.CLOUD_SYNC_DISABLED;
    process.env.OFFLINE_EDITION = 'true';
    expect(isCloudSyncDisabled()).toBe(true);
  });

  it('signs and verifies ultra-compact CCMS2 keys (~117 chars) with deterministic tenant_id and anti-piracy', () => {
    const kp = generateEd25519KeyPair('k1');
    const pubRing = { [kp.kid]: kp.publicKeyPem };
    const machineId = 'CCMS-1234-5678-9ABC-DEF0';

    const trialCompact = signCompactOfflineLicense(
      {
        machine_id: machineId,
        plan: 'monthly',
        issued_at: '2026-01-01T00:00:00.000Z',
        expires_at: '2026-01-08T00:00:00.000Z',
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    )!;

    const lifetimeCompact = signCompactOfflineLicense(
      {
        machine_id: machineId,
        plan: 'permanent',
        issued_at: '2026-01-08T00:00:00.000Z',
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    )!;

    // Compact format must be <= 125 chars (~117 chars vs ~530 chars JSON)
    expect(trialCompact.token.startsWith('CCMS2-')).toBe(true);
    expect(trialCompact.token.length).toBeLessThanOrEqual(125);
    expect(lifetimeCompact.token.length).toBeLessThanOrEqual(125);

    // Deterministic tenant_id guarantees seamless trial -> lifetime upgrade with zero data migration needed
    expect(trialCompact.tenantId).toBe(lifetimeCompact.tenantId);

    const vTrial = verifySignedLicenseToken(trialCompact.token, pubRing);
    expect(vTrial.valid).toBe(true);
    if (vTrial.valid) {
      expect(vTrial.payload.machine_id).toBe(machineId);
      expect(vTrial.payload.plan).toBe('monthly');
      expect(vTrial.payload.plan_ends_at).toBe('2026-01-08T00:00:00.000Z');
      expect(vTrial.payload.offline_only).toBe(true);
    }

    // Tampering any byte invalidates Ed25519 signature immediately
    const chars = lifetimeCompact.token.split('');
    chars[20] = chars[20] === 'A' ? 'B' : 'A';
    expect(verifySignedLicenseToken(chars.join(''), pubRing).valid).toBe(false);

    // Works 10+ years offline on same machine, blocked on cloned machine
    const lifetimeCfg: TenantConfig = {
      id: 1,
      tenant_id: lifetimeCompact.tenantId,
      tenant_name: 'Compact Cafe',
      owner_email: 'admin@cafe.local',
      status: 'active',
      plan: 'permanent',
      signed_license_token: lifetimeCompact.token,
      license_key_id: kp.kid,
      last_server_time_at: '2026-01-08T00:00:00.000Z',
      last_successful_sync_at: '2026-01-08T00:00:00.000Z',
      activated_at: '2026-01-08T00:00:00.000Z',
      last_checked_at: '2026-01-08T00:00:00.000Z',
    };

    const okEval = evaluateLocalOfflineLicense(lifetimeCfg, DEFAULT_LICENSING_CONFIG, {
      nowMs: new Date('2036-01-08T00:00:00.000Z').getTime(),
      publicKeys: pubRing,
      currentMachineId: machineId,
    });
    expect(okEval.status).toBe('active');
    expect(okEval.blockedAll).toBe(false);

    const clonedEval = evaluateLocalOfflineLicense(lifetimeCfg, DEFAULT_LICENSING_CONFIG, {
      nowMs: new Date('2026-01-09T00:00:00.000Z').getTime(),
      publicKeys: pubRing,
      currentMachineId: 'CCMS-FFFF-EEEE-DDDD-CCCC',
    });
    expect(clonedEval.blockedAll).toBe(true);
    expect(clonedEval.code).toBe('LICENSE_MACHINE_MISMATCH');
  });
});
