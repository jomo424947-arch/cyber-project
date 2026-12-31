import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { cloudSupabase } from '../lib/cloud-supabase';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { triggerImmediateSync } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';
import { getActiveShiftForUserOrTenant } from '../lib/shifts.helper';

/** GET /api/products — list all café products. */
export async function listProducts(req: Request, res: Response) {
  let { data, error } = await supabase
    .from('products')
    .select('*, category:product_categories(id,name,icon,color)')
    .eq('tenant_id', req.user!.tenant_id)
    .order('name', { ascending: true });

  // Graceful fallback if product_categories table hasn't been migrated yet
  if (error && (error.code === 'PGRST200' || error.code === 'PGRST205' || /product_categories|relationship/i.test(error.message || ''))) {
    const fallback = await supabase
      .from('products')
      .select('*')
      .eq('tenant_id', req.user!.tenant_id)
      .order('name', { ascending: true });
    data = fallback.data;
    error = fallback.error;
  }

  if (error) {
    if (error.code === 'PGRST205') {
      res.json({ data: [] });
      return;
    }
    throw error;
  }
  const products = (data ?? []).map((p: any) => ({
    ...p,
    is_available: p.is_available !== false && p.is_available !== 0,
  }));
  if (req.user?.role !== 'admin') {
    const sanitized = products.map(({ cost_price: _costPrice, ...rest }: any) => rest);
    res.json({ data: sanitized });
    return;
  }
  res.json({ data: products });
}

/** POST /api/products — add a new café product. */
export async function createProduct(req: Request, res: Response) {
  const { name, price, cost_price, stock = 0, category_id, is_available = true } = req.body;
  const initialStock = Math.max(0, Number(stock || 0));

  if (category_id) {
    const { data: cat, error: catErr } = await supabase
      .from('product_categories')
      .select('id')
      .eq('id', category_id)
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();
    if (catErr) throw catErr;
    if (!cat) throw badRequest('Invalid product category');
  }

  const insertPayload: Record<string, unknown> = {
    name,
    price: Number(price),
    cost_price: cost_price !== undefined && cost_price !== null ? Number(cost_price) : null,
    stock: initialStock,
    tenant_id: req.user!.tenant_id,
    is_available: Boolean(is_available),
  };
  if (category_id !== undefined) {
    insertPayload.category_id = category_id || null;
  }

  const { data, error } = await supabase
    .from('products')
    .insert(insertPayload)
    .select('*, category:product_categories(id,name,icon,color)')
    .single();

  if (error) {
    console.error('[products] createProduct failed:', error.message, error.code, error.details);
    throw error;
  }

  // Log initial stock creation if stock > 0
  if (initialStock > 0) {
    await supabase.from('product_stock_logs').insert({
      product_id: data.id,
      tenant_id: req.user!.tenant_id,
      actor_id: req.user!.id,
      change_type: 'restock',
      delta: initialStock,
      balance_after: initialStock,
      reason: 'Initial stock set on creation',
    });
  }

  res.status(201).json({ data });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'product_created', productId: data.id });
  triggerImmediateSync();
}

/** PATCH /api/products/:id — update a café product. */
export async function updateProduct(req: Request, res: Response) {
  const { id } = req.params;
  const { name, price, cost_price, stock, category_id, is_available } = req.body;

  // Fetch current product to check stock delta
  const { data: existing, error: fetchErr } = await supabase
    .from('products')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!existing) throw notFound('Product not found');

  if (category_id) {
    const { data: cat, error: catErr } = await supabase
      .from('product_categories')
      .select('id')
      .eq('id', category_id)
      .eq('tenant_id', req.user!.tenant_id)
      .maybeSingle();
    if (catErr) throw catErr;
    if (!cat) throw badRequest('Invalid product category');
  }

  const patch: Record<string, unknown> = {};
  if (name !== undefined) patch.name = name;
  if (price !== undefined) patch.price = Number(price);
  if (cost_price !== undefined) patch.cost_price = cost_price !== null ? Number(cost_price) : null;
  if (category_id !== undefined) patch.category_id = category_id || null;
  if (is_available !== undefined) patch.is_available = Boolean(is_available);

  let newStock: number | null = null;
  if (stock !== undefined) {
    newStock = Math.max(0, Number(stock));
    patch.stock = newStock;
  }

  const { data, error } = await supabase
    .from('products')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .select('*, category:product_categories(id,name,icon,color)')
    .single();

  if (error) throw error;
  if (!data) throw notFound('Product not found');

  // If stock was modified directly, log the manual correction
  if (newStock !== null && newStock !== existing.stock) {
    const delta = newStock - existing.stock;
    await supabase.from('product_stock_logs').insert({
      product_id: id,
      tenant_id: req.user!.tenant_id,
      actor_id: req.user!.id,
      change_type: 'manual_adjustment',
      delta,
      balance_after: newStock,
      reason: 'Manual stock override via product edit',
    });
  }

  res.json({ data });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'product_updated', productId: id });
  triggerImmediateSync();
}

/** POST /api/products/:id/adjust-stock — incremental restock or stock adjustment. */
export async function adjustProductStock(req: Request, res: Response) {
  const { id } = req.params;
  const { delta, reason, category = 'restock' } = req.body;

  const deltaNum = Number(delta);
  if (!deltaNum || isNaN(deltaNum)) {
    throw badRequest('Valid non-zero stock delta required');
  }

  const { data: product, error: fetchErr } = await supabase
    .from('products')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!product) throw notFound('Product not found');

  const { data: rpcRows, error: rpcErr } = await supabase.rpc('adjust_product_stock', {
    p_product_id: id,
    p_tenant_id: req.user!.tenant_id,
    p_delta: deltaNum,
  });

  if (rpcErr) throw rpcErr;
  const updatedProduct = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (!updatedProduct) {
    const currentStock = Number(product.stock ?? 0);
    throw badRequest(`Cannot reduce stock below 0. Current stock: ${currentStock}, requested change: ${deltaNum}`);
  }

  const { data: stockLog, error: logErr } = await supabase
    .from('product_stock_logs')
    .insert({
      product_id: id,
      tenant_id: req.user!.tenant_id,
      actor_id: req.user!.id,
      change_type: category,
      delta: deltaNum,
      balance_after: updatedProduct.stock,
      reason: reason || (category === 'restock' ? 'Inventory restock' : 'Stock adjustment'),
    })
    .select('*, actor:users(full_name)')
    .single();

  if (logErr) {
    console.error('[products] Failed to insert stock log:', logErr.message);
  }

  res.json({ data: updatedProduct, log: stockLog });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'product_stock_adjusted', productId: id });
  triggerImmediateSync();
}

/** GET /api/products/:id/stock-logs — fetch stock adjustment logs for a product. */
export async function getProductStockLogs(req: Request, res: Response) {
  const { id } = req.params;

  const { data: product, error: fetchErr } = await supabase
    .from('products')
    .select('id')
    .eq('id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!product) throw notFound('Product not found');

  const { data: logs, error } = await supabase
    .from('product_stock_logs')
    .select('*, actor:users(full_name)')
    .eq('product_id', id)
    .eq('tenant_id', req.user!.tenant_id)
    .order('created_at', { ascending: false });

  if (error) throw error;
  res.json({ data: logs ?? [] });
}

/** POST /api/products/standalone-sale — walk-in café purchase (not linked to session). */
export async function createStandaloneSale(req: Request, res: Response) {
  const { product_id, quantity, payment_method = 'cash' } = req.body;
  const requestedQty = Number(quantity);

  const { data: product, error: pErr } = await supabase
    .from('products')
    .select('*')
    .eq('id', product_id)
    .eq('tenant_id', req.user!.tenant_id)
    .maybeSingle();

  if (pErr) throw pErr;
  if (!product) throw notFound('Product not found');

  const unitPrice = Number(product.price);
  const costPrice = product.cost_price !== null && product.cost_price !== undefined ? Number(product.cost_price) : null;
  const totalPrice = Math.round(unitPrice * requestedQty * 100) / 100;

  // 1. Decrement stock atomically via RPC
  const { data: rpcRows, error: rpcErr } = await supabase.rpc('decrement_product_stock', {
    p_product_id: product_id,
    p_tenant_id: req.user!.tenant_id,
    p_qty: requestedQty,
  });

  if (rpcErr) throw rpcErr;
  const updatedProduct = Array.isArray(rpcRows) ? rpcRows[0] : rpcRows;
  if (!updatedProduct) {
    const currentStock = Number(product.stock ?? 0);
    throw badRequest(`Insufficient stock for "${product.name}". Available: ${currentStock}`);
  }

  // 2. Link to active shift if present and update shift total_revenue
  let activeShiftId: string | null = null;
  try {
    const activeShift = await getActiveShiftForUserOrTenant(supabase, req.user!.id, req.user!.tenant_id, 'id, total_revenue');

    if (activeShift) {
      activeShiftId = activeShift.id;
      const { error: revErr } = await supabase.rpc('increment_shift_revenue', {
        p_shift_id: activeShift.id,
        p_amount: totalPrice,
        p_tenant_id: req.user!.tenant_id,
      });
      if (revErr) {
        console.error('[products] Failed to increment shift revenue atomically on sale:', revErr);
      }
    }
  } catch (shiftErr) {
    console.error('[products] Could not link active shift or increment revenue on standalone sale:', shiftErr);
  }

  // 3. Insert standalone order
  const { data: order, error: insErr } = await supabase
    .from('standalone_orders')
    .insert({
      tenant_id: req.user!.tenant_id,
      product_id,
      quantity: requestedQty,
      unit_price: unitPrice,
      cost_price: costPrice,
      total_price: totalPrice,
      payment_method,
      shift_id: activeShiftId,
      created_by: req.user!.id,
      created_at: new Date().toISOString(),
    })
    .select('*, product:products(id,name,price,stock)')
    .single();

  if (insErr) throw insErr;

  // 3. Log stock decrement
  await supabase.from('product_stock_logs').insert({
    product_id,
    tenant_id: req.user!.tenant_id,
    actor_id: req.user!.id,
    change_type: 'standalone_sale',
    delta: -requestedQty,
    balance_after: updatedProduct.stock,
    reason: `Standalone sale (Walk-in)`,
  });

  res.status(201).json({ data: order });
  emitTenantEvent(req.user!.tenant_id, 'session.updated', { action: 'standalone_sale', productId: product_id });
  triggerImmediateSync();
}

/** DELETE /api/products/:id — remove a café product (blocked cleanly if referenced by past orders). */
export async function deleteProduct(req: Request, res: Response) {
  const { id } = req.params;
  const tenantId = req.user!.tenant_id;

  const PRODUCT_IN_USE_MSG =
    'لا يمكن حذف هذا المنتج لوجود مبيعات أو طلبات سابقة مرتبطة به. يمكنك إخفاؤه من قائمة الويتر وتصفير مخزونه بدلاً من حذفه حفاظاً على سجل الفواتير.';

  const checkReferencesOnClient = async (client: any): Promise<boolean> => {
    const [soRes, stRes, koRes] = await Promise.all([
      client.from('session_orders').select('id').eq('product_id', id).limit(1),
      client.from('standalone_orders').select('id').eq('product_id', id).limit(1),
      client.from('kitchen_order_items').select('id').eq('product_id', id).limit(1),
    ]);
    return (
      Boolean(soRes?.data && soRes.data.length > 0) ||
      Boolean(stRes?.data && stRes.data.length > 0) ||
      Boolean(koRes?.data && koRes.data.length > 0)
    );
  };

  // 1. Check active data store (Cloud in cloud mode, SQLite in offline mode)
  const hasLocalRefs = await checkReferencesOnClient(supabase);
  if (hasLocalRefs) {
    throw conflict(PRODUCT_IN_USE_MSG, 'PRODUCT_IN_USE');
  }

  // 2. In offline mode with Cloud configured, also verify against Cloud before deleting locally
  //    so a product referenced in cloud history isn't deleted locally only to bounce back on next sync.
  const isOffline = process.env.OFFLINE_MODE === 'true';
  if (isOffline && cloudSupabase) {
    try {
      const hasCloudRefs = await checkReferencesOnClient(cloudSupabase);
      if (hasCloudRefs) {
        throw conflict(PRODUCT_IN_USE_MSG, 'PRODUCT_IN_USE');
      }
    } catch (err: any) {
      if (err?.code === 'PRODUCT_IN_USE') throw err;
      // Ignore network errors if genuinely offline
      console.warn('[products:delete] Cloud reference check skipped (offline):', err?.message || err);
    }
  }

  const { error } = await supabase
    .from('products')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) {
    if (error.code === '23503' || /foreign key|constraint/i.test(error.message || '')) {
      throw conflict(PRODUCT_IN_USE_MSG, 'PRODUCT_IN_USE');
    }
    throw error;
  }

  res.json({ success: true });
  emitTenantEvent(tenantId, 'session.updated', { action: 'product_deleted', productId: id });
  triggerImmediateSync();
}

/** GET /api/products/sales-report — get café product sales breakdown and metrics (including cost & profit). */
export async function getProductSalesReport(req: Request, res: Response) {
  // 1. Fetch products for current tenant
  const { data: products, error: pErr } = await supabase
    .from('products')
    .select('*')
    .eq('tenant_id', req.user!.tenant_id)
    .order('name', { ascending: true });

  if (pErr) throw pErr;

  const productList = products ?? [];
  const productIds = productList.map((p: any) => p.id);

  const salesMap: Record<string, { sold_quantity: number; total_revenue: number }> = {};
  productList.forEach((p: any) => {
    salesMap[p.id] = { sold_quantity: 0, total_revenue: 0 };
  });

  if (productIds.length > 0) {
    // 2a. Fetch session_orders
    const { data: orders, error: oErr } = await supabase
      .from('session_orders')
      .select('product_id, quantity, total_price')
      .in('product_id', productIds);

    if (!oErr && orders) {
      orders.forEach((ord: any) => {
        if (salesMap[ord.product_id]) {
          salesMap[ord.product_id].sold_quantity += Number(ord.quantity || 0);
          salesMap[ord.product_id].total_revenue += Number(ord.total_price || 0);
        }
      });
    }

    // 2b. Fetch standalone_orders
    const { data: standalone, error: sErr } = await supabase
      .from('standalone_orders')
      .select('product_id, quantity, total_price')
      .eq('tenant_id', req.user!.tenant_id)
      .in('product_id', productIds);

    if (!sErr && standalone) {
      standalone.forEach((ord: any) => {
        if (salesMap[ord.product_id]) {
          salesMap[ord.product_id].sold_quantity += Number(ord.quantity || 0);
          salesMap[ord.product_id].total_revenue += Number(ord.total_price || 0);
        }
      });
    }
  }

  let totalRevenue = 0;
  let totalCostSum = 0;
  let totalProfitSum = 0;
  let hasAnyCostData = false;
  let totalItemsSold = 0;
  let topSellingProductName: string | null = null;
  let maxQtySold = -1;
  let outOfStockCount = 0;
  let lowStockCount = 0;

  const items = productList.map((p: any) => {
    const sold = salesMap[p.id]?.sold_quantity || 0;
    const rev = Math.round((salesMap[p.id]?.total_revenue || 0) * 100) / 100;
    const stockNum = Number(p.stock ?? 0);
    const costPriceNum = p.cost_price !== null && p.cost_price !== undefined ? Number(p.cost_price) : null;

    let itemTotalCost: number | null = null;
    let itemProfit: number | null = null;
    let itemMarginPct: number | null = null;

    if (costPriceNum !== null) {
      hasAnyCostData = true;
      itemTotalCost = Math.round(costPriceNum * sold * 100) / 100;
      itemProfit = Math.round((rev - itemTotalCost) * 100) / 100;
      itemMarginPct = rev > 0 ? Math.round((itemProfit / rev) * 1000) / 10 : 0;

      totalCostSum += itemTotalCost;
      totalProfitSum += itemProfit;
    }

    totalRevenue += rev;
    totalItemsSold += sold;

    if (stockNum === 0) {
      outOfStockCount++;
    } else if (stockNum <= 5) {
      lowStockCount++;
    }

    if (sold > maxQtySold && sold > 0) {
      maxQtySold = sold;
      topSellingProductName = p.name;
    }

    return {
      id: p.id,
      name: p.name,
      price: Number(p.price),
      cost_price: costPriceNum,
      stock: stockNum,
      sold_quantity: sold,
      total_revenue: rev,
      total_cost: itemTotalCost,
      profit: itemProfit,
      margin_pct: itemMarginPct,
    };
  });

  res.json({
    data: {
      summary: {
        total_revenue: Math.round(totalRevenue * 100) / 100,
        total_cost: hasAnyCostData ? Math.round(totalCostSum * 100) / 100 : null,
        total_profit: hasAnyCostData ? Math.round(totalProfitSum * 100) / 100 : null,
        total_items_sold: totalItemsSold,
        top_selling_product: topSellingProductName,
        out_of_stock_count: outOfStockCount,
        low_stock_count: lowStockCount,
      },
      items,
    },
  });
}
