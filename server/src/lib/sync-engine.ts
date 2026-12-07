import { cloudSupabase } from './cloud-supabase';
import {
  getDb,
  saveDatabase,
  setSuppressSave,
  withSqliteTransaction,
  getActiveTenantId,
  getActiveTenantConfig,
  updateActiveTenantStatus,
  updateLocalSignedLicense,
  setCachedSetting,
  pruneSyncedQueue,
} from './database';
import { emitTenantEvent } from './realtime';
import { issueSignedLicenseForTenant } from './license-service';
import { getCommercialConfig, getLicensingConfig } from './settings-service';

let _syncInterval: ReturnType<typeof setInterval> | null = null;
let _isSyncing = false;
let _pendingImmediatePush = false;
let _immediateSyncTimer: ReturnType<typeof setTimeout> | null = null;
let _cloudSseController: AbortController | null = null;
let _cloudSseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let _cloudSseConnected = false;
let _cloudSseActive = false;
let _cloudSseToken = '';
let _lightPullTimer: ReturnType<typeof setTimeout> | null = null;
let _isLightPulling = false;
let _lastFullSyncAt = 0;
let _lastKitchenSyncAt = 0;
let _consecutiveCloudFailures = 0;
let _lastCloudFailureAt = 0;

/**
 * Returns true when cloud sync is explicitly disabled (dedicated Offline Edition
 * or user-enabled Local-Only LAN mode). Guarantees zero outbound cloud requests.
 */
export function isCloudSyncDisabled(): boolean {
  return process.env.CLOUD_SYNC_DISABLED === 'true' || process.env.OFFLINE_EDITION === 'true';
}

/**
 * Fetches all rows from a Supabase query using .range() pagination so tables
 * with >1,000 rows are never silently truncated. Falls back cleanly for simple mocks.
 */
async function fetchAllPages(buildQuery: () => any, pageSize = 1000): Promise<{ data: any[] | null; error: any }> {
  const probe = buildQuery();
  if (typeof probe?.range !== 'function') {
    const res = await probe;
    return { data: res?.data ?? [], error: res?.error ?? null };
  }

  const allRows: any[] = [];
  let offset = 0;
  while (true) {
    const q = buildQuery().range(offset, offset + pageSize - 1);
    const { data, error } = await q;
    if (error) return { data: allRows.length > 0 ? allRows : null, error };
    if (!data || data.length === 0) break;
    allRows.push(...data);
    if (data.length < pageSize) break;
    offset += pageSize;
  }
  return { data: allRows, error: null };
}

/** Check if we can connect to the Supabase cloud. */
async function checkOnline(): Promise<boolean> {
  if (!cloudSupabase) return false;
  try {
    // Probe cloud health
    const { error } = await cloudSupabase.from('devices').select('id').limit(1);
    return !error;
  } catch {
    return false;
  }
}

/** Check local tenant status and update it in SQLite (including signed license token if available). */
async function verifySubscription(): Promise<void> {
  if (!cloudSupabase) return;

  const db = getDb();
  const localTenantId = getActiveTenantId(db);
  if (!localTenantId) return;

  try {
    const issued = await issueSignedLicenseForTenant(localTenantId).catch(() => null);
    if (issued?.license) {
      updateLocalSignedLicense(
        {
          status: issued.license.effective_status,
          plan: issued.license.plan,
          expires_at: issued.license.effective_ends_at,
          trial_started_at: issued.license.trial_started_at,
          trial_ends_at: issued.license.trial_ends_at,
          plan_ends_at: issued.license.plan_ends_at,
          is_grandfathered: issued.license.is_grandfathered,
          signed_license_token: issued.signedLicenseToken,
          license_key_id: issued.licenseKeyId,
          server_time_iso: issued.serverTime,
        },
        db
      );
      const [commercial, licensing] = await Promise.all([
        getCommercialConfig().catch(() => null),
        getLicensingConfig().catch(() => null),
      ]);
      if (commercial) setCachedSetting('commercial_config', commercial, db);
      if (licensing) setCachedSetting('licensing_config', licensing, db);
      return;
    }

    const { data: tenant } = await cloudSupabase
      .from('tenants')
      .select('status, plan, expires_at')
      .eq('id', localTenantId)
      .maybeSingle();

    if (tenant) {
      updateActiveTenantStatus(tenant.status, db, tenant.plan, tenant.expires_at);
      if (tenant.status !== 'active' && tenant.status !== 'trial') {
        console.warn(`[sync] Tenant subscription is ${tenant.status}. Application locked.`);
      }
    }
  } catch (err: any) {
    console.error('[sync] Failed to verify subscription status:', err.message);
  }
}

/** Helper: Get last_synced_at timestamp for a specific table and tenant. */
export function getLastSyncedAt(tableName: string, tenantId: string): string | null {
  const db = getDb();
  try {
    const stmt = db.prepare('SELECT last_synced_at FROM sync_state WHERE table_name = ? AND tenant_id = ?');
    stmt.bind([tableName, tenantId]);
    let result: string | null = null;
    if (stmt.step()) {
      result = stmt.getAsObject().last_synced_at as string;
    }
    stmt.free();
    return result;
  } catch {
    return null;
  }
}

/** Helper: Set last_synced_at timestamp for a specific table and tenant. */
export function setLastSyncedAt(tableName: string, tenantId: string, timestamp: string): void {
  const db = getDb();
  try {
    db.run(
      `INSERT INTO sync_state (table_name, tenant_id, last_synced_at)
       VALUES (?, ?, ?)
       ON CONFLICT(table_name, tenant_id) DO UPDATE SET last_synced_at = excluded.last_synced_at`,
      [tableName, tenantId, timestamp]
    );
  } catch (err: any) {
    console.warn(`[sync] Failed to update sync_state for ${tableName}:`, err.message);
  }
}

/**
 * Upserts a cloud-authoritative product_category into local SQLite while reconciling
 * any local duplicate row sharing the same (tenant_id, lower(trim(name))) under a different UUID.
 * Safe when PRAGMA foreign_keys = ON and uq_product_categories_tenant_name is enforced.
 */
export function upsertCloudCategoryReconcilingDuplicate(
  db: ReturnType<typeof getDb>,
  tenantId: string,
  cat: {
    id: string;
    name: string;
    icon?: string | null;
    color?: string | null;
    sort_order?: number | null;
    is_active?: boolean | number | null;
    created_at?: string | null;
    updated_at?: string | null;
  }
): void {
  const trimmedName = String(cat.name || '').trim();
  const dupStmt = db.prepare(
    `SELECT id FROM product_categories
     WHERE tenant_id = ? AND lower(trim(name)) = lower(trim(?)) AND id != ?`
  );
  dupStmt.bind([tenantId, trimmedName, cat.id]);
  const dupIds: string[] = [];
  while (dupStmt.step()) {
    const row = dupStmt.getAsObject();
    if (row.id) dupIds.push(String(row.id));
  }
  dupStmt.free();

  // Temporarily rename conflicting local duplicates so the unique index does not block the cloud upsert
  for (const dupId of dupIds) {
    db.run(`UPDATE product_categories SET name = ? WHERE id = ?`, [`__merge_tmp_${dupId}`, dupId]);
  }

  db.run(
    `INSERT INTO product_categories (id, tenant_id, name, icon, color, sort_order, is_active, created_at, updated_at, synced, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       icon = excluded.icon,
       color = excluded.color,
       sort_order = excluded.sort_order,
       is_active = excluded.is_active,
       updated_at = excluded.updated_at,
       synced = 1,
       synced_at = datetime('now')`,
    [
      cat.id,
      tenantId,
      trimmedName,
      cat.icon || 'restaurant',
      cat.color || '#00C2FF',
      Number(cat.sort_order) || 0,
      cat.is_active === false || cat.is_active === 0 ? 0 : 1,
      cat.created_at || new Date().toISOString(),
      cat.updated_at || new Date().toISOString(),
    ]
  );

  // Reassign any local references from duplicate IDs to the cloud-authoritative ID and purge stale queue rows
  for (const dupId of dupIds) {
    db.run(`UPDATE products SET category_id = ? WHERE category_id = ?`, [cat.id, dupId]);
    db.run(`UPDATE kitchen_order_items SET category_id = ? WHERE category_id = ?`, [cat.id, dupId]);
    db.run(`DELETE FROM sync_queue WHERE table_name = 'product_categories' AND record_id = ? AND synced != 1`, [dupId]);
    db.run(`DELETE FROM product_categories WHERE id = ?`, [dupId]);
  }
}

/** Helper: Check if a local record has unsynced modifications (synced = 0) or is queued in sync_queue. */
export function isLocalRecordPendingSync(tableName: string, recordId: string): boolean {
  const db = getDb();
  try {
    const stmt = db.prepare(`SELECT synced FROM "${tableName}" WHERE id = ?`);
    stmt.bind([recordId]);
    let isPending = false;
    if (stmt.step()) {
      const obj = stmt.getAsObject();
      isPending = obj.synced === 0;
    }
    stmt.free();
    if (isPending) return true;

    // Double protection: Check if sync_queue has an unsynced entry for this record
    const qStmt = db.prepare(`SELECT id FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0 LIMIT 1`);
    qStmt.bind([tableName, recordId]);
    const hasQueueItem = qStmt.step();
    qStmt.free();
    return hasQueueItem;
  } catch {
    return false;
  }
}

const SYNC_TABLE_RANK: Record<string, number> = {
  tenants: 1,
  users: 2,
  tenant_settings: 2.5,
  customers: 3,
  devices: 4,
  rooms: 5,
  cafe_tables: 5,
  product_categories: 5.5,
  products: 6,
  shifts: 7,
  sessions: 8,
  kitchen_orders: 8.5,
  kitchen_order_items: 8.6,
  session_orders: 9,
  session_transfers: 10,
  session_pauses: 11,
  invoices: 12,
  standalone_orders: 13,
  shift_expenses: 14,
  product_stock_logs: 15,
  reservations: 16,
  session_audit_log: 17,
  monthly_closings: 18,
};

interface PulledCloudSnapshot {
  users?: any[] | null;
  devices?: any[] | null;
  customers?: any[] | null;
  product_categories?: any[] | null;
  products?: any[] | null;
  rooms?: any[] | null;
  cafe_tables?: any[] | null;
  shifts?: any[] | null;
  sessions?: any[] | null;
  invoices?: any[] | null;
  reservations?: any[] | null;
  shift_expenses?: any[] | null;
  kitchen_orders?: any[] | null;
  kitchen_order_items?: any[] | null;
  session_orders?: any[] | null;
  standalone_orders?: any[] | null;
  session_transfers?: any[] | null;
  session_pauses?: any[] | null;
  product_stock_logs?: any[] | null;
  monthly_closings?: any[] | null;
  tenant_settings?: any[] | null;
}

/** Pull latest records from Supabase Cloud into local SQLite DB using Parallel Incremental Sync. */
export async function pullFromCloud(tenantId: string): Promise<void> {
  if (!cloudSupabase || !tenantId) return;

  const db = getDb();
  console.log(`[sync] Parallel pull from cloud for tenant: ${tenantId}...`);

  try {
    // Capture incremental watermarks concurrently before paginated cloud fetch
    const lastUsersSynced = getLastSyncedAt('users', tenantId);
    const lastDevicesSynced = getLastSyncedAt('devices', tenantId);
    const lastCustSynced = getLastSyncedAt('customers', tenantId);
    const lastSessSynced = getLastSyncedAt('sessions', tenantId);
    const lastInvSynced = getLastSyncedAt('invoices', tenantId);
    const lastResSynced = getLastSyncedAt('reservations', tenantId);
    const lastRoomSynced = getLastSyncedAt('rooms', tenantId);
    const lastTableSynced = getLastSyncedAt('cafe_tables', tenantId);
    const lastShiftSynced = getLastSyncedAt('shifts', tenantId);
    const lastExpSynced = getLastSyncedAt('shift_expenses', tenantId);
    const lastOrderSynced = getLastSyncedAt('session_orders', tenantId);
    const lastStSynced = getLastSyncedAt('standalone_orders', tenantId);
    const lastTrSynced = getLastSyncedAt('session_transfers', tenantId);
    const lastPauseSynced = getLastSyncedAt('session_pauses', tenantId);
    const lastStockSynced = getLastSyncedAt('product_stock_logs', tenantId);
    const lastCatSynced = getLastSyncedAt('product_categories', tenantId);
    const lastKitchenOrderSynced = getLastSyncedAt('kitchen_orders', tenantId);
    const lastKitchenItemSynced = getLastSyncedAt('kitchen_order_items', tenantId);
    const buildStockQuery = () => {
      let q = cloudSupabase!.from('product_stock_logs').select('*').eq('tenant_id', tenantId);
      if (lastStockSynced) q = q.gt('created_at', lastStockSynced);
      return q;
    };

    const lastClosingSynced = getLastSyncedAt('monthly_closings', tenantId);
    const buildClosingQuery = () => {
      let q = cloudSupabase!.from('monthly_closings').select('*').eq('tenant_id', tenantId);
      if (lastClosingSynced) q = q.gt('updated_at', lastClosingSynced);
      return q;
    };
    const lastTenantSettingsSynced = getLastSyncedAt('tenant_settings', tenantId);

    // Execute all queries concurrently with 1000+ row pagination support
    const [
      usersRes,
      devicesRes,
      customersRes,
      productsRes,
      sessionsRes,
      invoicesRes,
      reservationsRes,
      roomsRes,
      cafeTablesRes,
      shiftsRes,
      shiftExpensesRes,
      sessionOrdersRes,
      standaloneOrdersRes,
      transfersRes,
      pausesRes,
      stockLogsRes,
      closingsRes,
      categoriesRes,
      kitchenOrdersRes,
      kitchenItemsRes,
      tenantSettingsRes,
    ] = await Promise.all([
      fetchAllPages(() => {
        let q = cloudSupabase!.from('users').select('id, email, full_name, role, tenant_id, created_at, updated_at').eq('tenant_id', tenantId);
        if (lastUsersSynced) q = q.gt('updated_at', lastUsersSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('devices').select('*').eq('tenant_id', tenantId);
        if (lastDevicesSynced) q = q.gt('updated_at', lastDevicesSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('customers').select('*').eq('tenant_id', tenantId);
        if (lastCustSynced) q = q.gt('created_at', lastCustSynced);
        return q;
      }),
      fetchAllPages(() => cloudSupabase!.from('products').select('*').eq('tenant_id', tenantId)),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('sessions').select('*').eq('tenant_id', tenantId);
        if (lastSessSynced) q = q.or(`status.eq.active,created_at.gt.${lastSessSynced},ended_at.gt.${lastSessSynced}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('invoices').select('*').eq('tenant_id', tenantId);
        if (lastInvSynced) q = q.or(`issued_at.gt.${lastInvSynced},paid_at.gt.${lastInvSynced}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('reservations').select('*').eq('tenant_id', tenantId);
        if (lastResSynced) q = q.or(`status.in.(pending,active),created_at.gt.${lastResSynced}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('rooms').select('*').eq('tenant_id', tenantId);
        if (lastRoomSynced) q = q.gt('updated_at', lastRoomSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('cafe_tables').select('*').eq('tenant_id', tenantId);
        if (lastTableSynced) q = q.gt('updated_at', lastTableSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('shifts').select('*').eq('tenant_id', tenantId);
        if (lastShiftSynced) q = q.or(`status.eq.active,created_at.gt.${lastShiftSynced},ended_at.gt.${lastShiftSynced}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('shift_expenses').select('*').eq('tenant_id', tenantId);
        if (lastExpSynced) q = q.gt('created_at', lastExpSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_orders').select('*, session:sessions!inner(tenant_id)').eq('session.tenant_id', tenantId);
        if (lastOrderSynced) q = q.gt('created_at', lastOrderSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('standalone_orders').select('*').eq('tenant_id', tenantId);
        if (lastStSynced) q = q.gt('created_at', lastStSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_transfers').select('*').eq('tenant_id', tenantId);
        if (lastTrSynced) q = q.gt('created_at', lastTrSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_pauses').select('*').eq('tenant_id', tenantId);
        if (lastPauseSynced) q = q.or(`paused_at.gt.${lastPauseSynced},resumed_at.gt.${lastPauseSynced}`);
        return q;
      }),
      fetchAllPages(buildStockQuery),
      fetchAllPages(buildClosingQuery),
      fetchAllPages(() => cloudSupabase!.from('product_categories').select('*').eq('tenant_id', tenantId)),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('kitchen_orders').select('*').eq('tenant_id', tenantId);
        if (lastKitchenOrderSynced) q = q.or(`status.in.(pending,preparing,ready),updated_at.gt.${lastKitchenOrderSynced}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('kitchen_order_items').select('*').eq('tenant_id', tenantId);
        if (lastKitchenItemSynced) q = q.gt('created_at', lastKitchenItemSynced);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('tenant_settings').select('*').eq('tenant_id', tenantId);
        if (lastTenantSettingsSynced) q = q.gt('updated_at', lastTenantSettingsSynced);
        return q;
      }).catch(() => ({ data: [], error: null })),
    ]);

    const didMutate = await applyCloudSnapshotToSqlite(db, tenantId, {
      users: usersRes.data,
      devices: devicesRes.data,
      customers: customersRes.data,
      product_categories: categoriesRes.data,
      products: productsRes.data,
      rooms: roomsRes.data,
      cafe_tables: cafeTablesRes.data,
      shifts: shiftsRes.data,
      sessions: sessionsRes.data,
      invoices: invoicesRes.data,
      reservations: reservationsRes.data,
      shift_expenses: shiftExpensesRes.data,
      kitchen_orders: kitchenOrdersRes.data,
      kitchen_order_items: kitchenItemsRes.data,
      session_orders: sessionOrdersRes.data,
      standalone_orders: standaloneOrdersRes.data,
      session_transfers: transfersRes.data,
      session_pauses: pausesRes.data,
      product_stock_logs: stockLogsRes.data,
      monthly_closings: closingsRes.data,
      tenant_settings: tenantSettingsRes.data,
    }, {
      users: lastUsersSynced,
      devices: lastDevicesSynced,
      customers: lastCustSynced,
      product_categories: lastCatSynced,
      rooms: lastRoomSynced,
      cafe_tables: lastTableSynced,
      shifts: lastShiftSynced,
      sessions: lastSessSynced,
      invoices: lastInvSynced,
      reservations: lastResSynced,
      shift_expenses: lastExpSynced,
      kitchen_orders: lastKitchenOrderSynced,
      kitchen_order_items: lastKitchenItemSynced,
      session_orders: lastOrderSynced,
      standalone_orders: lastStSynced,
      session_transfers: lastTrSynced,
      session_pauses: lastPauseSynced,
      product_stock_logs: lastStockSynced,
      monthly_closings: lastClosingSynced,
      tenant_settings: lastTenantSettingsSynced,
    });

    if (didMutate) {
      saveDatabase();
    }
    console.log(`[sync] Successfully pulled parallel updates from cloud for tenant: ${tenantId}.`);
  } catch (err: any) {
    console.error('[sync] Error pulling from cloud:', err.message);
  }
}

/**
 * Applies a pulled cloud dataset (direct Supabase or Cloud Proxy API) into local SQLite safely.
 * Wrapped in a single SQLite transaction with O(1) pending-sync Set lookups and reused prepared
 * statements so thousands of rows commit in milliseconds without freezing the event loop.
 * Returns true if any rows were applied.
 */
function sortSyncQueueItems<T extends { table_name: string; operation?: string }>(
  items: T[],
  rankMap: Record<string, number>
): T[] {
  return [...items].sort((a, b) => {
    const aDel = a.operation === 'DELETE' ? 1 : 0;
    const bDel = b.operation === 'DELETE' ? 1 : 0;
    if (aDel !== bDel) return aDel - bDel;
    const rankA = rankMap[a.table_name] ?? 99;
    const rankB = rankMap[b.table_name] ?? 99;
    // Upserts: parents before children (ASC). Deletes: children before parents (DESC).
    return aDel ? rankB - rankA : rankA - rankB;
  });
}

async function applyCloudSnapshotToSqlite(
  db: ReturnType<typeof getDb>,
  tenantId: string,
  snap: PulledCloudSnapshot,
  wm: Record<string, string | null> = {},
  opts: { pruneCatalogTables?: boolean } = {}
): Promise<boolean> {
  const hasAnyRows =
    opts.pruneCatalogTables === true ||
    (snap.users?.length ?? 0) > 0 ||
    (snap.devices?.length ?? 0) > 0 ||
    (snap.customers?.length ?? 0) > 0 ||
    (snap.product_categories?.length ?? 0) > 0 ||
    (snap.products?.length ?? 0) > 0 ||
    (snap.rooms?.length ?? 0) > 0 ||
    (snap.cafe_tables?.length ?? 0) > 0 ||
    (snap.shifts?.length ?? 0) > 0 ||
    (snap.sessions?.length ?? 0) > 0 ||
    (snap.invoices?.length ?? 0) > 0 ||
    (snap.reservations?.length ?? 0) > 0 ||
    (snap.shift_expenses?.length ?? 0) > 0 ||
    (snap.kitchen_orders?.length ?? 0) > 0 ||
    (snap.kitchen_order_items?.length ?? 0) > 0 ||
    (snap.session_orders?.length ?? 0) > 0 ||
    (snap.standalone_orders?.length ?? 0) > 0 ||
    (snap.session_transfers?.length ?? 0) > 0 ||
    (snap.session_pauses?.length ?? 0) > 0 ||
    (snap.product_stock_logs?.length ?? 0) > 0 ||
    (snap.monthly_closings?.length ?? 0) > 0 ||
    (snap.tenant_settings?.length ?? 0) > 0;

  if (!hasAnyRows) {
    return false;
  }

  return withSqliteTransaction(() => {
  // Preload all unsynced sync_queue keys once inside the serialized transaction
  // (guarantees any concurrent endSession/transferSession commit is visible before deciding skips)
  const pendingQueueKeys = new Set<string>();
  try {
    const qStmt = db.prepare('SELECT table_name, record_id FROM sync_queue WHERE synced = 0');
    while (qStmt.step()) {
      const row = qStmt.getAsObject();
      if (row.table_name && row.record_id) {
        pendingQueueKeys.add(`${row.table_name}:${row.record_id}`);
      }
    }
    qStmt.free();
  } catch { }

  const unsyncedIdsCache = new Map<string, Set<string>>();
  const getUnsyncedIds = (tableName: string): Set<string> => {
    let set = unsyncedIdsCache.get(tableName);
    if (set) return set;
    set = new Set<string>();
    try {
      const s = db.prepare(`SELECT id FROM "${tableName}" WHERE synced = 0`);
      while (s.step()) {
        const r = s.getAsObject();
        if (r.id !== undefined && r.id !== null) set.add(String(r.id));
      }
      s.free();
    } catch { }
    unsyncedIdsCache.set(tableName, set);
    return set;
  };

  const isPendingFast = (tableName: string, recordId: string): boolean => {
    if (pendingQueueKeys.has(`${tableName}:${recordId}`)) return true;
    return getUnsyncedIds(tableName).has(recordId);
  };

  const lastUsersSynced = wm.users ?? getLastSyncedAt('users', tenantId);
  const lastDevicesSynced = wm.devices ?? getLastSyncedAt('devices', tenantId);
  const lastCustSynced = wm.customers ?? getLastSyncedAt('customers', tenantId);
  const lastCatSynced = wm.product_categories ?? getLastSyncedAt('product_categories', tenantId);
  const lastRoomSynced = wm.rooms ?? getLastSyncedAt('rooms', tenantId);
  const lastTableSynced = wm.cafe_tables ?? getLastSyncedAt('cafe_tables', tenantId);
  const lastShiftSynced = wm.shifts ?? getLastSyncedAt('shifts', tenantId);
  const lastSessSynced = wm.sessions ?? getLastSyncedAt('sessions', tenantId);
  const lastInvSynced = wm.invoices ?? getLastSyncedAt('invoices', tenantId);
  const lastResSynced = wm.reservations ?? getLastSyncedAt('reservations', tenantId);
  const lastExpSynced = wm.shift_expenses ?? getLastSyncedAt('shift_expenses', tenantId);
  const lastKitchenOrderSynced = wm.kitchen_orders ?? getLastSyncedAt('kitchen_orders', tenantId);
  const lastKitchenItemSynced = wm.kitchen_order_items ?? getLastSyncedAt('kitchen_order_items', tenantId);
  const lastOrderSynced = wm.session_orders ?? getLastSyncedAt('session_orders', tenantId);
  const lastStSynced = wm.standalone_orders ?? getLastSyncedAt('standalone_orders', tenantId);
  const lastTrSynced = wm.session_transfers ?? getLastSyncedAt('session_transfers', tenantId);
  const lastPauseSynced = wm.session_pauses ?? getLastSyncedAt('session_pauses', tenantId);
  const lastStockSynced = wm.product_stock_logs ?? getLastSyncedAt('product_stock_logs', tenantId);
  const lastClosingSynced = wm.monthly_closings ?? getLastSyncedAt('monthly_closings', tenantId);
  const lastTenantSettingsSynced = wm.tenant_settings ?? getLastSyncedAt('tenant_settings', tenantId);

  const usersRes = { data: snap.users };
  const devicesRes = { data: snap.devices };
  const customersRes = { data: snap.customers };
  const categoriesRes = { data: snap.product_categories };
  const productsRes = { data: snap.products };
  const roomsRes = { data: snap.rooms };
  const cafeTablesRes = { data: snap.cafe_tables };
  const shiftsRes = { data: snap.shifts };
  const sessionsRes = { data: snap.sessions };
  const invoicesRes = { data: snap.invoices };
  const reservationsRes = { data: snap.reservations };
  const shiftExpensesRes = { data: snap.shift_expenses };
  const kitchenOrdersRes = { data: snap.kitchen_orders };
  const kitchenItemsRes = { data: snap.kitchen_order_items };
  const sessionOrdersRes = { data: snap.session_orders };
  const standaloneOrdersRes = { data: snap.standalone_orders };
  const transfersRes = { data: snap.session_transfers };
  const pausesRes = { data: snap.session_pauses };
  const stockLogsRes = { data: snap.product_stock_logs };
  const closingsRes = { data: snap.monthly_closings };
  const tenantSettingsRes = { data: snap.tenant_settings };

  let appliedCount = 0;

  const execPreparedSafe = (
    stmt: ReturnType<typeof db.prepare>,
    params: any[],
    table: string,
    id: string
  ): boolean => {
    try {
      stmt.bind(params);
      stmt.step();
      appliedCount++;
      return true;
    } catch (err: any) {
      console.warn(`[sync] Row upsert skipped (${table}:${id}):`, err?.message || err);
      return false;
    } finally {
      try { stmt.reset(); } catch { }
    }
  };

  const nowIso = new Date().toISOString();

  // 0. Process users
  const users = usersRes.data;
  if (users && users.length > 0) {
    let maxUpdated = lastUsersSynced || '';
    const stmt = db.prepare(
      `INSERT INTO users (id, email, full_name, role, tenant_id, created_at, updated_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           email = excluded.email,
           full_name = excluded.full_name,
           role = excluded.role,
           tenant_id = excluded.tenant_id,
           updated_at = excluded.updated_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const u of users) {
        if (isPendingFast('users', u.id)) continue;
        execPreparedSafe(stmt, [
          u.id,
          u.email,
          u.full_name || null,
          u.role || 'staff',
          tenantId,
          u.created_at || nowIso,
          u.updated_at || nowIso,
        ], 'users', u.id);
        if (u.updated_at && u.updated_at > maxUpdated) maxUpdated = u.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('users', tenantId, maxUpdated);
  }

  // 1. Process devices
  const devices = devicesRes.data;
  if (devices && devices.length > 0) {
    let maxUpdated = lastDevicesSynced || '';
    const stmt = db.prepare(
      `INSERT INTO devices (id, name, type, status, specs, hourly_rate, hourly_rate_multi, archived, tenant_id, created_at, updated_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           type = excluded.type,
           status = excluded.status,
           specs = excluded.specs,
           hourly_rate = excluded.hourly_rate,
           hourly_rate_multi = excluded.hourly_rate_multi,
           archived = excluded.archived,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const d of devices) {
        if (isPendingFast('devices', d.id)) continue;
        execPreparedSafe(stmt, [
          d.id,
          d.name,
          d.type || 'pc',
          d.status || 'available',
          d.specs ? (typeof d.specs === 'string' ? d.specs : JSON.stringify(d.specs)) : null,
          Number(d.hourly_rate) || 0,
          d.hourly_rate_multi !== null && d.hourly_rate_multi !== undefined
            ? Number(d.hourly_rate_multi)
            : (Number(d.hourly_rate) || 0),
          d.archived ? 1 : 0,
          tenantId,
          d.created_at || nowIso,
          d.updated_at || nowIso,
        ], 'devices', d.id);
        if (d.updated_at && d.updated_at > maxUpdated) maxUpdated = d.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('devices', tenantId, maxUpdated);
  }

  // 2. Process customers
  const customers = customersRes.data;
  if (customers && customers.length > 0) {
    let maxCreated = lastCustSynced || '';
    const stmt = db.prepare(
      `INSERT INTO customers (id, username, name, phone, email, tenant_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           username = excluded.username,
           name = excluded.name,
           phone = excluded.phone,
           email = excluded.email,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const c of customers) {
        if (isPendingFast('customers', c.id)) continue;
        execPreparedSafe(stmt, [
          c.id, c.username || null, c.name, c.phone || null, c.email || null, tenantId, c.created_at || nowIso,
        ], 'customers', c.id);
        if (c.created_at && c.created_at > maxCreated) maxCreated = c.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('customers', tenantId, maxCreated);
  }

  // 2b. Process product_categories (must precede products due to FK)
  const categories = categoriesRes.data;
  if (categories && categories.length > 0) {
    let maxUpdated = lastCatSynced || '';
    for (const cat of categories) {
      if (isPendingFast('product_categories', cat.id)) continue;
      upsertCloudCategoryReconcilingDuplicate(db, tenantId, cat);
      appliedCount++;
      if (cat.updated_at && cat.updated_at > maxUpdated) maxUpdated = cat.updated_at;
    }
    if (maxUpdated) setLastSyncedAt('product_categories', tenantId, maxUpdated);
  }

  // 3. Process products
  const products = productsRes.data;
  if (products && products.length > 0) {
    const stmt = db.prepare(
      `INSERT INTO products (id, name, price, cost_price, stock, category_id, is_available, tenant_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           price = excluded.price,
           cost_price = excluded.cost_price,
           stock = excluded.stock,
           category_id = excluded.category_id,
           is_available = excluded.is_available,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const p of products) {
        if (isPendingFast('products', p.id)) continue;
        execPreparedSafe(stmt, [
          p.id,
          p.name,
          Number(p.price) || 0,
          p.cost_price !== null && p.cost_price !== undefined ? Number(p.cost_price) : null,
          Number(p.stock) || 0,
          p.category_id || null,
          p.is_available === false ? 0 : 1,
          tenantId,
          p.created_at || nowIso,
        ], 'products', p.id);
      }
    } finally {
      stmt.free();
    }
    setLastSyncedAt('products', tenantId, nowIso);
  }

  // 4. Process rooms
  const rooms = roomsRes.data;
  if (rooms && rooms.length > 0) {
    let maxUpdated = lastRoomSynced || '';
    const stmt = db.prepare(
      `INSERT INTO rooms (id, name, icon, device_id, tenant_id, created_at, updated_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           device_id = excluded.device_id,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const rm of rooms) {
        if (isPendingFast('rooms', rm.id)) continue;
        execPreparedSafe(stmt, [
          rm.id,
          rm.name,
          rm.icon || 'sports_esports',
          rm.device_id || null,
          tenantId,
          rm.created_at || nowIso,
          rm.updated_at || nowIso,
        ], 'rooms', rm.id);
        if (rm.updated_at && rm.updated_at > maxUpdated) maxUpdated = rm.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('rooms', tenantId, maxUpdated);
  }
  if (opts.pruneCatalogTables && Array.isArray(rooms)) {
    const cloudRoomIds = new Set<string>(rooms.map((rm: any) => String(rm.id)));
    try {
      const localStmt = db.prepare('SELECT id FROM rooms WHERE tenant_id = ? AND synced = 1');
      localStmt.bind([tenantId]);
      const toDelete: string[] = [];
      while (localStmt.step()) {
        const rid = String(localStmt.getAsObject().id || '');
        if (rid && !cloudRoomIds.has(rid) && !isPendingFast('rooms', rid)) {
          toDelete.push(rid);
        }
      }
      localStmt.free();
      for (const rid of toDelete) {
        db.run('DELETE FROM rooms WHERE id = ? AND tenant_id = ?', [rid, tenantId]);
        appliedCount++;
      }
    } catch { }
  }

  // 4b. Process cafe_tables
  const cafeTables = cafeTablesRes.data;
  if (cafeTables && cafeTables.length > 0) {
    let maxUpdated = lastTableSynced || '';
    const stmt = db.prepare(
      `INSERT INTO cafe_tables (id, table_number, name, capacity, device_id, tenant_id, created_at, updated_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           table_number = excluded.table_number,
           name = excluded.name,
           capacity = excluded.capacity,
           device_id = excluded.device_id,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const ct of cafeTables) {
        if (isPendingFast('cafe_tables', ct.id)) continue;
        execPreparedSafe(stmt, [
          ct.id,
          ct.table_number,
          ct.name,
          Number(ct.capacity) || 4,
          ct.device_id || null,
          tenantId,
          ct.created_at || nowIso,
          ct.updated_at || nowIso,
        ], 'cafe_tables', ct.id);
        if (ct.updated_at && ct.updated_at > maxUpdated) maxUpdated = ct.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('cafe_tables', tenantId, maxUpdated);
  }
  if (opts.pruneCatalogTables && Array.isArray(cafeTables)) {
    const cloudTableIds = new Set<string>(cafeTables.map((ct: any) => String(ct.id)));
    try {
      const localStmt = db.prepare('SELECT id FROM cafe_tables WHERE tenant_id = ? AND synced = 1');
      localStmt.bind([tenantId]);
      const toDelete: string[] = [];
      while (localStmt.step()) {
        const tid = String(localStmt.getAsObject().id || '');
        if (tid && !cloudTableIds.has(tid) && !isPendingFast('cafe_tables', tid)) {
          toDelete.push(tid);
        }
      }
      localStmt.free();
      for (const tid of toDelete) {
        db.run('DELETE FROM cafe_tables WHERE id = ? AND tenant_id = ?', [tid, tenantId]);
        appliedCount++;
      }
    } catch { }
  }
  if (opts.pruneCatalogTables && Array.isArray(devices)) {
    const cloudDeviceIds = new Set<string>(devices.map((d: any) => String(d.id)));
    try {
      const localStmt = db.prepare('SELECT id FROM devices WHERE tenant_id = ? AND synced = 1');
      localStmt.bind([tenantId]);
      const orphanDeviceIds: string[] = [];
      while (localStmt.step()) {
        const did = String(localStmt.getAsObject().id || '');
        if (did && !cloudDeviceIds.has(did) && !isPendingFast('devices', did)) {
          orphanDeviceIds.push(did);
        }
      }
      localStmt.free();
      for (const did of orphanDeviceIds) {
        try {
          // Only hard-delete if unreferenced; otherwise archive to preserve historical FK integrity
          const refRes = db.exec(
            `SELECT 1 FROM sessions WHERE device_id = ? LIMIT 1`,
            [did]
          );
          if (refRes[0]?.values?.length) {
            db.run(`UPDATE devices SET archived = 1, status = 'offline' WHERE id = ? AND tenant_id = ?`, [did, tenantId]);
          } else {
            db.run(`DELETE FROM devices WHERE id = ? AND tenant_id = ?`, [did, tenantId]);
          }
          appliedCount++;
        } catch { }
      }
    } catch { }
  }

  // 5. Process shifts
  const shifts = shiftsRes.data;
  if (shifts && shifts.length > 0) {
    let maxTime = lastShiftSynced || '';
    // Batch-load existing local shift states in chunks of 500 instead of 1 SELECT per row
    const localShiftsMap = new Map<string, { status: string; synced: number; total_revenue: number; total_expenses: number }>();
    const shiftIdList = shifts.map((sh: any) => sh.id).filter(Boolean);
    for (let i = 0; i < shiftIdList.length; i += 500) {
      const chunk = shiftIdList.slice(i, i + 500);
      const q = db.prepare(`SELECT id, status, synced, total_revenue, total_expenses FROM shifts WHERE id IN (${chunk.map(() => '?').join(',')})`);
      q.bind(chunk);
      while (q.step()) {
        const r = q.getAsObject();
        localShiftsMap.set(String(r.id), {
          status: String(r.status || ''),
          synced: Number(r.synced || 0),
          total_revenue: Number(r.total_revenue || 0),
          total_expenses: Number(r.total_expenses || 0),
        });
      }
      q.free();
    }

    const stmt = db.prepare(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, ended_at, opening_cash, closing_cash, total_revenue, total_expenses, notes, status, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           user_id = excluded.user_id,
           tenant_id = excluded.tenant_id,
           started_at = excluded.started_at,
           ended_at = excluded.ended_at,
           opening_cash = excluded.opening_cash,
           closing_cash = excluded.closing_cash,
           total_revenue = excluded.total_revenue,
           total_expenses = excluded.total_expenses,
           notes = excluded.notes,
           status = excluded.status,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const sh of shifts) {
        if (isPendingFast('shifts', sh.id)) continue;

        const local = localShiftsMap.get(sh.id);
        const localStatus = local?.status ?? null;
        const localSynced = local?.synced ?? null;
        const localRev = local?.total_revenue ?? 0;
        const localExp = local?.total_expenses ?? 0;

        if (localStatus === 'closed' && sh.status === 'active' && localSynced === 0) {
          continue;
        }

        // For active shifts, never downgrade local financial metrics with older cloud values
        const finalRev = (sh.status === 'active' || localStatus === 'active')
          ? Math.max(localRev, Number(sh.total_revenue) || 0)
          : (Number(sh.total_revenue) || 0);
        const finalExp = (sh.status === 'active' || localStatus === 'active')
          ? Math.max(localExp, Number(sh.total_expenses) || 0)
          : (Number(sh.total_expenses) || 0);

        execPreparedSafe(stmt, [
          sh.id,
          sh.user_id,
          tenantId,
          sh.started_at || nowIso,
          sh.ended_at || null,
          Number(sh.opening_cash) || 0,
          sh.closing_cash !== null && sh.closing_cash !== undefined ? Number(sh.closing_cash) : null,
          finalRev,
          finalExp,
          sh.notes || null,
          sh.status || 'active',
          sh.created_at || nowIso,
        ], 'shifts', sh.id);
        const candidateTime = sh.ended_at || sh.created_at || sh.started_at;
        if (candidateTime && candidateTime > maxTime) maxTime = candidateTime;
      }
    } finally {
      stmt.free();
    }
    if (maxTime) setLastSyncedAt('shifts', tenantId, maxTime);
  }

  // 6. Process sessions
  const sessions = sessionsRes.data;
  if (sessions && sessions.length > 0) {
    let maxTime = lastSessSynced || '';
    const localSessionsMap = new Map<string, { status: string; synced: number }>();
    const sessIdList = sessions.map((s: any) => s.id).filter(Boolean);
    for (let i = 0; i < sessIdList.length; i += 500) {
      const chunk = sessIdList.slice(i, i + 500);
      const q = db.prepare(`SELECT id, status, synced FROM sessions WHERE id IN (${chunk.map(() => '?').join(',')})`);
      q.bind(chunk);
      while (q.step()) {
        const r = q.getAsObject();
        localSessionsMap.set(String(r.id), {
          status: String(r.status || ''),
          synced: Number(r.synced || 0),
        });
      }
      q.free();
    }

    const stmt = db.prepare(
      `INSERT INTO sessions (id, device_id, customer_id, started_at, ended_at, duration_minutes, total_cost, status, session_type, play_mode, scheduled_end, hourly_rate_override, grace_period_minutes, is_overtime, overtime_minutes, edited_start_at, is_paused, total_paused_minutes, created_by, tenant_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           device_id = excluded.device_id,
           customer_id = excluded.customer_id,
           started_at = excluded.started_at,
           ended_at = excluded.ended_at,
           duration_minutes = excluded.duration_minutes,
           total_cost = excluded.total_cost,
           status = excluded.status,
           session_type = excluded.session_type,
           play_mode = excluded.play_mode,
           scheduled_end = excluded.scheduled_end,
           hourly_rate_override = excluded.hourly_rate_override,
           grace_period_minutes = excluded.grace_period_minutes,
           is_overtime = excluded.is_overtime,
           overtime_minutes = excluded.overtime_minutes,
           edited_start_at = excluded.edited_start_at,
           is_paused = excluded.is_paused,
           total_paused_minutes = excluded.total_paused_minutes,
           created_by = excluded.created_by,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const s of sessions) {
        if (isPendingFast('sessions', s.id)) continue;

        const local = localSessionsMap.get(s.id);
        const localStatus = local?.status ?? null;
        const localSynced = local?.synced ?? null;

        if (localStatus === 'ended' && s.status === 'active') {
          continue;
        }
        if (localSynced === 0 && localStatus === 'ended') {
          continue;
        }

        execPreparedSafe(stmt, [
          s.id,
          s.device_id,
          s.customer_id || null,
          s.started_at,
          s.ended_at || null,
          s.duration_minutes !== null ? Number(s.duration_minutes) : null,
          s.total_cost !== null ? Number(s.total_cost) : null,
          s.status || 'active',
          s.session_type || 'open',
          s.play_mode || 'single',
          s.scheduled_end || null,
          s.hourly_rate_override !== null ? Number(s.hourly_rate_override) : null,
          s.grace_period_minutes || 0,
          s.is_overtime ? 1 : 0,
          s.overtime_minutes || null,
          s.edited_start_at ? 1 : 0,
          s.is_paused ? 1 : 0,
          s.total_paused_minutes || 0,
          s.created_by || null,
          tenantId,
          s.created_at || nowIso,
        ], 'sessions', s.id);

        const candidateTime = s.ended_at || s.created_at || s.started_at;
        if (candidateTime && candidateTime > maxTime) maxTime = candidateTime;
      }
    } finally {
      stmt.free();
    }
    if (maxTime) setLastSyncedAt('sessions', tenantId, maxTime);
  }
  // Order-independent device status reconciliation from actual active sessions
  // (runs even when sessions array is empty so stranded 'in_use' devices self-heal)
  if (Array.isArray(sessions) || Array.isArray(devices)) {
    try {
      db.run(
        `UPDATE devices SET status = 'in_use'
           WHERE tenant_id = ? AND status != 'in_use' AND synced != 0
             AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'devices' AND synced = 0)
             AND id IN (SELECT device_id FROM sessions WHERE tenant_id = ? AND status = 'active' AND device_id IS NOT NULL)`,
        [tenantId, tenantId]
      );
      db.run(
        `UPDATE devices SET status = 'available'
           WHERE tenant_id = ? AND status = 'in_use' AND synced != 0
             AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'devices' AND synced = 0)
             AND id NOT IN (SELECT device_id FROM sessions WHERE tenant_id = ? AND status = 'active' AND device_id IS NOT NULL)`,
        [tenantId, tenantId]
      );
    } catch { }
  }

  // 7. Process invoices
  const invoices = invoicesRes.data;
  if (invoices && invoices.length > 0) {
    let maxTime = lastInvSynced || '';
    const delDupStmt = db.prepare('DELETE FROM invoices WHERE session_id = ? AND id != ?');
    const stmt = db.prepare(
      `INSERT INTO invoices (
          id, session_id, amount, subtotal, discount_amount, discount_type, discount_value,
          service_fee, service_rate, rounding_delta, final_play_mode, final_hourly_rate, notes, paid, payment_method, shift_id,
          created_by, issued_at, paid_at, tenant_id, synced, synced_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          amount = excluded.amount,
          subtotal = excluded.subtotal,
          discount_amount = excluded.discount_amount,
          discount_type = excluded.discount_type,
          discount_value = excluded.discount_value,
          service_fee = excluded.service_fee,
          service_rate = excluded.service_rate,
          rounding_delta = excluded.rounding_delta,
          final_play_mode = excluded.final_play_mode,
          final_hourly_rate = excluded.final_hourly_rate,
          notes = excluded.notes,
          paid = excluded.paid,
          payment_method = excluded.payment_method,
          shift_id = excluded.shift_id,
          created_by = excluded.created_by,
          issued_at = excluded.issued_at,
          paid_at = excluded.paid_at,
          tenant_id = excluded.tenant_id,
          synced = 1,
          synced_at = datetime('now')`
    );
    try {
      for (const inv of invoices) {
        if (isPendingFast('invoices', inv.id)) continue;
        // Reconcile any stale local invoice sharing the same session_id under a different UUID
        if (inv.session_id) {
          try {
            delDupStmt.bind([inv.session_id, inv.id]);
            delDupStmt.step();
          } catch { } finally {
            try { delDupStmt.reset(); } catch { }
          }
        }
        execPreparedSafe(stmt, [
          inv.id,
          inv.session_id,
          Number(inv.amount) || 0,
          Number(inv.subtotal) || 0,
          Number(inv.discount_amount) || 0,
          inv.discount_type || 'none',
          Number(inv.discount_value) || 0,
          Number(inv.service_fee) || 0,
          Number(inv.service_rate) || 0,
          Number(inv.rounding_delta) || 0,
          inv.final_play_mode || null,
          inv.final_hourly_rate !== null && inv.final_hourly_rate !== undefined ? Number(inv.final_hourly_rate) : null,
          inv.notes || null,
          inv.paid ? 1 : 0,
          inv.payment_method || 'cash',
          inv.shift_id || null,
          inv.created_by || null,
          inv.issued_at || nowIso,
          inv.paid_at || null,
          tenantId,
        ], 'invoices', inv.id);
        const candidateTime = inv.paid_at || inv.issued_at;
        if (candidateTime && candidateTime > maxTime) maxTime = candidateTime;
      }
    } finally {
      delDupStmt.free();
      stmt.free();
    }
    if (maxTime) setLastSyncedAt('invoices', tenantId, maxTime);
  }

  // 8. Process reservations
  const reservations = reservationsRes.data;
  if (reservations && reservations.length > 0) {
    let maxCreated = lastResSynced || '';
    const stmt = db.prepare(
      `INSERT INTO reservations (id, device_id, customer_id, reserved_from, reserved_until, status, notes, created_by, tenant_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           device_id = excluded.device_id,
           customer_id = excluded.customer_id,
           reserved_from = excluded.reserved_from,
           reserved_until = excluded.reserved_until,
           status = excluded.status,
           notes = excluded.notes,
           created_by = excluded.created_by,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const r of reservations) {
        if (isPendingFast('reservations', r.id)) continue;
        execPreparedSafe(stmt, [
          r.id,
          r.device_id,
          r.customer_id || null,
          r.reserved_from,
          r.reserved_until,
          r.status || 'pending',
          r.notes || null,
          r.created_by || null,
          tenantId,
          r.created_at || nowIso,
        ], 'reservations', r.id);
        if (r.created_at && r.created_at > maxCreated) maxCreated = r.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('reservations', tenantId, maxCreated);
  }

  // 9. Process shift expenses
  const shiftExpenses = shiftExpensesRes.data;
  if (shiftExpenses && shiftExpenses.length > 0) {
    let maxCreated = lastExpSynced || '';
    const stmt = db.prepare(
      `INSERT INTO shift_expenses (id, shift_id, tenant_id, amount, category, description, created_by, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           shift_id = excluded.shift_id,
           tenant_id = excluded.tenant_id,
           amount = excluded.amount,
           category = excluded.category,
           description = excluded.description,
           created_by = excluded.created_by,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const ex of shiftExpenses) {
        if (isPendingFast('shift_expenses', ex.id)) continue;
        execPreparedSafe(stmt, [
          ex.id,
          ex.shift_id,
          tenantId,
          Number(ex.amount) || 0,
          ex.category || '',
          ex.description || '',
          ex.created_by || null,
          ex.created_at || nowIso,
        ], 'shift_expenses', ex.id);
        if (ex.created_at && ex.created_at > maxCreated) maxCreated = ex.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('shift_expenses', tenantId, maxCreated);
  }

  // 9b. Process kitchen_orders and kitchen_order_items (must precede session_orders)
  const kitchenOrders = kitchenOrdersRes.data;
  if (kitchenOrders && kitchenOrders.length > 0) {
    let maxUpdated = lastKitchenOrderSynced || '';
    const stmt = db.prepare(
      `INSERT INTO kitchen_orders (
           id, tenant_id, session_id, order_number, business_date, status,
           location_label, notes, total_amount, client_request_id,
           created_by, preparing_by, ready_by, delivered_by, cancelled_by, cancel_reason,
           created_at, preparing_at, ready_at, delivered_at, cancelled_at, updated_at, synced, synced_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           location_label = excluded.location_label,
           notes = excluded.notes,
           total_amount = excluded.total_amount,
           preparing_by = excluded.preparing_by,
           ready_by = excluded.ready_by,
           delivered_by = excluded.delivered_by,
           cancelled_by = excluded.cancelled_by,
           cancel_reason = excluded.cancel_reason,
           preparing_at = excluded.preparing_at,
           ready_at = excluded.ready_at,
           delivered_at = excluded.delivered_at,
           cancelled_at = excluded.cancelled_at,
           updated_at = excluded.updated_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const ko of kitchenOrders) {
        if (isPendingFast('kitchen_orders', ko.id)) continue;
        execPreparedSafe(stmt, [
          ko.id,
          tenantId,
          ko.session_id,
          Number(ko.order_number) || 1,
          ko.business_date,
          ko.status || 'pending',
          ko.location_label || null,
          ko.notes || null,
          Number(ko.total_amount) || 0,
          ko.client_request_id || null,
          ko.created_by || null,
          ko.preparing_by || null,
          ko.ready_by || null,
          ko.delivered_by || null,
          ko.cancelled_by || null,
          ko.cancel_reason || null,
          ko.created_at || nowIso,
          ko.preparing_at || null,
          ko.ready_at || null,
          ko.delivered_at || null,
          ko.cancelled_at || null,
          ko.updated_at || nowIso,
        ], 'kitchen_orders', ko.id);
        if (ko.updated_at && ko.updated_at > maxUpdated) maxUpdated = ko.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('kitchen_orders', tenantId, maxUpdated);
  }

  const kitchenItems = kitchenItemsRes.data;
  if (kitchenItems && kitchenItems.length > 0) {
    let maxCreated = lastKitchenItemSynced || '';
    const stmt = db.prepare(
      `INSERT INTO kitchen_order_items (
           id, order_id, tenant_id, product_id, product_name,
           category_id, category_name, quantity, unit_price, total_price, notes, created_at, synced, synced_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           quantity = excluded.quantity,
           unit_price = excluded.unit_price,
           total_price = excluded.total_price,
           notes = excluded.notes,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const ki of kitchenItems) {
        if (isPendingFast('kitchen_order_items', ki.id)) continue;
        execPreparedSafe(stmt, [
          ki.id,
          ki.order_id,
          tenantId,
          ki.product_id,
          ki.product_name,
          ki.category_id || null,
          ki.category_name || null,
          Number(ki.quantity) || 1,
          Number(ki.unit_price) || 0,
          Number(ki.total_price) || 0,
          ki.notes || null,
          ki.created_at || nowIso,
        ], 'kitchen_order_items', ki.id);
        if (ki.created_at && ki.created_at > maxCreated) maxCreated = ki.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('kitchen_order_items', tenantId, maxCreated);
  }

  // 10. Process session orders
  const sessionOrders = sessionOrdersRes.data;
  if (sessionOrders && sessionOrders.length > 0) {
    let maxCreated = lastOrderSynced || '';
    const stmt = db.prepare(
      `INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, kitchen_order_item_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           session_id = excluded.session_id,
           product_id = excluded.product_id,
           quantity = excluded.quantity,
           unit_price = excluded.unit_price,
           total_price = excluded.total_price,
           kitchen_order_item_id = excluded.kitchen_order_item_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const so of sessionOrders) {
        if (isPendingFast('session_orders', so.id)) continue;
        execPreparedSafe(stmt, [
          so.id,
          so.session_id,
          so.product_id,
          Number(so.quantity) || 1,
          Number(so.unit_price) || 0,
          Number(so.total_price) || 0,
          so.kitchen_order_item_id || null,
          so.created_at || nowIso,
        ], 'session_orders', so.id);
        if (so.created_at && so.created_at > maxCreated) maxCreated = so.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('session_orders', tenantId, maxCreated);
  }

  // 11. Process standalone orders
  const standaloneOrders = standaloneOrdersRes.data;
  if (standaloneOrders && standaloneOrders.length > 0) {
    let maxCreated = lastStSynced || '';
    const stmt = db.prepare(
      `INSERT INTO standalone_orders (id, tenant_id, product_id, quantity, unit_price, cost_price, total_price, payment_method, shift_id, created_by, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           tenant_id = excluded.tenant_id,
           product_id = excluded.product_id,
           quantity = excluded.quantity,
           unit_price = excluded.unit_price,
           cost_price = excluded.cost_price,
           total_price = excluded.total_price,
           payment_method = excluded.payment_method,
           shift_id = excluded.shift_id,
           created_by = excluded.created_by,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const st of standaloneOrders) {
        if (isPendingFast('standalone_orders', st.id)) continue;
        execPreparedSafe(stmt, [
          st.id,
          tenantId,
          st.product_id,
          Number(st.quantity) || 1,
          Number(st.unit_price) || 0,
          st.cost_price !== null && st.cost_price !== undefined ? Number(st.cost_price) : null,
          Number(st.total_price) || 0,
          st.payment_method || 'cash',
          st.shift_id || null,
          st.created_by || null,
          st.created_at || nowIso,
        ], 'standalone_orders', st.id);
        if (st.created_at && st.created_at > maxCreated) maxCreated = st.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('standalone_orders', tenantId, maxCreated);
  }

  // 12. Process transfers
  const transfers = transfersRes.data;
  if (transfers && transfers.length > 0) {
    let maxCreated = lastTrSynced || '';
    const stmt = db.prepare(
      `INSERT INTO session_transfers (id, session_id, from_device_id, to_device_id, started_at, transferred_at, duration_minutes, hourly_rate, play_mode, cost, transferred_by, tenant_id, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           session_id = excluded.session_id,
           from_device_id = excluded.from_device_id,
           to_device_id = excluded.to_device_id,
           started_at = excluded.started_at,
           transferred_at = excluded.transferred_at,
           duration_minutes = excluded.duration_minutes,
           hourly_rate = excluded.hourly_rate,
           play_mode = excluded.play_mode,
           cost = excluded.cost,
           transferred_by = excluded.transferred_by,
           tenant_id = excluded.tenant_id,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const tr of transfers) {
        if (isPendingFast('session_transfers', tr.id)) continue;
        execPreparedSafe(stmt, [
          tr.id,
          tr.session_id,
          tr.from_device_id,
          tr.to_device_id,
          tr.started_at,
          tr.transferred_at || nowIso,
          Number(tr.duration_minutes) || 0,
          Number(tr.hourly_rate) || 0,
          tr.play_mode || 'single',
          Number(tr.cost) || 0,
          tr.transferred_by || null,
          tenantId,
          tr.created_at || nowIso,
        ], 'session_transfers', tr.id);
        if (tr.created_at && tr.created_at > maxCreated) maxCreated = tr.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('session_transfers', tenantId, maxCreated);
  }

  // 13. Process pauses
  const pauses = pausesRes.data;
  if (pauses && pauses.length > 0) {
    let maxTime = lastPauseSynced || '';
    const stmt = db.prepare(
      `INSERT INTO session_pauses (id, session_id, tenant_id, paused_at, resumed_at, paused_by, resumed_by, reason, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           session_id = excluded.session_id,
           tenant_id = excluded.tenant_id,
           paused_at = excluded.paused_at,
           resumed_at = excluded.resumed_at,
           paused_by = excluded.paused_by,
           resumed_by = excluded.resumed_by,
           reason = excluded.reason,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const p of pauses) {
        if (isPendingFast('session_pauses', p.id)) continue;
        execPreparedSafe(stmt, [
          p.id,
          p.session_id,
          tenantId,
          p.paused_at,
          p.resumed_at || null,
          p.paused_by || null,
          p.resumed_by || null,
          p.reason || null,
        ], 'session_pauses', p.id);
        const candidateTime = p.resumed_at || p.paused_at;
        if (candidateTime && candidateTime > maxTime) maxTime = candidateTime;
      }
    } finally {
      stmt.free();
    }
    if (maxTime) setLastSyncedAt('session_pauses', tenantId, maxTime);
  }

  // 14. Process stock logs
  const stockLogs = stockLogsRes.data;
  if (stockLogs && stockLogs.length > 0) {
    let maxCreated = lastStockSynced || '';
    const stmt = db.prepare(
      `INSERT INTO product_stock_logs (id, product_id, tenant_id, actor_id, change_type, delta, balance_after, reason, created_at, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           product_id = excluded.product_id,
           tenant_id = excluded.tenant_id,
           actor_id = excluded.actor_id,
           change_type = excluded.change_type,
           delta = excluded.delta,
           balance_after = excluded.balance_after,
           reason = excluded.reason,
           created_at = excluded.created_at,
           synced = 1,
           synced_at = datetime('now')`
    );
    try {
      for (const sl of stockLogs) {
        if (isPendingFast('product_stock_logs', sl.id)) continue;
        execPreparedSafe(stmt, [
          sl.id,
          sl.product_id,
          tenantId,
          sl.actor_id || null,
          sl.change_type || 'manual_adjustment',
          Number(sl.delta) || 0,
          Number(sl.balance_after) || 0,
          sl.reason || null,
          sl.created_at || nowIso,
        ], 'product_stock_logs', sl.id);
        if (sl.created_at && sl.created_at > maxCreated) maxCreated = sl.created_at;
      }
    } finally {
      stmt.free();
    }
    if (maxCreated) setLastSyncedAt('product_stock_logs', tenantId, maxCreated);
  }

  // 15. Process monthly_closings
  const closings = closingsRes.data;
  if (closings && closings.length > 0) {
    let maxUpdated = lastClosingSynced || '';
    const stmt = db.prepare(
      `INSERT INTO monthly_closings (
          id, tenant_id, year, month, status, total_revenue, device_revenue, cafe_revenue,
          total_expenses, net_profit, shifts_count, cash_discrepancy, opening_balance,
          closing_balance, closing_notes, closed_by, closed_at, created_at, updated_at, synced, synced_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          total_revenue = excluded.total_revenue,
          device_revenue = excluded.device_revenue,
          cafe_revenue = excluded.cafe_revenue,
          total_expenses = excluded.total_expenses,
          net_profit = excluded.net_profit,
          shifts_count = excluded.shifts_count,
          cash_discrepancy = excluded.cash_discrepancy,
          opening_balance = excluded.opening_balance,
          closing_balance = excluded.closing_balance,
          closing_notes = excluded.closing_notes,
          closed_by = excluded.closed_by,
          closed_at = excluded.closed_at,
          updated_at = excluded.updated_at,
          synced = 1,
          synced_at = datetime('now')`
    );
    try {
      for (const mc of closings) {
        if (isPendingFast('monthly_closings', mc.id)) continue;
        execPreparedSafe(stmt, [
          mc.id,
          tenantId,
          Number(mc.year),
          Number(mc.month),
          mc.status || 'open',
          Number(mc.total_revenue) || 0,
          Number(mc.device_revenue) || 0,
          Number(mc.cafe_revenue) || 0,
          Number(mc.total_expenses) || 0,
          Number(mc.net_profit) || 0,
          Number(mc.shifts_count) || 0,
          Number(mc.cash_discrepancy) || 0,
          Number(mc.opening_balance) || 0,
          Number(mc.closing_balance) || 0,
          mc.closing_notes || null,
          mc.closed_by || null,
          mc.closed_at || null,
          mc.created_at || nowIso,
          mc.updated_at || nowIso,
        ], 'monthly_closings', mc.id);
        if (mc.updated_at && mc.updated_at > maxUpdated) maxUpdated = mc.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('monthly_closings', tenantId, maxUpdated);
  }

  // 19. Process tenant_settings
  const tenantSettingsRows = tenantSettingsRes.data;
  if (tenantSettingsRows && tenantSettingsRows.length > 0) {
    let maxUpdated = lastTenantSettingsSynced || '';
    const stmt = db.prepare(
      `INSERT INTO tenant_settings (
          id, tenant_id, staff_can_adjust_invoice, staff_can_round_invoice,
          updated_by, created_at, updated_at, synced, synced_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          staff_can_adjust_invoice = excluded.staff_can_adjust_invoice,
          staff_can_round_invoice = excluded.staff_can_round_invoice,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at,
          synced = 1,
          synced_at = datetime('now')`
    );
    try {
      for (const ts of tenantSettingsRows) {
        const rowId = ts.id || tenantId;
        if (isPendingFast('tenant_settings', rowId)) continue;
        execPreparedSafe(stmt, [
          rowId,
          tenantId,
          ts.staff_can_adjust_invoice === false || ts.staff_can_adjust_invoice === 0 ? 0 : 1,
          ts.staff_can_round_invoice === false || ts.staff_can_round_invoice === 0 ? 0 : 1,
          ts.updated_by || null,
          ts.created_at || nowIso,
          ts.updated_at || nowIso,
        ], 'tenant_settings', rowId);
        if (ts.updated_at && ts.updated_at > maxUpdated) maxUpdated = ts.updated_at;
      }
    } finally {
      stmt.free();
    }
    if (maxUpdated) setLastSyncedAt('tenant_settings', tenantId, maxUpdated);
  }

  return appliedCount > 0;
  }, { autoSave: false });
}

export interface RunSyncOptions {
  /** Push local mutations only (skip 20-table pull). Used by triggerImmediateSync(). */
  pushOnly?: boolean;
  /** Ignore incremental watermark and pull full snapshot (used by manual Sync button). */
  forceFullPull?: boolean;
}

/** Proxy sync path for packaged Desktop clients using CLOUD_API_URL + tenant sync_token (no service-role key). */
async function runProxySync(cloudApiUrl: string, opts: RunSyncOptions = {}): Promise<void> {
  const db = getDb();
  const cfg = getActiveTenantConfig(db);
  if (!cfg?.tenant_id) return;
  if (!cfg.sync_token) {
    console.warn('[sync] Proxy sync skipped: missing sync_token (sign in once while online to link cloud sync).');
    return;
  }

  const tenantId = cfg.tenant_id;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.sync_token}`,
  };

  let didWriteLocal = false;

  // 1. Push queued local mutations to Cloud API in FK dependency order
  const stmt = db.prepare('SELECT * FROM sync_queue WHERE synced = 0 ORDER BY id ASC LIMIT 100');
  const rawItems: any[] = [];
  while (stmt.step()) rawItems.push(stmt.getAsObject());
  stmt.free();

  if (rawItems.length > 0) {
    const sortedItems = sortSyncQueueItems(rawItems, SYNC_TABLE_RANK);
    const pushPayload: any[] = [];
    const itemByQueueId = new Map<number, any>();
    for (const item of sortedItems) {
      let record: Record<string, any> | undefined;
      if (item.operation !== 'DELETE') {
        const rowStmt = db.prepare(`SELECT * FROM "${item.table_name}" WHERE "id" = ?`);
        rowStmt.bind([item.record_id]);
        if (rowStmt.step()) {
          record = cleanForCloud(item.table_name, rowStmt.getAsObject());
        }
        rowStmt.free();
        if (record?.tenant_id && record.tenant_id !== tenantId) {
          db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', ['[quarantine:tenant_mismatch]', item.id]);
          didWriteLocal = true;
          continue;
        }
      }
      itemByQueueId.set(item.id, item);
      pushPayload.push({
        queueId: item.id,
        table_name: item.table_name,
        record_id: item.record_id,
        operation: item.operation,
        record,
      });
    }

    if (pushPayload.length > 0) {
      const pushResp = await fetch(`${cloudApiUrl}/api/auth/cloud-sync/push`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ items: pushPayload }),
        signal: AbortSignal.timeout(15000),
      });
      if (pushResp.ok) {
        _consecutiveCloudFailures = 0;
        const pushJson: any = await pushResp.json();
        let okCount = 0;
        await withSqliteTransaction(() => {
          for (const r of pushJson.results || []) {
            const orig = itemByQueueId.get(r.queueId);
            if (r.success) {
              okCount++;
              db.run('UPDATE sync_queue SET synced = 1, error = NULL WHERE id = ?', [r.queueId]);
              if (orig && orig.operation !== 'DELETE') {
                try {
                  // Only mark row synced = 1 if no newer local mutation for this record was queued while push was in flight
                  db.run(
                    `UPDATE "${orig.table_name}" SET synced = 1, synced_at = datetime('now')
                     WHERE "id" = ?
                       AND NOT EXISTS (
                         SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0
                       )`,
                    [orig.record_id, orig.table_name, orig.record_id]
                  );
                } catch { }
              }
            } else {
              const currentAttempts = (orig?.error && String(orig.error).match(/\[attempt (\d+)\]/))
                ? parseInt(String(orig.error).match(/\[attempt (\d+)\]/)![1], 10)
                : 0;
              const nextAttempt = currentAttempts + 1;
              const errText = r.error || 'Proxy sync error';
              if (nextAttempt >= 5) {
                db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [`Skipped after ${nextAttempt} attempts: ${errText}`, r.queueId]);
              } else {
                db.run('UPDATE sync_queue SET error = ? WHERE id = ?', [`[attempt ${nextAttempt}] ${errText}`, r.queueId]);
              }
            }
          }
          didWriteLocal = true;
        }, { autoSave: false });
        console.log(`[sync] Proxy pushed ${okCount}/${pushPayload.length} item(s) to ${cloudApiUrl}.`);
        if (okCount > 0) {
          pruneSyncedQueue(db, 100);
        }
      } else {
        console.warn(`[sync] Proxy push failed with HTTP ${pushResp.status} from ${cloudApiUrl}`);
      }
    }
  }

  // Fast path: immediate post-mutation sync only pushes local writes (no redundant 20-table pull)
  if (opts.pushOnly) {
    if (didWriteLocal) saveDatabase();
    return;
  }

  // 2. Pull tenant status, signed license updates & incremental records from Cloud API
  const lastProxyPull = opts.forceFullPull ? null : getLastSyncedAt('__proxy_pull__', tenantId);
  const pullUrl = lastProxyPull
    ? `${cloudApiUrl}/api/auth/cloud-sync/pull?since=${encodeURIComponent(lastProxyPull)}`
    : `${cloudApiUrl}/api/auth/cloud-sync/pull`;

  const pullResp = await fetch(pullUrl, {
    headers,
    signal: AbortSignal.timeout(25000),
  });
  if (pullResp.ok) {
    _consecutiveCloudFailures = 0;
    const pullJson: any = await pullResp.json();
    // Batch all metadata + snapshot updates so saveDatabase() runs at most ONCE at the end
    setSuppressSave(true);
    try {
      if (pullJson?.license) {
        updateLocalSignedLicense(
          {
            status: pullJson.license.effective_status || pullJson.license.status,
            plan: pullJson.license.plan,
            expires_at: pullJson.license.effective_ends_at ?? pullJson.tenant?.expires_at ?? null,
            trial_started_at: pullJson.license.trial_started_at ?? null,
            trial_ends_at: pullJson.license.trial_ends_at ?? null,
            plan_ends_at: pullJson.license.plan_ends_at ?? null,
            is_grandfathered: Boolean(pullJson.license.is_grandfathered),
            signed_license_token: pullJson.signedLicenseToken ?? null,
            license_key_id: pullJson.licenseKeyId ?? null,
            server_time_iso: pullJson.serverTime || new Date().toISOString(),
          },
          db
        );
        didWriteLocal = true;
      } else if (pullJson?.tenant?.status) {
        updateActiveTenantStatus(pullJson.tenant.status, db, pullJson.tenant.plan, pullJson.tenant.expires_at);
        didWriteLocal = true;
      }
      if (pullJson?.commercial) {
        setCachedSetting('commercial_config', pullJson.commercial, db);
        didWriteLocal = true;
      }
    } finally {
      setSuppressSave(false);
    }

    if (pullJson?.data && typeof pullJson.data === 'object') {
      const applied = await applyCloudSnapshotToSqlite(db, tenantId, pullJson.data, {}, { pruneCatalogTables: true });
      if (applied) didWriteLocal = true;
    }

    setLastSyncedAt('__proxy_pull__', tenantId, pullJson.serverTime || new Date().toISOString());
    didWriteLocal = true;
    const now = Date.now();
    _lastFullSyncAt = now;
    _lastKitchenSyncAt = now;
    console.log(`[sync] Proxy ${pullJson?.incremental ? 'incremental' : 'full'} sync completed for tenant: ${tenantId}.`);
  } else {
    console.warn(`[sync] Proxy pull failed with HTTP ${pullResp.status} from ${cloudApiUrl}`);
  }
  if (didWriteLocal) {
    saveDatabase();
  }
}

export interface KitchenSyncOptions {
  /** Skip network round-trip if live SSE is connected and kitchen data was synced within this window (ms). */
  maxStaleMs?: number;
  /** Skip emitting local SSE notifications (used during checkout where caller immediately refreshes). */
  skipEmit?: boolean;
}

/**
 * Ultra-lightweight event-driven sync pull (?scope=kitchen, ~5-15 KB) for packaged Desktop clients.
 * Fetches only active/recent sessions, kitchen_orders, kitchen_order_items, session_orders, and products stock.
 * Safe to call right before checkout (endSession / getSessionSummary) or on Cloud SSE events — never throws.
 */
export async function syncKitchenScopeNow(timeoutMs = 2500, opts: KitchenSyncOptions = {}): Promise<boolean> {
  const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (cloudSupabase || isTestEnv) return false;
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudApiUrl) return false;

  // Fast path for checkout guard:
  // 1) If Cloud SSE bridge is live, no SSE event is pending pull, and we synced within maxStaleMs -> 0ms!
  if (opts.maxStaleMs && _cloudSseConnected && !_lightPullTimer && Date.now() - _lastKitchenSyncAt < opts.maxStaleMs) {
    return true;
  }
  // 2) If Cloud has failed repeatedly in the last 30s (offline café), don't freeze checkout waiting for timeout
  if (opts.maxStaleMs && _consecutiveCloudFailures >= 2 && Date.now() - _lastCloudFailureAt < 30_000) {
    return false;
  }

  if (_isLightPulling) return false;

  let db: ReturnType<typeof getDb>;
  try {
    db = getDb();
  } catch {
    return false;
  }
  const cfg = getActiveTenantConfig(db);
  if (!cfg?.tenant_id || !cfg?.sync_token) return false;

  _isLightPulling = true;
  try {
    const resp = await fetch(`${cloudApiUrl}/api/auth/cloud-sync/pull?scope=kitchen`, {
      headers: { Authorization: `Bearer ${cfg.sync_token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      _consecutiveCloudFailures++;
      _lastCloudFailureAt = Date.now();
      return false;
    }
    _consecutiveCloudFailures = 0;
    const json: any = await resp.json();
    _lastKitchenSyncAt = Date.now();
    if (json?.data && typeof json.data === 'object') {
      const applied = await applyCloudSnapshotToSqlite(db, cfg.tenant_id, json.data, {}, { pruneCatalogTables: true });
      if (applied) {
        saveDatabase();
      }
      // Wake up local Electron UI listeners with ONE coalesced event (prevents double refetch storms)
      if (!opts.skipEmit) {
        emitTenantEvent(cfg.tenant_id, 'order.status_changed', { source: 'cloud_sse', includesSessionUpdate: true });
      }
      return true;
    }
    return false;
  } catch {
    _consecutiveCloudFailures++;
    _lastCloudFailureAt = Date.now();
    return false;
  } finally {
    _isLightPulling = false;
  }
}

function scheduleLightKitchenPull(reason: string): void {
  if (_lightPullTimer) clearTimeout(_lightPullTimer);
  _lightPullTimer = setTimeout(() => {
    _lightPullTimer = null;
    syncKitchenScopeNow(10000)
      .then((ok) => {
        if (ok) console.log(`[sync] Light kitchen pull synced after cloud SSE event (${reason}).`);
      })
      .catch(() => { });
  }, 1500);
}

/**
 * Maintains a single lightweight persistent SSE connection from packaged Desktop to Cloud
 * (/api/kitchen-orders/events) so Waiter/Kitchen orders sync in ~1.5s instead of waiting 60s.
 * Automatically reconnects with exponential backoff when offline and uses zero DB queries while idle.
 */
export function ensureCloudSseBridge(): void {
  if (isCloudSyncDisabled()) return;
  const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
  if (cloudSupabase || isTestEnv) return;
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudApiUrl) return;

  let cfg: ReturnType<typeof getActiveTenantConfig> = null;
  try {
    cfg = getActiveTenantConfig(getDb());
  } catch {
    return;
  }
  if (!cfg?.tenant_id || !cfg?.sync_token) return;

  // Already running for the same token
  if (_cloudSseActive && _cloudSseToken === cfg.sync_token) return;

  // Restart with updated token if changed
  stopCloudSseBridge();
  _cloudSseActive = true;
  _cloudSseToken = cfg.sync_token;
  let backoffMs = 3000;

  const connect = async () => {
    if (!_cloudSseActive) return;
    let currentCfg: ReturnType<typeof getActiveTenantConfig> = null;
    try {
      currentCfg = getActiveTenantConfig(getDb());
    } catch {
      return;
    }
    if (!currentCfg?.sync_token) {
      _cloudSseActive = false;
      _cloudSseConnected = false;
      return;
    }

    const controller = new AbortController();
    _cloudSseController = controller;
    try {
      const resp = await fetch(`${cloudApiUrl}/api/kitchen-orders/events`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${currentCfg.sync_token}`,
        },
        signal: controller.signal,
      });

      if (!resp.ok || !resp.body) {
        throw new Error(`Cloud SSE HTTP ${resp.status}`);
      }

      _cloudSseConnected = true;
      _consecutiveCloudFailures = 0;
      backoffMs = 3000;
      console.log(`[sync] Cloud SSE bridge connected → ${cloudApiUrl}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (_cloudSseActive) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';

        for (const frame of frames) {
          if (!frame.trim() || frame.trim().startsWith(':')) continue;
          let eventType = 'message';
          const dataLines: string[] = [];
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) eventType = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (eventType === 'connected' || dataLines.length === 0) continue;
          try {
            const parsed = JSON.parse(dataLines.join('\n'));
            // Avoid echoing back our own desktop push
            if (parsed?.payload?.source === 'desktop_sync') continue;
            scheduleLightKitchenPull(parsed?.type || eventType);
          } catch {
            scheduleLightKitchenPull(eventType);
          }
        }
      }
    } catch (err: any) {
      if (!_cloudSseActive || controller.signal.aborted) return;
      _cloudSseConnected = false;
      // Back off quietly when offline
      if (backoffMs <= 6000) {
        console.warn(`[sync] Cloud SSE bridge disconnected (${err?.message || 'network'}), retrying in ${Math.round(backoffMs / 1000)}s...`);
      }
    } finally {
      _cloudSseConnected = false;
      if (_cloudSseController === controller) _cloudSseController = null;
    }

    if (_cloudSseActive) {
      _cloudSseReconnectTimer = setTimeout(() => {
        _cloudSseReconnectTimer = null;
        void connect();
      }, backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30000);
    }
  };

  void connect();
}

function stopCloudSseBridge(): void {
  _cloudSseActive = false;
  _cloudSseConnected = false;
  _cloudSseToken = '';
  if (_cloudSseController) {
    _cloudSseController.abort();
    _cloudSseController = null;
  }
  if (_cloudSseReconnectTimer) {
    clearTimeout(_cloudSseReconnectTimer);
    _cloudSseReconnectTimer = null;
  }
  if (_lightPullTimer) {
    clearTimeout(_lightPullTimer);
    _lightPullTimer = null;
  }
}

/** Processes outstanding items in the SQLite sync queue. */
export async function runSync(opts: RunSyncOptions = {}): Promise<void> {
  if (isCloudSyncDisabled()) return;
  if (_isSyncing) {
    if (opts.pushOnly) _pendingImmediatePush = true;
    return;
  }

  // Packaged Desktop mode: sync securely through Railway Cloud API if cloudSupabase is unavailable
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudSupabase) {
    if (!cloudApiUrl) return;
    _isSyncing = true;
    try {
      await runProxySync(cloudApiUrl, opts);
    } catch (err: any) {
      _consecutiveCloudFailures++;
      _lastCloudFailureAt = Date.now();
      console.warn('[sync] Proxy sync cycle skipped:', err?.message || err);
    } finally {
      _isSyncing = false;
      if (_pendingImmediatePush) {
        _pendingImmediatePush = false;
        setTimeout(() => {
          void runSync({ pushOnly: true });
        }, 150);
      }
    }
    return;
  }

  const isOnline = await checkOnline();
  if (!isOnline) {
    console.log('[sync] Cloud is offline, skipping sync cycle.');
    return;
  }

  // 1. Check subscription status (skip on fast pushOnly bursts)
  if (!opts.pushOnly) {
    await verifySubscription();
  }

  _isSyncing = true;
  console.log('[sync] Starting sync cycle...');

  const db = getDb();
  try {
    // 2. Determine local tenant ID
    const tenantId = getActiveTenantId(db);
    if (!tenantId) {
      console.log('[sync] No active tenant configured, skipping sync cycle.');
      return;
    }

    const TENANT_SCOPED_TABLES = new Set([
      'users',
      'devices',
      'customers',
      'sessions',
      'invoices',
      'reservations',
      'products',
      'product_categories',
      'rooms',
      'cafe_tables',
      'shifts',
      'shift_expenses',
      'kitchen_orders',
      'kitchen_order_items',
      'standalone_orders',
      'session_transfers',
      'session_pauses',
      'product_stock_logs',
      'monthly_closings',
      'activity_logs',
      'tenant_settings',
    ]);

    // 3. Push local changes from SQLite up to Cloud FIRST
    const TABLE_RANK: Record<string, number> = {
      tenants: 1,
      users: 2,
      tenant_settings: 2.5,
      customers: 3,
      devices: 4,
      rooms: 5,
      cafe_tables: 5,
      product_categories: 5.5,
      products: 6,
      shifts: 7,
      sessions: 8,
      kitchen_orders: 8.5,
      kitchen_order_items: 8.6,
      session_orders: 9,
      session_transfers: 10,
      session_pauses: 11,
      invoices: 12,
      standalone_orders: 13,
      shift_expenses: 14,
      product_stock_logs: 15,
      reservations: 16,
      session_audit_log: 17,
      monthly_closings: 18,
      activity_logs: 19,
    };

    // Get unsynced queue items
    const stmt = db.prepare('SELECT * FROM sync_queue WHERE synced = 0 ORDER BY id ASC LIMIT 100');
    const rawItems: any[] = [];
    while (stmt.step()) {
      rawItems.push(stmt.getAsObject());
    }
    stmt.free();

    if (rawItems.length > 0) {
      // Sort items by dependency rank (upserts ASC, deletes DESC)
      const items = sortSyncQueueItems(rawItems, TABLE_RANK);

      console.log(`[sync] Found ${items.length} item(s) to synchronize.`);

      for (const item of items) {
        const { id: queueId, table_name: tableName, record_id: recordId, operation, payload: rawPayload } = item;
        let success = false;
        let errorMsg = '';
        let isQuarantined = false;

        try {
          if (operation === 'DELETE') {
            // Check payload if available for tenant mismatch
            if (rawPayload) {
              try {
                const parsed = JSON.parse(rawPayload);
                if (parsed.tenant_id && parsed.tenant_id !== tenantId) {
                  const mismatchMsg = `[quarantine:tenant_mismatch] payload tenant (${parsed.tenant_id}) !== active tenant (${tenantId})`;
                  console.warn(`[sync] Tenant mismatch on DELETE: record tenant = ${parsed.tenant_id}, active tenant = ${tenantId}, table = ${tableName}, record_id = ${recordId}`);
                  db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [mismatchMsg, queueId]);
                  isQuarantined = true;
                  continue;
                }
              } catch { }
            }

            let deleteQuery = cloudSupabase.from(tableName).delete().eq('id', recordId);
            if (TENANT_SCOPED_TABLES.has(tableName)) {
              deleteQuery = deleteQuery.eq('tenant_id', tenantId);
            }

            const { error } = await deleteQuery;
            if (error) throw error;
            success = true;
          } else {
            const localStmt = db.prepare(`SELECT * FROM "${tableName}" WHERE "id" = ?`);
            localStmt.bind([recordId]);

            if (localStmt.step()) {
              const record = localStmt.getAsObject();
              localStmt.free();

              // Resolve record tenant ID
              let recordTenantId: string | null = null;
              if (record.tenant_id) {
                recordTenantId = record.tenant_id as string;
              } else if (tableName === 'session_orders' || tableName === 'session_audit_log') {
                try {
                  const sessStmt = db.prepare('SELECT tenant_id FROM sessions WHERE id = ?');
                  sessStmt.bind([record.session_id]);
                  if (sessStmt.step()) {
                    recordTenantId = sessStmt.getAsObject().tenant_id as string;
                  }
                  sessStmt.free();
                } catch { }
              }

              // SYNC SAFETY GUARD: Mismatched tenant records must never be pushed to cloud
              if (recordTenantId && recordTenantId !== tenantId) {
                const mismatchMsg = `[quarantine:tenant_mismatch] record tenant (${recordTenantId}) !== active tenant (${tenantId})`;
                console.warn(
                  `[sync] Tenant mismatch: record tenant = ${recordTenantId}, active tenant = ${tenantId}, table = ${tableName}, record_id = ${recordId}`
                );
                db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [mismatchMsg, queueId]);
                isQuarantined = true;
                continue;
              }

              const cleanedRecord = cleanForCloud(tableName, record);
              const { error } = await cloudSupabase
                .from(tableName)
                .upsert(cleanedRecord);

              if (error) {
                // Auto-reconcile offline-seeded product_categories that collide with Cloud's unique name constraint
                if (
                  tableName === 'product_categories' &&
                  ((error as any).code === '23505' || /uq_product_categories_tenant_name|duplicate key/i.test(error.message || ''))
                ) {
                  const { data: cloudCats } = await cloudSupabase
                    .from('product_categories')
                    .select('*')
                    .eq('tenant_id', tenantId);
                  const matched = (cloudCats || []).find(
                    (c: any) => String(c.name || '').trim().toLowerCase() === String(record.name || '').trim().toLowerCase()
                  );
                  if (matched) {
                    upsertCloudCategoryReconcilingDuplicate(db, tenantId, matched);
                    success = true;
                  } else {
                    throw error;
                  }
                } else {
                  throw error;
                }
              } else {
                success = true;
                // Only mark row synced = 1 if no newer local mutation for this record was queued while push was in flight
                db.run(
                  `UPDATE "${tableName}" SET synced = 1, synced_at = datetime('now')
                   WHERE "id" = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0 AND id != ?
                     )`,
                  [recordId, tableName, recordId, queueId]
                );
              }
            } else {
              localStmt.free();
              success = true;
            }
          }
        } catch (err: any) {
          errorMsg = err.message || 'Unknown sync error';
          console.error(`[sync] Failed item ${queueId} (${tableName}:${recordId}):`, errorMsg);
        }

        if (isQuarantined) {
          continue;
        }

        if (success) {
          db.run('UPDATE sync_queue SET synced = 1, error = NULL WHERE id = ?', [queueId]);
          console.log(`[sync] Synced ${operation} for ${tableName}:${recordId}`);
        } else {
          // Track retry attempts instead of immediately permanently skipping
          const currentAttempts = (item.error && item.error.match(/\[attempt (\d+)\]/))
            ? parseInt(item.error.match(/\[attempt (\d+)\]/)![1], 10)
            : 0;
          const nextAttempt = currentAttempts + 1;

          if (nextAttempt >= 5) {
            db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [`Skipped after ${nextAttempt} attempts: ${errorMsg}`, queueId]);
            console.warn(`[sync] Item ${queueId} (${tableName}:${recordId}) permanently skipped after ${nextAttempt} attempts.`);
          } else {
            db.run('UPDATE sync_queue SET error = ? WHERE id = ?', [`[attempt ${nextAttempt}] ${errorMsg}`, queueId]);
          }
        }
      }
    }

    // 4. Then pull latest changes from Cloud down to SQLite (unless pushOnly fast-path)
    if (tenantId && !opts.pushOnly) {
      await pullFromCloud(tenantId);
    }

    if (rawItems.length > 0) {
      pruneSyncedQueue(db, 100);
      saveDatabase();
    }
  } catch (err: any) {
    console.error('[sync] Error in sync execution:', err.message);
  } finally {
    _isSyncing = false;
    console.log('[sync] Sync cycle finished.');
    if (_pendingImmediatePush) {
      _pendingImmediatePush = false;
      setTimeout(() => {
        void runSync({ pushOnly: true });
      }, 150);
    }
  }
}

/** Prepares a SQLite record row for Cloud Supabase compatibility. */
function cleanForCloud(tableName: string, record: Record<string, any>): Record<string, any> {
  const result = { ...record };

  // Remove local-only tracking columns
  delete result.synced;
  delete result.synced_at;
  delete result.password_hash; // Security: do not push local password hashes to cloud

  // List of tables and their column type converters
  const boolCols = [
    'paid', 'archived', 'is_overtime', 'edited_start_at', 'is_paused', 'is_available', 'is_active',
    'staff_can_adjust_invoice', 'staff_can_round_invoice',
  ];
  const jsonCols = ['specs', 'metadata'];
  const realCols = [
    'hourly_rate',
    'hourly_rate_multi',
    'hourly_rate_override',
    'final_hourly_rate',
    'amount',
    'total_cost',
    'total_amount',
    'price',
    'cost_price',
    'stock',
    'sort_order',
    'order_number',
    'unit_price',
    'total_price',
    'opening_cash',
    'closing_cash',
    'total_revenue',
    'total_expenses',
    'cost',
    'subtotal',
    'discount_amount',
    'discount_value',
    'service_fee',
    'service_rate',
    'rounding_delta',
  ];

  for (const key of Object.keys(result)) {
    if (boolCols.includes(key)) {
      result[key] = !!result[key];
    }
    if (jsonCols.includes(key) && typeof result[key] === 'string') {
      try {
        result[key] = JSON.parse(result[key]);
      } catch {
        // Keep as string
      }
    }
    if (realCols.includes(key) && result[key] !== null) {
      result[key] = Number(result[key]);
    }
  }

  return result;
}

/**
 * Trigger an immediate lightweight push after a critical operation
 * (e.g. start/close shift, start/end session).
 * Debounces rapid calls — waits 1.5 seconds after the last call and pushes local mutations
 * without running a redundant 20-table cloud pull.
 */
export function triggerImmediateSync(): void {
  if (isCloudSyncDisabled()) return;
  if (_immediateSyncTimer) {
    clearTimeout(_immediateSyncTimer);
  }
  _immediateSyncTimer = setTimeout(() => {
    _immediateSyncTimer = null;
    runSync({ pushOnly: true }).catch(err => console.error('[sync] Immediate push failed:', err));
  }, 1500);
}

/** Start the background sync worker. */
export function startSyncEngine(intervalMs = 60000): void {
  if (isCloudSyncDisabled()) {
    console.log('[sync] Cloud sync disabled (Local-Only / Offline LAN mode). Zero external cloud traffic.');
    return;
  }
  if (_syncInterval) return;

  // Connect lightweight Cloud SSE bridge quickly, and stagger initial sync after UI boot settles
  setTimeout(() => {
    ensureCloudSseBridge();
  }, 1500);
  setTimeout(() => {
    runSync().catch(err => console.error('[sync] Startup sync failed:', err));
  }, 3500);

  _syncInterval = setInterval(() => {
    ensureCloudSseBridge();
    // When Cloud SSE bridge is connected & there are no queued local writes,
    // relax periodic incremental sync to every 3 minutes (reduces idle server & DB load)
    if (!cloudSupabase && _cloudSseConnected && Date.now() - _lastFullSyncAt < 180000) {
      try {
        const qRes = getDb().exec('SELECT COUNT(*) FROM sync_queue WHERE synced = 0');
        const pendingCount = Number(qRes[0]?.values[0]?.[0] || 0);
        if (pendingCount === 0) return;
      } catch { }
    }
    runSync().catch(err => console.error('[sync] Sync worker failed:', err));
  }, intervalMs);

  console.log(`[sync] Sync Engine running (interval: ${intervalMs / 1000}s)`);
}

/** Stop the background sync worker. */
export function stopSyncEngine(): void {
  stopCloudSseBridge();
  if (_syncInterval) {
    clearInterval(_syncInterval);
    _syncInterval = null;
    console.log('[sync] Sync Engine stopped.');
  }
  if (_immediateSyncTimer) {
    clearTimeout(_immediateSyncTimer);
    _immediateSyncTimer = null;
  }
}
