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
let _inFlightSyncPromise: Promise<SyncRunResult> | null = null;
let _pendingImmediatePush = false;
let _pendingFullPull = false;
let _pendingForceFullPull = false;
let _immediateSyncTimer: ReturnType<typeof setTimeout> | null = null;
let _incrementalPullTimer: ReturnType<typeof setTimeout> | null = null;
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
let _syncAuthExpired = false;

export interface SyncRunResult {
  ok: boolean;
  pushed: number;
  failedPush: number;
  pulled: boolean;
  authExpired?: boolean;
  skipped?: boolean;
  error?: string;
}

export function getSyncEngineStatus() {
  return {
    isSyncing: _isSyncing,
    sseConnected: _cloudSseConnected,
    lastFullSyncAt: _lastFullSyncAt ? new Date(_lastFullSyncAt).toISOString() : null,
    consecutiveCloudFailures: _consecutiveCloudFailures,
    authExpired: _syncAuthExpired,
  };
}

/** Subtracts a small overlap window from incremental watermarks to avoid MVCC/sub-ms skips. */
function subtractSafetyOverlap(iso: string | null, overlapMs = 10_000): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Date(parsed.getTime() - overlapMs).toISOString();
}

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

    const safeUsersSince = subtractSafetyOverlap(lastUsersSynced);
    const safeDevicesSince = subtractSafetyOverlap(lastDevicesSynced);
    const safeCustSince = subtractSafetyOverlap(lastCustSynced);
    const safeSessSince = subtractSafetyOverlap(lastSessSynced);
    const safeInvSince = subtractSafetyOverlap(lastInvSynced);
    const safeResSince = subtractSafetyOverlap(lastResSynced);
    const safeRoomSince = subtractSafetyOverlap(lastRoomSynced);
    const safeTableSince = subtractSafetyOverlap(lastTableSynced);
    const safeShiftSince = subtractSafetyOverlap(lastShiftSynced);
    const safeExpSince = subtractSafetyOverlap(lastExpSynced);
    const safeOrderSince = subtractSafetyOverlap(lastOrderSynced);
    const safeStSince = subtractSafetyOverlap(lastStSynced);
    const safeTrSince = subtractSafetyOverlap(lastTrSynced);
    const safePauseSince = subtractSafetyOverlap(lastPauseSynced);
    const safeStockSince = subtractSafetyOverlap(lastStockSynced);
    const safeKitchenOrderSince = subtractSafetyOverlap(lastKitchenOrderSynced);
    const safeKitchenItemSince = subtractSafetyOverlap(lastKitchenItemSynced);
    const twoDaysAgoIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

    const buildStockQuery = () => {
      let q = cloudSupabase!.from('product_stock_logs').select('*').eq('tenant_id', tenantId);
      if (safeStockSince) q = q.gt('created_at', safeStockSince);
      return q;
    };

    const lastClosingSynced = getLastSyncedAt('monthly_closings', tenantId);
    const safeClosingSince = subtractSafetyOverlap(lastClosingSynced);
    const buildClosingQuery = () => {
      let q = cloudSupabase!.from('monthly_closings').select('*').eq('tenant_id', tenantId);
      if (safeClosingSince) q = q.gt('updated_at', safeClosingSince);
      return q;
    };
    const lastTenantSettingsSynced = getLastSyncedAt('tenant_settings', tenantId);
    const safeTenantSettingsSince = subtractSafetyOverlap(lastTenantSettingsSynced);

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
        if (safeUsersSince) q = q.gt('updated_at', safeUsersSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('devices').select('*').eq('tenant_id', tenantId);
        if (safeDevicesSince) q = q.gt('updated_at', safeDevicesSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('customers').select('*').eq('tenant_id', tenantId);
        if (safeCustSince) q = q.gt('created_at', safeCustSince);
        return q;
      }),
      fetchAllPages(() => cloudSupabase!.from('products').select('*').eq('tenant_id', tenantId)),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('sessions').select('*').eq('tenant_id', tenantId);
        if (safeSessSince) q = q.or(`status.eq.active,created_at.gt.${safeSessSince},ended_at.gt.${safeSessSince}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('invoices').select('*').eq('tenant_id', tenantId);
        if (safeInvSince) q = q.or(`paid.eq.false,issued_at.gt.${safeInvSince},paid_at.gt.${safeInvSince}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('reservations').select('*').eq('tenant_id', tenantId);
        if (safeResSince) q = q.or(`status.in.(pending,active),created_at.gt.${safeResSince},reserved_until.gt.${twoDaysAgoIso}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('rooms').select('*').eq('tenant_id', tenantId);
        if (safeRoomSince) q = q.gt('updated_at', safeRoomSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('cafe_tables').select('*').eq('tenant_id', tenantId);
        if (safeTableSince) q = q.gt('updated_at', safeTableSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('shifts').select('*').eq('tenant_id', tenantId);
        if (safeShiftSince) q = q.or(`status.eq.active,created_at.gt.${safeShiftSince},ended_at.gt.${safeShiftSince}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('shift_expenses').select('*').eq('tenant_id', tenantId);
        if (safeExpSince) q = q.gt('created_at', safeExpSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_orders').select('*, session:sessions!inner(tenant_id)').eq('session.tenant_id', tenantId);
        if (safeOrderSince) q = q.gt('created_at', safeOrderSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('standalone_orders').select('*').eq('tenant_id', tenantId);
        if (safeStSince) q = q.gt('created_at', safeStSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_transfers').select('*').eq('tenant_id', tenantId);
        if (safeTrSince) q = q.gt('created_at', safeTrSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('session_pauses').select('*').eq('tenant_id', tenantId);
        if (safePauseSince) q = q.or(`resumed_at.is.null,paused_at.gt.${safePauseSince},resumed_at.gt.${safePauseSince}`);
        return q;
      }),
      fetchAllPages(buildStockQuery),
      fetchAllPages(buildClosingQuery),
      fetchAllPages(() => cloudSupabase!.from('product_categories').select('*').eq('tenant_id', tenantId)),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('kitchen_orders').select('*').eq('tenant_id', tenantId);
        if (safeKitchenOrderSince) q = q.or(`status.in.(pending,preparing,ready),updated_at.gt.${safeKitchenOrderSince}`);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('kitchen_order_items').select('*').eq('tenant_id', tenantId);
        if (safeKitchenItemSince) q = q.gt('created_at', safeKitchenItemSince);
        return q;
      }),
      fetchAllPages(() => {
        let q = cloudSupabase!.from('tenant_settings').select('*').eq('tenant_id', tenantId);
        if (safeTenantSettingsSince) q = q.gt('updated_at', safeTenantSettingsSince);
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
function sortSyncQueueItems<T extends { table_name: string; operation?: string; record?: Record<string, any> }>(
  items: T[],
  rankMap: Record<string, number>
): T[] {
  const getStatePriority = (item: T): number => {
    const rec = item.record;
    if (!rec) return 0;
    if (item.table_name === 'shifts') return rec.status === 'active' ? 1 : 0;
    if (item.table_name === 'sessions') return rec.status === 'active' ? 1 : 0;
    if (item.table_name === 'session_pauses') return rec.resumed_at ? 0 : 1;
    return 0;
  };

  return [...items].sort((a, b) => {
    const aDel = a.operation === 'DELETE' ? 1 : 0;
    const bDel = b.operation === 'DELETE' ? 1 : 0;
    if (aDel !== bDel) return aDel - bDel;
    const rankA = rankMap[a.table_name] ?? 99;
    const rankB = rankMap[b.table_name] ?? 99;
    // Upserts: parents before children (ASC). Deletes: children before parents (DESC).
    if (rankA !== rankB) return aDel ? rankB - rankA : rankA - rankB;
    // Within the same table, always close/end old active rows before activating replacements
    if (!aDel) {
      const stateDiff = getStatePriority(a) - getStatePriority(b);
      if (stateDiff !== 0) return stateDiff;
    }
    return 0;
  });
}

/**
 * Rescues any quarantined (synced = 2) child sync_queue rows (invoices, shift_expenses,
 * standalone_orders) linked to a shift once that shift's conflict is resolved.
 */
function rescueQuarantinedShiftChildren(db: ReturnType<typeof getDb>, shiftId: string): number {
  let rescued = 0;
  const childTables = ['invoices', 'shift_expenses', 'standalone_orders'] as const;
  for (const tbl of childTables) {
    try {
      const idStmt = db.prepare(`SELECT id, synced FROM "${tbl}" WHERE shift_id = ?`);
      idStmt.bind([shiftId]);
      const ids: Array<{ id: string; synced: number }> = [];
      while (idStmt.step()) {
        const r = idStmt.getAsObject();
        if (r.id) ids.push({ id: String(r.id), synced: Number(r.synced || 0) });
      }
      idStmt.free();
      for (const row of ids) {
        db.run(
          `UPDATE sync_queue SET synced = 0, error = NULL
           WHERE table_name = ? AND record_id = ? AND synced = 2
             AND (error IS NULL OR error NOT LIKE '[quarantine:tenant_mismatch]%')`,
          [tbl, row.id]
        );
        const mod = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
        if (mod > 0) {
          rescued += mod;
        } else if (row.synced === 0) {
          // Ensure unsynced child row has a pending queue item
          const qCheck = db.prepare(
            `SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0 LIMIT 1`
          );
          qCheck.bind([tbl, row.id]);
          const hasPending = qCheck.step();
          qCheck.free();
          if (!hasPending) {
            db.run(
              `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, 'INSERT', ?)`,
              [tbl, row.id, JSON.stringify({ shift_id: shiftId, rescued: true })]
            );
            rescued++;
          }
        }
      }
    } catch { }
  }
  return rescued;
}

export async function applyCloudSnapshotToSqlite(
  db: ReturnType<typeof getDb>,
  tenantId: string,
  snap: PulledCloudSnapshot,
  wm: Record<string, string | null> = {},
  opts: {
    pruneCatalogTables?: boolean;
    pruneActiveSessionOrders?: boolean;
    pruneActiveShiftExpenses?: boolean;
  } = {}
): Promise<boolean> {
  const hasAnyRows =
    opts.pruneCatalogTables === true ||
    opts.pruneActiveSessionOrders === true ||
    opts.pruneActiveShiftExpenses === true ||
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
  let needsFollowUpPush = false;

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
        // Reconcile any local duplicate user sharing the same email under a different UUID
        let preservedHash: string | null = null;
        if (u.email) {
          try {
            const dupStmt = db.prepare(`SELECT id, password_hash FROM users WHERE lower(email) = lower(?) AND id != ?`);
            dupStmt.bind([u.email, u.id]);
            const dupRows: Array<{ id: string; password_hash: string | null }> = [];
            while (dupStmt.step()) {
              const r = dupStmt.getAsObject();
              if (r.id) dupRows.push({ id: String(r.id), password_hash: r.password_hash ? String(r.password_hash) : null });
            }
            dupStmt.free();
            for (const dup of dupRows) {
              if (!preservedHash && dup.password_hash) preservedHash = dup.password_hash;
              db.run(`UPDATE users SET email = ? WHERE id = ?`, [`__merge_tmp_${dup.id}@local.invalid`, dup.id]);
            }
          } catch { }
        }
        const ok = execPreparedSafe(stmt, [
          u.id,
          u.email,
          u.full_name || null,
          u.role || 'staff',
          tenantId,
          u.created_at || nowIso,
          u.updated_at || nowIso,
        ], 'users', u.id);
        if (ok && preservedHash) {
          try {
            db.run(`UPDATE users SET password_hash = COALESCE(password_hash, ?) WHERE id = ?`, [preservedHash, u.id]);
          } catch { }
        }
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
        // Reconcile any local duplicate customer sharing the same username under a different UUID
        let dupCustomerIds: string[] = [];
        if (c.username) {
          try {
            const dupStmt = db.prepare(`SELECT id FROM customers WHERE username = ? AND id != ?`);
            dupStmt.bind([c.username, c.id]);
            while (dupStmt.step()) {
              const r = dupStmt.getAsObject();
              if (r.id) dupCustomerIds.push(String(r.id));
            }
            dupStmt.free();
            for (const dupId of dupCustomerIds) {
              db.run(`UPDATE customers SET username = ? WHERE id = ?`, [`__merge_tmp_${dupId}`, dupId]);
            }
          } catch { }
        }
        const ok = execPreparedSafe(stmt, [
          c.id, c.username || null, c.name, c.phone || null, c.email || null, tenantId, c.created_at || nowIso,
        ], 'customers', c.id);
        if (ok && dupCustomerIds.length > 0) {
          for (const dupId of dupCustomerIds) {
            try {
              db.run(`UPDATE sessions SET customer_id = ? WHERE customer_id = ?`, [c.id, dupId]);
              db.run(`UPDATE reservations SET customer_id = ? WHERE customer_id = ?`, [c.id, dupId]);
              db.run(`DELETE FROM sync_queue WHERE table_name = 'customers' AND record_id = ? AND synced != 1`, [dupId]);
              db.run(`DELETE FROM customers WHERE id = ?`, [dupId]);
            } catch { }
          }
        }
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
  if (opts.pruneCatalogTables && Array.isArray(categories)) {
    const cloudCatIds = new Set<string>(categories.map((c: any) => String(c.id)));
    try {
      const localStmt = db.prepare('SELECT id FROM product_categories WHERE tenant_id = ? AND synced = 1');
      localStmt.bind([tenantId]);
      const toDelete: string[] = [];
      while (localStmt.step()) {
        const cid = String(localStmt.getAsObject().id || '');
        if (cid && !cloudCatIds.has(cid) && !isPendingFast('product_categories', cid)) {
          toDelete.push(cid);
        }
      }
      localStmt.free();
      for (const cid of toDelete) {
        try {
          db.run('UPDATE products SET category_id = NULL WHERE category_id = ? AND tenant_id = ?', [cid, tenantId]);
          db.run('DELETE FROM product_categories WHERE id = ? AND tenant_id = ?', [cid, tenantId]);
          appliedCount++;
        } catch { }
      }
    } catch { }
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
        // Reconcile any local duplicate product sharing (tenant_id, name) under a different UUID
        let dupProductIds: string[] = [];
        if (p.name) {
          try {
            const dupStmt = db.prepare(`SELECT id FROM products WHERE tenant_id = ? AND name = ? AND id != ?`);
            dupStmt.bind([tenantId, p.name, p.id]);
            while (dupStmt.step()) {
              const r = dupStmt.getAsObject();
              if (r.id) dupProductIds.push(String(r.id));
            }
            dupStmt.free();
            for (const dupId of dupProductIds) {
              db.run(`UPDATE products SET name = ? WHERE id = ?`, [`__merge_tmp_${dupId}`, dupId]);
            }
          } catch { }
        }
        const ok = execPreparedSafe(stmt, [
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
        if (ok && dupProductIds.length > 0) {
          for (const dupId of dupProductIds) {
            try {
              db.run(`UPDATE session_orders SET product_id = ? WHERE product_id = ?`, [p.id, dupId]);
              db.run(`UPDATE standalone_orders SET product_id = ? WHERE product_id = ?`, [p.id, dupId]);
              db.run(`UPDATE kitchen_order_items SET product_id = ? WHERE product_id = ?`, [p.id, dupId]);
              db.run(`UPDATE product_stock_logs SET product_id = ? WHERE product_id = ?`, [p.id, dupId]);
              db.run(`DELETE FROM sync_queue WHERE table_name = 'products' AND record_id = ? AND synced != 1`, [dupId]);
              db.run(`DELETE FROM products WHERE id = ?`, [dupId]);
            } catch { }
          }
        }
      }
    } finally {
      stmt.free();
    }
    setLastSyncedAt('products', tenantId, nowIso);
  }
  if (opts.pruneCatalogTables && Array.isArray(products)) {
    const cloudProductIds = new Set<string>(products.map((p: any) => String(p.id)));
    try {
      const localStmt = db.prepare('SELECT id FROM products WHERE tenant_id = ? AND synced = 1');
      localStmt.bind([tenantId]);
      const orphanProductIds: string[] = [];
      while (localStmt.step()) {
        const pid = String(localStmt.getAsObject().id || '');
        if (pid && !cloudProductIds.has(pid) && !isPendingFast('products', pid)) {
          orphanProductIds.push(pid);
        }
      }
      localStmt.free();
      for (const pid of orphanProductIds) {
        try {
          const refSo = db.exec(`SELECT 1 FROM session_orders WHERE product_id = ? LIMIT 1`, [pid]);
          const refSt = db.exec(`SELECT 1 FROM standalone_orders WHERE product_id = ? LIMIT 1`, [pid]);
          const refKi = db.exec(`SELECT 1 FROM kitchen_order_items WHERE product_id = ? LIMIT 1`, [pid]);
          const hasRefs = Boolean(
            refSo[0]?.values?.length || refSt[0]?.values?.length || refKi[0]?.values?.length
          );
          if (hasRefs) {
            db.run(`UPDATE products SET is_available = 0, stock = 0 WHERE id = ? AND tenant_id = ?`, [pid, tenantId]);
          } else {
            db.run(`DELETE FROM products WHERE id = ? AND tenant_id = ?`, [pid, tenantId]);
          }
          appliedCount++;
        } catch { }
      }
    } catch { }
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
        if (rm.device_id) {
          try {
            db.run(
              `UPDATE rooms SET device_id = NULL
               WHERE tenant_id = ? AND device_id = ? AND id != ?
                 AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'rooms' AND synced = 0)`,
              [tenantId, rm.device_id, rm.id]
            );
          } catch { }
        }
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
        if (ct.device_id) {
          try {
            db.run(
              `UPDATE cafe_tables SET device_id = NULL
               WHERE tenant_id = ? AND device_id = ? AND id != ?
                 AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'cafe_tables' AND synced = 0)`,
              [tenantId, ct.device_id, ct.id]
            );
          } catch { }
        }
        if (ct.table_number) {
          try {
            db.run(
              `DELETE FROM cafe_tables
               WHERE tenant_id = ? AND table_number = ? AND id != ?
                 AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'cafe_tables' AND synced = 0)`,
              [tenantId, ct.table_number, ct.id]
            );
          } catch { }
        }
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

  // 5. Process shifts (closed shifts MUST be applied before active shifts to satisfy idx_shifts_one_active_per_user)
  const shifts = shiftsRes.data;
  if (shifts && shifts.length > 0) {
    let maxTime = lastShiftSynced || '';
    const orderedShifts = [...shifts].sort((a: any, b: any) => {
      const aActive = a.status === 'active' ? 1 : 0;
      const bActive = b.status === 'active' ? 1 : 0;
      return aActive - bActive;
    });

    // Batch-load existing local shift states in chunks of 500 instead of 1 SELECT per row
    const localShiftsMap = new Map<string, { status: string; synced: number; synced_at: string | null; total_revenue: number; total_expenses: number }>();
    const shiftIdList = orderedShifts.map((sh: any) => sh.id).filter(Boolean);
    for (let i = 0; i < shiftIdList.length; i += 500) {
      const chunk = shiftIdList.slice(i, i + 500);
      const q = db.prepare(`SELECT id, status, synced, synced_at, total_revenue, total_expenses FROM shifts WHERE id IN (${chunk.map(() => '?').join(',')})`);
      q.bind(chunk);
      while (q.step()) {
        const r = q.getAsObject();
        localShiftsMap.set(String(r.id), {
          status: String(r.status || ''),
          synced: Number(r.synced || 0),
          synced_at: r.synced_at ? String(r.synced_at) : null,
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
      for (const sh of orderedShifts) {
        const local = localShiftsMap.get(sh.id);
        const localStatus = local?.status ?? null;
        const localSynced = local?.synced ?? null;
        const localRev = local?.total_revenue ?? 0;
        const localExp = local?.total_expenses ?? 0;
        const isPending = isPendingFast('shifts', sh.id);

        // If Cloud already closed this shift while Desktop still had it active (even with pending revenue updates),
        // accept Cloud's 'closed' status immediately so Desktop never deadlocks against a newer Cloud active shift.
        if (sh.status === 'closed' && localStatus === 'active') {
          const cloudRev = Number(sh.total_revenue) || 0;
          const cloudExp = Number(sh.total_expenses) || 0;
          const finalRev = Math.max(localRev, cloudRev);
          const finalExp = Math.max(localExp, cloudExp);
          const hasHigherLocalMetrics = finalRev > cloudRev || finalExp > cloudExp;

          try {
            db.run(`UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'shifts' AND record_id = ? AND synced != 1`, [sh.id]);
            pendingQueueKeys.delete(`shifts:${sh.id}`);
            unsyncedIdsCache.get('shifts')?.delete(sh.id);
          } catch { }

          const ok = execPreparedSafe(stmt, [
            sh.id,
            sh.user_id,
            tenantId,
            sh.started_at || nowIso,
            sh.ended_at || nowIso,
            Number(sh.opening_cash) || 0,
            sh.closing_cash !== null && sh.closing_cash !== undefined ? Number(sh.closing_cash) : null,
            finalRev,
            finalExp,
            sh.notes || null,
            'closed',
            sh.created_at || nowIso,
          ], 'shifts', sh.id);

          if (ok && hasHigherLocalMetrics) {
            try {
              db.run(`UPDATE shifts SET synced = 0 WHERE id = ?`, [sh.id]);
              db.run(
                `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('shifts', ?, 'UPDATE', ?)`,
                [sh.id, JSON.stringify({ status: 'closed', total_revenue: finalRev, total_expenses: finalExp })]
              );
              needsFollowUpPush = true;
            } catch { }
          }
          if (rescueQuarantinedShiftChildren(db, sh.id) > 0) {
            needsFollowUpPush = true;
          }
          const candidateTime = sh.ended_at || sh.created_at || sh.started_at;
          if (candidateTime && candidateTime > maxTime) maxTime = candidateTime;
          continue;
        }

        if (isPending) continue;

        if (localStatus === 'closed' && sh.status === 'active' && localSynced === 0) {
          continue;
        }

        // Self-heal split-brain active shifts: if Cloud has an active shift for this user_id
        // and SQLite STILL has a different local active shift for the same user_id, resolve
        // the conflict cleanly so idx_shifts_one_active_per_user never blocks sync forever.
        if ((sh.status || 'active') === 'active' && sh.user_id) {
          try {
            const confStmt = db.prepare(
              `SELECT id, started_at, opening_cash, total_revenue, total_expenses, notes, synced, synced_at
               FROM shifts
               WHERE user_id = ? AND status = 'active' AND id != ?`
            );
            confStmt.bind([sh.user_id, sh.id]);
            const conflicts: Array<Record<string, any>> = [];
            while (confStmt.step()) {
              conflicts.push(confStmt.getAsObject());
            }
            confStmt.free();

            for (const c of conflicts) {
              const conflictId = String(c.id);
              let childCount = 0;
              for (const childTbl of ['invoices', 'shift_expenses', 'standalone_orders']) {
                try {
                  const cntRes = db.exec(`SELECT COUNT(*) FROM "${childTbl}" WHERE shift_id = ?`, [conflictId]);
                  childCount += Number(cntRes[0]?.values[0]?.[0] || 0);
                } catch { }
              }

              if (c.synced_at) {
                // Previously synced to Cloud — Cloud already closed it prior to the incremental watermark
                db.run(
                  `UPDATE shifts
                   SET status = 'closed', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now')
                   WHERE id = ?`,
                  [sh.started_at || nowIso, conflictId]
                );
                db.run(
                  `UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'shifts' AND record_id = ? AND synced != 1`,
                  [conflictId]
                );
                pendingQueueKeys.delete(`shifts:${conflictId}`);
                unsyncedIdsCache.get('shifts')?.delete(conflictId);
                if (rescueQuarantinedShiftChildren(db, conflictId) > 0) {
                  needsFollowUpPush = true;
                }
                console.warn(`[sync] Auto-reconciled stale local active shift ${conflictId} → closed in favor of Cloud active shift ${sh.id}.`);
              } else if (childCount === 0 && (Number(c.total_revenue) || 0) === 0 && (Number(c.total_expenses) || 0) === 0) {
                // Empty offline duplicate shift — drop cleanly
                db.run(`DELETE FROM sync_queue WHERE table_name = 'shifts' AND record_id = ?`, [conflictId]);
                db.run(`DELETE FROM shifts WHERE id = ?`, [conflictId]);
                pendingQueueKeys.delete(`shifts:${conflictId}`);
                unsyncedIdsCache.get('shifts')?.delete(conflictId);
                console.warn(`[sync] Auto-removed empty offline duplicate shift ${conflictId} in favor of Cloud active shift ${sh.id}.`);
              } else {
                // Offline shift with real transactions — auto-close & re-queue as 'closed' so Cloud accepts it + all children cleanly
                const closingCash = Math.max(
                  0,
                  Math.round(((Number(c.opening_cash) || 0) + (Number(c.total_revenue) || 0) - (Number(c.total_expenses) || 0)) * 100) / 100
                );
                const conflictNote = c.notes
                  ? `${c.notes}\n[تم الإغلاق تلقائياً لحل تعارض وردية متزامنة]`
                  : '[تم الإغلاق تلقائياً لحل تعارض وردية متزامنة]';
                db.run(
                  `UPDATE shifts
                   SET status = 'closed', ended_at = COALESCE(ended_at, ?), closing_cash = COALESCE(closing_cash, ?), notes = ?, synced = 0
                   WHERE id = ?`,
                  [nowIso, closingCash, conflictNote, conflictId]
                );
                db.run(
                  `DELETE FROM sync_queue WHERE table_name = 'shifts' AND record_id = ? AND synced != 1`,
                  [conflictId]
                );
                db.run(
                  `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('shifts', ?, 'INSERT', ?)`,
                  [conflictId, JSON.stringify({ status: 'closed', reconciled: true })]
                );
                rescueQuarantinedShiftChildren(db, conflictId);
                needsFollowUpPush = true;
                console.warn(`[sync] Auto-closed offline conflicting shift ${conflictId} (${childCount} linked records preserved) in favor of Cloud active shift ${sh.id}.`);
              }
              appliedCount++;
            }
          } catch (confErr: any) {
            console.warn(`[sync] Shift conflict reconciliation warning (${sh.id}):`, confErr?.message || confErr);
          }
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

  // 6. Process sessions (ended sessions MUST be applied before active sessions to satisfy idx_sessions_one_active_per_device)
  const sessions = sessionsRes.data;
  if (sessions && sessions.length > 0) {
    let maxTime = lastSessSynced || '';
    const orderedSessions = [...sessions].sort((a: any, b: any) => {
      const aActive = a.status === 'active' ? 1 : 0;
      const bActive = b.status === 'active' ? 1 : 0;
      return aActive - bActive;
    });

    const localSessionsMap = new Map<string, { status: string; synced: number; synced_at: string | null }>();
    const sessIdList = orderedSessions.map((s: any) => s.id).filter(Boolean);
    for (let i = 0; i < sessIdList.length; i += 500) {
      const chunk = sessIdList.slice(i, i + 500);
      const q = db.prepare(`SELECT id, status, synced, synced_at FROM sessions WHERE id IN (${chunk.map(() => '?').join(',')})`);
      q.bind(chunk);
      while (q.step()) {
        const r = q.getAsObject();
        localSessionsMap.set(String(r.id), {
          status: String(r.status || ''),
          synced: Number(r.synced || 0),
          synced_at: r.synced_at ? String(r.synced_at) : null,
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
      for (const s of orderedSessions) {
        const local = localSessionsMap.get(s.id);
        const localStatus = local?.status ?? null;
        const localSynced = local?.synced ?? null;
        const isPending = isPendingFast('sessions', s.id);

        // If Cloud already ended this session while Desktop still shows it active, accept Cloud's 'ended'
        // status so a stale local edit/quarantine never leaves a ghost active session blocking the device.
        if (s.status === 'ended' && localStatus === 'active') {
          try {
            db.run(`UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'sessions' AND record_id = ? AND synced != 1`, [s.id]);
            pendingQueueKeys.delete(`sessions:${s.id}`);
            unsyncedIdsCache.get('sessions')?.delete(s.id);
          } catch { }
        } else if (isPending) {
          continue;
        }

        if (localStatus === 'ended' && s.status === 'active') {
          continue;
        }
        if (localSynced === 0 && localStatus === 'ended') {
          continue;
        }

        // Self-heal split-brain active sessions on the same device_id before upserting Cloud's active session
        if ((s.status || 'active') === 'active' && s.device_id) {
          try {
            const confStmt = db.prepare(
              `SELECT id, started_at, synced, synced_at
               FROM sessions
               WHERE device_id = ? AND status = 'active' AND id != ?`
            );
            confStmt.bind([s.device_id, s.id]);
            const conflicts: Array<Record<string, any>> = [];
            while (confStmt.step()) {
              conflicts.push(confStmt.getAsObject());
            }
            confStmt.free();

            let blockedByNewerLocalOffline = false;
            for (const c of conflicts) {
              const conflictId = String(c.id);
              if (c.synced_at) {
                // Previously synced to Cloud — Cloud already ended/transferred it prior to the incremental watermark
                db.run(
                  `UPDATE sessions
                   SET status = 'ended', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now')
                   WHERE id = ?`,
                  [s.started_at || nowIso, conflictId]
                );
                db.run(
                  `UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'sessions' AND record_id = ? AND synced != 1`,
                  [conflictId]
                );
                pendingQueueKeys.delete(`sessions:${conflictId}`);
                unsyncedIdsCache.get('sessions')?.delete(conflictId);
                console.warn(`[sync] Auto-reconciled stale local active session ${conflictId} → ended in favor of Cloud active session ${s.id} (device ${s.device_id}).`);
                appliedCount++;
              } else if (!pendingQueueKeys.has(`sessions:${conflictId}`) || (c.started_at && s.started_at && String(c.started_at) <= String(s.started_at))) {
                db.run(
                  `UPDATE sessions
                   SET status = 'ended', ended_at = COALESCE(ended_at, ?), synced = 0
                   WHERE id = ?`,
                  [nowIso, conflictId]
                );
                db.run(`DELETE FROM sync_queue WHERE table_name = 'sessions' AND record_id = ? AND synced != 1`, [conflictId]);
                db.run(
                  `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('sessions', ?, 'INSERT', ?)`,
                  [conflictId, JSON.stringify({ status: 'ended', reconciled: true })]
                );
                needsFollowUpPush = true;
                console.warn(`[sync] Auto-ended older offline conflicting session ${conflictId} in favor of Cloud active session ${s.id} (device ${s.device_id}).`);
                appliedCount++;
              } else {
                blockedByNewerLocalOffline = true;
              }
            }
            if (blockedByNewerLocalOffline) continue;
          } catch (confErr: any) {
            console.warn(`[sync] Session conflict reconciliation warning (${s.id}):`, confErr?.message || confErr);
          }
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
            const dupInvStmt = db.prepare('SELECT id FROM invoices WHERE session_id = ? AND id != ?');
            dupInvStmt.bind([inv.session_id, inv.id]);
            const dupInvIds: string[] = [];
            while (dupInvStmt.step()) {
              const r = dupInvStmt.getAsObject();
              if (r.id) dupInvIds.push(String(r.id));
            }
            dupInvStmt.free();
            for (const dupId of dupInvIds) {
              db.run(`UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'invoices' AND record_id = ? AND synced != 1`, [dupId]);
              pendingQueueKeys.delete(`invoices:${dupId}`);
              unsyncedIdsCache.get('invoices')?.delete(dupId);
            }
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
          ex.shift_id || null,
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
  // Prune expenses deleted on Cloud for active shifts included in this pull
  if (opts.pruneActiveShiftExpenses && Array.isArray(shifts) && Array.isArray(shiftExpenses)) {
    const activeShiftIds = shifts.filter((sh: any) => sh.status === 'active' && sh.id).map((sh: any) => String(sh.id));
    if (activeShiftIds.length > 0) {
      const cloudExpenseIdsByShift = new Map<string, Set<string>>();
      for (const sid of activeShiftIds) cloudExpenseIdsByShift.set(sid, new Set<string>());
      for (const ex of shiftExpenses) {
        if (ex.shift_id && cloudExpenseIdsByShift.has(String(ex.shift_id))) {
          cloudExpenseIdsByShift.get(String(ex.shift_id))!.add(String(ex.id));
        }
      }
      for (const [sid, cloudIds] of cloudExpenseIdsByShift.entries()) {
        try {
          const lStmt = db.prepare('SELECT id FROM shift_expenses WHERE shift_id = ? AND tenant_id = ? AND synced = 1');
          lStmt.bind([sid, tenantId]);
          const toDelete: string[] = [];
          while (lStmt.step()) {
            const eid = String(lStmt.getAsObject().id || '');
            if (eid && !cloudIds.has(eid) && !isPendingFast('shift_expenses', eid)) {
              toDelete.push(eid);
            }
          }
          lStmt.free();
          for (const eid of toDelete) {
            db.run('DELETE FROM shift_expenses WHERE id = ? AND tenant_id = ?', [eid, tenantId]);
            appliedCount++;
          }
        } catch { }
      }
    }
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
        // Reconcile offline split-brain order_number or client_request_id collisions on (tenant_id, business_date, order_number)
        if (ko.business_date && ko.order_number !== undefined && ko.order_number !== null) {
          try {
            const confStmt = db.prepare(
              `SELECT id, synced FROM kitchen_orders WHERE tenant_id = ? AND business_date = ? AND order_number = ? AND id != ?`
            );
            confStmt.bind([tenantId, ko.business_date, Number(ko.order_number), ko.id]);
            const confRows: Array<{ id: string; synced: number }> = [];
            while (confStmt.step()) {
              const r = confStmt.getAsObject();
              if (r.id) confRows.push({ id: String(r.id), synced: Number(r.synced || 0) });
            }
            confStmt.free();
            for (const c of confRows) {
              const maxRes = db.exec(
                `SELECT COALESCE(MAX(order_number), 0) FROM kitchen_orders WHERE tenant_id = ? AND business_date = ?`,
                [tenantId, ko.business_date]
              );
              const nextNum = Math.max(Number(maxRes[0]?.values[0]?.[0] || 0), Number(ko.order_number) || 0) + 1;
              db.run(`UPDATE kitchen_orders SET order_number = ? WHERE id = ?`, [nextNum, c.id]);
              if (c.synced === 0) {
                needsFollowUpPush = true;
              }
            }
          } catch { }
        }
        if (ko.client_request_id) {
          try {
            const reqConfStmt = db.prepare(
              `SELECT id FROM kitchen_orders WHERE tenant_id = ? AND client_request_id = ? AND id != ?`
            );
            reqConfStmt.bind([tenantId, ko.client_request_id, ko.id]);
            const reqDupIds: string[] = [];
            while (reqConfStmt.step()) {
              const r = reqConfStmt.getAsObject();
              if (r.id) reqDupIds.push(String(r.id));
            }
            reqConfStmt.free();
            for (const dupId of reqDupIds) {
              db.run(`UPDATE kitchen_orders SET client_request_id = NULL WHERE id = ?`, [dupId]);
            }
          } catch { }
        }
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
        // Reconcile uq_session_orders_kitchen_item if both Desktop & Web delivered the same kitchen item
        if (so.kitchen_order_item_id) {
          try {
            const dupSoStmt = db.prepare(
              `SELECT id FROM session_orders WHERE kitchen_order_item_id = ? AND id != ?`
            );
            dupSoStmt.bind([so.kitchen_order_item_id, so.id]);
            const dupSoIds: string[] = [];
            while (dupSoStmt.step()) {
              const r = dupSoStmt.getAsObject();
              if (r.id) dupSoIds.push(String(r.id));
            }
            dupSoStmt.free();
            for (const dupId of dupSoIds) {
              db.run(`UPDATE sync_queue SET synced = 1, error = NULL WHERE table_name = 'session_orders' AND record_id = ? AND synced != 1`, [dupId]);
              db.run(`DELETE FROM session_orders WHERE id = ?`, [dupId]);
              pendingQueueKeys.delete(`session_orders:${dupId}`);
              unsyncedIdsCache.get('session_orders')?.delete(dupId);
            }
          } catch { }
        }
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
  // Prune voided/deleted session_orders for active sessions included in this pull so checkout never charges voided items
  if (opts.pruneActiveSessionOrders && Array.isArray(sessions) && Array.isArray(sessionOrders)) {
    const activeSessionIds = sessions.filter((s: any) => s.status === 'active' && s.id).map((s: any) => String(s.id));
    if (activeSessionIds.length > 0) {
      const cloudOrderIdsBySession = new Map<string, Set<string>>();
      for (const sid of activeSessionIds) cloudOrderIdsBySession.set(sid, new Set<string>());
      for (const so of sessionOrders) {
        if (so.session_id && cloudOrderIdsBySession.has(String(so.session_id))) {
          cloudOrderIdsBySession.get(String(so.session_id))!.add(String(so.id));
        }
      }
      for (const [sid, cloudIds] of cloudOrderIdsBySession.entries()) {
        try {
          const lStmt = db.prepare('SELECT id FROM session_orders WHERE session_id = ? AND synced = 1');
          lStmt.bind([sid]);
          const toDelete: string[] = [];
          while (lStmt.step()) {
            const soId = String(lStmt.getAsObject().id || '');
            if (soId && !cloudIds.has(soId) && !isPendingFast('session_orders', soId)) {
              toDelete.push(soId);
            }
          }
          lStmt.free();
          for (const soId of toDelete) {
            db.run('DELETE FROM session_orders WHERE id = ?', [soId]);
            appliedCount++;
          }
        } catch { }
      }
    }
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

  // 13. Process pauses (resumed pauses MUST precede open pauses to satisfy idx_session_pauses_one_open_per_session)
  const pauses = pausesRes.data;
  if (pauses && pauses.length > 0) {
    let maxTime = lastPauseSynced || '';
    const orderedPauses = [...pauses].sort((a: any, b: any) => {
      const aOpen = a.resumed_at ? 0 : 1;
      const bOpen = b.resumed_at ? 0 : 1;
      return aOpen - bOpen;
    });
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
      for (const p of orderedPauses) {
        if (isPendingFast('session_pauses', p.id)) continue;
        if (!p.resumed_at && p.session_id) {
          try {
            db.run(
              `UPDATE session_pauses SET resumed_at = COALESCE(resumed_at, ?), synced = 1, synced_at = datetime('now')
               WHERE session_id = ? AND id != ? AND resumed_at IS NULL AND synced != 0`,
              [p.paused_at || nowIso, p.session_id, p.id]
            );
          } catch { }
        }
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
        try {
          db.run(
            `DELETE FROM monthly_closings
             WHERE tenant_id = ? AND year = ? AND month = ? AND id != ?
               AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'monthly_closings' AND synced = 0)`,
            [tenantId, Number(mc.year), Number(mc.month), mc.id]
          );
        } catch { }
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
        try {
          db.run(
            `DELETE FROM tenant_settings
             WHERE tenant_id = ? AND id != ?
               AND id NOT IN (SELECT record_id FROM sync_queue WHERE table_name = 'tenant_settings' AND synced = 0)`,
            [tenantId, rowId]
          );
        } catch { }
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

  if (needsFollowUpPush && !process.env.VITEST) {
    setTimeout(() => triggerImmediateSync(), 250);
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
async function runProxySync(cloudApiUrl: string, opts: RunSyncOptions = {}): Promise<SyncRunResult> {
  const db = getDb();
  const cfg = getActiveTenantConfig(db);
  if (!cfg?.tenant_id) {
    return { ok: false, pushed: 0, failedPush: 0, pulled: false, skipped: true, error: 'No active tenant configured' };
  }
  if (!cfg.sync_token) {
    console.warn('[sync] Proxy sync skipped: missing sync_token (sign in once while online to link cloud sync).');
    return { ok: false, pushed: 0, failedPush: 0, pulled: false, authExpired: true, error: 'Missing cloud sync token' };
  }

  const tenantId = cfg.tenant_id;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${cfg.sync_token}`,
  };

  let didWriteLocal = false;
  let totalPushedOk = 0;
  let totalPushFailed = 0;
  let pushHttpError: string | undefined;
  let authExpired = false;

  // On manual full sync ("تحديث"), give previously quarantined non-tenant-mismatch items another chance
  // (e.g. invoices/expenses that were blocked by a conflicting shift before reconciliation)
  if (opts.forceFullPull) {
    try {
      db.run(
        `UPDATE sync_queue SET synced = 0, error = NULL
         WHERE synced = 2
           AND (error IS NULL OR error NOT LIKE '[quarantine:tenant_mismatch]%')`
      );
      const rescued = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
      if (rescued > 0) {
        didWriteLocal = true;
        console.log(`[sync] Manual full sync rescued ${rescued} quarantined queue item(s) for retry.`);
      }
    } catch { }
  }

  // 1. Push queued local mutations to Cloud API in FK dependency + safe state order
  //    Deduplicate redundant updates for the same (table_name, record_id) and send in safe 40-item chunks
  //    with a 30s timeout so large offline backlogs never livelock on a 15s single-request timeout.
  const MAX_PUSH_BATCHES = 5;
  const PUSH_CHUNK_SIZE = 40;

  for (let batchNum = 0; batchNum < MAX_PUSH_BATCHES; batchNum++) {
    const stmt = db.prepare('SELECT * FROM sync_queue WHERE synced = 0 ORDER BY id ASC LIMIT 200');
    const rawItems: any[] = [];
    while (stmt.step()) rawItems.push(stmt.getAsObject());
    stmt.free();

    if (rawItems.length === 0) break;

    interface DedupedPushEntry {
      queueId: number;
      allQueueIds: number[];
      maxPrevAttempts: number;
      table_name: string;
      record_id: string;
      operation: string;
      record?: Record<string, any>;
    }

    const dedupMap = new Map<string, DedupedPushEntry>();
    const obsoleteQueueIds: number[] = [];
    for (const item of rawItems) {
      const prevAttempt = (item.error && String(item.error).match(/\[attempt (\d+)\]/))
        ? parseInt(String(item.error).match(/\[attempt (\d+)\]/)![1], 10)
        : 0;
      const isDel = item.operation === 'DELETE';
      const dedupKey = `${isDel ? 'DEL' : 'UPS'}:${item.table_name}:${item.record_id}`;

      const existing = dedupMap.get(dedupKey);
      if (existing) {
        existing.allQueueIds.push(item.id);
        existing.queueId = item.id;
        if (prevAttempt > existing.maxPrevAttempts) existing.maxPrevAttempts = prevAttempt;
        continue;
      }

      let record: Record<string, any> | undefined;
      if (!isDel) {
        const rowStmt = db.prepare(`SELECT * FROM "${item.table_name}" WHERE "id" = ?`);
        rowStmt.bind([item.record_id]);
        if (rowStmt.step()) {
          record = cleanForCloud(item.table_name, rowStmt.getAsObject());
        }
        rowStmt.free();
        if (!record) {
          // Row was deleted locally before syncing — retire obsolete INSERT/UPDATE queue entry locally
          obsoleteQueueIds.push(item.id);
          continue;
        }
        if (record.tenant_id && record.tenant_id !== tenantId) {
          db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', ['[quarantine:tenant_mismatch]', item.id]);
          didWriteLocal = true;
          continue;
        }
      }

      dedupMap.set(dedupKey, {
        queueId: item.id,
        allQueueIds: [item.id],
        maxPrevAttempts: prevAttempt,
        table_name: item.table_name,
        record_id: item.record_id,
        operation: item.operation,
        record,
      });
    }

    if (obsoleteQueueIds.length > 0) {
      for (const qid of obsoleteQueueIds) {
        db.run('UPDATE sync_queue SET synced = 1, error = NULL WHERE id = ?', [qid]);
      }
      didWriteLocal = true;
    }

    const sortedEntries = sortSyncQueueItems(Array.from(dedupMap.values()), SYNC_TABLE_RANK);
    const chunk = sortedEntries.slice(0, PUSH_CHUNK_SIZE);
    if (chunk.length === 0) break;

    const entryByQueueId = new Map<number, DedupedPushEntry>();
    const pushPayload = chunk.map((entry) => {
      entryByQueueId.set(entry.queueId, entry);
      return {
        queueId: entry.queueId,
        table_name: entry.table_name,
        record_id: entry.record_id,
        operation: entry.operation,
        record: entry.record,
      };
    });

    const pushResp = await fetch(`${cloudApiUrl}/api/auth/cloud-sync/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ items: pushPayload }),
      signal: AbortSignal.timeout(30000),
    });

    if (!pushResp.ok) {
      const errBody = await pushResp.text().catch(() => '');
      pushHttpError = `HTTP ${pushResp.status}`;
      console.warn(`[sync] Proxy push failed with HTTP ${pushResp.status} from ${cloudApiUrl}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`);
      if (pushResp.status === 401) {
        authExpired = true;
        _syncAuthExpired = true;
      }
      break;
    }

    _consecutiveCloudFailures = 0;
    _syncAuthExpired = false;
    const pushJson: any = await pushResp.json();
    let okCount = 0;
    let failCount = 0;

    await withSqliteTransaction(() => {
      for (const r of pushJson.results || []) {
        const entry = entryByQueueId.get(r.queueId);
        const queueIdsToUpdate = entry ? entry.allQueueIds : [r.queueId];
        if (r.success) {
          okCount++;
          for (const qid of queueIdsToUpdate) {
            db.run('UPDATE sync_queue SET synced = 1, error = NULL WHERE id = ?', [qid]);
          }
          if (entry && entry.operation !== 'DELETE') {
            try {
              const rec = r.reconciled;
              if (rec?.table === 'shifts' && (rec.action === 'keep_closed' || rec.action === 'closed_due_to_conflict')) {
                db.run(
                  `UPDATE shifts
                   SET status = 'closed', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now')
                   WHERE id = ?`,
                  [rec.ended_at || new Date().toISOString(), entry.record_id]
                );
                rescueQuarantinedShiftChildren(db, entry.record_id);
                console.warn(`[sync] Shift ${entry.record_id} reconciled (${rec.action}) with Cloud.`);
              } else if (rec?.table === 'sessions' && rec.action === 'keep_ended') {
                db.run(
                  `UPDATE sessions
                   SET status = 'ended', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now')
                   WHERE id = ?`,
                  [rec.ended_at || new Date().toISOString(), entry.record_id]
                );
                console.warn(`[sync] Session ${entry.record_id} reconciled (keep_ended) with Cloud.`);
              } else if (rec?.table === 'kitchen_orders' && rec.action === 'renumbered' && rec.order_number) {
                db.run(
                  `UPDATE kitchen_orders SET order_number = ?, synced = 1, synced_at = datetime('now') WHERE id = ?`,
                  [Number(rec.order_number), entry.record_id]
                );
                console.warn(`[sync] Kitchen order ${entry.record_id} renumbered to #${rec.order_number} on Cloud.`);
              } else if (
                (rec?.table === 'session_orders' && rec.action === 'exists_for_kitchen_item') ||
                (rec?.table === 'invoices' && rec.action === 'exists_for_session')
              ) {
                if (rec.replacedById && rec.replacedById !== entry.record_id) {
                  db.run(`DELETE FROM "${entry.table_name}" WHERE id = ?`, [entry.record_id]);
                } else {
                  db.run(`UPDATE "${entry.table_name}" SET synced = 1, synced_at = datetime('now') WHERE id = ?`, [entry.record_id]);
                }
                console.warn(`[sync] ${entry.table_name} ${entry.record_id} reconciled (${rec.action}) with Cloud.`);
              } else if (rec?.table === 'product_categories' && rec.action === 'matched_existing' && rec.replacedById && rec.replacedById !== entry.record_id) {
                const targetExists = db.exec(`SELECT 1 FROM product_categories WHERE id = ? LIMIT 1`, [rec.replacedById]);
                if (targetExists[0]?.values?.length) {
                  db.run(`UPDATE products SET category_id = ? WHERE category_id = ?`, [rec.replacedById, entry.record_id]);
                  db.run(`UPDATE kitchen_order_items SET category_id = ? WHERE category_id = ?`, [rec.replacedById, entry.record_id]);
                  db.run(`DELETE FROM product_categories WHERE id = ?`, [entry.record_id]);
                } else {
                  db.run(`UPDATE product_categories SET synced = 1, synced_at = datetime('now') WHERE id = ?`, [entry.record_id]);
                }
              } else {
                // Only mark row synced = 1 if no newer local mutation for this record was queued while push was in flight
                db.run(
                  `UPDATE "${entry.table_name}" SET synced = 1, synced_at = datetime('now')
                   WHERE "id" = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0
                     )`,
                  [entry.record_id, entry.table_name, entry.record_id]
                );
              }
            } catch { }
          }
        } else {
          failCount++;
          const nextAttempt = (entry?.maxPrevAttempts ?? 0) + 1;
          const errText = r.error || 'Proxy sync error';
          console.warn(
            `[sync] Proxy push item failed (${entry?.table_name ?? 'unknown'}:${entry?.record_id ?? r.queueId}, attempt ${nextAttempt}): ${errText}`
          );
          if (nextAttempt >= 5) {
            for (const qid of queueIdsToUpdate) {
              db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [`Skipped after ${nextAttempt} attempts: ${errText}`, qid]);
            }
            // Release stuck synced=0 lock on permanent unique-constraint conflicts so Cloud pull can converge cleanly
            if (entry && entry.operation !== 'DELETE' && /23505|duplicate key|unique constraint/i.test(errText)) {
              try {
                db.run(
                  `UPDATE "${entry.table_name}" SET synced = 1
                   WHERE "id" = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0
                     )`,
                  [entry.record_id, entry.table_name, entry.record_id]
                );
              } catch { }
            }
          } else {
            for (const qid of queueIdsToUpdate) {
              db.run('UPDATE sync_queue SET error = ? WHERE id = ?', [`[attempt ${nextAttempt}] ${errText}`, qid]);
            }
          }
        }
      }
      didWriteLocal = true;
    }, { autoSave: false });

    totalPushedOk += okCount;
    totalPushFailed += failCount;
    console.log(`[sync] Proxy pushed ${okCount}/${pushPayload.length} item(s) to ${cloudApiUrl}.`);

    // Stop looping if nothing made forward progress or no more unique items remain
    if (okCount === 0 || (sortedEntries.length <= PUSH_CHUNK_SIZE && failCount === 0)) {
      break;
    }
  }

  if (totalPushedOk > 0) {
    pruneSyncedQueue(db, 100);
  }

  if (authExpired) {
    if (didWriteLocal) saveDatabase();
    return { ok: false, pushed: totalPushedOk, failedPush: totalPushFailed, pulled: false, authExpired: true, error: pushHttpError };
  }

  // Fast path: immediate post-mutation sync only pushes local writes (no redundant 20-table pull)
  if (opts.pushOnly) {
    if (didWriteLocal) saveDatabase();
    return {
      ok: !pushHttpError && totalPushFailed === 0,
      pushed: totalPushedOk,
      failedPush: totalPushFailed,
      pulled: false,
      error: pushHttpError,
    };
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
  let pulledOk = false;
  let pullError: string | undefined;
  if (pullResp.ok) {
    _consecutiveCloudFailures = 0;
    _syncAuthExpired = false;
    pulledOk = true;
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

    let applied = false;
    if (pullJson?.data && typeof pullJson.data === 'object') {
      applied = await applyCloudSnapshotToSqlite(db, tenantId, pullJson.data, {}, {
        pruneCatalogTables: true,
        pruneActiveSessionOrders: true,
        pruneActiveShiftExpenses: true,
      });
      if (applied) didWriteLocal = true;
    }

    setLastSyncedAt('__proxy_pull__', tenantId, pullJson.serverTime || new Date().toISOString());
    didWriteLocal = true;
    const now = Date.now();
    _lastFullSyncAt = now;
    _lastKitchenSyncAt = now;
    console.log(`[sync] Proxy ${pullJson?.incremental ? 'incremental' : 'full'} sync completed for tenant: ${tenantId}.`);
    // Wake local Electron UI immediately whenever Cloud data updated local SQLite
    if (applied) {
      emitTenantEvent(tenantId, 'session.updated', { source: 'cloud_pull' });
    }
  } else {
    pullError = `HTTP ${pullResp.status}`;
    if (pullResp.status === 401) {
      authExpired = true;
      _syncAuthExpired = true;
    }
    console.warn(`[sync] Proxy pull failed with HTTP ${pullResp.status} from ${cloudApiUrl}`);
  }
  if (didWriteLocal) {
    saveDatabase();
  }
  return {
    ok: !pushHttpError && pulledOk && !authExpired,
    pushed: totalPushedOk,
    failedPush: totalPushFailed,
    pulled: pulledOk,
    authExpired,
    error: pushHttpError || pullError,
  };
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
      const applied = await applyCloudSnapshotToSqlite(db, cfg.tenant_id, json.data, {}, {
        pruneCatalogTables: true,
        pruneActiveSessionOrders: true,
      });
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

/** Schedules a debounced incremental sync for non-kitchen Cloud SSE events (shifts, sessions, invoices, expenses, reservations). */
function scheduleIncrementalFullPull(reason: string): void {
  if (_incrementalPullTimer) clearTimeout(_incrementalPullTimer);
  _incrementalPullTimer = setTimeout(() => {
    _incrementalPullTimer = null;
    runSync()
      .then((res) => {
        if (res?.ok) console.log(`[sync] Incremental pull synced after cloud SSE event (${reason}).`);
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
        if (resp.status === 401) {
          _syncAuthExpired = true;
          backoffMs = 60000;
        }
        throw new Error(`Cloud SSE HTTP ${resp.status}`);
      }

      _cloudSseConnected = true;
      _consecutiveCloudFailures = 0;
      _syncAuthExpired = false;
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
            const resolvedType = String(parsed?.type || eventType);
            if (resolvedType.startsWith('order.')) {
              scheduleLightKitchenPull(resolvedType);
            } else {
              // Shifts, sessions, invoices, transfers, pauses, reservations, settings, products:
              // run lightweight incremental pull (~1.5s) instead of waiting 3 minutes!
              scheduleIncrementalFullPull(resolvedType);
            }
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
  if (_incrementalPullTimer) {
    clearTimeout(_incrementalPullTimer);
    _incrementalPullTimer = null;
  }
}

/** Processes outstanding items in the SQLite sync queue. */
export async function runSync(opts: RunSyncOptions = {}): Promise<SyncRunResult> {
  if (isCloudSyncDisabled()) {
    return { ok: false, pushed: 0, failedPush: 0, pulled: false, skipped: true };
  }
  if (_isSyncing) {
    if (opts.forceFullPull) {
      const prev = _inFlightSyncPromise;
      if (prev) {
        await prev.catch(() => {});
      }
      // Run full pull immediately on the microtask queue right after the in-flight sync releases the lock
      return runSync({ forceFullPull: true });
    }
    if (!opts.pushOnly) {
      _pendingFullPull = true;
    } else {
      _pendingImmediatePush = true;
    }
    return { ok: true, pushed: 0, failedPush: 0, pulled: false, skipped: true };
  }

  const scheduleQueuedFollowUp = () => {
    if (_pendingForceFullPull) {
      _pendingForceFullPull = false;
      _pendingFullPull = false;
      _pendingImmediatePush = false;
      setTimeout(() => {
        void runSync({ forceFullPull: true });
      }, 150);
    } else if (_pendingFullPull) {
      _pendingFullPull = false;
      _pendingImmediatePush = false;
      setTimeout(() => {
        void runSync();
      }, 150);
    } else if (_pendingImmediatePush) {
      _pendingImmediatePush = false;
      setTimeout(() => {
        void runSync({ pushOnly: true });
      }, 150);
    }
  };

  // Packaged Desktop mode: sync securely through Railway Cloud API if cloudSupabase is unavailable
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudSupabase) {
    if (!cloudApiUrl) {
      return { ok: false, pushed: 0, failedPush: 0, pulled: false, skipped: true, error: 'Cloud API URL not configured' };
    }
    _isSyncing = true;
    const task = (async (): Promise<SyncRunResult> => {
      try {
        return await runProxySync(cloudApiUrl, opts);
      } catch (err: any) {
        _consecutiveCloudFailures++;
        _lastCloudFailureAt = Date.now();
        console.warn('[sync] Proxy sync cycle skipped:', err?.message || err);
        return { ok: false, pushed: 0, failedPush: 0, pulled: false, error: err?.message || 'Network error' };
      } finally {
        _isSyncing = false;
        _inFlightSyncPromise = null;
        scheduleQueuedFollowUp();
      }
    })();
    _inFlightSyncPromise = task;
    return task;
  }

  const isOnline = await checkOnline();
  if (!isOnline) {
    console.log('[sync] Cloud is offline, skipping sync cycle.');
    return { ok: false, pushed: 0, failedPush: 0, pulled: false, error: 'Cloud offline' };
  }

  // 1. Check subscription status (skip on fast pushOnly bursts)
  if (!opts.pushOnly) {
    await verifySubscription();
  }

  _isSyncing = true;
  console.log('[sync] Starting sync cycle...');

  const db = getDb();
  let directPushedOk = 0;
  let directFailed = 0;
  let directPulled = false;
  let directError: string | undefined;

  const directTask = (async (): Promise<SyncRunResult> => {
  try {
    // 2. Determine local tenant ID
    const tenantId = getActiveTenantId(db);
    if (!tenantId) {
      console.log('[sync] No active tenant configured, skipping sync cycle.');
      return { ok: false, pushed: 0, failedPush: 0, pulled: false, skipped: true, error: 'No active tenant' };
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
              let skipUpsert = false;

              // Guard against reopening closed shifts, downgrading active shift revenue, or resurrecting ended sessions
              if (tableName === 'shifts' && cleanedRecord.status === 'active') {
                const { data: existingShift } = await cloudSupabase
                  .from('shifts')
                  .select('id, status, total_revenue, total_expenses, ended_at')
                  .eq('id', cleanedRecord.id)
                  .eq('tenant_id', tenantId)
                  .maybeSingle();
                if (existingShift && existingShift.status === 'closed') {
                  const mergedRev = Math.max(Number(existingShift.total_revenue) || 0, Number(cleanedRecord.total_revenue) || 0);
                  const mergedExp = Math.max(Number(existingShift.total_expenses) || 0, Number(cleanedRecord.total_expenses) || 0);
                  await cloudSupabase
                    .from('shifts')
                    .update({ total_revenue: mergedRev, total_expenses: mergedExp })
                    .eq('id', existingShift.id)
                    .eq('tenant_id', tenantId);
                  db.run(
                    `UPDATE shifts SET status = 'closed', ended_at = COALESCE(ended_at, ?), total_revenue = ?, total_expenses = ?, synced = 1, synced_at = datetime('now') WHERE id = ?`,
                    [existingShift.ended_at || new Date().toISOString(), mergedRev, mergedExp, recordId]
                  );
                  rescueQuarantinedShiftChildren(db, recordId);
                  success = true;
                  skipUpsert = true;
                } else if (existingShift && existingShift.status === 'active') {
                  const cloudRev = Number(existingShift.total_revenue) || 0;
                  const localRev = Number(cleanedRecord.total_revenue) || 0;
                  if (cloudRev > localRev) cleanedRecord.total_revenue = cloudRev;
                }
              } else if (tableName === 'sessions' && cleanedRecord.status === 'active') {
                const { data: existingSess } = await cloudSupabase
                  .from('sessions')
                  .select('id, status, ended_at')
                  .eq('id', cleanedRecord.id)
                  .eq('tenant_id', tenantId)
                  .maybeSingle();
                if (existingSess && existingSess.status === 'ended') {
                  db.run(
                    `UPDATE sessions SET status = 'ended', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now') WHERE id = ?`,
                    [existingSess.ended_at || new Date().toISOString(), recordId]
                  );
                  success = true;
                  skipUpsert = true;
                }
              }

              let error: any = null;
              if (!skipUpsert) {
                const upsertRes = await cloudSupabase
                  .from(tableName)
                  .upsert(cleanedRecord);
                error = upsertRes.error;
              }

              // Legacy cloud schema fallback: strip migration-022 snapshot columns if cloud hasn't applied them yet
              if (
                error &&
                tableName === 'invoices' &&
                ((error as any).code === 'PGRST204' || /final_play_mode|final_hourly_rate/i.test(error.message || ''))
              ) {
                const { final_play_mode: _m, final_hourly_rate: _r, ...legacyInvoice } = cleanedRecord;
                const retryRes = await cloudSupabase.from('invoices').upsert(legacyInvoice);
                error = retryRes.error;
              }

              if (error) {
                const errCode = String((error as any).code || '');
                const errMsg = String(error.message || '');
                const isUniqueConflict = errCode === '23505' || /duplicate key|unique constraint/i.test(errMsg);

                // Auto-reconcile offline-seeded product_categories that collide with Cloud's unique name constraint
                if (tableName === 'product_categories' && isUniqueConflict) {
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
                } else if (tableName === 'shifts' && isUniqueConflict) {
                  // Reconcile idx_shifts_one_active_per_user split-brain cleanly without losing revenue or blocking children
                  const { data: existingCloudShift } = await cloudSupabase
                    .from('shifts')
                    .select('id, status, total_revenue, total_expenses, ended_at')
                    .eq('id', cleanedRecord.id)
                    .eq('tenant_id', tenantId)
                    .maybeSingle();

                  if (existingCloudShift && existingCloudShift.status === 'closed') {
                    const mergedRev = Math.max(Number(existingCloudShift.total_revenue) || 0, Number(cleanedRecord.total_revenue) || 0);
                    const mergedExp = Math.max(Number(existingCloudShift.total_expenses) || 0, Number(cleanedRecord.total_expenses) || 0);
                    await cloudSupabase
                      .from('shifts')
                      .update({ total_revenue: mergedRev, total_expenses: mergedExp })
                      .eq('id', cleanedRecord.id)
                      .eq('tenant_id', tenantId);
                    db.run(
                      `UPDATE shifts SET status = 'closed', ended_at = COALESCE(ended_at, ?), total_revenue = ?, total_expenses = ?, synced = 1, synced_at = datetime('now') WHERE id = ?`,
                      [existingCloudShift.ended_at || new Date().toISOString(), mergedRev, mergedExp, recordId]
                    );
                    rescueQuarantinedShiftChildren(db, recordId);
                    success = true;
                  } else if (cleanedRecord.status === 'active') {
                    const nowIso = new Date().toISOString();
                    const closingCash = cleanedRecord.closing_cash ?? Math.max(
                      0,
                      Math.round(((Number(cleanedRecord.opening_cash) || 0) + (Number(cleanedRecord.total_revenue) || 0) - (Number(cleanedRecord.total_expenses) || 0)) * 100) / 100
                    );
                    const { error: closedInsErr } = await cloudSupabase.from('shifts').upsert({
                      ...cleanedRecord,
                      status: 'closed',
                      ended_at: cleanedRecord.ended_at || nowIso,
                      closing_cash: closingCash,
                    });
                    if (closedInsErr) throw closedInsErr;
                    db.run(
                      `UPDATE shifts SET status = 'closed', ended_at = COALESCE(ended_at, ?), closing_cash = COALESCE(closing_cash, ?), synced = 1, synced_at = datetime('now') WHERE id = ?`,
                      [nowIso, closingCash, recordId]
                    );
                    rescueQuarantinedShiftChildren(db, recordId);
                    success = true;
                  } else {
                    throw error;
                  }
                } else if (tableName === 'sessions' && isUniqueConflict) {
                  const { data: existingCloudSess } = await cloudSupabase
                    .from('sessions')
                    .select('id, status, ended_at')
                    .eq('id', cleanedRecord.id)
                    .eq('tenant_id', tenantId)
                    .maybeSingle();
                  if (existingCloudSess && existingCloudSess.status === 'ended') {
                    db.run(
                      `UPDATE sessions SET status = 'ended', ended_at = COALESCE(ended_at, ?), synced = 1, synced_at = datetime('now') WHERE id = ?`,
                      [existingCloudSess.ended_at || new Date().toISOString(), recordId]
                    );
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
          directPushedOk++;
          db.run('UPDATE sync_queue SET synced = 1, error = NULL WHERE id = ?', [queueId]);
          console.log(`[sync] Synced ${operation} for ${tableName}:${recordId}`);
        } else {
          directFailed++;
          // Track retry attempts instead of immediately permanently skipping
          const currentAttempts = (item.error && item.error.match(/\[attempt (\d+)\]/))
            ? parseInt(item.error.match(/\[attempt (\d+)\]/)![1], 10)
            : 0;
          const nextAttempt = currentAttempts + 1;

          if (nextAttempt >= 5) {
            db.run('UPDATE sync_queue SET synced = 2, error = ? WHERE id = ?', [`Skipped after ${nextAttempt} attempts: ${errorMsg}`, queueId]);
            console.warn(`[sync] Item ${queueId} (${tableName}:${recordId}) permanently skipped after ${nextAttempt} attempts.`);
            if (operation !== 'DELETE' && /23505|duplicate key|unique constraint/i.test(errorMsg)) {
              try {
                db.run(
                  `UPDATE "${tableName}" SET synced = 1
                   WHERE "id" = ?
                     AND NOT EXISTS (
                       SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = ? AND synced = 0
                     )`,
                  [recordId, tableName, recordId]
                );
              } catch { }
            }
          } else {
            db.run('UPDATE sync_queue SET error = ? WHERE id = ?', [`[attempt ${nextAttempt}] ${errorMsg}`, queueId]);
          }
        }
      }
    }

    // 4. Then pull latest changes from Cloud down to SQLite (unless pushOnly fast-path)
    if (tenantId && !opts.pushOnly) {
      await pullFromCloud(tenantId);
      directPulled = true;
    }

    if (rawItems.length > 0) {
      pruneSyncedQueue(db, 100);
      saveDatabase();
    }
    return { ok: directFailed === 0, pushed: directPushedOk, failedPush: directFailed, pulled: directPulled };
  } catch (err: any) {
    directError = err.message || 'Sync failed';
    console.error('[sync] Error in sync execution:', err.message);
    return { ok: false, pushed: directPushedOk, failedPush: directFailed, pulled: directPulled, error: directError };
  } finally {
    _isSyncing = false;
    _inFlightSyncPromise = null;
    console.log('[sync] Sync cycle finished.');
    scheduleQueuedFollowUp();
  }
  })();
  _inFlightSyncPromise = directTask;
  return directTask;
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
    'device_revenue',
    'cafe_revenue',
    'net_profit',
    'shifts_count',
    'cash_discrepancy',
    'opening_balance',
    'closing_balance',
    'year',
    'month',
    'duration_minutes',
    'grace_period_minutes',
    'overtime_minutes',
    'total_paused_minutes',
    'quantity',
    'delta',
    'balance_after',
    'capacity',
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
    if (realCols.includes(key) && result[key] !== null && result[key] !== undefined) {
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
