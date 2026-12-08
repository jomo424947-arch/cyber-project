import { Request, Response } from 'express';
import { supabase } from '../lib/supabase';
import { cloudSupabase } from '../lib/cloud-supabase';
import { getDb, saveDatabase } from '../lib/database';
import { badRequest, conflict, notFound } from '../lib/errors';
import { triggerImmediateSync, upsertCloudCategoryReconcilingDuplicate } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';

const DEFAULT_CATEGORIES = [
  { name: 'أكل', icon: 'restaurant', color: '#FF7A00', sort_order: 1 },
  { name: 'مشروبات', icon: 'local_cafe', color: '#00C2FF', sort_order: 2 },
  { name: 'بار', icon: 'local_bar', color: '#8B5CF6', sort_order: 3 },
];

const seedingInFlight = new Map<string, Promise<void>>();

/**
 * Ensures a tenant has default categories if none exist yet (handles offline SQLite
 * or freshly created tenants where the SQL trigger hasn't seeded them).
 * In offline mode, checks Cloud first when online so Cloud UUIDs are adopted directly
 * instead of generating duplicate local UUIDs.
 */
export async function ensureDefaultCategoriesForTenant(tenantId: string): Promise<void> {
  const existingTask = seedingInFlight.get(tenantId);
  if (existingTask) return existingTask;

  const task = (async () => {
    const { data: existing, error } = await supabase
      .from('product_categories')
      .select('id')
      .eq('tenant_id', tenantId)
      .limit(1);

    if (error) {
      // Gracefully skip if migration 020 hasn't been applied yet
      if (error.code === 'PGRST205' || /no such table|does not exist/i.test(error.message || '')) {
        return;
      }
      throw error;
    }

    if (existing && existing.length > 0) return;

    // When running in offline SQLite mode with Cloud access, adopt Cloud categories first
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    if (process.env.OFFLINE_MODE === 'true' && cloudSupabase && !isTestEnv) {
      try {
        const { data: cloudCats, error: cloudErr } = await cloudSupabase
          .from('product_categories')
          .select('*')
          .eq('tenant_id', tenantId);
        if (!cloudErr && cloudCats && cloudCats.length > 0) {
          const db = getDb();
          for (const cat of cloudCats) {
            upsertCloudCategoryReconcilingDuplicate(db, tenantId, cat);
          }
          saveDatabase();
          return;
        }
      } catch {
        // Offline or unreachable — fall through to local default seeding
      }
    }

    for (const cat of DEFAULT_CATEGORIES) {
      const { error: insErr } = await supabase.from('product_categories').insert({
        tenant_id: tenantId,
        name: cat.name,
        icon: cat.icon,
        color: cat.color,
        sort_order: cat.sort_order,
        is_active: true,
      });
      if (insErr && !/unique|duplicate/i.test(insErr.message || '')) {
        console.warn('[product-categories] Seed insert warning:', insErr.message);
      }
    }
  })().finally(() => {
    seedingInFlight.delete(tenantId);
  });

  seedingInFlight.set(tenantId, task);
  return task;
}

/** GET /api/product-categories — list categories for current tenant. */
export async function listProductCategories(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) {
    res.json({ data: [] });
    return;
  }

  await ensureDefaultCategoriesForTenant(tenantId);

  let query = supabase
    .from('product_categories')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('sort_order', { ascending: true });

  const includeInactive = req.user!.role === 'admin' && req.query.include_inactive !== 'false';
  if (!includeInactive) {
    query = query.eq('is_active', true);
  }

  const { data: categories, error } = await query;
  if (error) {
    if (error.code === 'PGRST205' || /no such table|does not exist/i.test(error.message || '')) {
      res.json({ data: [] });
      return;
    }
    throw error;
  }

  // Attach product counts per category
  const { data: products } = await supabase
    .from('products')
    .select('id, category_id')
    .eq('tenant_id', tenantId);

  const countMap = new Map<string, number>();
  for (const p of products ?? []) {
    if (p.category_id) {
      countMap.set(p.category_id, (countMap.get(p.category_id) ?? 0) + 1);
    }
  }

  const result = (categories ?? [])
    .map((c: any) => ({
      ...c,
      is_active: c.is_active !== false && c.is_active !== 0,
      product_count: countMap.get(c.id) ?? 0,
    }))
    .sort((a: any, b: any) => (a.sort_order - b.sort_order) || String(a.name).localeCompare(String(b.name)));

  res.json({ data: result });
}

/** POST /api/product-categories — create a category (Admin only). */
export async function createProductCategory(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  if (!tenantId) throw badRequest('Missing tenant context');

  const { name, icon = 'restaurant', color = '#00C2FF', sort_order, is_active = true } = req.body;
  const trimmedName = String(name).trim();

  // Check case-insensitive duplicate within tenant
  const { data: existingList, error: listErr } = await supabase
    .from('product_categories')
    .select('id, name, sort_order')
    .eq('tenant_id', tenantId);

  if (listErr) throw listErr;

  const duplicate = (existingList ?? []).find(
    (c: any) => String(c.name).trim().toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    throw conflict('يوجد تصنيف بنفس الاسم بالفعل');
  }

  const maxSort = (existingList ?? []).reduce((m: number, c: any) => Math.max(m, Number(c.sort_order || 0)), 0);
  const resolvedOrder = sort_order !== undefined ? Number(sort_order) : maxSort + 1;

  const { data, error } = await supabase
    .from('product_categories')
    .insert({
      tenant_id: tenantId,
      name: trimmedName,
      icon: String(icon || 'restaurant').trim(),
      color: color ? String(color).trim() : '#00C2FF',
      sort_order: resolvedOrder,
      is_active: Boolean(is_active),
    })
    .select('*')
    .single();

  if (error) {
    if (/unique|duplicate/i.test(error.message || '')) {
      throw conflict('يوجد تصنيف بنفس الاسم بالفعل');
    }
    throw error;
  }

  res.status(201).json({ data: { ...data, product_count: 0 } });
  emitTenantEvent(tenantId, 'session.updated', { action: 'category_created', categoryId: data.id });
  triggerImmediateSync();
}

/** PATCH /api/product-categories/:id — update a category (Admin only). */
export async function updateProductCategory(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const { id } = req.params;
  const { name, icon, color, sort_order, is_active } = req.body;

  const { data: existing, error: fetchErr } = await supabase
    .from('product_categories')
    .select('*')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!existing) throw notFound('Category not found');

  const patch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (name !== undefined) {
    const trimmedName = String(name).trim();
    const { data: allCats } = await supabase
      .from('product_categories')
      .select('id, name')
      .eq('tenant_id', tenantId);
    const duplicate = (allCats ?? []).find(
      (c: any) => c.id !== id && String(c.name).trim().toLowerCase() === trimmedName.toLowerCase()
    );
    if (duplicate) {
      throw conflict('يوجد تصنيف بنفس الاسم بالفعل');
    }
    patch.name = trimmedName;
  }
  if (icon !== undefined) patch.icon = String(icon).trim();
  if (color !== undefined) patch.color = color ? String(color).trim() : null;
  if (sort_order !== undefined) patch.sort_order = Number(sort_order);
  if (is_active !== undefined) patch.is_active = Boolean(is_active);

  const { data, error } = await supabase
    .from('product_categories')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select('*')
    .single();

  if (error) throw error;
  res.json({ data });
  emitTenantEvent(tenantId, 'session.updated', { action: 'category_updated', categoryId: id });
  triggerImmediateSync();
}

/** PATCH /api/product-categories/reorder — update sort_order in batch (Admin only). */
export async function reorderProductCategories(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const { order } = req.body as { order: Array<{ id: string; sort_order: number }> };
  const nowIso = new Date().toISOString();

  for (const entry of order) {
    const { error } = await supabase
      .from('product_categories')
      .update({ sort_order: Number(entry.sort_order), updated_at: nowIso })
      .eq('id', entry.id)
      .eq('tenant_id', tenantId);
    if (error) throw error;
  }

  res.json({ success: true });
  emitTenantEvent(tenantId, 'session.updated', { action: 'categories_reordered' });
  triggerImmediateSync();
}

/** DELETE /api/product-categories/:id — delete category & unassign products (Admin only). */
export async function deleteProductCategory(req: Request, res: Response) {
  const tenantId = req.user!.tenant_id;
  const { id } = req.params;

  const { data: existing, error: fetchErr } = await supabase
    .from('product_categories')
    .select('id')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (fetchErr) throw fetchErr;
  if (!existing) throw notFound('Category not found');

  // Explicitly clear category_id on products in this tenant (ensures consistent behavior in Postgres & SQLite)
  await supabase
    .from('products')
    .update({ category_id: null })
    .eq('category_id', id)
    .eq('tenant_id', tenantId);

  const { error } = await supabase
    .from('product_categories')
    .delete()
    .eq('id', id)
    .eq('tenant_id', tenantId);

  if (error) throw error;
  res.json({ success: true });
  emitTenantEvent(tenantId, 'session.updated', { action: 'category_deleted', categoryId: id });
  triggerImmediateSync();
}
