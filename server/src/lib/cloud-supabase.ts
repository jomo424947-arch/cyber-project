import { createClient, SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import path from 'path';
import WebSocket from 'ws';

// Load env variables
dotenv.config();
dotenv.config({ path: path.join(__dirname, '.env') }); // same directory
dotenv.config({ path: path.join(__dirname, '../.env') }); // parent directory (server/.env or electron/server/.env)
dotenv.config({ path: path.join(__dirname, '../../.env') }); // server/dist/lib/.env
dotenv.config({ path: path.join(__dirname, '../../../.env') });

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

export const cloudSupabase: SupabaseClient | null = url && serviceKey
  ? createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { transport: WebSocket as any },
    })
  : null;

/**
 * Creates a fresh, throw-away Supabase client for end-user auth operations
 * (signInWithPassword, verifyOtp, refreshSession, updateUser, OAuth).
 *
 * IMPORTANT: Never call session-creating auth methods on the shared
 * `cloudSupabase` service-role client. supabase-js keeps the resulting user
 * session in memory and then sends the USER's JWT instead of the service-role
 * key on every subsequent query — which makes RLS apply to the backend and
 * breaks Super Admin features (tenant listing / registration).
 */
export function createCloudAuthClient(): SupabaseClient | null {
  if (!url) return null;
  const key = process.env.SUPABASE_ANON_KEY || serviceKey;
  if (!key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

if (!cloudSupabase) {
  console.warn(
    '[sync] Supabase cloud credentials not set. Sync engine will run in offline-only mode.'
  );
}
