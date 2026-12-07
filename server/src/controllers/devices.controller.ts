import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { cloudSupabase } from '../lib/cloud-supabase';
import { getDb } from '../lib/database';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { naturalCompare } from '../lib/natural-sort';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';
import type { DbDevice } from '../lib/types';

/** GET /api/devices — list all devices with current status. */
export async function listDevices(req: Request, res: Response) {
  const includeArchived = req.query.include_archived === 'true';

  let query = supabase
    .from('devices')
    .select('*')
    .eq('tenant_id', req.user!.tenant_id)
    .order('name', { ascending: true });

  if (!includeArchived) {
    query = query.eq('archived', false);
  }

  const { data, error } = await query;
  if (error) throw error;

  const devices = data ?? [];
  if (devices.length > 0) {
    const deviceIds = devices.map((d: any) => d.id);
    const historyMap = new Set<string>();
    const isOfflineMode = process.env.OFFLINE_MODE === 'true' || !cloudSupabase;
    let usedFastDistinct = false;

    if (isOfflineMode) {
      try {
        const db = getDb();
        // O(distinct devices) indexed scan instead of loading tens of thousands of historical session rows into JS
        const stmt = db.prepare(
          'SELECT DISTINCT device_id FROM sessions WHERE tenant_id = ? AND device_id IS NOT NULL'
        );
        stmt.bind([req.user!.tenant_id]);
        while (stmt.step()) {
          const row = stmt.getAsObject();
          if (row.device_id) historyMap.add(String(row.device_id));
        }
        stmt.free();
        usedFastDistinct = true;
      } catch {
        // Fallback below if DB not initialized (e.g. mocked unit tests)
      }
    }

    if (!usedFastDistinct) {
      const { data: sessionData, error: scError } = await supabase
        .from('sessions')
        .select('device_id')
        .in('device_id', deviceIds)
        .eq('tenant_id', req.user!.tenant_id);

      if (!scError && sessionData) {
        sessionData.forEach((s: any) => {
          historyMap.add(s.device_id);
        });
      }
    }

    const result = devices
      .map((d: any) => ({
        ...d,
        has_session_history: historyMap.has(d.id),
      }))
      .sort((a: any, b: any) => naturalCompare(a.name, b.name));
    res.json({ data: result });
    return;
  }

  res.json({ data: [] });
}

/** POST /api/devices — create a new device (admin only). */
export async function createDevice(req: Request, res: Response) {
  if (req.user?.role !== 'admin') {
    throw forbidden('Only admins can create devices');
  }
  const { name, type, hourly_rate, hourly_rate_multi, specs } = req.body;

  const { data, error } = await supabase
    .from('devices')
    .insert({
      name,
      type,
      hourly_rate,
      hourly_rate_multi: hourly_rate_multi ?? hourly_rate,
      specs: specs ?? null,
      status: 'available',
      tenant_id: req.user!.tenant_id,
    })
    .select()
    .single();

  if (error) {
    if (error.code === '23505') throw badRequest('A device with that name already exists');
    throw error;
  }
  triggerImmediateSync();
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'device_created', device_id: data?.id });
  res.status(201).json({ data: data as DbDevice });
}

/** PATCH /api/devices/:id — update device info or status. */
export async function updateDevice(req: Request, res: Response) {
  const { id } = req.params;
  const { name, type, status, hourly_rate, hourly_rate_multi, specs } = req.body;

  // Security: only admins can edit configuration details. Staff can only update status.
  if (req.user?.role !== 'admin') {
    if (name !== undefined || type !== undefined || hourly_rate !== undefined || hourly_rate_multi !== undefined || specs !== undefined) {
      throw forbidden('Only admins can update device settings');
    }
  }

  if (status === 'offline' || status === 'maintenance') {
    const { data: activeSess } = await supabase
      .from('sessions')
      .select('id')
      .eq('device_id', id)
      .eq('status', 'active')
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();

    if (activeSess) {
      throw badRequest(`Cannot set device status to '${status}' while an active session is in progress`);
    }
  }

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (name !== undefined) patch.name = name;
  if (type !== undefined) patch.type = type;
  if (status !== undefined) patch.status = status;
  if (hourly_rate !== undefined) patch.hourly_rate = hourly_rate;
  if (hourly_rate_multi !== undefined) patch.hourly_rate_multi = hourly_rate_multi;
  if (specs !== undefined) patch.specs = specs;

  const { data, error } = await supabase
    .from('devices')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select()
    .maybeSingle();

  if (error) throw error;
  if (!data) throw notFound('Device not found');
  triggerImmediateSync();
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'device_updated', device_id: id });
  res.json({ data: data as DbDevice });
}

/** DELETE /api/devices/:id — remove a device (admin only). */
export async function deleteDevice(req: Request, res: Response) {
  if (req.user?.role !== 'admin') {
    throw forbidden('Only admins can delete devices');
  }
  const { id } = req.params;

  // 1. Prevent deleting/archiving device while an active session is running
  const { data: activeSession } = await supabase
    .from('sessions')
    .select('id')
    .eq('device_id', id)
    .eq('status', 'active')
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (activeSession) {
    throw badRequest('Cannot delete or archive device while an active session is in progress. Please end the session first.');
  }

  // 2. Unlink any room pointing to this device (never delete the room itself)
  await supabase
    .from('rooms')
    .update({ device_id: null, updated_at: new Date().toISOString() })
    .eq('device_id', id)
    .eq('tenant_id', req.user!.tenant_id);

  // 3. Delete any reservations on this device
  await supabase
    .from('reservations')
    .delete()
    .eq('device_id', id)
    .eq('tenant_id', req.user!.tenant_id);

  // 4. Check if device has any session history
  const { data: sessions, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('device_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .limit(1);

  if (sErr) throw sErr;

  if (sessions && sessions.length > 0) {
    // Has history, archive instead of deleting
    const { error: updErr } = await supabase
      .from('devices')
      .update({ archived: true, status: 'offline', updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id);
    if (updErr) throw updErr;
    triggerImmediateSync();
    emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'device_archived', device_id: id });
    res.json({ message: 'Device archived', action: 'archived' });
  } else {
    // Zero history, permanent delete
    const { error, count } = await supabase
      .from('devices')
      .delete({ count: 'exact' })
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id);

    if (error) throw error;
    if (!count) throw notFound('Device not found');
    triggerImmediateSync();
    emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'device_deleted', device_id: id });
    res.json({ message: 'Device removed', action: 'deleted' });
  }
}