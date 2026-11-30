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
      try {
        await localDb.clearStore('devices');
        for (const device of devices) {
          await localDb.setItem('devices', device);
        }
      } catch {
        // Ignore IndexedDB cache errors
      }
      return devices;
    } catch (err) {
      if (!isNetworkFailure(err)) throw err;
      return localDb.getAll<Device>('devices');
    }
  },

  async listSessions(filter) {
    try {
      const sessions = await realService.listSessions(filter);
      try {
        if (!filter) {
          await localDb.clearStore('sessions');
        }
        for (const session of sessions) {
          await localDb.setItem('sessions', session);
        }
      } catch {
        // Ignore IndexedDB cache errors
      }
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
    try {
      await localDb.setItem('sessions', session);
    } catch {
      // Ignore cache write errors
    }
    return session;
  },

  async endSession(id, payload) {
    const res = await realService.endSession(id, payload);
    try {
      await localDb.setItem('sessions', res.session);
      await localDb.setItem('invoices', res.invoice);
    } catch {
      // Ignore cache write errors
    }
    return res;
  },

  async transferSession(id, payload) {
    const res = await realService.transferSession(id, payload);
    if (res?.session) {
      try {
        await localDb.setItem('sessions', res.session);
      } catch {
        // Ignore cache write errors
      }
    }
    return res;
  },
};
