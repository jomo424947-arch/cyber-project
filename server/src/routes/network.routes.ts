import express, { Router, Request, Response } from 'express';
import asyncHandler from 'express-async-handler';
import os from 'os';
import { verifyJWT, requireRole } from '../middleware/auth';
import {
  getActiveTenantConfig,
  exportDatabaseBuffer,
  restoreDatabaseFromBuffer,
  listLocalBackups,
  getBackupsDir,
  getDbPath,
} from '../lib/database';
import { getHardwareMachineId } from '../lib/machine-id';
import { getTenantListenerCount } from '../lib/realtime';
import { isCloudSyncDisabled } from '../lib/sync-engine';
import { badRequest } from '../lib/errors';

const router = Router();

/** Collects non-internal IPv4 addresses sorted with common LAN subnets (192.168.*, 10.*, 172.16-31.*) first. */
export function getLocalLanIps(): string[] {
  const ifaces = os.networkInterfaces();
  const ips: Array<{ address: string; priority: number }> = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    const lowerName = name.toLowerCase();
    // Deprioritize virtual adapters (Hyper-V, Docker, VirtualBox, WSL, VMware, VPN)
    const isVirtual = /vethernet|vmware|virtualbox|vbox|docker|wsl|tailscale|zerotier|hamachi|loopback|bluetooth/i.test(
      lowerName
    );
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const addr = entry.address;
      if (addr.startsWith('169.254.')) continue; // Skip link-local APIPA
      let priority = 50;
      if (addr.startsWith('192.168.')) priority = 1;
      else if (addr.startsWith('10.')) priority = 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) priority = 3;
      if (isVirtual) priority += 100;
      ips.push({ address: addr, priority });
    }
  }

  ips.sort((a, b) => a.priority - b.priority);
  return Array.from(new Set(ips.map((i) => i.address)));
}

/**
 * GET /api/network/ping — lightweight public discovery probe for LAN clients.
 * Allows secondary Desktop apps and mobile browsers to verify reachability
 * and identify the Host PC before login.
 */
router.get('/ping', (_req: Request, res: Response) => {
  const port = Number(process.env.PORT) || 5000;
  let tenantName: string | null = null;
  let activated = false;
  try {
    const cfg = getActiveTenantConfig();
    if (cfg) {
      tenantName = cfg.tenant_name || null;
      activated = cfg.status === 'active' || cfg.status === 'trial';
    }
  } catch {
    // DB may not be activated yet
  }

  res.json({
    ok: true,
    service: 'ccms-lan',
    hostname: os.hostname(),
    machineId: getHardwareMachineId(),
    port,
    ips: getLocalLanIps(),
    tenantName,
    activated,
    offlineMode: process.env.OFFLINE_MODE === 'true',
    offlineEdition: process.env.OFFLINE_EDITION === 'true',
    cloudSyncDisabled: isCloudSyncDisabled(),
    lanEnabled: (process.env.HOST || '127.0.0.1') === '0.0.0.0',
  });
});

/**
 * GET /api/network/info — detailed LAN host information, URLs, connected SSE devices,
 * and local backup inventory for Admin/Staff.
 */
router.get(
  '/info',
  verifyJWT,
  requireRole('admin', 'staff'),
  asyncHandler(async (req: Request, res: Response) => {
    const port = Number(process.env.PORT) || 5000;
    const hostBind = process.env.HOST || (process.env.OFFLINE_MODE === 'true' ? '127.0.0.1' : '0.0.0.0');
    const hostname = os.hostname();
    const ips = getLocalLanIps();
    const urls = ips.map((ip) => `http://${ip}:${port}`);
    const hostnameUrl = `http://${hostname}:${port}`;
    const tenantId = req.user?.tenant_id || '';
    const connectedRealtimeClients = tenantId ? getTenantListenerCount(tenantId) : 0;

    res.json({
      data: {
        hostname,
        machineId: getHardwareMachineId(),
        port,
        hostBind,
        lanEnabled: hostBind === '0.0.0.0',
        offlineMode: process.env.OFFLINE_MODE === 'true',
        offlineEdition: process.env.OFFLINE_EDITION === 'true',
        cloudSyncDisabled: isCloudSyncDisabled(),
        ips,
        primaryUrl: urls[0] || `http://localhost:${port}`,
        urls,
        hostnameUrl,
        connectedRealtimeClients,
        backups: process.env.OFFLINE_MODE === 'true' ? listLocalBackups() : [],
        backupsDir: process.env.OFFLINE_MODE === 'true' ? getBackupsDir() : null,
        dbPath: process.env.OFFLINE_MODE === 'true' ? getDbPath() : null,
      },
    });
  })
);

/**
 * GET /api/network/backup — downloads a consistent snapshot of the local SQLite database.
 * Used both for manual Admin backup downloads and Auto LAN Mirror Backup on secondary PCs.
 */
router.get(
  '/backup',
  verifyJWT,
  requireRole('admin'),
  asyncHandler(async (_req: Request, res: Response) => {
    if (process.env.OFFLINE_MODE !== 'true') {
      throw badRequest('Local database backup is only available in Offline Desktop mode');
    }

    const buffer = exportDatabaseBuffer();
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const filename = `ccms-backup-${stamp}.db`;

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.send(buffer);
  })
);

/**
 * POST /api/network/restore — restores local SQLite database from a base64-encoded `.db` backup.
 * Admin-only, Offline Desktop mode only. Automatically snapshots current DB before swapping.
 */
router.post(
  '/restore',
  express.json({ limit: '50mb' }),
  verifyJWT,
  requireRole('admin'),
  asyncHandler(async (req: Request, res: Response) => {
    if (process.env.OFFLINE_MODE !== 'true') {
      throw badRequest('Local database restore is only available in Offline Desktop mode');
    }

    const fileBase64 = typeof req.body?.fileBase64 === 'string' ? req.body.fileBase64.trim() : '';
    if (!fileBase64) {
      throw badRequest('يرجى اختيار ملف النسخة الاحتياطية أولاً.');
    }

    const cleanedBase64 = fileBase64.includes(',') ? fileBase64.split(',').pop()! : fileBase64;
    const buffer = Buffer.from(cleanedBase64, 'base64');
    await restoreDatabaseFromBuffer(buffer);

    res.json({
      success: true,
      message: 'تمت استعادة النسخة الاحتياطية بنجاح.',
    });
  })
);

export default router;
