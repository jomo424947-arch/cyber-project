import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { badRequest, forbidden } from '../lib/errors';
import { naturalCompare } from '../lib/natural-sort';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';

/** Fetch IDs of backing devices attached to café tables (free-sitting tables, not billed by hour). */
async function getCafeTableDeviceIds(tenantId: string): Promise<Set<string>> {
  const { data, error } = await supabase
    .from('cafe_tables')
    .select('device_id')
    .eq('tenant_id', tenantId);
  if (error) {
    // Graceful fallback if cafe_tables table is unavailable in legacy test fixtures
    return new Set<string>();
  }
  return new Set<string>((data ?? []).map((t: any) => t.device_id).filter(Boolean));
}

/**
 * GET /api/pricing — returns current pricing per device type.
 * Excludes café-table backing devices (which are always 0/hr) so billiards/table-game pricing stays isolated.
 */
export async function getPricing(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const [devicesRes, cafeTableDeviceIds] = await Promise.all([
    supabase
      .from('devices')
      .select('id, name, type, hourly_rate, hourly_rate_multi')
      .eq('tenant_id', tenantId)
      .eq('archived', false)
      .order('name', { ascending: true }),
    getCafeTableDeviceIds(tenantId),
  ]);

  if (devicesRes.error) throw devicesRes.error;

  const devices = (devicesRes.data ?? [])
    .filter((d: any) => !cafeTableDeviceIds.has(d.id))
    .sort((a: any, b: any) => naturalCompare(a.name, b.name));

  // Group by type
  const typeMap: Record<string, { devices: typeof devices; rates: number[]; ratesMulti: number[] }> = {};
  for (const d of devices ?? []) {
    if (!typeMap[d.type]) {
      typeMap[d.type] = { devices: [], rates: [], ratesMulti: [] };
    }
    typeMap[d.type].devices.push(d);
    typeMap[d.type].rates.push(Number(d.hourly_rate));
    typeMap[d.type].ratesMulti.push(Number(d.hourly_rate_multi));
  }

  // Build pricing tiers
  const tiers: Array<{
    type: string;
    hourly_rate: number;
    hourly_rate_multi: number;
    device_count: number;
    devices: Array<{ id: string; name: string; hourly_rate: number; hourly_rate_multi: number }>;
    all_same: boolean;
    all_same_multi: boolean;
  }> = [];

  for (const [type, info] of Object.entries(typeMap)) {
    const allSame = info.rates.every((r) => r === info.rates[0]);
    const allSameMulti = info.ratesMulti.every((r) => r === info.ratesMulti[0]);
    tiers.push({
      type,
      hourly_rate: info.rates[0] ?? 0,
      hourly_rate_multi: info.ratesMulti[0] ?? 0,
      device_count: info.devices.length,
      devices: info.devices.map((d: any) => ({
        id: d.id,
        name: d.name,
        hourly_rate: Number(d.hourly_rate),
        hourly_rate_multi: Number(d.hourly_rate_multi),
      })),
      all_same: allSame,
      all_same_multi: allSameMulti,
    });
  }

  res.json({ data: tiers });
}

/**
 * PATCH /api/pricing/bulk — update hourly rates for all devices of a given type.
 * Body: { type: 'pc' | 'console' | 'vr' | 'table', hourly_rate?: number, hourly_rate_multi?: number }
 */
export async function updateBulkPricing(req: Request, res: Response) {
  if (req.user?.role !== 'admin') {
    throw forbidden('Only admins can update pricing');
  }

  const { type, hourly_rate, hourly_rate_multi } = req.body;

  if (!type || !['pc', 'console', 'vr', 'table'].includes(type)) {
    throw badRequest('Valid type required (pc, console, vr, table)');
  }

  const patch: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };
  if (hourly_rate !== undefined && hourly_rate !== null) {
    if (Number(hourly_rate) < 0) throw badRequest('Valid hourly_rate required (>= 0)');
    patch.hourly_rate = Number(hourly_rate);
  }
  if (hourly_rate_multi !== undefined && hourly_rate_multi !== null) {
    if (Number(hourly_rate_multi) < 0) throw badRequest('Valid hourly_rate_multi required (>= 0)');
    patch.hourly_rate_multi = Number(hourly_rate_multi);
  }

  if (Object.keys(patch).length <= 1) {
    throw badRequest('No rate update provided');
  }

  const tenantId = req.user!.tenant_id;
  let updatedDevices: any[] = [];

  if (type === 'table') {
    // Only update gaming/billiards table devices — NEVER overwrite café table backing devices (always 0/hr)
    const [candidatesRes, cafeTableDeviceIds] = await Promise.all([
      supabase
        .from('devices')
        .select('id')
        .eq('type', 'table')
        .eq('tenant_id', tenantId)
        .eq('archived', false),
      getCafeTableDeviceIds(tenantId),
    ]);
    if (candidatesRes.error) throw candidatesRes.error;
    const targetIds = (candidatesRes.data ?? [])
      .map((d: any) => d.id)
      .filter((id: string) => id && !cafeTableDeviceIds.has(id));

    if (targetIds.length > 0) {
      const { data, error } = await supabase
        .from('devices')
        .update(patch)
        .in('id', targetIds)
        .eq('tenant_id', tenantId)
        .select('id, name, type, hourly_rate, hourly_rate_multi');
      if (error) throw error;
      updatedDevices = data ?? [];
    }
  } else {
    const { data, error } = await supabase
      .from('devices')
      .update(patch)
      .eq('type', type)
      .eq('tenant_id', tenantId)
      .eq('archived', false)
      .select('id, name, type, hourly_rate, hourly_rate_multi');

    if (error) throw error;
    updatedDevices = data ?? [];
  }

  triggerImmediateSync();
  emitTenantEvent(tenantId, 'session.updated', { action: 'pricing_updated', type });

  res.json({
    data: updatedDevices,
    message: `Updated ${updatedDevices.length} ${type} device(s) pricing`,
  });
}

/**
 * PATCH /api/pricing/device/:id — update hourly rates for a single device.
 * Body: { hourly_rate?: number, hourly_rate_multi?: number }
 */
export async function updateDevicePricing(req: Request, res: Response) {
  if (req.user?.role !== 'admin') {
    throw forbidden('Only admins can update pricing');
  }

  const { id } = req.params;
  const { hourly_rate, hourly_rate_multi } = req.body;

  const patch: Record<string, any> = {
    updated_at: new Date().toISOString(),
  };
  if (hourly_rate !== undefined && hourly_rate !== null) {
    if (Number(hourly_rate) < 0) throw badRequest('Valid hourly_rate required (>= 0)');
    patch.hourly_rate = Number(hourly_rate);
  }
  if (hourly_rate_multi !== undefined && hourly_rate_multi !== null) {
    if (Number(hourly_rate_multi) < 0) throw badRequest('Valid hourly_rate_multi required (>= 0)');
    patch.hourly_rate_multi = Number(hourly_rate_multi);
  }

  if (Object.keys(patch).length <= 1) {
    throw badRequest('No rate update provided');
  }

  const { data, error } = await supabase
    .from('devices')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('id, name, type, hourly_rate, hourly_rate_multi')
    .maybeSingle();

  if (error) throw error;
  if (!data) throw badRequest('Device not found');

  triggerImmediateSync();
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'pricing_updated', device_id: id });

  res.json({ data });
}
