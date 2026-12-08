import { Request, Response } from 'express';
import crypto from 'crypto';
import { supabase } from '../lib/supabase';
import { cloudSupabase } from '../lib/cloud-supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { triggerImmediateSync, syncKitchenScopeNow } from '../lib/sync-engine';
import type { DbSession } from '../lib/types';
import { calculateSessionCost, calculateInvoiceAdjustments, type RoundingMode } from '../lib/billing';
import { getTenantSettingsForTenant } from '../lib/tenant-settings';
import { withSqliteTransaction } from '../lib/database';
import { getActiveShiftForUserOrTenant } from '../lib/shifts.helper';
import { assertPeriodNotClosed } from './monthly-closings.controller';
import { emitTenantEvent } from '../lib/realtime';
import { resolveDeviceLocation } from './kitchen-orders.controller';
import { recordFirstMilestone } from '../lib/activity-log';


/**
 * Business rule: actual minute billing (minBillingMinutes defaults to 0).
 */
const MIN_BILLING_MINUTES = 0;

/** GET /api/sessions — list all sessions (filter: active, ended; optional ?limit=N). */
export async function listSessions(req: Request, res: Response) {
  const { status, limit } = req.query as { status?: 'active' | 'ended'; limit?: string };

  let query = supabase
    .from('sessions')
    .select(
      '*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,email,username)'
    )
    .eq('tenant_id', req.user!.tenant_id)
    .order('started_at', { ascending: false });

  if (status === 'active' || status === 'ended') {
    query = query.eq('status', status);
  }

  const parsedLimit = limit ? parseInt(limit, 10) : NaN;
  if (!Number.isNaN(parsedLimit) && parsedLimit > 0 && parsedLimit <= 2000) {
    query = query.limit(parsedLimit);
  }

  const { data, error } = await query;
  if (error) throw error;

  const now = new Date();
  const sessions = (data ?? []).map((s: any) => {
    let liveOvertime = s.is_overtime;
    if (s.status === 'active' && s.session_type === 'fixed' && s.scheduled_end) {
      const graceMs = (s.grace_period_minutes || 0) * 60000;
      const scheduledEndTime = new Date(s.scheduled_end).getTime();
      liveOvertime = now.getTime() > (scheduledEndTime + graceMs);
    }
    return {
      ...s,
      is_overtime: liveOvertime,
    };
  });

  res.json({ data: sessions as unknown as DbSession[] });
}

/** POST /api/sessions/start — start a session, set device to in_use. */
export async function startSession(req: Request, res: Response) {
  const {
    device_id,
    customer_id,
    customer_username,
    customer_name,
    customer_phone,
    session_type = 'open',
    play_mode = 'single',
    started_at,
    scheduled_end,
    hourly_rate_override,
    grace_period_minutes = 0
  } = req.body;

  // 0. Verify staff has an active shift before starting any session (user shift or tenant shift)
  const activeShift = await getActiveShiftForUserOrTenant(supabase, req.user!.id, req.user!.tenant_id, 'id');

  if (!activeShift) {
    throw badRequest('لا يمكنك بدء جلسة بدون وجود وردية مفتوحة. يرجى بدء الوردية أولاً من صفحة الورديات.', 'NO_ACTIVE_SHIFT');
  }

  // 1. Resolve / create the customer.
  let finalCustomerId = customer_id as string | null;

  if (!finalCustomerId && customer_username) {
    // Search customer by username
    const { data: customerRow, error: cFetchErr } = await supabase
      .from('customers')
      .select('id')
      .eq('username', customer_username)
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();

    if (cFetchErr) throw cFetchErr;

    if (customerRow) {
      finalCustomerId = customerRow.id;
    } else {
      // Create new customer with username
      const { data: newCustomer, error: cInsErr } = await supabase
        .from('customers')
        .insert({
          username: customer_username,
          name: customer_name || customer_username,
          phone: customer_phone ?? null,
          tenant_id: req.user!.tenant_id
        })
        .select('id')
        .single();
      if (cInsErr) {
        // Handle race condition: another request created this username concurrently.
        if ((cInsErr as any).code === '23505') {
          throw conflict('A customer with that username already exists', 'CUSTOMER_USERNAME_CONFLICT');
        }
        throw cInsErr;
      }
      finalCustomerId = newCustomer.id;
    }
  } else if (!finalCustomerId) {
    // Make customer_name optional: fallback to 'Walk-in' if empty or not provided
    const nameToUse = (customer_name && customer_name.trim()) ? customer_name.trim() : 'Walk-in';
    const cleanName = nameToUse.replace(/[^a-zA-Z0-9_]/g, '');
    const cleanPrefix = cleanName || 'walkin';
    const uniqueSuffix = crypto.randomBytes(3).toString('hex');
    const generatedUsername = `${cleanPrefix}_${uniqueSuffix}`.toLowerCase().substring(0, 30);

    const { data: newCustomer, error: cErr } = await supabase
      .from('customers')
      .insert({
        username: generatedUsername,
        name: nameToUse,
        phone: customer_phone ?? null,
        tenant_id: req.user!.tenant_id
      })
      .select('id')
      .single();
    if (cErr) throw cErr;
    finalCustomerId = newCustomer.id;
  }

  if (!finalCustomerId) throw badRequest('A customer is required');

  // 2. Verify the device exists and is startable.
  const { data: device, error: dErr } = await supabase
    .from('devices')
    .select('id, status, hourly_rate, hourly_rate_multi')
    .eq('id', device_id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();
  if (dErr) throw dErr;
  if (!device) throw notFound('Device not found');

  // 3. Guard against an already-active session for this device with auto-self-healing if stranded
  const { data: existing } = await supabase
    .from('sessions')
    .select('id')
    .eq('device_id', device_id)
    .eq('status', 'active')
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (existing) {
    throw conflict('Device already has an active session', 'SESSION_ACTIVE');
  }

  if (device.status === 'in_use') {
    // Self-healing: device was stranded in 'in_use' without an active session
    console.warn(`[startSession] Device ${device_id} was marked in_use without active session. Auto-healing to available.`);
    await supabase
      .from('devices')
      .update({ status: 'available' })
      .eq('id', device_id)
      .eq('tenant_id', req.user!.tenant_id);
  }

  if (device.status === 'offline') throw conflict('Device is offline', 'DEVICE_OFFLINE');

  // Select rate based on play mode
  const deviceBaseRate = play_mode === 'multiplayer' ? Number(device.hourly_rate_multi) : Number(device.hourly_rate);

  // Authorization check on hourly rate override.
  let finalOverride: number | null = null;
  if (hourly_rate_override !== undefined && hourly_rate_override !== null) {
    const overrideNum = Number(hourly_rate_override);
    if (overrideNum !== deviceBaseRate) {
      if (req.user?.role !== 'admin') {
        throw forbidden('Only admins can override the hourly rate');
      }
      finalOverride = overrideNum;
    }
  }

  // 4. Validate time bounds.
  const now = new Date();
  const sessionStart = started_at ? new Date(started_at) : now;

  if (sessionStart.getTime() > now.getTime() + 10000) { // allow 10s skew
    throw badRequest('Start time cannot be in the future');
  }

  const isBackdated = started_at && (now.getTime() - sessionStart.getTime() > 60000);
  if (isBackdated) {
    if (req.user?.role !== 'admin') {
      throw forbidden('Only admins can backdate session start times');
    }
    if (now.getTime() - sessionStart.getTime() > 30 * 86400000) {
      throw badRequest('Session start time cannot be backdated by more than 30 days');
    }
  }

  await assertPeriodNotClosed(req.user!.tenant_id, sessionStart);

  if (session_type === 'fixed') {
    if (!scheduled_end) {
      throw badRequest('Scheduled end is required for fixed-duration sessions');
    }
    const sessionEnd = new Date(scheduled_end);
    if (sessionEnd.getTime() <= sessionStart.getTime()) {
      throw badRequest('Scheduled end must be after started_at');
    }
  }

  // 5. Create the session.
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .insert({
      device_id,
      customer_id: finalCustomerId,
      session_type,
      play_mode,
      started_at: sessionStart.toISOString(),
      scheduled_end: session_type === 'fixed' ? new Date(scheduled_end).toISOString() : null,
      hourly_rate_override: finalOverride,
      grace_period_minutes: session_type === 'fixed' ? grace_period_minutes : 0,
      edited_start_at: !!isBackdated,
      status: 'active',
      created_by: req.user!.id,
      tenant_id: req.user!.tenant_id,
    })
    .select(
      '*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)'
    )
    .single();

  if (sErr) {
    if ((sErr as any).code === '23505') {
      throw conflict('Device already has an active session', 'SESSION_ACTIVE');
    }
    throw sErr;
  }

  // 6. Audit start backdating if applicable
  if (isBackdated) {
    const { error: auditErr } = await supabase
      .from('session_audit_log')
      .insert({
        session_id: session.id,
        edited_by: req.user!.id,
        field_changed: 'started_at',
        old_value: null,
        new_value: sessionStart.toISOString(),
      });
    if (auditErr) {
      console.error('[audit] failed to insert start backdate log:', auditErr.message);
    }
  }

  // 7. Flip the device to in_use.
  const { error: updErr } = await supabase
    .from('devices')
    .update({ status: 'in_use' })
    .eq('id', device_id)
    .eq('tenant_id', req.user!.tenant_id);
  if (updErr) throw updErr;

  res.status(201).json({ data: session as unknown as DbSession });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'started',
    session_id: session.id,
    device_id,
  });
  void recordFirstMilestone(
    req.user!.tenant_id,
    req.user!.id,
    'first_session_created',
    { session_id: session.id, device_id },
    req
  );
  triggerImmediateSync();
}

/** PATCH /api/sessions/:id — edit an active session. */
export async function editSession(req: Request, res: Response) {
  const { id } = req.params;
  const { started_at, scheduled_end, hourly_rate_override, grace_period_minutes } = req.body;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi)')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw badRequest('Cannot edit an ended session');

  const updates: Record<string, any> = {};
  const auditEntries: any[] = [];

  if (started_at !== undefined) {
    const newStart = new Date(started_at);
    const oldStart = new Date(session.started_at);
    const nowTime = new Date().getTime();
    if (newStart.getTime() > nowTime + 10000) {
      throw badRequest('Start time cannot be in the future');
    }

    // THEFT / FRAUD PREVENTION:
    // Moving start time forward (e.g. 2:00 PM -> 3:00 PM) deletes played time and enables theft.
    if (newStart.getTime() > oldStart.getTime() + 1000) {
      throw badRequest('Start time cannot be moved forward to a later time than the original start time');
    }

    const backdateMs = nowTime - newStart.getTime();
    if (backdateMs > 30 * 86400000) {
      throw badRequest('Session start time cannot be backdated by more than 30 days');
    }

    const oldVal = session.started_at;
    const newVal = newStart.toISOString();
    if (oldVal !== newVal) {
      if (req.user?.role !== 'admin') {
        throw forbidden('Only admins can backdate session start times');
      }
      updates.started_at = newVal;
      updates.edited_start_at = true;
      auditEntries.push({
        session_id: id,
        edited_by: req.user!.id,
        field_changed: 'started_at',
        old_value: oldVal,
        new_value: newVal,
      });
    }
  }

  const currentStart = new Date(updates.started_at || session.started_at);

  if (scheduled_end !== undefined) {
    const newVal = scheduled_end ? new Date(scheduled_end).toISOString() : null;
    const oldVal = session.scheduled_end ? new Date(session.scheduled_end).toISOString() : null;
    if (oldVal !== newVal) {
      if (newVal && new Date(newVal).getTime() <= currentStart.getTime()) {
        throw badRequest('Scheduled end must be after started_at');
      }
      updates.scheduled_end = newVal;
      auditEntries.push({
        session_id: id,
        edited_by: req.user!.id,
        field_changed: 'scheduled_end',
        old_value: oldVal,
        new_value: newVal,
      });
    }
  }

  if (hourly_rate_override !== undefined) {
    const baseRate = session.play_mode === 'multiplayer' ? Number(session.device?.hourly_rate_multi) : Number(session.device?.hourly_rate);
    const deviceRate = session.device ? baseRate : 0;
    const newVal = hourly_rate_override !== null && hourly_rate_override !== undefined ? Number(hourly_rate_override) : null;
    const targetRate = newVal !== null ? newVal : deviceRate;

    if (targetRate !== deviceRate || (newVal !== null && req.user?.role !== 'admin')) {
      if (req.user?.role !== 'admin') {
        throw forbidden('Only admins can override the hourly rate');
      }
    }

    const oldVal = session.hourly_rate_override !== null ? Number(session.hourly_rate_override) : null;
    if (oldVal !== newVal) {
      updates.hourly_rate_override = newVal;
      auditEntries.push({
        session_id: id,
        edited_by: req.user!.id,
        field_changed: 'hourly_rate_override',
        old_value: oldVal !== null ? oldVal.toString() : null,
        new_value: newVal !== null ? newVal.toString() : null,
      });
    }
  }

  if (grace_period_minutes !== undefined) {
    const oldVal = Number(session.grace_period_minutes);
    const newVal = Number(grace_period_minutes);
    if (oldVal !== newVal) {
      updates.grace_period_minutes = newVal;
      auditEntries.push({
        session_id: id,
        edited_by: req.user!.id,
        field_changed: 'grace_period_minutes',
        old_value: oldVal.toString(),
        new_value: newVal.toString(),
      });
    }
  }

  if (Object.keys(updates).length > 0) {
    const { data: updated, error: updErr } = await supabase
      .from('sessions')
      .update(updates)
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
      .single();

    if (updErr) throw updErr;

    if (auditEntries.length > 0) {
      const { error: logErr } = await supabase
        .from('session_audit_log')
        .insert(auditEntries);
      if (logErr) {
        console.error('[audit] failed to insert audit logs:', logErr.message);
      }
    }

    res.json({ data: updated as unknown as DbSession });
    emitTenantEvent(req.user!.tenant_id, 'session.updated', {
      action: 'edited',
      session_id: id,
    });
    triggerImmediateSync();
  } else {
    const { data: current, error: fetchErr } = await supabase
      .from('sessions')
      .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .single();
    if (fetchErr) throw fetchErr;
    res.json({ data: current as unknown as DbSession });
  }
}

/** POST /api/sessions/:id/extend — add minutes to scheduled end. */
export async function extendSession(req: Request, res: Response) {
  const { id } = req.params;
  const { additional_minutes } = req.body;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw badRequest('Session already ended');
  if (session.session_type !== 'fixed') {
    throw badRequest('Only fixed-duration sessions can be extended');
  }
  if (!session.scheduled_end) {
    throw badRequest('Session does not have a scheduled end time');
  }

  const oldEnd = new Date(session.scheduled_end);
  const newEnd = new Date(oldEnd.getTime() + additional_minutes * 60000);

  const { data: updated, error: updErr } = await supabase
    .from('sessions')
    .update({ scheduled_end: newEnd.toISOString() })
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
    .single();

  if (updErr) throw updErr;

  const { error: logErr } = await supabase
    .from('session_audit_log')
    .insert({
      session_id: id,
      edited_by: req.user!.id,
      field_changed: 'scheduled_end',
      old_value: oldEnd.toISOString(),
      new_value: newEnd.toISOString(),
    });
  if (logErr) {
    console.error('[audit] failed to insert extension log:', logErr.message);
  }

  res.json({ data: updated as unknown as DbSession });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'extended',
    session_id: id,
  });
  triggerImmediateSync();
}

/** POST /api/sessions/:id/transfer — transfer an active session from one device/room to another, or switch play mode. */
export async function transferSession(req: Request, res: Response) {
  const { id } = req.params;
  const { target_device_id, play_mode, hourly_rate_override, session_type, scheduled_end, duration_minutes } = req.body;

  // 1. Fetch active session
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi)')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw conflict('Cannot transfer an ended session', 'SESSION_ENDED');
  if (session.is_paused) {
    throw badRequest('لا يمكن تحويل الجلسة وهي معلّقة (Paused). يرجى استئناف الجلسة أولاً قبل تحويلها.', 'SESSION_PAUSED');
  }

  const isSameDevice = !target_device_id || target_device_id === session.device_id;
  const newPlayMode = play_mode || session.play_mode;
  const isChangingSessionType = Boolean(session_type && session_type !== session.session_type);
  const isChangingDuration = Boolean(duration_minutes !== undefined || scheduled_end !== undefined);

  if (isSameDevice && newPlayMode === session.play_mode && hourly_rate_override === undefined && !isChangingSessionType && !isChangingDuration) {
    throw badRequest('لم يتم تغيير الجهاز أو نمط اللعب أو مدة الجلسة');
  }

  let targetDevice = session.device;

  // 2. Fetch target device if transferring to a different device
  if (!isSameDevice) {
    const { data: fetchedTargetDevice, error: tdErr } = await supabase
      .from('devices')
      .select('id, name, type, status, hourly_rate, hourly_rate_multi, archived')
      .eq('id', target_device_id)
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();

    if (tdErr) throw tdErr;
    if (!fetchedTargetDevice) throw notFound('Target device not found');
    if (fetchedTargetDevice.archived || fetchedTargetDevice.status === 'offline') {
      throw badRequest('الجهاز أو الغرفة الهدف غير متاحة (Offline)');
    }
    // Guard against an already-active session for target device
    const { data: existingTargetSession } = await supabase
      .from('sessions')
      .select('id')
      .eq('device_id', target_device_id)
      .eq('status', 'active')
      .eq('tenant_id', req.user!.tenant_id)
      .neq('id', id)
      .maybeSingle();

    if (existingTargetSession) {
      throw conflict('الجهاز الهدف لديه جلسة نشطة بالفعل', 'SESSION_ACTIVE');
    }

    // Self-healing check: if target device was stranded in 'in_use' without an active session
    if (fetchedTargetDevice.status === 'in_use' && !existingTargetSession) {
      console.warn(`[transferSession] Target device ${target_device_id} was marked in_use without active session (stale state). Self-healing to proceed.`);
    } else if (fetchedTargetDevice.status === 'in_use') {
      throw conflict('الجهاز أو الغرفة الهدف مشغولة حالياً بجلسة أخرى', 'DEVICE_BUSY');
    }

    targetDevice = fetchedTargetDevice;
  }

  // 3. Compute cost and duration for the segment on the current device / previous mode
  const now = new Date();
  const startedAt = new Date(session.started_at);
  const currentRate = session.play_mode === 'multiplayer'
    ? Number(session.device?.hourly_rate_multi ?? 0)
    : Number(session.device?.hourly_rate ?? 0);

  const effectiveRate = Number(
    session.hourly_rate_override !== undefined && session.hourly_rate_override !== null
      ? session.hourly_rate_override
      : currentRate
  );

  const elapsedSec = Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000));
  const rawMinutes = elapsedSec > 0 ? Math.max(1, Math.round(elapsedSec / 60)) : 0;
  const pausedMinutes = Number(session.total_paused_minutes || 0);
  const effectiveMinutes = Math.max(0, rawMinutes - pausedMinutes);
  const segmentCost = Math.round((effectiveMinutes / 60) * effectiveRate * 100) / 100;

  const destinationDeviceId = isSameDevice ? session.device_id : target_device_id;

  // Use serialized SQLite transaction (offline mode) to keep all writes atomic and avoid nested-BEGIN races
  const isOfflineMode = process.env.OFFLINE_MODE === 'true' || !cloudSupabase;

  let updatedSession: any = null;
  let transferRecord: any = null;

  const executeTransferWrites = async () => {
    // Concurrency guard: verify session was not ended or already switched by a simultaneous duplicate request
    const { data: latestSess } = await supabase
      .from('sessions')
      .select('id, status, device_id, play_mode, session_type, started_at')
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();

    if (!latestSess) throw notFound('Session not found');
    if (latestSess.status === 'ended') {
      throw conflict('Cannot transfer an ended session', 'SESSION_ENDED');
    }
    if (
      latestSess.started_at !== session.started_at ||
      latestSess.device_id !== session.device_id ||
      latestSess.play_mode !== session.play_mode
    ) {
      throw conflict('تم تحديث أو تحويل هذه الجلسة بالفعل، يرجى تحديث الشاشة.', 'SESSION_CONFLICT');
    }

    // 4. Free old device FIRST (if changing device) to satisfy uniqueness and clean state
    if (!isSameDevice) {
      const { error: freeOldErr } = await supabase
        .from('devices')
        .update({ status: 'available' })
        .eq('id', session.device_id)
        .eq('tenant_id', req.user!.tenant_id);

      if (freeOldErr) throw freeOldErr;
    }

    // 5. Update session: switch device_id, set started_at to now for new segment, update play_mode, session_type and scheduled_end
    const targetBaseRate = newPlayMode === 'multiplayer'
      ? Number(targetDevice?.hourly_rate_multi ?? 0)
      : Number(targetDevice?.hourly_rate ?? 0);

    if (hourly_rate_override !== undefined && hourly_rate_override !== null) {
      const overrideNum = Number(hourly_rate_override);
      if (overrideNum !== targetBaseRate && req.user?.role !== 'admin') {
        throw forbidden('Only admins can override the hourly rate');
      }
    }

    const newOverride = hourly_rate_override !== undefined
      ? hourly_rate_override
      : (session.hourly_rate_override ?? null);

    const newSessionType = session_type || session.session_type || 'open';
    let newScheduledEnd = session.scheduled_end;
    if (newSessionType === 'open') {
      newScheduledEnd = null;
    } else if (newSessionType === 'fixed') {
      if (duration_minutes) {
        newScheduledEnd = new Date(now.getTime() + Number(duration_minutes) * 60000).toISOString();
      } else if (scheduled_end) {
        newScheduledEnd = new Date(scheduled_end).toISOString();
      }
    }

    const { data: updatedSessionData, error: updErr } = await supabase
      .from('sessions')
      .update({
        device_id: destinationDeviceId,
        started_at: now.toISOString(),
        play_mode: newPlayMode,
        hourly_rate_override: newOverride,
        total_paused_minutes: 0,
        session_type: newSessionType,
        scheduled_end: newScheduledEnd,
      })
      .eq('id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
      .maybeSingle();

    if (updErr) throw updErr;
    if (!updatedSessionData) throw notFound('Failed to update session or session not found');
    updatedSession = updatedSessionData;

    // 6. Mark target device in_use (if changing device)
    if (!isSameDevice) {
      const { error: occupyTargetErr } = await supabase
        .from('devices')
        .update({ status: 'in_use' })
        .eq('id', destinationDeviceId)
        .eq('tenant_id', req.user!.tenant_id);

      if (occupyTargetErr) throw occupyTargetErr;
    }

    // 7. Save transfer segment record
    const { data: savedTransfer, error: trErr } = await supabase
      .from('session_transfers')
      .insert({
        session_id: id,
        from_device_id: session.device_id,
        to_device_id: destinationDeviceId,
        started_at: session.started_at,
        transferred_at: now.toISOString(),
        duration_minutes: effectiveMinutes,
        hourly_rate: effectiveRate,
        play_mode: session.play_mode,
        cost: segmentCost,
        transferred_by: req.user!.id,
        tenant_id: req.user!.tenant_id,
      })
      .select('*, from_device:devices!from_device_id(id,name,type), to_device:devices!to_device_id(id,name,type)')
      .maybeSingle();

    if (trErr) throw trErr;
    transferRecord = savedTransfer;

    // 8. Audit log
    const auditField = isSameDevice ? 'switch_play_mode' : 'transfer_device';
    const auditOldVal = isSameDevice
      ? `نمط ${session.play_mode === 'multiplayer' ? 'جماعي' : 'فردي'} (${rawMinutes} دقيقة - ${segmentCost} ج)`
      : `${session.device?.name ?? 'Device'} (${rawMinutes} دقيقة - ${segmentCost} ج)`;
    const auditNewVal = isSameDevice
      ? `نمط ${newPlayMode === 'multiplayer' ? 'جماعي' : 'فردي'}`
      : targetDevice?.name ?? 'Device';

    const { error: auditErr } = await supabase.from('session_audit_log').insert({
      session_id: id,
      edited_by: req.user!.id,
      field_changed: auditField,
      old_value: auditOldVal,
      new_value: auditNewVal,
    });
    if (auditErr) {
      console.warn('[transferSession] Failed to insert audit log:', auditErr.message);
    }
  };

  if (isOfflineMode) {
    await withSqliteTransaction(executeTransferWrites);
  } else {
    await executeTransferWrites();
  }
  triggerImmediateSync();

  // Update location_label on any open kitchen orders so kitchen & waiter see the new room/device
  try {
    const newLoc = await resolveDeviceLocation(req.user!.tenant_id, destinationDeviceId);
    await supabase
      .from('kitchen_orders')
      .update({ location_label: newLoc.label, updated_at: new Date().toISOString() })
      .eq('session_id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .in('status', ['pending', 'preparing', 'ready']);
  } catch {
    // Non-critical if kitchen_orders table isn't migrated yet
  }

  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'transferred',
    session_id: id,
    to_device_id: destinationDeviceId,
  });

  res.json({
    data: updatedSession as unknown as DbSession,
    transfer: transferRecord,
  });
}

/** GET /api/sessions/:id/transfers — list all transfer segments for a session. */
export async function listSessionTransfers(req: Request, res: Response) {
  const { id } = req.params;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  const { data, error } = await supabase
    .from('session_transfers')
    .select('*, from_device:devices!from_device_id(id,name,type), to_device:devices!to_device_id(id,name,type), transferrer:users(full_name)')
    .eq('session_id', id)
    .order('created_at', { ascending: true });

  if (error) {
    if (error.code === 'PGRST205' || error.message?.includes('does not exist')) {
      res.json({ data: [] });
      return;
    }
    throw error;
  }

  res.json({ data: data || [] });
}

/** POST /api/sessions/:id/end — end a session, compute duration + cost, generate invoice. */
export async function endSession(req: Request, res: Response) {
  // Packaged Desktop checkout guard: pull latest waiter/kitchen orders from Cloud (<=900ms, 0ms when live-synced or offline) before billing
  await syncKitchenScopeNow(900, { maxStaleMs: 8000, skipEmit: true });

  const { id } = req.params;
  const {
    payment_method = 'cash',
    mark_paid = false,
    ended_at,
    discount_type = 'none',
    discount_value = 0,
    service_fee = 0,
    service_rate = 0,
    rounding_mode = 'none',
    rounding_delta = 0,
    notes = null,
  } = req.body;

  // 1. Load the active session + device rate.
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi)')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();
  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw conflict('Session already ended', 'SESSION_ENDED');
  if (session.is_paused) {
    throw badRequest('Please resume the session before ending it', 'SESSION_PAUSED');
  }

  // 1b. Block ending a session if there are open kitchen orders (pending/preparing/ready)
  try {
    const { data: openKitchenOrders, error: koErr } = await supabase
      .from('kitchen_orders')
      .select('id, order_number, status, total_amount, location_label, created_at')
      .eq('session_id', id)
      .eq('tenant_id', req.user!.tenant_id)
      .in('status', ['pending', 'preparing', 'ready'])
      .order('created_at', { ascending: true });

    if (!koErr && openKitchenOrders && openKitchenOrders.length > 0) {
      throw conflict(
        'توجد طلبات مطبخ مفتوحة لهذه الجلسة. يرجى تسليمها وإضافتها للفاتورة أو إلغاؤها قبل إنهاء الجلسة.',
        'KITCHEN_ORDERS_PENDING',
        { pending_orders: openKitchenOrders }
      );
    }
  } catch (checkErr: any) {
    if (checkErr?.code === 'KITCHEN_ORDERS_PENDING') throw checkErr;
    // Ignore if kitchen_orders table doesn't exist yet on an unmigrated DB
    if (checkErr?.code !== 'PGRST205' && !/no such table|does not exist/i.test(checkErr?.message || '')) {
      console.warn('[sessions:endSession] Kitchen orders check warning:', checkErr?.message || checkErr);
    }
  }

  // 2. Compute duration and cost for current active segment
  const startedAt = new Date(session.started_at).getTime();
  const sessionEnd = ended_at ? new Date(ended_at) : new Date();

  let sessionEndMs = sessionEnd.getTime();
  if (sessionEndMs < startedAt) {
    // If within 65 minutes, clamp to startedAt to tolerate DST fallback or clock skew
    if (startedAt - sessionEndMs <= 65 * 60000) {
      sessionEndMs = startedAt;
    } else {
      throw badRequest('Session end time cannot be before start time');
    }
  }
  const effectiveSessionEnd = new Date(sessionEndMs);

  if (effectiveSessionEnd.getTime() > new Date().getTime() + 60000) {
    throw badRequest('Session end time cannot be in the future');
  }

  // Check backdate, adjustment, and rounding authorization BEFORE any DB writes
  const isEndBackdated = ended_at && (new Date().getTime() - effectiveSessionEnd.getTime() > 60000);
  if (isEndBackdated) {
    if (req.user?.role !== 'admin') {
      throw forbidden('Only admins can backdate session end times');
    }
    if (new Date().getTime() - effectiveSessionEnd.getTime() > 30 * 86400000) {
      throw badRequest('Session end time cannot be backdated by more than 30 days');
    }
  }

  const isAdmin = req.user?.role === 'admin';
  const isStaff = req.user?.role === 'staff';
  const hasDiscount = discount_type !== 'none' && Number(discount_value || 0) > 0;
  const hasServiceFee = Number(service_fee || 0) > 0 || Number(service_rate || 0) > 0;
  const normalizedRoundingMode: RoundingMode =
    rounding_mode === 'down' || rounding_mode === 'up' ? rounding_mode : 'none';
  const hasManualRoundingDelta = normalizedRoundingMode === 'none' && Number(rounding_delta || 0) !== 0;
  const hasRounding = normalizedRoundingMode !== 'none' || hasManualRoundingDelta;

  if (!isAdmin) {
    if (!isStaff) {
      if (hasDiscount || hasServiceFee) {
        throw forbidden('Only admins and authorized staff can apply discounts or service fees');
      }
      if (hasRounding) {
        throw forbidden('Only admins and authorized staff can round invoices');
      }
    } else if (hasDiscount || hasServiceFee || hasRounding) {
      const tenantSettings = await getTenantSettingsForTenant(req.user!.tenant_id);

      if ((hasDiscount || hasServiceFee) && !tenantSettings.staff_can_adjust_invoice) {
        throw forbidden(
          'غير مسموح للموظف بإضافة خصم أو رسوم خدمة على الفاتورة. يرجى مراجعة المدير لتفعيل هذه الصلاحية من الإعدادات.',
          'STAFF_ADJUSTMENT_FORBIDDEN'
        );
      }

      if (hasRounding) {
        if (!tenantSettings.staff_can_round_invoice) {
          throw forbidden(
            'غير مسموح للموظف بتقريب الفاتورة حالياً. يرجى مراجعة المدير لتفعيل صلاحية التقريب من الإعدادات.',
            'STAFF_ROUNDING_FORBIDDEN'
          );
        }
        if (hasManualRoundingDelta) {
          throw forbidden(
            'غير مسموح بتعديل قيمة التقريب يدوياً — استخدم أزرار التقريب لأقرب 5 فقط.',
            'STAFF_MANUAL_ROUNDING_FORBIDDEN'
          );
        }
      }
    }
  }

  await assertPeriodNotClosed(req.user!.tenant_id, effectiveSessionEnd);

  const deviceHourlyRate = session.play_mode === 'multiplayer'
    ? Number(session.device?.hourly_rate_multi ?? 0)
    : Number(session.device?.hourly_rate ?? 0);

  // Fetch prior transfer segments
  let previousTransfersCost = 0;
  let previousTransfersMinutes = 0;
  try {
    const { data: transfers, error: trErr } = await supabase
      .from('session_transfers')
      .select('cost, duration_minutes')
      .eq('session_id', id);

    if (!trErr && transfers) {
      previousTransfersCost = transfers.reduce((sum: number, t: any) => sum + Math.round(Number(t.cost || 0) * 100), 0) / 100;
      previousTransfersMinutes = transfers.reduce((sum: number, t: any) => sum + Number(t.duration_minutes || 0), 0);
    }
  } catch (trCatchErr) {
    console.warn('[session] Could not query session_transfers:', trCatchErr);
  }

  const {
    rawMinutes,
    pausedMinutes,
    effectiveMinutes,
    billedMinutes,
    baseCost,
    overtimeMinutes,
    isOvertime,
    overtimeCost,
    totalCost: currentSegmentCost,
  } = calculateSessionCost({
    startedAt: session.started_at,
    endedAt: effectiveSessionEnd,
    deviceHourlyRate,
    hourlyRateOverride: session.hourly_rate_override,
    sessionType: session.session_type,
    scheduledEnd: session.scheduled_end,
    gracePeriodMinutes: session.grace_period_minutes,
    overtimeRateMultiplier: Number(process.env.OVERTIME_RATE_MULTIPLIER || 1.0),
    pausedMinutes: Number(session.total_paused_minutes || 0),
    minBillingMinutes: 0,
  });

  const totalDeviceCost = Math.round((currentSegmentCost + previousTransfersCost) * 100) / 100;
  const totalBilledMinutes = billedMinutes + previousTransfersMinutes;

  // Fetch total café orders cost
  let cafeTotalCost = 0;
  const { data: orders, error: oErr } = await supabase
    .from('session_orders')
    .select('total_price')
    .eq('session_id', id);

  if (oErr) {
    if (oErr.code === 'PGRST205') {
      console.warn('[session] session_orders table does not exist. Defaulting cafe cost to 0.');
    } else {
      throw oErr;
    }
  } else {
    const sumCents = (orders ?? []).reduce((sum: number, ord: any) => sum + Math.round(Number(ord.total_price) * 100), 0);
    cafeTotalCost = sumCents / 100;
  }

  const rawSubtotal = Math.round((totalDeviceCost + cafeTotalCost) * 100) / 100;

  // Compute adjustments: Discount, Service Fee, and server-side Cash Rounding (nearest 5)
  const adj = calculateInvoiceAdjustments({
    subtotal: rawSubtotal,
    discountType: discount_type,
    discountValue: Number(discount_value || 0),
    serviceFee: Number(service_fee || 0),
    serviceRate: Number(service_rate || 0),
    roundingMode: normalizedRoundingMode,
    roundingDelta: normalizedRoundingMode === 'none' && isAdmin ? Number(rounding_delta || 0) : 0,
  });

  const finalTotalCost = adj.finalAmount;

  // Use serialized SQLite transaction (offline mode) to keep all writes atomic and prevent nested-BEGIN races.
  const isOfflineMode = process.env.OFFLINE_MODE === 'true' || !cloudSupabase;

  let ended: any = null;
  let invoice: any = null;
  let activeShiftId: string | null = null;
  let shiftRevenueIncremented = false;

  const executeEndWrites = async () => {
    // 3. End the session atomically.
    const { data: endedData, error: endErr } = await supabase
      .from('sessions')
      .update({
        ended_at: effectiveSessionEnd.toISOString(),
        duration_minutes: totalBilledMinutes,
        total_cost: finalTotalCost,
        status: 'ended',
        is_overtime: isOvertime,
        overtime_minutes: overtimeMinutes > 0 ? overtimeMinutes : null,
      })
      .eq('id', id)
      .eq('status', 'active')
      .eq('tenant_id', req.user!.tenant_id)
      .select(
        '*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)'
      )
      .maybeSingle();

    if (endErr) throw endErr;
    if (!endedData) throw conflict('Session already ended or not found', 'SESSION_ENDED');
    ended = endedData;

    // Pre-check if invoice already exists for this session to prevent collisions and avoid double-counting
    const { data: existingInv } = await supabase
      .from('invoices')
      .select('id, amount, paid')
      .eq('session_id', id)
      .maybeSingle();

    // If session was a fixed session already paid, and staff is closing it long after scheduled_end without custom end,
    // do not overwrite the paid amount with phantom overtime.
    let resolvedFinalCost = finalTotalCost;
    if (existingInv && existingInv.paid && session.session_type === 'fixed' && !ended_at) {
      resolvedFinalCost = Number(existingInv.amount);
    }

    // 4. Auto-generate an invoice linked to the staff's or branch's active shift if present.
    try {
      const activeShift = await getActiveShiftForUserOrTenant(supabase, req.user!.id, req.user!.tenant_id, 'id, total_revenue');

      if (activeShift) {
        activeShiftId = activeShift.id;
        const previouslyPaid = (existingInv && existingInv.paid) ? Number(existingInv.amount || 0) : 0;
        const deltaRevenue = mark_paid ? Math.max(0, resolvedFinalCost - previouslyPaid) : 0;

        if (deltaRevenue > 0) {
          const { error: revErr } = await supabase.rpc('increment_shift_revenue', {
            p_shift_id: activeShift.id,
            p_amount: deltaRevenue,
            p_tenant_id: req.user!.tenant_id,
          });
          if (revErr) {
            console.error('[sessions] Failed to increment shift revenue atomically:', revErr);
            throw revErr;
          }
          shiftRevenueIncremented = true;
        }
      }
    } catch (shiftErr) {
      console.error('[sessions] Failed to link active shift or update shift revenue:', shiftErr);
      throw shiftErr;
    }

    const finalPlayMode: 'single' | 'multiplayer' = session.play_mode === 'multiplayer' ? 'multiplayer' : 'single';
    const finalHourlyRate =
      session.hourly_rate_override !== null && session.hourly_rate_override !== undefined
        ? Number(session.hourly_rate_override)
        : deviceHourlyRate;

    const invoicePayload = {
      session_id: id,
      amount: finalTotalCost,
      subtotal: adj.subtotal,
      discount_amount: adj.discountAmount,
      discount_type,
      discount_value: Number(discount_value || 0),
      service_fee: adj.serviceFee,
      service_rate: Number(service_rate || 0),
      rounding_delta: adj.roundingDelta,
      final_play_mode: finalPlayMode,
      final_hourly_rate: finalHourlyRate,
      notes: notes ?? null,
      paid: !!mark_paid,
      payment_method,
      paid_at: mark_paid ? effectiveSessionEnd.toISOString() : null,
      shift_id: activeShiftId,
      created_by: req.user!.id,
      tenant_id: req.user!.tenant_id,
    };

    const persistInvoice = async (payload: Record<string, any>) => {
      if (existingInv) {
        return supabase
          .from('invoices')
          .update(payload)
          .eq('id', existingInv.id)
          .select('*')
          .single();
      }
      return supabase
        .from('invoices')
        .insert(payload)
        .select('*')
        .single();
    };

    let invRes = await persistInvoice(invoicePayload);
    if (invRes.error) {
      const errMsg = String(invRes.error.message || '');
      const errCode = String((invRes.error as any).code || '');
      if (errCode === 'PGRST204' || /final_play_mode|final_hourly_rate/i.test(errMsg)) {
        const { final_play_mode: _m, final_hourly_rate: _r, ...legacyPayload } = invoicePayload;
        invRes = await persistInvoice(legacyPayload);
      }
    }
    if (invRes.error) throw invRes.error;
    invoice = invRes.data;

    // 5. Audit end backdating if applicable
    if (isEndBackdated) {
      const { error: auditErr } = await supabase
        .from('session_audit_log')
        .insert({
          session_id: id,
          edited_by: req.user!.id,
          field_changed: 'ended_at',
          old_value: null,
          new_value: effectiveSessionEnd.toISOString(),
        });
      if (auditErr) {
        console.error('[audit] failed to insert end backdate log:', auditErr.message);
      }
    }

    // 6. Free the device (unless it was archived/deleted).
    const newDeviceStatus = session.device?.archived ? 'offline' : 'available';
    const { error: devErr } = await supabase
      .from('devices')
      .update({ status: newDeviceStatus })
      .eq('id', session.device_id)
      .eq('tenant_id', req.user!.tenant_id);
    if (devErr) throw devErr;
  };

  if (isOfflineMode) {
    await withSqliteTransaction(executeEndWrites);
  } else {
    try {
      await executeEndWrites();
    } catch (err) {
      // Cloud Mode Compensating Rollback:
      // Revert shift revenue increment if applied
      if (shiftRevenueIncremented && activeShiftId) {
        try {
          await supabase.rpc('increment_shift_revenue', {
            p_shift_id: activeShiftId,
            p_amount: -finalTotalCost,
            p_tenant_id: req.user!.tenant_id,
          });
        } catch (revRollbackErr: any) {
          console.error('[sessions] Failed to rollback shift revenue in cloud mode:', revRollbackErr?.message || revRollbackErr);
        }
      }
      // Revert session back to active
      if (ended) {
        try {
          await supabase
            .from('sessions')
            .update({
              ended_at: null,
              duration_minutes: null,
              total_cost: null,
              status: 'active',
              is_overtime: 0,
              overtime_minutes: null,
            })
            .eq('id', id)
            .eq('tenant_id', req.user!.tenant_id);
        } catch (sessionRollbackErr: any) {
          console.error('[sessions] Failed to rollback session status to active in cloud mode:', sessionRollbackErr?.message || sessionRollbackErr);
        }
      }
      throw err;
    }
  }

  res.json({
    data: ended as unknown as DbSession,
    invoice,
    billing: {
      raw_minutes: rawMinutes,
      paused_minutes: session.total_paused_minutes || 0,
      effective_minutes: effectiveMinutes,
      billed_minutes: totalBilledMinutes,
      device_cost: totalDeviceCost,
      current_segment_cost: currentSegmentCost,
      transfers_cost: previousTransfersCost,
      cafe_cost: cafeTotalCost,
      subtotal: adj.subtotal,
      discount_amount: adj.discountAmount,
      service_fee: adj.serviceFee,
      rounding_delta: adj.roundingDelta,
      total_cost: finalTotalCost,
      overtime_minutes: overtimeMinutes,
      overtime_cost: overtimeCost
    },
  });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'ended',
    session_id: id,
    device_id: session.device_id,
  });
  if (invoice?.id) {
    void recordFirstMilestone(
      req.user!.tenant_id,
      req.user!.id,
      'first_invoice_created',
      { invoice_id: invoice.id, session_id: id, amount: finalTotalCost },
      req
    );
  }
  triggerImmediateSync();
}

/** POST /api/sessions/:id/pause — pause an active session (excludes idle time from billing). */
export async function pauseSession(req: Request, res: Response) {
  const { id } = req.params;
  const { reason } = req.body as { reason?: string };

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id, status, is_paused')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw badRequest('Cannot pause an ended session');
  if (session.is_paused) throw conflict('Session is already paused', 'SESSION_ALREADY_PAUSED');

  // Server-generated timestamp ONLY — never accept a client-supplied paused_at.
  const pausedAt = new Date();

  const { data: pauseRow, error: pErr } = await supabase
    .from('session_pauses')
    .insert({
      session_id: id,
      tenant_id: req.user!.tenant_id,
      paused_at: pausedAt.toISOString(),
      paused_by: req.user!.id,
      reason: reason ?? null,
    })
    .select('*')
    .single();

  if (pErr) {
    if ((pErr as any).code === '23505') {
      throw conflict('Session is already paused', 'SESSION_ALREADY_PAUSED');
    }
    throw pErr;
  }

  const { data: updated, error: updErr } = await supabase
    .from('sessions')
    .update({ is_paused: true })
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
    .single();

  if (updErr) throw updErr;

  // Reuse the existing audit trail so it shows up in the "Logs" button automatically.
  await supabase.from('session_audit_log').insert({
    session_id: id,
    edited_by: req.user!.id,
    field_changed: 'paused_at',
    old_value: null,
    new_value: pausedAt.toISOString(),
  });

  res.json({ data: updated as unknown as DbSession, pause: pauseRow });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'paused',
    session_id: id,
  });
  triggerImmediateSync();
}

/** POST /api/sessions/:id/resume — resume a paused session. */
export async function resumeSession(req: Request, res: Response) {
  const { id } = req.params;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id, status, is_paused, total_paused_minutes')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') throw badRequest('Cannot resume an ended session');
  if (!session.is_paused) throw conflict('Session is not paused', 'SESSION_NOT_PAUSED');

  const { data: openPause, error: opErr } = await supabase
    .from('session_pauses')
    .select('*')
    .eq('session_id', id)
    .is('resumed_at', null)
    .maybeSingle();

  if (opErr) throw opErr;
  if (!openPause) throw conflict('No active pause found for this session', 'SESSION_NOT_PAUSED');

  // Server-generated timestamp ONLY.
  const resumedAt = new Date();
  const pausedAt = new Date(openPause.paused_at);
  const thisPauseMinutes = Math.max(0, Math.round((resumedAt.getTime() - pausedAt.getTime()) / 60000));

  const { error: closeErr } = await supabase
    .from('session_pauses')
    .update({ resumed_at: resumedAt.toISOString(), resumed_by: req.user!.id })
    .eq('id', openPause.id)
    .eq('tenant_id', req.user!.tenant_id);
  if (closeErr) throw closeErr;

  const newTotalPaused = Number(session.total_paused_minutes || 0) + thisPauseMinutes;

  const { data: updated, error: updErr } = await supabase
    .from('sessions')
    .update({ is_paused: false, total_paused_minutes: newTotalPaused })
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
    .single();
  if (updErr) throw updErr;

  await supabase.from('session_audit_log').insert({
    session_id: id,
    edited_by: req.user!.id,
    field_changed: 'resumed_at',
    old_value: openPause.paused_at,
    new_value: resumedAt.toISOString(),
  });

  res.json({ data: updated as unknown as DbSession });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', {
    action: 'resumed',
    session_id: id,
  });
  triggerImmediateSync();
}

/** GET /api/sessions/:id/pauses — list pause periods for a session (for the invoice breakdown). */
export async function listSessionPauses(req: Request, res: Response) {
  const { id } = req.params;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();
  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  const { data, error } = await supabase
    .from('session_pauses')
    .select('*')
    .eq('session_id', id)
    .order('paused_at', { ascending: true });
  if (error) throw error;

  res.json({ data: data || [] });
}

/** POST /api/sessions/:id/orders — add a café order to a session. */
export async function addSessionOrder(req: Request, res: Response) {
  const { id: sessionId } = req.params;
  const { product_id, quantity } = req.body;

  // 1. Verify session is active and belongs to current tenant
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id, status')
    .eq('id', sessionId)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') {
    throw badRequest('Cannot add café orders to an ended session');
  }

  // 2. Fetch product details for tenant
  const { data: product, error: pErr } = await supabase
    .from('products')
    .select('id, name, price, stock')
    .eq('id', product_id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (pErr) throw pErr;
  if (!product) throw notFound('Product not found');

  const requestedQty = Number(quantity);
  const unitPrice = Number(product.price);
  const totalPrice = Math.round(unitPrice * requestedQty * 100) / 100;

  // 3. Atomically decrement stock
  const { data: rpcRows, error: rpcErr } = await supabase.rpc('decrement_product_stock', {
    p_product_id: product_id,
    p_tenant_id: req.user!.tenant_id,
    p_qty: requestedQty,
  });

  if (rpcErr) throw rpcErr;
  const updatedProduct = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (!updatedProduct) {
    throw badRequest(`الكمية المتاحة بالمخزون للمنتج "${product.name}" غير كافية. المتاح حالياً: ${Number(product.stock ?? 0)}`);
  }

  // 4. Insert order
  const { data: order, error: insErr } = await supabase
    .from('session_orders')
    .insert({
      session_id: sessionId,
      product_id,
      quantity: requestedQty,
      unit_price: unitPrice,
      total_price: totalPrice,
    })
    .select('*, product:products(id,name,price,stock)')
    .single();

  if (insErr) throw insErr;

  // 5. Log stock decrement
  await supabase.from('product_stock_logs').insert({
    product_id,
    tenant_id: req.user!.tenant_id,
    actor_id: req.user!.id,
    change_type: 'sale',
    delta: -requestedQty,
    balance_after: updatedProduct.stock,
    reason: `Session order added to session`,
  });

  res.status(201).json({ data: order });
  triggerImmediateSync();
}

/** DELETE /api/sessions/:id/orders/:orderId — void/remove an order line from an active session. */
export async function voidSessionOrder(req: Request, res: Response) {
  const { id: sessionId, orderId } = req.params;

  // 1. Verify session exists, belongs to tenant, and is active
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id, status')
    .eq('id', sessionId)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');
  if (session.status === 'ended') {
    throw badRequest('Cannot void café orders from an ended session');
  }

  // 2. Fetch session order and product details
  const { data: order, error: oErr } = await supabase
    .from('session_orders')
    .select('*, product:products(id, name, stock)')
    .eq('id', orderId)
    .eq('session_id', sessionId)
    .maybeSingle();

  if (oErr) throw oErr;
  if (!order) throw notFound('Order line not found');

  const product = order.product;
  const restoredQty = Number(order.quantity || 0);

  // 3. Restore product stock atomically if product exists
  if (product && product.id) {
    const { data: rpcRows, error: stockErr } = await supabase.rpc('adjust_product_stock', {
      p_product_id: product.id,
      p_tenant_id: req.user!.tenant_id,
      p_delta: restoredQty,
    });

    if (stockErr) {
      console.error('[session] Failed to restore product stock on void:', stockErr.message);
      throw stockErr;
    }

    const updatedProduct = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
    const balanceAfter = updatedProduct?.stock ?? (Number(product.stock ?? 0) + restoredQty);

    // Log stock adjustment
    await supabase.from('product_stock_logs').insert({
      product_id: product.id,
      tenant_id: req.user!.tenant_id,
      actor_id: req.user!.id,
      change_type: 'void_order',
      delta: restoredQty,
      balance_after: balanceAfter,
      reason: `Voided order from session`,
    });
  }

  // 4. Delete the session order line
  const { error: delErr } = await supabase
    .from('session_orders')
    .delete()
    .eq('id', orderId);

  if (delErr) throw delErr;

  // 5. Log audit trail entry in session_audit_log
  await supabase.from('session_audit_log').insert({
    session_id: sessionId,
    edited_by: req.user!.id,
    field_changed: 'void_cafe_order',
    old_value: `${product?.name ?? 'Item'} x${restoredQty} (${order.total_price})`,
    new_value: 'voided',
  });

  res.json({ success: true, voided: order });
  triggerImmediateSync();
}

/** GET /api/sessions/:id/orders — list all café orders for a session. */
export async function listSessionOrders(req: Request, res: Response) {
  const { id: sessionId } = req.params;

  // Verify session belongs to tenant
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('id', sessionId)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  const { data: orders, error } = await supabase
    .from('session_orders')
    .select('*, product:products(id,name,price)')
    .eq('session_id', sessionId)
    .order('created_at', { ascending: true });

  if (error) throw error;
  res.json({ data: orders ?? [] });
}

/**
 * GET /api/sessions/:id/summary — per-session bill: time cost (incl. transfer
 * segments), café orders grouped by product, invoice adjustments and total.
 * For active sessions the time cost is computed live up to "now".
 */
export async function getSessionSummary(req: Request, res: Response) {
  // Packaged Desktop checkout guard: ensure delivered waiter orders appear on bill preview (<=900ms, 0ms when live-synced or offline)
  await syncKitchenScopeNow(900, { maxStaleMs: 8000, skipEmit: true });

  const { id } = req.params;
  const round2 = (n: number) => Math.round(n * 100) / 100;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('*, device:devices(id,name,type,hourly_rate,hourly_rate_multi), customer:customers(id,name,phone,username)')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();
  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  // Café orders (grouped by product)
  let orders: any[] = [];
  {
    const { data, error } = await supabase
      .from('session_orders')
      .select('*, product:products(id,name,price)')
      .eq('session_id', id)
      .order('created_at', { ascending: true });
    if (error && error.code !== 'PGRST205') throw error;
    orders = data ?? [];
  }
  const grouped = new Map<string, { product_id: string; name: string; quantity: number; unit_price: number; total: number }>();
  let cafeCents = 0;
  for (const o of orders) {
    const unit = Number(o.unit_price || 0);
    const key = `${o.product_id}|${unit}`;
    const lineCents = Math.round(Number(o.total_price || 0) * 100);
    cafeCents += lineCents;
    const existing = grouped.get(key);
    if (existing) {
      existing.quantity += Number(o.quantity || 0);
      existing.total = round2(existing.total + lineCents / 100);
    } else {
      grouped.set(key, {
        product_id: o.product_id,
        name: o.product?.name ?? '—',
        quantity: Number(o.quantity || 0),
        unit_price: unit,
        total: lineCents / 100,
      });
    }
  }
  const cafeCost = cafeCents / 100;

  // Transfer segments (previous devices)
  let transfers: any[] = [];
  {
    const { data, error } = await supabase
      .from('session_transfers')
      .select('*, from_device:devices!from_device_id(id,name,type), to_device:devices!to_device_id(id,name,type)')
      .eq('session_id', id)
      .order('created_at', { ascending: true });
    if (!error) transfers = data ?? [];
  }
  const transfersCost = Math.round(transfers.reduce((sum, t) => sum + Math.round(Number(t.cost || 0) * 100), 0)) / 100;
  const transfersMinutes = transfers.reduce((sum, t) => sum + Number(t.duration_minutes || 0), 0);

  const deviceHourlyRate = session.play_mode === 'multiplayer'
    ? Number(session.device?.hourly_rate_multi ?? 0)
    : Number(session.device?.hourly_rate ?? 0);
  const hourlyRate = session.hourly_rate_override !== null && session.hourly_rate_override !== undefined
    ? Number(session.hourly_rate_override)
    : deviceHourlyRate;

  // Invoice (ended sessions, or prepaid fixed sessions)
  const { data: invoice } = await supabase
    .from('invoices')
    .select('*')
    .eq('session_id', id)
    .maybeSingle();

  const finalPlayMode: 'single' | 'multiplayer' =
    session.status === 'ended' && (invoice?.final_play_mode === 'single' || invoice?.final_play_mode === 'multiplayer')
      ? invoice.final_play_mode
      : (session.play_mode === 'multiplayer' ? 'multiplayer' : 'single');
  const finalHourlyRate =
    session.status === 'ended' && invoice?.final_hourly_rate !== null && invoice?.final_hourly_rate !== undefined
      ? Number(invoice.final_hourly_rate)
      : hourlyRate;

  let timeCost: number;
  let currentSegmentMinutes: number;
  let currentSegmentCost: number;
  let pausedMinutes = Number(session.total_paused_minutes || 0);
  let totalMinutes: number;

  if (session.status === 'active') {
    // Include the currently-open pause (if any) so a paused session isn't billed for it
    if (session.is_paused) {
      const { data: openPause } = await supabase
        .from('session_pauses')
        .select('paused_at')
        .eq('session_id', id)
        .is('resumed_at', null)
        .order('paused_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (openPause?.paused_at) {
        pausedMinutes += Math.max(0, Math.round((Date.now() - new Date(openPause.paused_at).getTime()) / 60000));
      }
    }
    const nowDate = new Date();
    const startedMs = new Date(session.started_at).getTime();
    const live = calculateSessionCost({
      startedAt: session.started_at,
      endedAt: nowDate.getTime() < startedMs ? new Date(startedMs) : nowDate,
      deviceHourlyRate,
      hourlyRateOverride: session.hourly_rate_override,
      sessionType: session.session_type,
      scheduledEnd: session.scheduled_end,
      gracePeriodMinutes: session.grace_period_minutes,
      overtimeRateMultiplier: Number(process.env.OVERTIME_RATE_MULTIPLIER || 1.0),
      pausedMinutes,
      minBillingMinutes: MIN_BILLING_MINUTES,
    });
    currentSegmentMinutes = live.billedMinutes;
    currentSegmentCost = live.totalCost;
    timeCost = round2(currentSegmentCost + transfersCost);
    totalMinutes = currentSegmentMinutes + transfersMinutes;
  } else {
    // Ended: invoice.subtotal = device time cost + café cost (before discount/service/rounding)
    const subtotal = invoice?.subtotal !== null && invoice?.subtotal !== undefined
      ? Number(invoice.subtotal)
      : Number(session.total_cost || 0);
    timeCost = round2(Math.max(0, subtotal - cafeCost));
    totalMinutes = Number(session.duration_minutes || 0);
    currentSegmentMinutes = Math.max(0, totalMinutes - transfersMinutes);
    currentSegmentCost = round2(Math.max(0, timeCost - transfersCost));
  }

  const subtotal = round2(timeCost + cafeCost);
  const discountAmount = Number(invoice?.discount_amount || 0);
  const serviceFee = Number(invoice?.service_fee || 0);
  const roundingDelta = Number(invoice?.rounding_delta || 0);
  const total = session.status === 'active'
    ? subtotal
    : (invoice ? Number(invoice.amount) : Number(session.total_cost || 0));

  const segments = [
    ...transfers.map((t) => ({
      device_name: t.from_device?.name ?? '—',
      play_mode: (t.play_mode === 'multiplayer' ? 'multiplayer' : 'single') as 'single' | 'multiplayer',
      minutes: Number(t.duration_minutes || 0),
      hourly_rate: Number(t.hourly_rate || 0),
      cost: round2(Number(t.cost || 0)),
      started_at: t.started_at ?? null,
      ended_at: t.transferred_at ?? null,
    })),
    {
      device_name: session.device?.name ?? '—',
      play_mode: finalPlayMode,
      minutes: currentSegmentMinutes,
      hourly_rate: finalHourlyRate,
      cost: currentSegmentCost,
      started_at: session.started_at ?? null,
      ended_at: session.ended_at ?? null,
    },
  ];

  let singleMinutes = 0;
  let singleCents = 0;
  let singleCount = 0;
  let multiMinutes = 0;
  let multiCents = 0;
  let multiCount = 0;
  for (const seg of segments) {
    if (seg.play_mode === 'multiplayer') {
      multiMinutes += seg.minutes;
      multiCents += Math.round(seg.cost * 100);
      multiCount += 1;
    } else {
      singleMinutes += seg.minutes;
      singleCents += Math.round(seg.cost * 100);
      singleCount += 1;
    }
  }

  res.json({
    data: {
      session,
      time: {
        total_minutes: totalMinutes,
        paused_minutes: pausedMinutes,
        hourly_rate: finalHourlyRate,
        cost: timeCost,
        segments,
        mode_summary: {
          single: { minutes: singleMinutes, cost: singleCents / 100, segments_count: singleCount },
          multiplayer: { minutes: multiMinutes, cost: multiCents / 100, segments_count: multiCount },
        },
      },
      cafe: {
        cost: cafeCost,
        items: Array.from(grouped.values()),
      },
      invoice: invoice
        ? {
          id: invoice.id,
          paid: !!invoice.paid,
          payment_method: invoice.payment_method,
          notes: invoice.notes ?? null,
        }
        : null,
      subtotal,
      discount_amount: discountAmount,
      service_fee: serviceFee,
      rounding_delta: roundingDelta,
      total,
      is_live: session.status === 'active',
    },
  });
}

/** GET /api/sessions/:id/audit-logs — list audit trails for a session. */
export async function getSessionAuditLogs(req: Request, res: Response) {
  const { id } = req.params;

  // Verify session belongs to tenant
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  const { data, error } = await supabase
    .from('session_audit_log')
    .select('*, editor:users(full_name)')
    .eq('session_id', id)
    .order('edited_at', { ascending: false });

  if (error) throw error;
  res.json({ data: data || [] });
}

