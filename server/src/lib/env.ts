import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

let _loaded = false;

/**
 * Loads server environment variables strictly from the server package's own
 * `.env` file (`server/.env` in dev/production, or `electron/server/.env` when
 * packaged in Electron).
 *
 * SECURITY / RELIABILITY:
 * - NEVER reads workspace root `.env` (`../../.env` from `server/`) so stale
 *   root-level credentials can never silently shadow `server/.env`.
 * - Skips auto-loading `.env` files during automated Vitest runs so tests
 *   never accidentally connect to real production Supabase or SMTP credentials.
 */
export function loadServerEnv(): void {
  if (_loaded) return;
  _loaded = true;

  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
    return;
  }

  // Candidate 1: packaged Electron layout (`electron/server/lib/env.js` -> `electron/server/.env`)
  // Candidate 2: standard server layout (`server/src/lib/env.ts` or `server/dist/lib/env.js` -> `server/.env`)
  const candidates = [
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '../../.env'),
  ];

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
      return;
    }
  }
}

/**
 * Feature flag controlling V2 license enforcement (read-only expiry guard,
 * offline-window check, clock-rollback detection, and V2 rate limiters).
 *
 * Defaults strictly to FALSE so existing customers experience zero behavioral
 * change until explicitly enabled in production.
 */
export function isLicenseEnforcementV2Enabled(): boolean {
  return process.env.LICENSE_ENFORCEMENT_V2 === 'true';
}
