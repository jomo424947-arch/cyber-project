import type { DataService } from './api';
import { realService } from './real/realService';
import { localDb } from './localDb';
import type { Device, Session } from '../types';

function isNetworkFailure(err: any): boolean {
  if (!err) return false;
  // HTTP responses (401, 402, 403, 404, 500, etc.) are server errors, NOT offline network failures
  if (err.response) return false;
  return err.code === 'ERR_NETWORK' || err.code === 'ECONNABORTED' || !err.response;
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
      if (!isNetworkFailure(err)) throw err;
      return localDb.getAll<Device>('devices');
    }
  },

  async listSessions(filter, opts) {
    try {
      const sessions = await realService.listSessions(filter, opts);
      // Persist to IndexedDB in a single non-blocking background transaction (cap cached history to 200 rows)
      const toCache = sessions.length > 200 ? sessions.slice(0, 200) : sessions;
      void localDb.putMany('sessions', toCache, !filter && !opts?.limit).catch(() => {});
      return sessions;
    } catch (err) {
      if (!isNetworkFailure(err)) throw err;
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
    const res = await realService.endSession(id, payload);
    void Promise.all([
      localDb.setItem('sessions', res.session),
      localDb.setItem('invoices', res.invoice),
    ]).catch(() => {});
    return res;
  },

  async transferSession(id, payload) {
    const res = await realService.transferSession(id, payload);
    if (res?.session) {
      void localDb.setItem('sessions', res.session).catch(() => {});
    }
    return res;
  },
};
