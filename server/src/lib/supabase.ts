import { createClient } from '@supabase/supabase-js';
import { localDb } from './local-db';
import WebSocket from 'ws';
import { loadServerEnv } from './env';

loadServerEnv();

const isOffline = process.env.OFFLINE_MODE === 'true';

const url = process.env.SUPABASE_URL || '';
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';

// Initialize the real Supabase client for cloud mode
const cloudClient = url && serviceKey
  ? createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { transport: WebSocket as any },
    })
  : null;

/**
 * Dynamically exports either the local SQLite query builder (localDb)
 * or the real Supabase Cloud client depending on the OFFLINE_MODE env variable.
 */
export const supabase = isOffline || !cloudClient
  ? (localDb as any)
  : cloudClient;

export { localDb };
