import type { DataService } from './api';
import { realService } from './real/realService';
import { localDb } from './localDb';
import { getApiBaseUrl, isLocalNetworkHost } from './http';
import type { Device, Session } from '../types';

function isLocalApiHost(): boolean {
  const base = getApiBaseUrl();
  if (!base) {
    return typeof window !== 'undefined' && isLocalNetworkHost(window.location.hostname);
  }
  try {
    return isLocalNetworkHost(new URL(base).hostname);
  } catch {
    return false;
  }
}

function shouldFallbackToIndexedDb(err: any): boolean {
  if (!err) return false;
  // HTTP responses (401, 402, 403, 404, 409, 500, etc.) are server errors, NOT offline disconnects
  if (err.response) return false;
  // NEVER silently serve stale IndexedDB data on request timeout (ECONNABORTED) or against
  // the local embedded Desktop/LAN Express server (SQLite IS already the offline source of truth).
  if (err.code === 'ECONNABORTED') return false;
  if (isLocalApiHost()) return false;
  return err.code === 'ERR_NETWORK' || (typeof navigator !== 'undefined' && navigator.onLine === false);
}

export const offlineFirstService: DataService = {
  ...realService,

  async listDevices() {
    try {
      const devices = await realService.listDevices();
      // Persist to IndexedDB in a single non-blocking background transaction
      void localDb.putMany('devices', devices, true).catch(() => {});
      return devices;
    } catch (err) {
      if (!shouldFallbackToIndexedDb(err)) throw err;
      return localDb.getAll<Device>('devices');
    }
  },

  async listSessions(filter, opts) {
    try {
      const sessions = await realService.listSessions(filter, opts);
      // Persist to IndexedDB in a single non-blocking background transaction.
      // When listing 'active' sessions, prune any stale cached 'active' rows so ghost sessions never linger.
      if (filter === 'active') {
        void localDb.reconcileActiveSessions(sessions).catch(() => {});
      } else {
        const toCache = sessions.length > 200 ? sessions.slice(0, 200) : sessions;
        void localDb.putMany('sessions', toCache, !filter && !opts?.limit).catch(() => {});
      }
      return sessions;
    } catch (err) {
      if (!shouldFallbackToIndexedDb(err)) throw err;
      const all = await localDb.getAll<Session>('sessions');
      if (!filter) return all;
      return all.filter((s) => s.status === filter);
    }
  },

  async startSession(payload) {
    const session = await realService.startSession(payload);
    void localDb.setItem('sessions', session).catch(() => {});
    return session;
  },

  async endSession(id, payload) {
    try {
      const res = await realService.endSession(id, payload);
      void Promise.all([
        localDb.setItem('sessions', res.session),
        localDb.setItem('invoices', res.invoice),
      ]).catch(() => {});
      return res;
    } catch (err: any) {
      if (err?.response?.data?.error?.code === 'SESSION_ENDED') {
        void localDb.markSessionEnded(id).catch(() => {});
      }
      throw err;
    }
  },

  async transferSession(id, payload) {
    const res = await realService.transferSession(id, payload);
    if (res?.session) {
      void localDb.setItem('sessions', res.session).catch(() => {});
    }
    return res;
  },
};
