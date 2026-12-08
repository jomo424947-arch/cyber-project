import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { forbidden, badRequest } from '../lib/errors';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';
import { DEFAULT_TENANT_SETTINGS, getTenantSettingsForTenant } from '../lib/tenant-settings';

/** GET /api/tenant-settings — returns the authenticated tenant's operational settings. */
export async function getTenantSettings(req: Request, res: Response) {
  const tenantId = req.user?.tenant_id;
  const settings = await getTenantSettingsForTenant(tenantId);
  res.json({ data: settings });
}

/** PUT /api/tenant-settings — admin-only update of per-tenant operational settings. */
export async function updateTenantSettings(req: Request, res: Response) {
  if (req.user?.role !== 'admin') {
    throw forbidden('فقط المدير يمكنه تعديل صلاحيات الموظفين في الإعدادات');
  }

  const tenantId = req.user.tenant_id;
  if (!tenantId) {
    throw badRequest('Missing tenant scope');
  }

  const { staff_can_adjust_invoice, staff_can_round_invoice } = req.body as {
    staff_can_adjust_invoice?: boolean;
    staff_can_round_invoice?: boolean;
  };

  if (staff_can_adjust_invoice === undefined && staff_can_round_invoice === undefined) {
    throw badRequest('At least one setting field must be provided');
  }

  const current = await getTenantSettingsForTenant(tenantId);
  const nextAdjust =
    staff_can_adjust_invoice !== undefined ? Boolean(staff_can_adjust_invoice) : current.staff_can_adjust_invoice;
  const nextRound =
    staff_can_round_invoice !== undefined ? Boolean(staff_can_round_invoice) : current.staff_can_round_invoice;

  const nowIso = new Date().toISOString();

  // Check-then-update-or-insert so both Cloud Supabase and local SQLite (local-db.ts) work identically
  const { data: existing, error: lookupErr } = await supabase
    .from('tenant_settings')
    .select('id')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (lookupErr) throw lookupErr;

  let savedRow: any = null;

  if (existing) {
    const { data: updated, error: updErr } = await supabase
      .from('tenant_settings')
      .update({
        staff_can_adjust_invoice: nextAdjust,
        staff_can_round_invoice: nextRound,
        updated_by: req.user.id,
        updated_at: nowIso,
      })
      .eq('tenant_id', tenantId)
      .select('staff_can_adjust_invoice, staff_can_round_invoice, updated_at')
      .single();

    if (updErr) throw updErr;
    savedRow = updated;
  } else {
    const { data: inserted, error: insErr } = await supabase
      .from('tenant_settings')
      .insert({
        id: tenantId,
        tenant_id: tenantId,
        staff_can_adjust_invoice: nextAdjust,
        staff_can_round_invoice: nextRound,
        updated_by: req.user.id,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('staff_can_adjust_invoice, staff_can_round_invoice, updated_at')
      .single();

    if (insErr) {
      // Handle race condition where another request inserted concurrently
      if ((insErr as any).code === '23505') {
        const { data: retried, error: retryErr } = await supabase
          .from('tenant_settings')
          .update({
            staff_can_adjust_invoice: nextAdjust,
            staff_can_round_invoice: nextRound,
            updated_by: req.user.id,
            updated_at: nowIso,
          })
          .eq('tenant_id', tenantId)
          .select('staff_can_adjust_invoice, staff_can_round_invoice, updated_at')
          .single();
        if (retryErr) throw retryErr;
        savedRow = retried;
      } else {
        throw insErr;
      }
    } else {
      savedRow = inserted;
    }
  }

  emitTenantEvent(tenantId, 'session.updated', { action: 'tenant_settings_updated' });
  triggerImmediateSync();

  res.json({
    data: {
      staff_can_adjust_invoice:
        savedRow?.staff_can_adjust_invoice === undefined || savedRow?.staff_can_adjust_invoice === null
          ? nextAdjust
          : Boolean(savedRow.staff_can_adjust_invoice),
      staff_can_round_invoice:
        savedRow?.staff_can_round_invoice === undefined || savedRow?.staff_can_round_invoice === null
          ? nextRound
          : Boolean(savedRow.staff_can_round_invoice),
      updated_at: savedRow?.updated_at ?? nowIso,
    },
  });
}
