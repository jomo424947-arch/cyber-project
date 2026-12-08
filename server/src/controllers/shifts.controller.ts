import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { notFound, badRequest, conflict, forbidden } from '../lib/errors';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';
import { assertPeriodNotClosed } from './monthly-closings.controller';
import type { DbShift, DbShiftExpense } from '../lib/types';

/** GET /api/shifts — List shifts with optional filters. */
export async function listShifts(req: Request, res: Response) {
  const { status, user_id } = req.query as { status?: 'active' | 'closed'; user_id?: string };

  let query = supabase
    .from('shifts')
    .select('*, user:users(id, email, full_name)')
    .eq('tenant_id', req.user!.tenant_id)
    .order('started_at', { ascending: false });

  if (status) {
    query = query.eq('status', status);
  }
  // Staff can only see their own shifts unless they are admin
  if (req.user!.role !== 'admin') {
    query = query.eq('user_id', req.user!.id);
  } else if (user_id) {
    query = query.eq('user_id', user_id);
  }

  const { data, error } = await query;
  if (error) throw error;

  res.json({ data: (data ?? []) as unknown as DbShift[] });
}

/** GET /api/shifts/active — Get active shift for current logged-in user or active tenant shift. */
export async function getActiveShift(req: Request, res: Response) {
  // 1. Check if the current user has their own active shift
  let { data, error } = await supabase
    .from('shifts')
    .select('*, user:users(id, email, full_name)')
    .eq('user_id', req.user!.id)
    .eq('status', 'active')
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  // 2. If not found, fall back to any active shift for the tenant (shared branch shift)
  if (!data && !error) {
    const fallback = await supabase
      .from('shifts')
      .select('*, user:users(id, email, full_name)')
      .eq('status', 'active')
      .eq('tenant_id', req.user!.tenant_id)
      .order('started_at', { ascending: false })
      .maybeSingle();
    data = fallback.data;
    error = fallback.error;
  }

  if (error) throw error;

  if (data) {
    try {
      const shiftId = (data as any).id;
      const tenantId = (data as any).tenant_id || req.user!.tenant_id;

      const [invoicesRes, standaloneRes, expensesRes] = await Promise.all([
        supabase
          .from('invoices')
          .select('amount, paid')
          .eq('shift_id', shiftId)
          .eq('paid', true)
          .eq('tenant_id', tenantId),
        supabase
          .from('standalone_orders')
          .select('total_price')
          .eq('shift_id', shiftId)
          .eq('tenant_id', tenantId),
        supabase
          .from('shift_expenses')
          .select('amount')
          .eq('shift_id', shiftId)
          .eq('tenant_id', tenantId),
      ]);

      const invoicesRevenue = (invoicesRes.data || []).reduce((acc: number, inv: any) => acc + Number(inv.amount || 0), 0);
      const standaloneRevenue = (standaloneRes.data || []).reduce((acc: number, ord: any) => acc + Number(ord.total_price || 0), 0);
      const calculatedRevenue = Math.round((invoicesRevenue + standaloneRevenue) * 100) / 100;
      const calculatedExpenses = Math.round(((expensesRes.data || []).reduce((acc: number, exp: any) => acc + Number(exp.amount || 0), 0)) * 100) / 100;

      const finalRevenue = Math.max(Number((data as any).total_revenue || 0), calculatedRevenue);
      const finalExpenses = Math.max(Number((data as any).total_expenses || 0), calculatedExpenses);

      if (finalRevenue !== Number((data as any).total_revenue) || finalExpenses !== Number((data as any).total_expenses)) {
        (data as any).total_revenue = finalRevenue;
        (data as any).total_expenses = finalExpenses;

        await supabase
          .from('shifts')
          .update({
            total_revenue: finalRevenue,
            total_expenses: finalExpenses,
          })
          .eq('id', shiftId)
          .eq('tenant_id', tenantId);
      }
    } catch (calcErr) {
      console.warn('[shifts] Could not auto-reconcile active shift metrics:', calcErr);
    }
  }

  res.json({ data: data ? (data as unknown as DbShift) : null });
}

/** POST /api/shifts/start — Start a new shift for the current user. */
export async function startShift(req: Request, res: Response) {
  const { opening_cash, notes } = req.body as { opening_cash?: number; notes?: string };

  if (opening_cash === undefined || opening_cash === null || isNaN(Number(opening_cash)) || Number(opening_cash) < 0) {
    throw badRequest('يرجى إدخال قيمة العهدة النقدية الافتتاحية بدقة.', 'OPENING_CASH_REQUIRED');
  }

  // Check if current user already has an active shift
  let { data: existingActive } = await supabase
    .from('shifts')
    .select('*, user:users(id, email, full_name)')
    .eq('user_id', req.user!.id)
    .eq('status', 'active')
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (existingActive) {
    res.json({ data: existingActive as unknown as DbShift, alreadyActive: true });
    return;
  }

  const shiftToInsert = {
    user_id: req.user!.id,
    tenant_id: req.user!.tenant_id,
    started_at: new Date().toISOString(),
    opening_cash: Number(opening_cash),
    closing_cash: null,
    total_revenue: 0,
    total_expenses: 0,
    notes: notes ? notes.trim() : null,
    status: 'active',
  };

  const { data, error } = await supabase
    .from('shifts')
    .insert(shiftToInsert)
    .select('*, user:users(id, email, full_name)')
    .single();

  if (error) throw error;

  res.status(201).json({ data: data as unknown as DbShift });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'shift_started', shiftId: data.id });
  triggerImmediateSync();
}

/** POST /api/shifts/:id/close — Close a shift and calculate final cash & metrics. */
export async function closeShift(req: Request, res: Response) {
  const { id } = req.params;
  const { closing_cash, notes } = req.body as { closing_cash?: number; notes?: string };

  // Fetch shift
  const { data: shift, error: fetchErr } = await supabase
    .from('shifts')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!shift) throw notFound('Shift not found');

  if (req.user!.role !== 'admin' && shift.user_id !== req.user!.id) {
    throw forbidden('You can only close your own shift');
  }

  if (shift.status === 'closed') {
    throw conflict('Shift is already closed');
  }

  // Recalculate accurate total revenue from paid invoices and standalone orders linked to this shift
  const { data: invoices } = await supabase
    .from('invoices')
    .select('amount, paid')
    .eq('shift_id', id)
    .eq('paid', true)
    .eq('tenant_id', req.user!.tenant_id);

  const invoicesRevenue = (invoices || []).reduce((acc: number, inv: any) => acc + Number(inv.amount || 0), 0);

  const { data: standaloneOrders } = await supabase
    .from('standalone_orders')
    .select('total_price')
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id);

  const standaloneRevenue = (standaloneOrders || []).reduce((acc: number, ord: any) => acc + Number(ord.total_price || 0), 0);
  const calculatedRevenue = invoicesRevenue + standaloneRevenue;

  // Recalculate accurate total expenses from shift_expenses
  const { data: expenses } = await supabase
    .from('shift_expenses')
    .select('amount')
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id);

  const calculatedExpenses = (expenses || []).reduce((acc: number, exp: any) => acc + Number(exp.amount || 0), 0);

  const finalRevenue = Math.max(Number(shift.total_revenue || 0), calculatedRevenue);
  const finalExpenses = Math.max(Number(shift.total_expenses || 0), calculatedExpenses);
  const rawNetCash = Math.round((Number(shift.opening_cash || 0) + finalRevenue - finalExpenses) * 100) / 100;
  // Database check constraint enforces closing_cash >= 0 (physical drawer cash cannot be negative)
  const expectedClosing = Math.max(0, rawNetCash);

  // When closing shift, closing_cash defaults to expectedClosing so closing is never blocked
  const numericClosingCash = (closing_cash !== undefined && closing_cash !== null && !isNaN(Number(closing_cash)))
    ? Math.max(0, Math.round(Number(closing_cash) * 100) / 100)
    : expectedClosing;

  let finalNotes = notes && notes.trim()
    ? (shift.notes ? `${shift.notes}\n[ملاحظات الإغلاق]: ${notes.trim()}` : notes.trim())
    : shift.notes || null;

  if (rawNetCash < 0) {
    const deficitNote = `[عجز الدرج]: المصروفات (${finalExpenses} ج) تجاوزت الإيرادات والعهدة بمقدار (${Math.abs(rawNetCash)} ج)`;
    finalNotes = finalNotes ? `${finalNotes}\n${deficitNote}` : deficitNote;
  }

  const patch: Record<string, any> = {
    ended_at: new Date().toISOString(),
    status: 'closed',
    total_revenue: finalRevenue,
    total_expenses: finalExpenses,
    closing_cash: numericClosingCash,
    notes: finalNotes,
  };

  const { data, error } = await supabase
    .from('shifts')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('*, user:users(id, email, full_name)')
    .single();

  if (error) throw error;

  res.json({ data: data as unknown as DbShift });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'shift_closed', shiftId: data.id });
  triggerImmediateSync();
}

/** GET /api/shifts/:id/summary — Get detailed breakdown and report of a shift. */
export async function getShiftSummary(req: Request, res: Response) {
  const { id } = req.params;

  const { data: shift, error: shiftErr } = await supabase
    .from('shifts')
    .select('*, user:users(id, email, full_name)')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (shiftErr) throw shiftErr;
  if (!shift) throw notFound('Shift not found');

  if (req.user!.role !== 'admin' && shift.user_id !== req.user!.id) {
    throw forbidden('Access denied');
  }

  // Get invoices linked to this shift
  const { data: invoices } = await supabase
    .from('invoices')
    .select(`
      *,
      creator:users(id, full_name, email),
      session:sessions(id, device_id, customer_id, started_at, ended_at, duration_minutes, play_mode, hourly_rate_override,
        device:devices(id, name, type, hourly_rate, hourly_rate_multi),
        customer:customers(id, name))
    `)
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .order('issued_at', { ascending: false });

  // Get expenses linked to this shift
  const { data: expenses } = await supabase
    .from('shift_expenses')
    .select('*, creator:users(id, full_name, email)')
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .order('created_at', { ascending: false });

  // Get standalone café sales linked to this shift
  const { data: standaloneOrders } = await supabase
    .from('standalone_orders')
    .select('*, product:products(id, name, price, category), creator:users(id, full_name, email)')
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .order('created_at', { ascending: false });

  const invoiceList = invoices || [];
  const expenseList = expenses || [];
  const standaloneList = standaloneOrders || [];

  // Get session café orders (orders attached to rooms and devices during this shift)
  const invoiceSessionIds = invoiceList.map((inv: any) => inv.session_id || inv.session?.id).filter(Boolean);

  const { data: activeSessions } = await supabase
    .from('sessions')
    .select('id, started_at, device:devices(id, name, type), customer:customers(id, name)')
    .eq('tenant_id', req.user!.tenant_id)
    .eq('status', 'active');

  const activeSessionIds = (activeSessions || []).map((s: any) => s.id);
  const allShiftSessionIds = Array.from(new Set([...invoiceSessionIds, ...activeSessionIds]));

  let sessionOrdersList: any[] = [];
  if (allShiftSessionIds.length > 0) {
    const { data: sOrders, error: soErr } = await supabase
      .from('session_orders')
      .select('*, product:products(id, name, price, category), session:sessions(id, started_at, device:devices(id, name, type), customer:customers(id, name))')
      .in('session_id', allShiftSessionIds);

    if (!soErr && sOrders) {
      sessionOrdersList = sOrders;
    }
  }

  // Get session transfers for all sessions in this shift to track the device that started the session
  let sessionTransfersList: any[] = [];
  if (allShiftSessionIds.length > 0) {
    try {
      const { data: transfers, error: trErr } = await supabase
        .from('session_transfers')
        .select('*, from_device:devices!from_device_id(id, name, type), to_device:devices!to_device_id(id, name, type)')
        .in('session_id', allShiftSessionIds)
        .order('started_at', { ascending: true });

      if (!trErr && transfers) {
        sessionTransfersList = transfers;
      }
    } catch (trCatchErr) {
      console.warn('[shifts] Could not query session_transfers for shift summary:', trCatchErr);
    }
  }

  const paidInvoices = invoiceList.filter((inv: any) => inv.paid);
  const paidInvoicesRevenue = paidInvoices.reduce((acc: number, inv: any) => acc + Number(inv.amount || 0), 0);
  const standaloneRevenue = standaloneList.reduce((acc: number, ord: any) => acc + Number(ord.total_price || 0), 0);
  const totalRevenue = paidInvoicesRevenue + standaloneRevenue;
  const totalExpenses = expenseList.reduce((acc: number, exp: any) => acc + Number(exp.amount || 0), 0);
  const openingCash = Number(shift.opening_cash || 0);
  const expectedClosing = openingCash + totalRevenue - totalExpenses;
  const netCash = totalRevenue - totalExpenses;
  const closingCash = shift.closing_cash !== null && shift.closing_cash !== undefined ? Number(shift.closing_cash) : null;
  const cashDifference = closingCash !== null ? closingCash - expectedClosing : null;

  res.json({
    data: {
      shift,
      total_revenue: totalRevenue,
      invoices_revenue: paidInvoicesRevenue,
      standalone_revenue: standaloneRevenue,
      total_expenses: totalExpenses,
      net_cash: netCash,
      opening_cash: openingCash,
      expected_closing: expectedClosing,
      closing_cash: closingCash,
      cash_difference: cashDifference,
      invoice_count: invoiceList.length,
      paid_invoice_count: paidInvoices.length,
      standalone_orders_count: standaloneList.length,
      session_orders_count: sessionOrdersList.length,
      expense_count: expenseList.length,
      invoices: invoiceList,
      standalone_orders: standaloneList,
      session_orders: sessionOrdersList,
      session_transfers: sessionTransfersList,
      expenses: expenseList,
    },
  });
}

/** GET /api/shifts/expenses — List all expenses across shifts (or by shift_id query). */
export async function listAllExpenses(req: Request, res: Response) {
  const { shift_id, category } = req.query as { shift_id?: string; category?: string };

  let query = supabase
    .from('shift_expenses')
    .select('*, creator:users(id, full_name, email), shift:shifts(id, started_at, ended_at, status, user_id)')
    .eq('tenant_id', req.user!.tenant_id)
    .order('created_at', { ascending: false });

  if (shift_id) {
    query = query.eq('shift_id', shift_id);
  }
  if (category) {
    query = query.eq('category', category);
  }

  const { data, error } = await query;
  if (error) throw error;

  res.json({ data: (data ?? []) as unknown as DbShiftExpense[] });
}

/** GET /api/shifts/:id/expenses — List expenses for a specific shift. */
export async function listShiftExpenses(req: Request, res: Response) {
  const { id } = req.params;

  const { data, error } = await supabase
    .from('shift_expenses')
    .select('*, creator:users(id, full_name, email)')
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .order('created_at', { ascending: false });

  if (error) throw error;

  res.json({ data: (data ?? []) as unknown as DbShiftExpense[] });
}

/** POST /api/shifts/:id/expenses — Create an expense recorded during a shift. */
export async function createShiftExpense(req: Request, res: Response) {
  const { id } = req.params;
  const { amount, category, description } = req.body as {
    amount: number;
    category?: string;
    description: string;
  };

  // Verify shift exists and belongs to tenant
  const { data: shift, error: shiftErr } = await supabase
    .from('shifts')
    .select('id, status, total_expenses')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (shiftErr) throw shiftErr;
  if (!shift) throw notFound('Shift not found');
  if (shift.status === 'closed') {
    throw badRequest('Cannot add expenses to a closed shift', 'SHIFT_CLOSED');
  }

  await assertPeriodNotClosed(req.user!.tenant_id, new Date());

  const expenseAmount = Number(amount);
  if (isNaN(expenseAmount) || expenseAmount <= 0) {
    throw badRequest('Amount must be a positive number');
  }

  const expenseToInsert = {
    shift_id: id,
    tenant_id: req.user!.tenant_id,
    amount: expenseAmount,
    category: category ? category.trim() : 'عام',
    description: description.trim(),
    created_by: req.user!.id,
    created_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('shift_expenses')
    .insert(expenseToInsert)
    .select('*, creator:users(id, full_name, email)')
    .single();

  if (error) throw error;

  // Update total_expenses in shift atomically
  const { error: expRpcErr } = await supabase.rpc('increment_shift_expenses', {
    p_shift_id: id,
    p_amount: expenseAmount,
    p_tenant_id: req.user!.tenant_id,
  });
  if (expRpcErr) {
    console.error('[shifts] Failed to atomically increment shift expenses:', expRpcErr);
  }

  res.status(201).json({ data: data as unknown as DbShiftExpense });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'expense_created', shiftId: id });
  triggerImmediateSync();
}

/** POST /api/shifts/expenses — Quick-add expense to current user's active shift. */
export async function createQuickExpense(req: Request, res: Response) {
  const { amount, category, description } = req.body as {
    amount: number;
    category?: string;
    description: string;
  };

  // Find active shift: user's or branch tenant's
  let { data: activeShift, error: shiftErr } = await supabase
    .from('shifts')
    .select('id, status, total_expenses')
    .eq('user_id', req.user!.id)
    .eq('status', 'active')
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (!activeShift && !shiftErr) {
    const fallback = await supabase
      .from('shifts')
      .select('id, status, total_expenses')
      .eq('status', 'active')
      .eq('tenant_id', req.user!.tenant_id)
      .order('started_at', { ascending: false })
      .maybeSingle();
    activeShift = fallback.data;
    shiftErr = fallback.error;
  }

  if (shiftErr) throw shiftErr;
  if (!activeShift) {
    throw badRequest('No active shift found. Please start a shift first before recording expenses.');
  }

  await assertPeriodNotClosed(req.user!.tenant_id, new Date());

  const expenseAmount = Number(amount);
  if (isNaN(expenseAmount) || expenseAmount <= 0) {
    throw badRequest('Amount must be a positive number');
  }

  const expenseToInsert = {
    shift_id: activeShift.id,
    tenant_id: req.user!.tenant_id,
    amount: expenseAmount,
    category: category ? category.trim() : 'عام',
    description: description.trim(),
    created_by: req.user!.id,
    created_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('shift_expenses')
    .insert(expenseToInsert)
    .select('*, creator:users(id, full_name, email)')
    .single();

  if (error) throw error;

  // Update total_expenses in shift atomically
  const { error: expRpcErr } = await supabase.rpc('increment_shift_expenses', {
    p_shift_id: activeShift.id,
    p_amount: expenseAmount,
    p_tenant_id: req.user!.tenant_id,
  });
  if (expRpcErr) {
    console.error('[shifts] Failed to atomically increment shift expenses:', expRpcErr);
  }

  res.status(201).json({ data: data as unknown as DbShiftExpense });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'expense_created', shiftId: activeShift.id });
  triggerImmediateSync();
}

/** DELETE /api/shifts/:id/expenses/:expenseId — Delete an expense. */
export async function deleteShiftExpense(req: Request, res: Response) {
  const { id, expenseId } = req.params;

  // Fetch expense
  const { data: expense, error: expErr } = await supabase
    .from('shift_expenses')
    .select('*')
    .eq('id', expenseId)
    .eq('shift_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (expErr) throw expErr;
  if (!expense) throw notFound('Expense not found');

  if (req.user!.role !== 'admin' && expense.created_by !== req.user!.id) {
    throw forbidden('You can only delete your own expenses');
  }

  // Reject deleting expenses from a closed shift
  const { data: parentShift, error: parentShiftErr } = await supabase
    .from('shifts')
    .select('id, status')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (parentShiftErr) throw parentShiftErr;
  if (parentShift?.status === 'closed') {
    throw badRequest('Cannot delete expenses from a closed shift', 'SHIFT_CLOSED');
  }

  await assertPeriodNotClosed(req.user!.tenant_id, expense.created_at || new Date());

  const { error: delErr } = await supabase
    .from('shift_expenses')
    .delete()
    .eq('id', expenseId)
    .eq('tenant_id', req.user!.tenant_id);

  if (delErr) throw delErr;

  // Atomically decrement total_expenses on shift (prevents concurrent lost updates)
  const { error: expRpcErr } = await supabase.rpc('increment_shift_expenses', {
    p_shift_id: id,
    p_amount: -Number(expense.amount || 0),
    p_tenant_id: req.user!.tenant_id,
  });
  if (expRpcErr) {
    console.error('[shifts] Failed to atomically decrement shift expenses:', expRpcErr);
  }

  res.json({ success: true, message: 'Expense deleted successfully' });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'expense_deleted', shiftId: id });
  triggerImmediateSync();
}
