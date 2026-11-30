import { Request, Response } from 'express';
import { formatInTimeZone } from 'date-fns-tz';
import { supabase } from '../lib/supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent, subscribeTenantEvents } from '../lib/realtime';
import { ensureDefaultCategoriesForTenant } from './product-categories.controller';

const DEFAULT_BUSINESS_TZ = process.env.BUSINESS_TIMEZONE || 'Africa/Cairo';
const ACTIVE_STATUSES = ['pending', 'preparing', 'ready'] as const;

export function getBusinessDate(date = new Date(), tz = DEFAULT_BUSINESS_TZ): string {
  try {
    return formatInTimeZone(date, tz, 'yyyy-MM-dd');
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/** Resolves a human-friendly room / table / device label for a given device_id. */
export async function resolveDeviceLocation(
  tenantId: string,
  deviceId: string,
  deviceName?: string,
  deviceType?: string
): Promise<{ label: string; type: 'room' | 'table' | 'device'; icon: string }> {
  const [roomsRes, tablesRes] = await Promise.all([
    supabase.from('rooms').select('id, name, icon, device_id').eq('tenant_id', tenantId).eq('device_id', deviceId).maybeSingle(),
    supabase.from('cafe_tables').select('id, table_number, name, device_id').eq('tenant_id', tenantId).eq('device_id', deviceId).maybeSingle(),
  ]);

  if (roomsRes.data) {
    return {
      label: roomsRes.data.name,
      type: 'room',
      icon: roomsRes.data.icon || 'meeting_room',
    };
  }
  if (tablesRes.data) {
    const label = tablesRes.data.table_number || tablesRes.data.name || deviceName || 'Table';
    return {
      label,
      type: 'table',
      icon: 'table_restaurant',
    };
  }

  let fallbackName = deviceName;
  let fallbackType = deviceType;
  if (!fallbackName) {
    const { data: dev } = await supabase
      .from('devices')
      .select('name, type')
      .eq('id', deviceId)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    fallbackName = dev?.name || 'Device';
    fallbackType = dev?.type || 'pc';
  }

  const icon =
    fallbackType === 'console'
      ? 'sports_esports'
      : fallbackType === 'vr'
        ? 'vrpano'
        : fallbackType === 'table'
          ? 'table_restaurant'
          : 'computer';

  return {
    label: fallbackName || 'Device',
    type: fallbackType === 'table' ? 'table' : 'device',
    icon,
  };
}

/** Batch-attaches items[] and user display names to a list of kitchen orders. */
async function hydrateOrders(
  tenantId: string,
  orders: any[],
  preloadedItemsByOrder?: Map<string, any[]>
): Promise<any[]> {
  if (!orders || orders.length === 0) return [];

  const orderIds = orders.map((o) => o.id);
  const itemsByOrder = new Map<string, any[]>();

  if (preloadedItemsByOrder) {
    for (const [k, v] of preloadedItemsByOrder.entries()) {
      itemsByOrder.set(k, v);
    }
  } else {
    const { data: allItems, error: iErr } = await supabase
      .from('kitchen_order_items')
      .select('*')
      .eq('tenant_id', tenantId)
      .in('order_id', orderIds)
      .order('created_at', { ascending: true });

    if (iErr) throw iErr;
    for (const item of allItems ?? []) {
      const list = itemsByOrder.get(item.order_id) ?? [];
      list.push({
        ...item,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        total_price: Number(item.total_price),
      });
      itemsByOrder.set(item.order_id, list);
    }
  }

  // Batch lookup staff names
  const userIds = new Set<string>();
  for (const o of orders) {
    if (o.created_by) userIds.add(o.created_by);
    if (o.preparing_by) userIds.add(o.preparing_by);
    if (o.ready_by) userIds.add(o.ready_by);
    if (o.delivered_by) userIds.add(o.delivered_by);
    if (o.cancelled_by) userIds.add(o.cancelled_by);
  }

  const userNameMap = new Map<string, string>();
  if (userIds.size > 0) {
    const { data: users } = await supabase
      .from('users')
      .select('id, full_name, email')
      .eq('tenant_id', tenantId)
      .in('id', Array.from(userIds));

    for (const u of users ?? []) {
      userNameMap.set(u.id, u.full_name || u.email?.split('@')[0] || 'Staff');
    }
  }

  return orders.map((o) => ({
    ...o,
    order_number: Number(o.order_number),
    total_amount: Number(o.total_amount ?? 0),
    items: (itemsByOrder.get(o.id) ?? []).map((item: any) => ({
      ...item,
      quantity: Number(item.quantity),
      unit_price: Number(item.unit_price),
      total_price: Number(item.total_price),
    })),
    waiter_name: o.created_by ? userNameMap.get(o.created_by) ?? null : null,
    chef_name: o.preparing_by
      ? userNameMap.get(o.preparing_by) ?? null
      : o.ready_by
        ? userNameMap.get(o.ready_by) ?? null
        : null,
    delivered_by_name: o.delivered_by ? userNameMap.get(o.delivered_by) ?? null : null,
    cancelled_by_name: o.cancelled_by ? userNameMap.get(o.cancelled_by) ?? null : null,
  }));
}

/** Converts structured RPC error messages into clean HTTP ApiErrors. */
function throwMappedRpcError(err: any): never {
  const msg = String(err?.message || err || 'Unknown error');

  if (msg.includes('FORBIDDEN')) {
    throw forbidden('Access denied');
  }
  if (msg.includes('SESSION_NOT_FOUND')) {
    throw notFound('الجلسة غير موجودة');
  }
  if (msg.includes('SESSION_ENDED')) {
    throw conflict('هذه الجلسة انتهت بالفعل ولا يمكن تعديل طلباتها', 'SESSION_ENDED');
  }
  if (msg.includes('ORDER_NOT_FOUND')) {
    throw notFound('الطلب غير موجود');
  }
  if (msg.includes('EMPTY_ITEMS')) {
    throw badRequest('يجب اختيار منتج واحد على الأقل');
  }
  if (msg.includes('TOO_MANY_ITEMS')) {
    throw badRequest('الحد الأقصى 30 صنف في الطلب الواحد');
  }
  if (msg.includes('INVALID_QUANTITY')) {
    throw badRequest('كمية المنتج غير صالحة (من 1 إلى 99)');
  }
  if (msg.includes('PRODUCT_NOT_FOUND')) {
    throw notFound('أحد المنتجات المختارة غير موجود');
  }
  if (msg.includes('PRODUCT_UNAVAILABLE|')) {
    const name = msg.split('PRODUCT_UNAVAILABLE|')[1]?.split('\n')[0] || '';
    throw badRequest(`المنتج "${name}" غير متاح حالياً للطلب`, 'PRODUCT_UNAVAILABLE');
  }
  if (msg.includes('INSUFFICIENT_STOCK|')) {
    const parts = msg.split('INSUFFICIENT_STOCK|')[1]?.split('\n')[0]?.split('|') ?? [];
    const [prodName, avail, reqQty] = parts;
    throw badRequest(
      `الكمية المتاحة من "${prodName}" غير كافية (المتاح: ${avail ?? 0}، المطلوب: ${reqQty ?? '?'})`,
      'INSUFFICIENT_STOCK',
      { product_name: prodName, available: Number(avail ?? 0), requested: Number(reqQty ?? 0) }
    );
  }
  if (msg.includes('INVALID_STATE|')) {
    const current = msg.split('INVALID_STATE|')[1]?.split('\n')[0] || '';
    throw conflict(`تم تحديث حالة الطلب مسبقاً (الحالة الحالية: ${current})`, 'INVALID_ORDER_STATE', {
      current_status: current,
    });
  }
  if (msg.includes('INVALID_TRANSITION')) {
    throw conflict('انتقال حالة الطلب غير مسموح', 'INVALID_ORDER_STATE');
  }

  throw err;
}

// ─── Waiter Endpoints ────────────────────────────────────────────────────────

/** GET /api/waiter/active-sessions — active rooms, tables & devices for waiter ordering. */
export async function listWaiterActiveSessions(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) {
    res.json({ data: [] });
    return;
  }

  const [sessionsRes, roomsRes, tablesRes, openOrdersRes] = await Promise.all([
    supabase
      .from('sessions')
      .select('id, device_id, started_at, session_type, play_mode, is_paused, device:devices(id,name,type), customer:customers(id,name,username)')
      .eq('tenant_id', tenantId)
      .eq('status', 'active')
      .order('started_at', { ascending: false }),
    supabase.from('rooms').select('id, name, icon, device_id').eq('tenant_id', tenantId),
    supabase.from('cafe_tables').select('id, table_number, name, device_id').eq('tenant_id', tenantId),
    supabase
      .from('kitchen_orders')
      .select('id, session_id, status')
      .eq('tenant_id', tenantId)
      .in('status', [...ACTIVE_STATUSES]),
  ]);

  if (sessionsRes.error) throw sessionsRes.error;

  const roomByDevice = new Map<string, any>();
  for (const r of roomsRes.data ?? []) {
    if (r.device_id) roomByDevice.set(r.device_id, r);
  }

  const tableByDevice = new Map<string, any>();
  for (const t of tablesRes.data ?? []) {
    if (t.device_id) tableByDevice.set(t.device_id, t);
  }

  const countsBySession = new Map<string, { open: number; pending: number; preparing: number; ready: number }>();
  if (!openOrdersRes.error && openOrdersRes.data) {
    for (const o of openOrdersRes.data) {
      const c = countsBySession.get(o.session_id) ?? { open: 0, pending: 0, preparing: 0, ready: 0 };
      c.open += 1;
      if (o.status === 'pending') c.pending += 1;
      else if (o.status === 'preparing') c.preparing += 1;
      else if (o.status === 'ready') c.ready += 1;
      countsBySession.set(o.session_id, c);
    }
  }

  const result = (sessionsRes.data ?? []).map((s: any) => {
    const dev = s.device;
    const room = roomByDevice.get(s.device_id);
    const table = tableByDevice.get(s.device_id);

    let locationLabel = dev?.name || 'Device';
    let locationType: 'room' | 'table' | 'device' = dev?.type === 'table' ? 'table' : 'device';
    let locationIcon =
      dev?.type === 'console'
        ? 'sports_esports'
        : dev?.type === 'vr'
          ? 'vrpano'
          : dev?.type === 'table'
            ? 'table_restaurant'
            : 'computer';

    if (room) {
      locationLabel = room.name;
      locationType = 'room';
      locationIcon = room.icon || 'meeting_room';
    } else if (table) {
      locationLabel = table.table_number || table.name || locationLabel;
      locationType = 'table';
      locationIcon = 'table_restaurant';
    }

    const customerName =
      s.customer?.name && s.customer.name !== 'Walk-in'
        ? s.customer.name
        : s.customer?.username && !String(s.customer.username).startsWith('walkin_')
          ? `@${s.customer.username}`
          : null;

    const counts = countsBySession.get(s.id) ?? { open: 0, pending: 0, preparing: 0, ready: 0 };

    return {
      id: s.id,
      device_id: s.device_id,
      started_at: s.started_at,
      session_type: s.session_type,
      play_mode: s.play_mode,
      is_paused: Boolean(s.is_paused),
      location_label: locationLabel,
      location_type: locationType,
      location_icon: locationIcon,
      device_name: dev?.name || locationLabel,
      device_type: dev?.type || 'pc',
      customer_name: customerName,
      open_orders_count: counts.open,
      pending_orders_count: counts.pending,
      preparing_orders_count: counts.preparing,
      ready_orders_count: counts.ready,
    };
  });

  res.json({ data: result });
}

/** GET /api/waiter/menu — active categories + available products (without cost_price). */
export async function getWaiterMenu(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) {
    res.json({ data: { categories: [], products: [] } });
    return;
  }

  await ensureDefaultCategoriesForTenant(tenantId);

  const [catsRes, prodsRes] = await Promise.all([
    supabase
      .from('product_categories')
      .select('id, name, icon, color, sort_order, is_active')
      .eq('tenant_id', tenantId)
      .eq('is_active', true)
      .order('sort_order', { ascending: true }),
    supabase
      .from('products')
      .select('id, name, price, stock, category_id, is_available')
      .eq('tenant_id', tenantId)
      .order('name', { ascending: true }),
  ]);

  if (catsRes.error && catsRes.error.code !== 'PGRST205') throw catsRes.error;
  if (prodsRes.error && prodsRes.error.code !== 'PGRST205') throw prodsRes.error;

  const activeCategories = (catsRes.data ?? [])
    .filter((c: any) => c.is_active !== false && c.is_active !== 0)
    .map((c: any) => ({
      ...c,
      is_active: true,
    }))
    .sort((a: any, b: any) => (Number(a.sort_order) - Number(b.sort_order)) || String(a.name).localeCompare(String(b.name)));

  const activeCategoryIds = new Set(activeCategories.map((c: any) => c.id));

  // Only include products where is_available !== false AND either uncategorized or in an active category
  const availableProducts = (prodsRes.data ?? [])
    .filter((p: any) => p.is_available !== false && p.is_available !== 0)
    .filter((p: any) => !p.category_id || activeCategoryIds.has(p.category_id))
    .map((p: any) => ({
      id: p.id,
      name: p.name,
      price: Number(p.price),
      stock: Number(p.stock ?? 0),
      category_id: p.category_id || null,
      is_available: true,
    }));

  res.json({
    data: {
      categories: activeCategories,
      products: availableProducts,
    },
  });
}

// ─── Kitchen Order Lifecycle Endpoints ───────────────────────────────────────

/** POST /api/kitchen-orders — waiter/staff/admin submits an order to the kitchen. */
export async function createKitchenOrder(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const userId = req.user!.id;
  const { session_id, items, notes, client_request_id } = req.body;

  // Verify session and compute location snapshot
  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id, device_id, status, device:devices(id,name,type)')
    .eq('id', session_id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('الجلسة غير موجودة');
  if (session.status !== 'active') {
    throw conflict('هذه الجلسة انتهت بالفعل ولا يمكن إضافة طلبات لها', 'SESSION_ENDED');
  }

  const location = await resolveDeviceLocation(
    tenantId,
    session.device_id,
    session.device?.name,
    session.device?.type
  );

  const businessDate = getBusinessDate();

  const { data: rpcRes, error: rpcErr } = await supabase.rpc('create_kitchen_order', {
    p_tenant_id: tenantId,
    p_session_id: session_id,
    p_user_id: userId,
    p_items: items,
    p_notes: notes ?? null,
    p_location_label: location.label,
    p_client_request_id: client_request_id ?? null,
    p_business_date: businessDate,
  });

  if (rpcErr) {
    throwMappedRpcError(rpcErr);
  }

  const orderRow = rpcRes?.order;
  const itemRows = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
  const isDuplicate = Boolean(rpcRes?.duplicate);

  const preloaded = new Map<string, any[]>([[orderRow.id, itemRows]]);
  const [hydrated] = await hydrateOrders(tenantId, [orderRow], preloaded);

  if (!isDuplicate) {
    emitTenantEvent(tenantId, 'order.created', {
      order_id: hydrated.id,
      order_number: hydrated.order_number,
      session_id: hydrated.session_id,
      location_label: hydrated.location_label,
      status: hydrated.status,
      created_by: hydrated.created_by,
    });
    triggerImmediateSync();
  }

  res.status(isDuplicate ? 200 : 201).json({ data: hydrated });
}

/** GET /api/kitchen-orders — list kitchen orders with role-aware filtering. */
export async function listKitchenOrders(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) {
    res.json({ data: [] });
    return;
  }

  const role = req.user!.role;
  const statusParam = String(req.query.status || (role === 'kitchen' ? 'active' : 'all'));
  const scopeParam = String(req.query.scope || (role === 'waiter' ? 'mine' : 'all'));
  const dateParam = req.query.date ? String(req.query.date) : null;
  const sessionIdParam = req.query.session_id ? String(req.query.session_id) : null;

  let query = supabase
    .from('kitchen_orders')
    .select('*')
    .eq('tenant_id', tenantId);

  if (sessionIdParam) {
    query = query.eq('session_id', sessionIdParam);
  }

  if (statusParam === 'active') {
    query = query.in('status', [...ACTIVE_STATUSES]);
  } else if (['pending', 'preparing', 'ready', 'delivered', 'cancelled'].includes(statusParam)) {
    query = query.eq('status', statusParam);
  }

  if (role === 'waiter' && scopeParam === 'mine') {
    query = query.eq('created_by', req.user!.id);
  }

  if (dateParam) {
    query = query.eq('business_date', dateParam);
  } else if (role === 'waiter' && statusParam === 'all' && !sessionIdParam) {
    // Waiter default view: today's orders + any active orders across day boundary
    const today = getBusinessDate();
    query = query.or(`business_date.eq.${today},status.in.(pending,preparing,ready)`);
  }

  // FIFO for kitchen active board; newest-first for history/monitoring
  const ascending = role === 'kitchen' || statusParam === 'active';
  query = query.order('created_at', { ascending }).limit(200);

  const { data: orders, error } = await query;
  if (error) {
    if (error.code === 'PGRST205' || /no such table|does not exist/i.test(error.message || '')) {
      res.json({ data: [] });
      return;
    }
    throw error;
  }

  const hydrated = await hydrateOrders(tenantId, orders ?? []);
  res.json({ data: hydrated });
}

/** GET /api/kitchen-orders/:id — single kitchen order details. */
export async function getKitchenOrder(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const { id } = req.params;

  const { data: order, error } = await supabase
    .from('kitchen_orders')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (error) throw error;
  if (!order) throw notFound('الطلب غير موجود');

  const [hydrated] = await hydrateOrders(tenantId, [order]);
  res.json({ data: hydrated });
}

/** POST /api/kitchen-orders/:id/start — kitchen starts preparing (pending -> preparing). */
export async function startKitchenOrder(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const userId = req.user!.id;
  const { id } = req.params;

  const { data: rpcRes, error: rpcErr } = await supabase.rpc('transition_kitchen_order', {
    p_order_id: id,
    p_tenant_id: tenantId,
    p_user_id: userId,
    p_from_status: 'pending',
    p_to_status: 'preparing',
  });

  if (rpcErr) throwMappedRpcError(rpcErr);

  const orderRow = rpcRes?.order;
  const itemRows = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
  const preloaded = new Map<string, any[]>([[orderRow.id, itemRows]]);
  const [hydrated] = await hydrateOrders(tenantId, [orderRow], preloaded);

  emitTenantEvent(tenantId, 'order.status_changed', {
    order_id: hydrated.id,
    order_number: hydrated.order_number,
    session_id: hydrated.session_id,
    location_label: hydrated.location_label,
    status: 'preparing',
    created_by: hydrated.created_by,
  });
  triggerImmediateSync();

  res.json({ data: hydrated });
}

/** POST /api/kitchen-orders/:id/ready — kitchen marks order ready (preparing -> ready). */
export async function markKitchenOrderReady(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const userId = req.user!.id;
  const { id } = req.params;

  const { data: rpcRes, error: rpcErr } = await supabase.rpc('transition_kitchen_order', {
    p_order_id: id,
    p_tenant_id: tenantId,
    p_user_id: userId,
    p_from_status: 'preparing',
    p_to_status: 'ready',
  });

  if (rpcErr) throwMappedRpcError(rpcErr);

  const orderRow = rpcRes?.order;
  const itemRows = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
  const preloaded = new Map<string, any[]>([[orderRow.id, itemRows]]);
  const [hydrated] = await hydrateOrders(tenantId, [orderRow], preloaded);

  emitTenantEvent(tenantId, 'order.status_changed', {
    order_id: hydrated.id,
    order_number: hydrated.order_number,
    session_id: hydrated.session_id,
    location_label: hydrated.location_label,
    status: 'ready',
    created_by: hydrated.created_by,
  });
  triggerImmediateSync();

  res.json({ data: hydrated });
}

/** POST /api/kitchen-orders/:id/deliver — waiter delivers ready order -> billed to session_orders. */
export async function deliverKitchenOrder(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const userId = req.user!.id;
  const role = req.user!.role;
  const { id } = req.params;

  // Only admin/staff may deliver directly from pending/preparing (e.g., at session checkout)
  const allowAnyActive =
    (role === 'admin' || role === 'staff') && Boolean(req.body?.allow_from_any_active);

  const { data: rpcRes, error: rpcErr } = await supabase.rpc('deliver_kitchen_order', {
    p_order_id: id,
    p_tenant_id: tenantId,
    p_user_id: userId,
    p_allow_from_any_active: allowAnyActive,
  });

  if (rpcErr) throwMappedRpcError(rpcErr);

  const orderRow = rpcRes?.order;
  const itemRows = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
  const preloaded = new Map<string, any[]>([[orderRow.id, itemRows]]);
  const [hydrated] = await hydrateOrders(tenantId, [orderRow], preloaded);

  emitTenantEvent(tenantId, 'order.status_changed', {
    order_id: hydrated.id,
    order_number: hydrated.order_number,
    session_id: hydrated.session_id,
    location_label: hydrated.location_label,
    status: 'delivered',
    created_by: hydrated.created_by,
  });
  triggerImmediateSync();

  res.json({ data: hydrated });
}

/** POST /api/kitchen-orders/:id/cancel — role-checked cancel with atomic stock restore. */
export async function cancelKitchenOrder(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const userId = req.user!.id;
  const role = req.user!.role;
  const { id } = req.params;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

  // Load current order to enforce role-based cancellation rules
  const { data: existing, error: fetchErr } = await supabase
    .from('kitchen_orders')
    .select('id, status, created_by, tenant_id')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!existing) throw notFound('الطلب غير موجود');

  if (!ACTIVE_STATUSES.includes(existing.status)) {
    throw conflict(`لا يمكن إلغاء طلب بحالة ${existing.status}`, 'INVALID_ORDER_STATE');
  }

  if (role === 'waiter') {
    if (existing.status !== 'pending') {
      throw forbidden('لا يمكن للويتر إلغاء الطلب بعد بدء التجهيز في المطبخ');
    }
    if (existing.created_by !== userId) {
      throw forbidden('يمكن للويتر إلغاء طلباته فقط');
    }
  } else if (role === 'kitchen') {
    if (existing.status !== 'pending' && existing.status !== 'preparing') {
      throw forbidden('لا يمكن للمطبخ إلغاء طلب جاهز بالفعل');
    }
    if (!reason) {
      throw badRequest('يرجى تحديد سبب رفض/إلغاء الطلب');
    }
  }

  const { data: rpcRes, error: rpcErr } = await supabase.rpc('cancel_kitchen_order', {
    p_order_id: id,
    p_tenant_id: tenantId,
    p_user_id: userId,
    p_reason: reason || null,
  });

  if (rpcErr) throwMappedRpcError(rpcErr);

  const orderRow = rpcRes?.order;
  const itemRows = Array.isArray(rpcRes?.items) ? rpcRes.items : [];
  const preloaded = new Map<string, any[]>([[orderRow.id, itemRows]]);
  const [hydrated] = await hydrateOrders(tenantId, [orderRow], preloaded);

  emitTenantEvent(tenantId, 'order.cancelled', {
    order_id: hydrated.id,
    order_number: hydrated.order_number,
    session_id: hydrated.session_id,
    location_label: hydrated.location_label,
    status: 'cancelled',
    cancel_reason: hydrated.cancel_reason,
    created_by: hydrated.created_by,
  });
  triggerImmediateSync();

  res.json({ data: hydrated });
}

/** GET /api/sessions/:id/kitchen-orders — list kitchen orders for a specific session. */
export async function listSessionKitchenOrders(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const { id: sessionId } = req.params;

  const { data: session, error: sErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('id', sessionId)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (sErr) throw sErr;
  if (!session) throw notFound('Session not found');

  const { data: orders, error } = await supabase
    .from('kitchen_orders')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('session_id', sessionId)
    .order('created_at', { ascending: false });

  if (error) {
    if (error.code === 'PGRST205' || /no such table|does not exist/i.test(error.message || '')) {
      res.json({ data: [] });
      return;
    }
    throw error;
  }

  const hydrated = await hydrateOrders(tenantId, orders ?? []);
  res.json({ data: hydrated });
}

/** GET /api/kitchen-orders/events — SSE stream of real-time kitchen & session events. */
export async function streamKitchenEvents(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) {
    res.status(400).json({ error: { message: 'Missing tenant context' } });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, tenant_id: tenantId, ts: new Date().toISOString() })}\n\n`);

  const unsubscribe = subscribeTenantEvents(tenantId, (event) => {
    try {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    } catch {
      // Connection likely closed; cleanup happens on req 'close'
    }
  });

  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      clearInterval(heartbeat);
      unsubscribe();
    }
  }, 25_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}
