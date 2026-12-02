import crypto from 'crypto';
import os from 'os';
import { execSync } from 'child_process';

let _cachedMachineId: string | null = null;

/**
 * Normalizes a Machine ID string (strips `CCMS-` prefix, dashes, whitespace, uppercases)
 * so user input with or without hyphens matches reliably.
 */
export function normalizeMachineId(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .trim()
    .toUpperCase()
    .replace(/^CCMS[-_]?/, '')
    .replace(/[^A-F0-9]/g, '');
}

/** Formats a 16-char hex fingerprint into `CCMS-XXXX-XXXX-XXXX-XXXX`. */
export function formatMachineId(hex16: string): string {
  const clean = normalizeMachineId(hex16).slice(0, 16).padEnd(16, '0');
  return `CCMS-${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}-${clean.slice(12, 16)}`;
}

/** Reads the Windows Registry MachineGuid (stable per OS installation, not portable via folder copy). */
function readWindowsMachineGuid(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const output = execSync(
      'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
      { encoding: 'utf8', timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const match = output.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
    if (match && match[1]) {
      const guid = match[1].trim();
      if (guid.length >= 8) return guid;
    }
  } catch {
    // Fallback below if registry query is blocked
  }
  return null;
}

/**
 * Computes a deterministic, hardware-bound Machine ID for the local server host.
 *
 * Priority:
 * 1. Explicit `process.env.CCMS_MACHINE_ID` (injected by Electron main process or tests)
 * 2. Windows Registry `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`
 * 3. Deterministic host fingerprint (`hostname + platform + arch + primary MAC`)
 */
export function getHardwareMachineId(): string {
  // Always honor explicit override (critical for Electron injection and unit tests)
  if (process.env.CCMS_MACHINE_ID && process.env.CCMS_MACHINE_ID.trim()) {
    return formatMachineId(process.env.CCMS_MACHINE_ID);
  }

  if (_cachedMachineId) return _cachedMachineId;

  const winGuid = readWindowsMachineGuid();
  let seed: string;
  if (winGuid) {
    seed = `ccms:win-guid:${winGuid}:${os.arch()}`;
  } else {
    // Non-Windows or restricted fallback: stable host attributes + first non-internal MAC
    const ifaces = os.networkInterfaces();
    const macs: string[] = [];
    for (const entries of Object.values(ifaces)) {
      for (const e of entries ?? []) {
        if (!e.internal && e.mac && e.mac !== '00:00:00:00:00:00') {
          macs.push(e.mac.toLowerCase());
        }
      }
    }
    macs.sort();
    seed = `ccms:host:${os.hostname()}:${os.platform()}:${os.arch()}:${macs[0] || 'nomac'}`;
  }

  const hashHex = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16).toUpperCase();
  _cachedMachineId = formatMachineId(hashHex);
  return _cachedMachineId;
}

/** Clears in-memory cache (used in automated tests). */
export function resetCachedMachineId(): void {
  _cachedMachineId = null;
}
