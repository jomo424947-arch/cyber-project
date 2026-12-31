/**
 * Supabase-compatible query builder for SQLite.
 *
 * Provides a chainable API that mirrors Supabase's PostgREST interface:
 *   localDb.from('devices').select('*').eq('status','available').order('name')
 *
 * This lets us swap Supabase for SQLite with MINIMAL changes to controllers.
 */

import crypto from 'crypto';
import { getDb, saveDatabase, getActiveTenantId, setSuppressSave, withSqliteTransaction } from './database';

// ─── Types ───────────────────────────────────────────────────────────────────

interface QueryResult<T = any> {
  data: T | null;
  error: QueryError | null;
  count?: number;
}

interface QueryError {
  message: string;
  code?: string;
  details?: string;
}

// Mapping for foreign-key join relations used in Supabase select strings
// e.g.  "device:devices(id,name,type)"  →  JOIN devices AS device ON ...
interface JoinDef {
  alias: string;        // e.g. "device"
  table: string;        // e.g. "devices"
  columns: string[];    // e.g. ["id","name","type"]
  fkCol?: string;       // e.g. "from_device_id"
}

// FK map: child_table.column → parent_table
const FK_MAP: Record<string, Record<string, string>> = {
  sessions: {
    device_id: 'devices',
    customer_id: 'customers',
    created_by: 'users',
  },
  invoices: {
    session_id: 'sessions',
    shift_id: 'shifts',
    created_by: 'users',
  },
  reservations: {
    device_id: 'devices',
    customer_id: 'customers',
    created_by: 'users',
  },
  products: {
    category_id: 'product_categories',
  },
  session_orders: {
    session_id: 'sessions',
    product_id: 'products',
    kitchen_order_item_id: 'kitchen_order_items',
  },
  kitchen_orders: {
    session_id: 'sessions',
    created_by: 'users',
    preparing_by: 'users',
    ready_by: 'users',
    delivered_by: 'users',
    cancelled_by: 'users',
  },
  kitchen_order_items: {
    order_id: 'kitchen_orders',
    product_id: 'products',
  },
  session_audit_log: {
    session_id: 'sessions',
    edited_by: 'users',
  },
  monthly_closings: {
    closed_by: 'users',
  },
  session_pauses: {
    session_id: 'sessions',
    paused_by: 'users',
    resumed_by: 'users',
  },
  session_transfers: {
    from_device_id: 'devices',
    to_device_id: 'devices',
    transferred_by: 'users',
  },
  product_stock_logs: {
    product_id: 'products',
    actor_id: 'users',
  },
  rooms: {
    device_id: 'devices',
  },
  cafe_tables: {
    device_id: 'devices',
  },
  standalone_orders: {
    product_id: 'products',
    created_by: 'users',
  },
  shifts: {
    user_id: 'users',
  },
  shift_expenses: {
    shift_id: 'shifts',
    created_by: 'users',
  },
  activity_logs: {
    user_id: 'users',
  },
  tenant_settings: {
    updated_by: 'users',
  },
};

// Nested join map for two-level joins  e.g.  session:sessions(… device:devices(…))
const NESTED_FK_MAP: Record<string, Record<string, string>> = {
  sessions: {
    device_id: 'devices',
    customer_id: 'customers',
  },
};

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Tables that track local-vs-cloud sync state via a `synced` integer column.
// Every local UPDATE marks affected rows `synced = 0` so incoming cloud pulls
// never overwrite unpushed local mutations (e.g. session play_mode / device transfers).
const SYNCED_TRACKED_TABLES = new Set([
  'users',
  'devices',
  'customers',
  'sessions',
  'invoices',
  'session_transfers',
  'reservations',
  'product_categories',
  'products',
  'kitchen_orders',
  'kitchen_order_items',
  'session_orders',
  'product_stock_logs',
  'standalone_orders',
  'session_pauses',
  'session_audit_log',
  'rooms',
  'cafe_tables',
  'shifts',
  'shift_expenses',
  'monthly_closings',
  'activity_logs',
  'tenant_settings',
]);

const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Splits a PostgREST `.or(...)` string on top-level commas, preserving commas inside `(...)`. */
function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of input) {
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** Normalizes SQLite space-separated timestamps (`YYYY-MM-DD HH:MM:SS`) when comparing against ISO-8601 `T` values. */
function buildComparableCol(qualifiedCol: string, op: string, val: any): string {
  if (
    (op === '>' || op === '>=' || op === '<' || op === '<=') &&
    typeof val === 'string' &&
    ISO_TIMESTAMP_RE.test(val)
  ) {
    return `REPLACE(${qualifiedCol}, ' ', 'T')`;
  }
  return qualifiedCol;
}

function assertSafeIdentifier(ident: string, kind = 'identifier'): string {
  const clean = ident.trim();
  if (!SAFE_IDENT_RE.test(clean)) {
    throw new Error(`Invalid SQL ${kind}: ${ident}`);
  }
  return clean;
}

// ─── Query Builder ───────────────────────────────────────────────────────────

class QueryBuilder {
  private _table: string;
  private _selectCols: string = '*';
  private _joins: JoinDef[] = [];
  private _nestedJoins: Map<string, JoinDef[]> = new Map();
  private _where: Array<{ col: string; op: string; val: any; table?: string }> = [];
  private _orClauses: string[] = [];
  private _orderBy: Array<{ col: string; asc: boolean }> = [];
  private _limitVal: number | null = null;
  private _offsetVal: number | null = null;
  private _insertData: Record<string, any> | null = null;
  private _updateData: Record<string, any> | null = null;
  private _deleteMode = false;
  private _countMode: 'exact' | null = null;
  private _headMode = false;
  private _returning = false;
  private _returnCols: string = '*';
  private _returnJoins: JoinDef[] = [];
  private _returnNestedJoins: Map<string, JoinDef[]> = new Map();
  private _singleRow = false;
  private _maybeSingle = false;

  constructor(table: string) {
    this._table = assertSafeIdentifier(table, 'table');
  }

  // ─── SELECT ──────────────────────────────────────────────────────────────

  /**
   * Parse Supabase-style select string.
   *
   * Examples:
   *   '*'
   *   'id, name, type'
   *   '*, device:devices(id,name,type,hourly_rate)'
   *   '*, device:devices(id,name,type,hourly_rate), customer:customers(id,name,phone)'
   *   '*, session:sessions(id, started_at, device:devices(id,name))'
   */
  select(cols: string = '*', opts?: { count?: 'exact'; head?: boolean }): this {
    if (opts?.count) this._countMode = opts.count;
    if (opts?.head) this._headMode = true;

    const { baseCols, joins, nestedJoins } = this._parseSelect(cols);
    this._selectCols = baseCols;
    this._joins = joins;
    this._nestedJoins = nestedJoins;
    return this;
  }

  private _parseSelect(cols: string): { baseCols: string; joins: JoinDef[]; nestedJoins: Map<string, JoinDef[]> } {
    const joins: JoinDef[] = [];
    const nestedJoins = new Map<string, JoinDef[]>();

    // Match top-level join patterns:  alias:table(columns_or_nested)
    // We need to handle nested parentheses for nested joins
    const parts: string[] = [];
    let depth = 0;
    let current = '';

    for (const ch of cols) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) parts.push(current.trim());

    const baseParts: string[] = [];

    for (const part of parts) {
      // Match alias:table(inner) with optional !fkCol e.g. from_device:devices!from_device_id(id,name,type)
      const joinMatch = part.match(/^(\w+):([a-zA-Z0-9_!]+)\((.+)\)$/s);
      if (joinMatch) {
        const [, alias, tableRaw, inner] = joinMatch;
        const [table, explicitFk] = tableRaw.split('!');
        // Check if inner contains nested joins
        const { baseCols: innerCols, joins: innerJoins } = this._parseSelect(inner);
        joins.push({ alias, table, columns: innerCols.split(',').map(c => c.trim()).filter(Boolean), fkCol: explicitFk });
        if (innerJoins.length > 0) {
          nestedJoins.set(alias, innerJoins);
        }
      } else {
        baseParts.push(part);
      }
    }

    return { baseCols: baseParts.join(', ') || '*', joins, nestedJoins };
  }

  // ─── Filters ─────────────────────────────────────────────────────────────

  eq(col: string, val: any): this {
    // FIX: When val is null/undefined, use IS NULL semantics (not = NULL which
    // is always false in SQL). This matches both SQLite and Supabase PostgREST behavior.
    if (val === null || val === undefined) {
      this._where.push({ col, op: 'IS', val: null });
    } else {
      this._where.push({ col, op: '=', val });
    }
    return this;
  }

  neq(col: string, val: any): this {
    this._where.push({ col, op: '!=', val });
    return this;
  }

  gt(col: string, val: any): this {
    this._where.push({ col, op: '>', val });
    return this;
  }

  gte(col: string, val: any): this {
    this._where.push({ col, op: '>=', val });
    return this;
  }

  lt(col: string, val: any): this {
    this._where.push({ col, op: '<', val });
    return this;
  }

  lte(col: string, val: any): this {
    this._where.push({ col, op: '<=', val });
    return this;
  }

  in(col: string, vals: any[]): this {
    this._where.push({ col, op: 'IN', val: vals });
    return this;
  }

  not(col: string, op: string, val: any): this {
    if (op === 'is' && val === null) {
      this._where.push({ col, op: 'IS NOT', val: null });
    } else {
      this._where.push({ col, op: `NOT ${op}`, val });
    }
    return this;
  }

  is(col: string, val: null): this {
    this._where.push({ col, op: 'IS', val: null });
    return this;
  }

  like(col: string, val: string): this {
    this._where.push({ col, op: 'LIKE', val });
    return this;
  }

  or(clause: string): this {
    // FIX: Parse Supabase-style OR clause e.g. "name.ilike.%foo%,phone.ilike.%foo%"
    // and store for use in _buildWhere().
    this._orClauses.push(clause);
    return this;
  }

  // ─── ORDER / LIMIT ──────────────────────────────────────────────────────

  order(col: string, opts?: { ascending?: boolean }): this {
    this._orderBy.push({ col, asc: opts?.ascending ?? true });
    return this;
  }

  limit(n: number): this {
    this._limitVal = n;
    return this;
  }

  range(from: number, to: number): this {
    const safeFrom = Math.max(0, Math.floor(from));
    const safeTo = Math.max(safeFrom, Math.floor(to));
    this._offsetVal = safeFrom;
    this._limitVal = safeTo - safeFrom + 1;
    return this;
  }

  // ─── DML ─────────────────────────────────────────────────────────────────

  insert(data: Record<string, any> | Record<string, any>[]): QueryBuilder {
    if (Array.isArray(data)) {
      // For array inserts, insert each row
      const results: any[] = [];
      let lastError: QueryError | null = null;
      for (const row of data) {
        const builder = new QueryBuilder(this._table);
        builder._insertData = { ...row };
        const res = builder._execInsert();
        if (res.error) { lastError = res.error; break; }
        if (res.data) results.push(res.data);
      }
      // Return a builder that when executed returns all results
      this._insertData = data[0] || {};
      // Store batch results for retrieval
      (this as any)._batchResults = results;
      (this as any)._batchError = lastError;
      return this;
    }
    this._insertData = data;
    return this;
  }

  update(data: Record<string, any>): this {
    this._updateData = data;
    return this;
  }

  delete(opts?: { count?: 'exact' }): this {
    this._deleteMode = true;
    if (opts?.count) this._countMode = opts.count;
    return this;
  }

  // ─── Return shape ────────────────────────────────────────────────────────

  /** Return matched row(s) after INSERT/UPDATE/DELETE. */
  private _enableReturning(cols: string): this {
    this._returning = true;
    const { baseCols, joins, nestedJoins } = this._parseSelect(cols);
    this._returnCols = baseCols;
    this._returnJoins = joins;
    this._returnNestedJoins = nestedJoins;
    return this;
  }

  /** Expect exactly one row. */
  single(): Promise<QueryResult> {
    this._singleRow = true;
    return this._exec();
  }

  /** Expect zero or one row. */
  maybeSingle(): Promise<QueryResult> {
    this._maybeSingle = true;
    return this._exec();
  }

  /** Allow chaining .select() after insert/update/delete — just returns matching data. */
  // Supabase pattern: .insert({...}).select('*').single()
  // We override select on mutating builders to enable returning
  private _isMutating(): boolean {
    return !!(this._insertData || this._updateData || this._deleteMode);
  }

  // ─── Execution ───────────────────────────────────────────────────────────

  /** Thenable — allows `const { data, error } = await builder;` */
  then<TResult = QueryResult>(
    onfulfilled?: (value: QueryResult) => TResult | PromiseLike<TResult>,
    onrejected?: (reason: any) => TResult | PromiseLike<TResult>
  ): Promise<TResult> {
    return this._exec().then(onfulfilled, onrejected);
  }

  private _exec(): Promise<QueryResult> {
    try {
      if (this._insertData) return Promise.resolve(this._execInsert());
      if (this._updateData) return Promise.resolve(this._execUpdate());
      if (this._deleteMode) return Promise.resolve(this._execDelete());
      return Promise.resolve(this._execSelect());
    } catch (e: any) {
      return Promise.resolve({ data: null, error: { message: e.message, code: e.code } });
    }
  }

  // ─── SELECT execution ───────────────────────────────────────────────────

  private _execSelect(): QueryResult {
    const db = getDb();

    if (this._headMode && this._countMode) {
      // Count-only query
      const { sql, params } = this._buildCountSql();
      try {
        const row = db.exec(sql, params);
        const count = row[0]?.values[0]?.[0] as number ?? 0;
        return { data: null, error: null, count };
      } catch (e: any) {
        return { data: null, error: { message: e.message, code: e.code } };
      }
    }

    // Chunk large IN clauses (>500 values) to prevent SQLite's 999-parameter limit
    const largeInIdx = this._where.findIndex(
      (w) => w.op === 'IN' && Array.isArray(w.val) && w.val.length > 500
    );
    if (largeInIdx !== -1 && this._limitVal === null && this._offsetVal === null) {
      const origIn = this._where[largeInIdx];
      const allVals = origIn.val as any[];
      const mergedRows: any[] = [];
      const CHUNK_SIZE = 500;
      try {
        for (let i = 0; i < allVals.length; i += CHUNK_SIZE) {
          this._where[largeInIdx] = { ...origIn, val: allVals.slice(i, i + CHUNK_SIZE) };
          const { sql, params } = this._buildSelectSql();
          const stmt = db.prepare(sql);
          stmt.bind(params);
          while (stmt.step()) {
            mergedRows.push(stmt.getAsObject());
          }
          stmt.free();
        }
        this._where[largeInIdx] = origIn;
        const processed = this._resolveJoinsBatch(mergedRows);
        const result = processed.map((row) => this._convertTypes(row));
        if (this._singleRow) {
          if (result.length === 0) return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
          return { data: result[0], error: null };
        }
        if (this._maybeSingle) return { data: result[0] ?? null, error: null };
        return { data: result, error: null };
      } catch (e: any) {
        this._where[largeInIdx] = origIn;
        return { data: null, error: { message: e.message, code: e.code } };
      }
    }

    const { sql, params } = this._buildSelectSql();
    try {
      const stmt = db.prepare(sql);
      stmt.bind(params);

      const rows: any[] = [];
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
      }
      stmt.free();

      // Post-process: batch-resolve joins in O(joins) queries instead of N+1
      const processed = this._resolveJoinsBatch(rows);

      // Convert SQLite integers to booleans for known boolean columns
      const result = processed.map(row => this._convertTypes(row));

      if (this._singleRow) {
        if (result.length === 0) {
          return { data: null, error: { message: 'Row not found', code: 'PGRST116' } };
        }
        return { data: result[0], error: null };
      }
      if (this._maybeSingle) {
        return { data: result[0] ?? null, error: null };
      }
      return { data: result, error: null };
    } catch (e: any) {
      return { data: null, error: { message: e.message, code: e.code } };
    }
  }

  private _buildSelectSql(): { sql: string; params: any[] } {
    let cols: string;
    if (this._selectCols === '*') {
      cols = `"${this._table}".*`;
    } else {
      const colList = this._selectCols.split(',').map(c => c.trim()).filter(Boolean);
      const hasStar = colList.includes('*');
      if (!hasStar && this._joins.length > 0) {
        const fkMap = FK_MAP[this._table];
        for (const join of this._joins) {
          let fkCol: string | null = join.fkCol || null;
          if (!fkCol) {
            if (join.alias === 'transferrer') fkCol = 'transferred_by';
            else if (join.alias === 'creator') fkCol = 'created_by';
            else if (join.alias === 'closer') fkCol = 'closed_by';
            else if (fkMap) {
              for (const [col, tbl] of Object.entries(fkMap)) {
                if (tbl === join.table) {
                  fkCol = col;
                  break;
                }
              }
            }
            if (!fkCol) fkCol = `${join.alias}_id`;
          }
          if (fkCol && !colList.includes(fkCol)) {
            colList.push(fkCol);
          }
        }
      }
      cols = colList.map(ct => {
        if (ct === '*') return `"${this._table}".*`;
        return `"${this._table}"."${assertSafeIdentifier(ct, 'column')}"`;
      }).join(', ');
    }

    let sql = `SELECT ${cols} FROM "${this._table}"`;
    const params: any[] = [];

    const { whereClause, whereParams } = this._buildWhere();
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
      params.push(...whereParams);
    }

    if (this._orderBy.length) {
      const orders = this._orderBy.map(o => `"${this._table}"."${assertSafeIdentifier(o.col, 'order column')}" ${o.asc ? 'ASC' : 'DESC'}`);
      sql += ` ORDER BY ${orders.join(', ')}`;
    }

    if (this._limitVal !== null) {
      sql += ` LIMIT ?`;
      params.push(this._limitVal);
      if (this._offsetVal !== null) {
        sql += ` OFFSET ?`;
        params.push(this._offsetVal);
      }
    }

    return { sql, params };
  }

  private _buildCountSql(): { sql: string; params: any[] } {
    let sql = `SELECT COUNT(*) FROM "${this._table}"`;
    const params: any[] = [];

    const { whereClause, whereParams } = this._buildWhere();
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
      params.push(...whereParams);
    }

    return { sql, params };
  }

  private _buildWhere(): { whereClause: string; whereParams: any[] } {
    const clauses: string[] = [];
    const params: any[] = [];

    for (const w of this._where) {
      const safeCol = assertSafeIdentifier(w.col, 'where column');
      const qualifiedCol = `"${this._table}"."${safeCol}"`;
      if (w.op === 'IN') {
        const vals = Array.isArray(w.val) ? w.val : [];
        if (vals.length === 0) {
          clauses.push('1 = 0');
        } else {
          const placeholders = vals.map(() => '?').join(',');
          clauses.push(`${qualifiedCol} IN (${placeholders})`);
          params.push(...vals);
        }
      } else if (w.op === 'IS' || w.op === 'IS NOT') {
        clauses.push(`${qualifiedCol} ${w.op} NULL`);
      } else {
        const cmpCol = buildComparableCol(qualifiedCol, w.op, w.val);
        clauses.push(`${cmpCol} ${w.op} ?`);
        params.push(w.val);
      }
    }

    // Apply OR clauses with strict column identifier validation (SQL injection prevention)
    if (this._orClauses.length > 0) {
      const orParts: string[] = [];
      for (const orClause of this._orClauses) {
        const filters = splitTopLevelCommas(orClause);
        for (const filter of filters) {
          const trimmed = filter.trim();
          const dotIdx1 = trimmed.indexOf('.');
          if (dotIdx1 === -1) continue;
          const col = assertSafeIdentifier(trimmed.substring(0, dotIdx1).trim(), 'or column');
          const rest = trimmed.substring(dotIdx1 + 1);
          const dotIdx2 = rest.indexOf('.');
          if (dotIdx2 === -1) continue;
          const op = rest.substring(0, dotIdx2).toLowerCase();
          const val = rest.substring(dotIdx2 + 1);
          const qualCol = `"${this._table}"."${col}"`;
          if (op === 'ilike' || op === 'like') {
            orParts.push(`${qualCol} LIKE ?`);
            params.push(val);
          } else if (op === 'eq') {
            orParts.push(`${qualCol} = ?`);
            params.push(val);
          } else if (op === 'neq') {
            orParts.push(`${qualCol} != ?`);
            params.push(val);
          } else if (op === 'in') {
            const inner = val.trim().replace(/^\(/, '').replace(/\)$/, '');
            const inVals = inner
              .split(',')
              .map((v) => v.trim().replace(/^"(.*)"$/, '$1'))
              .filter((v) => v.length > 0);
            if (inVals.length === 0) {
              orParts.push('1 = 0');
            } else {
              orParts.push(`${qualCol} IN (${inVals.map(() => '?').join(',')})`);
              params.push(...inVals);
            }
          } else if (op === 'is') {
            orParts.push(`${qualCol} IS NULL`);
          } else if (op === 'isnot') {
            orParts.push(`${qualCol} IS NOT NULL`);
          } else if (op === 'gt') {
            orParts.push(`${buildComparableCol(qualCol, '>', val)} > ?`);
            params.push(val);
          } else if (op === 'gte') {
            orParts.push(`${buildComparableCol(qualCol, '>=', val)} >= ?`);
            params.push(val);
          } else if (op === 'lt') {
            orParts.push(`${buildComparableCol(qualCol, '<', val)} < ?`);
            params.push(val);
          } else if (op === 'lte') {
            orParts.push(`${buildComparableCol(qualCol, '<=', val)} <= ?`);
            params.push(val);
          }
        }
      }
      if (orParts.length > 0) {
        clauses.push(`(${orParts.join(' OR ')})`);
      }
    }

    return { whereClause: clauses.join(' AND '), whereParams: params };
  }

  /** Fetch rows by a batch of IDs using chunked IN clauses (prevents SQLite 999-param limit & N+1 queries). */
  private _fetchRowsByIds(table: string, columns: string[], ids: string[]): Map<string, Record<string, any>> {
    const map = new Map<string, Record<string, any>>();
    if (ids.length === 0) return map;

    const safeTable = assertSafeIdentifier(table, 'join table');
    const db = getDb();
    const hasWildcard = columns.length === 0 || columns.includes('*');
    const selectList = hasWildcard
      ? `"${safeTable}".*`
      : Array.from(new Set(['id', ...columns])).map((c) => `"${assertSafeIdentifier(c, 'join column')}"`).join(', ');

    const CHUNK_SIZE = 500;
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const stmt = db.prepare(`SELECT ${selectList} FROM "${safeTable}" WHERE "id" IN (${placeholders})`);
      try {
        stmt.bind(chunk);
        while (stmt.step()) {
          const obj = stmt.getAsObject();
          if (obj.id !== undefined && obj.id !== null) {
            map.set(String(obj.id), obj);
          }
        }
      } finally {
        stmt.free();
      }
    }
    return map;
  }

  /** Batch-resolve join and nested-join data in O(joins) queries instead of N+1. */
  private _resolveJoinsBatch(rows: Record<string, any>[]): Record<string, any>[] {
    if (this._joins.length === 0 || rows.length === 0) {
      return rows.map((row) => ({ ...row }));
    }

    const results = rows.map((row) => ({ ...row }));
    const fkMap = FK_MAP[this._table];

    for (const join of this._joins) {
      // Determine fkCol for each row and collect unique foreign key IDs
      const rowFkVals: Array<string | null> = new Array(rows.length).fill(null);
      const uniqueIds = new Set<string>();

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        let fkCol: string | null = join.fkCol || null;
        if (!fkCol) {
          if (row[`${join.alias}_id`] !== undefined) {
            fkCol = `${join.alias}_id`;
          } else if (join.alias === 'transferrer' && row['transferred_by'] !== undefined) {
            fkCol = 'transferred_by';
          } else if (join.alias === 'creator' && row['created_by'] !== undefined) {
            fkCol = 'created_by';
          } else if (join.alias === 'closer' && row['closed_by'] !== undefined) {
            fkCol = 'closed_by';
          } else if (fkMap) {
            for (const [col, tbl] of Object.entries(fkMap)) {
              if (tbl === join.table) {
                fkCol = col;
                break;
              }
            }
          }
        }
        const val = fkCol ? row[fkCol] : null;
        if (val !== null && val !== undefined) {
          const strVal = String(val);
          rowFkVals[i] = strVal;
          uniqueIds.add(strVal);
        }
      }

      if (uniqueIds.size === 0) {
        for (let i = 0; i < results.length; i++) {
          results[i][join.alias] = null;
        }
        continue;
      }

      // Ensure FK columns needed by nested joins are included
      const nestedJoins = this._nestedJoins.get(join.alias);
      const queryColumns = [...join.columns];
      if (nestedJoins) {
        const nestedFkMap = FK_MAP[join.table] || NESTED_FK_MAP[join.table];
        if (nestedFkMap) {
          for (const nested of nestedJoins) {
            for (const [col, tbl] of Object.entries(nestedFkMap)) {
              if (tbl === nested.table && !queryColumns.includes(col)) {
                queryColumns.push(col);
                break;
              }
            }
          }
        }
      }

      const joinMap = this._fetchRowsByIds(join.table, queryColumns, Array.from(uniqueIds));

      // Batch-resolve nested joins for all fetched parent rows
      if (nestedJoins && joinMap.size > 0) {
        const nestedFkMap = FK_MAP[join.table] || NESTED_FK_MAP[join.table];
        if (nestedFkMap) {
          for (const nested of nestedJoins) {
            let nestedFkCol: string | null = nested.fkCol || null;
            if (!nestedFkCol) {
              for (const [col, tbl] of Object.entries(nestedFkMap)) {
                if (tbl === nested.table) {
                  nestedFkCol = col;
                  break;
                }
              }
            }
            if (!nestedFkCol) continue;

            const nestedIds = new Set<string>();
            for (const joinRow of joinMap.values()) {
              if (joinRow[nestedFkCol]) nestedIds.add(String(joinRow[nestedFkCol]));
            }
            const nestedMap = this._fetchRowsByIds(nested.table, nested.columns, Array.from(nestedIds));

            for (const joinRow of joinMap.values()) {
              const fkVal = joinRow[nestedFkCol];
              const found = fkVal ? nestedMap.get(String(fkVal)) : undefined;
              (joinRow as any)[nested.alias] = found ? this._convertTypes({ ...found }) : null;
            }
          }
        }
      }

      // Attach resolved join objects onto each result row
      for (let i = 0; i < results.length; i++) {
        const fkVal = rowFkVals[i];
        const found = fkVal ? joinMap.get(fkVal) : undefined;
        results[i][join.alias] = found ? this._convertTypes({ ...found }) : null;
      }
    }

    return results;
  }

  /** Convert SQLite types to JS types matching Supabase output. */
  private _convertTypes(row: Record<string, any>): Record<string, any> {
    const boolCols = [
      'paid', 'archived', 'is_overtime', 'is_paused', 'edited_start_at', 'synced', 'is_available', 'is_active',
      'staff_can_adjust_invoice', 'staff_can_round_invoice'
    ];
    const jsonCols = ['specs', 'metadata'];
    const numericCols = [
      'hourly_rate', 'hourly_rate_multi', 'hourly_rate_override', 'final_hourly_rate', 'amount', 'total_cost',
      'total_amount', 'price', 'cost_price', 'unit_price', 'total_price', 'opening_cash', 'closing_cash',
      'total_revenue', 'total_expenses', 'device_revenue', 'cafe_revenue', 'net_profit', 'cash_discrepancy',
      'opening_balance', 'closing_balance', 'cost', 'duration_minutes', 'subtotal',
      'discount_amount', 'discount_value', 'service_fee', 'service_rate', 'rounding_delta'
    ];

    for (const key of Object.keys(row)) {
      if (boolCols.includes(key)) {
        row[key] = !!row[key];
      }
      if (jsonCols.includes(key) && typeof row[key] === 'string') {
        try { row[key] = JSON.parse(row[key]); } catch { /* keep as string */ }
      }
      if (numericCols.includes(key) && row[key] !== null && row[key] !== undefined) {
        row[key] = Number(row[key]);
      }
    }
    return row;
  }

  // ─── INSERT execution ──────────────────────────────────────────────────

  private _execInsert(): QueryResult {
    const db = getDb();
    const data = this._insertData!;

    // Auto-generate UUID if id not provided
    if (!data.id) data.id = crypto.randomUUID();

    // Auto-inject tenant_id for multi-tenant tables
    const multiTenantTables = [
      'users',
      'devices',
      'customers',
      'sessions',
      'invoices',
      'reservations',
      'products',
      'product_categories',
      'kitchen_orders',
      'kitchen_order_items',
      'session_pauses',
      'rooms',
      'cafe_tables',
      'shifts',
      'shift_expenses',
      'standalone_orders',
      'session_transfers',
      'product_stock_logs',
      'monthly_closings',
      'activity_logs',
      'tenant_settings',
    ];
    if (multiTenantTables.includes(this._table) && !data.tenant_id) {
      const activeTenantId = getActiveTenantId(db);
      if (activeTenantId) {
        data.tenant_id = activeTenantId;
      }
    }

    // Always populate canonical ISO-8601 UTC timestamps on insert so SQLite never
    // falls back to space-separated `datetime('now')` (which breaks lexicographical
    // comparison against `YYYY-MM-DDTHH:mm:ss.sssZ` across the Cairo UTC+2 midnight boundary).
    const nowIso = new Date().toISOString();
    const tablesWithUpdatedAt = [
      'users', 'devices', 'rooms', 'cafe_tables', 'product_categories',
      'kitchen_orders', 'monthly_closings', 'tenant_settings',
    ];
    const tablesWithCreatedAt = [
      ...tablesWithUpdatedAt,
      'customers', 'sessions', 'session_transfers', 'reservations', 'products',
      'kitchen_order_items', 'session_orders', 'product_stock_logs',
      'standalone_orders', 'shifts', 'shift_expenses', 'activity_logs',
    ];
    if (tablesWithUpdatedAt.includes(this._table) && !data.updated_at) {
      data.updated_at = nowIso;
    }
    if (tablesWithCreatedAt.includes(this._table) && !data.created_at) {
      data.created_at = nowIso;
    }
    if (this._table === 'invoices' && !data.issued_at) {
      data.issued_at = nowIso;
    }
    if ((this._table === 'sessions' || this._table === 'shifts') && !data.started_at) {
      data.started_at = nowIso;
    }
    if (this._table === 'session_transfers' && !data.transferred_at) {
      data.transferred_at = nowIso;
    }
    if (this._table === 'session_pauses' && !data.paused_at) {
      data.paused_at = nowIso;
    }
    if (this._table === 'session_audit_log' && !data.edited_at) {
      data.edited_at = nowIso;
    }

    const prepared = this._prepareForSqlite(data);
    if (SYNCED_TRACKED_TABLES.has(this._table) && prepared.synced === undefined) {
      prepared.synced = 0;
    }

    const cols = Object.keys(prepared);
    const placeholders = cols.map(() => '?').join(', ');
    const sql = `INSERT INTO "${this._table}" (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${placeholders})`;

    try {
      db.run(sql, cols.map(c => prepared[c]));
      // Queue for sync
      this._queueSync('INSERT', data.id, data);
      saveDatabase();

      if (this._returning || this._singleRow || this._maybeSingle) {
        // Fetch the inserted row with joins
        const fetchBuilder = new QueryBuilder(this._table);
        fetchBuilder._selectCols = this._returnCols || this._selectCols || '*';
        fetchBuilder._joins = this._returnJoins.length ? this._returnJoins : this._joins;
        fetchBuilder._nestedJoins = this._returnNestedJoins.size ? this._returnNestedJoins : this._nestedJoins;
        fetchBuilder._where = [{ col: 'id', op: '=', val: data.id }];
        fetchBuilder._singleRow = this._singleRow;
        fetchBuilder._maybeSingle = this._maybeSingle;
        return fetchBuilder._execSelect();
      }

      return { data: { id: data.id, ...data }, error: null };
    } catch (e: any) {
      // Map SQLite constraint errors to Supabase-like error codes
      if (e.message?.includes('UNIQUE constraint failed') || e.message?.includes('SQLITE_CONSTRAINT_UNIQUE')) {
        return { data: null, error: { message: e.message, code: '23505' } };
      }
      return { data: null, error: { message: e.message, code: e.code } };
    }
  }

  // ─── UPDATE execution ──────────────────────────────────────────────────

  private _execUpdate(): QueryResult {
    const db = getDb();
    const data = this._updateData!;
    if (['users', 'devices', 'rooms', 'cafe_tables', 'product_categories', 'kitchen_orders', 'monthly_closings', 'tenant_settings'].includes(this._table) && data.updated_at === undefined) {
      data.updated_at = new Date().toISOString();
    }
    const prepared = this._prepareForSqlite(data);
    if (SYNCED_TRACKED_TABLES.has(this._table) && prepared.synced === undefined) {
      prepared.synced = 0;
    }

    const setClauses = Object.keys(prepared).map(c => `"${c}" = ?`);
    const setValues = Object.values(prepared);

    let sql = `UPDATE "${this._table}" SET ${setClauses.join(', ')}`;
    const params = [...setValues];

    const { whereClause, whereParams } = this._buildWhere();
    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
      params.push(...whereParams);
    }

    // Pre-fetch all affected record IDs before UPDATE to ensure complete sync_queue coverage
    let affectedIds: string[] = [];
    const idWhere = this._where.find(w => w.col === 'id' && w.op === '=');
    if (idWhere && typeof idWhere.val === 'string') {
      affectedIds = [idWhere.val];
    } else {
      try {
        let selectSql = `SELECT "id" FROM "${this._table}"`;
        if (whereClause) {
          selectSql += ` WHERE ${whereClause}`;
        }
        const selectRes = db.exec(selectSql, whereParams);
        if (selectRes && selectRes[0] && selectRes[0].values) {
          affectedIds = selectRes[0].values.map((row: any[]) => String(row[0])).filter(Boolean);
        }
      } catch (err: any) {
        console.warn(`[local-db] Could not pre-fetch IDs for sync_queue UPDATE on table "${this._table}":`, err?.message || err);
      }
    }

    try {
      db.run(sql, params);

      const rowsModified = typeof db.getRowsModified === 'function' ? db.getRowsModified() : 1;
      if (rowsModified === 0) {
        if (this._singleRow) {
          return {
            data: null,
            error: { message: 'JSON object requested, multiple (or no) rows returned', code: 'PGRST116' },
          };
        }
        if (this._maybeSingle) {
          return { data: null, error: null };
        }
        if (this._returning) {
          return { data: [], error: null };
        }
        return { data: null, error: null };
      }

      // Queue all affected IDs for sync
      for (const recordId of affectedIds) {
        this._queueSync('UPDATE', recordId, data);
      }
      saveDatabase();

      if (this._returning || this._singleRow || this._maybeSingle) {
        const fetchBuilder = new QueryBuilder(this._table);
        fetchBuilder._selectCols = this._returnCols || this._selectCols || '*';
        fetchBuilder._joins = this._returnJoins.length ? this._returnJoins : this._joins;
        fetchBuilder._nestedJoins = this._returnNestedJoins.size ? this._returnNestedJoins : this._nestedJoins;
        if (!idWhere && affectedIds.length > 0) {
          fetchBuilder._where = [{ col: 'id', op: 'IN', val: affectedIds }];
        } else {
          // Exclude WHERE conditions on columns that were just updated,
          // otherwise the re-fetch won't find the row (e.g. status changed from 'active' to 'ended')
          const updatedCols = new Set(Object.keys(data));
          fetchBuilder._where = this._where.filter(w => !updatedCols.has(w.col));
        }
        fetchBuilder._singleRow = this._singleRow;
        fetchBuilder._maybeSingle = this._maybeSingle;
        return fetchBuilder._execSelect();
      }

      return { data: null, error: null };
    } catch (e: any) {
      return { data: null, error: { message: e.message, code: e.code } };
    }
  }

  // ─── DELETE execution ──────────────────────────────────────────────────

  private _execDelete(): QueryResult {
    const db = getDb();

    // Get count before delete if needed
    let count = 0;
    if (this._countMode) {
      const { sql: countSql, params: countParams } = this._buildCountSql();
      const res = db.exec(countSql, countParams);
      count = (res[0]?.values[0]?.[0] as number) ?? 0;
    }

    const { whereClause, whereParams } = this._buildWhere();

    // Pre-fetch all affected record IDs before DELETE to ensure complete sync_queue coverage
    let affectedIds: string[] = [];
    const idWhere = this._where.find(w => w.col === 'id' && w.op === '=');
    if (idWhere && typeof idWhere.val === 'string') {
      affectedIds = [idWhere.val];
    } else {
      try {
        let selectSql = `SELECT "id" FROM "${this._table}"`;
        if (whereClause) {
          selectSql += ` WHERE ${whereClause}`;
        }
        const selectRes = db.exec(selectSql, whereParams);
        if (selectRes && selectRes[0] && selectRes[0].values) {
          affectedIds = selectRes[0].values.map((row: any[]) => String(row[0])).filter(Boolean);
        }
      } catch (err: any) {
        console.warn(`[local-db] Could not pre-fetch IDs for sync_queue DELETE on table "${this._table}":`, err?.message || err);
      }
    }

    let sql = `DELETE FROM "${this._table}"`;
    const params: any[] = [];

    if (whereClause) {
      sql += ` WHERE ${whereClause}`;
      params.push(...whereParams);
    }

    try {
      db.run(sql, params);

      const rowsModified = typeof db.getRowsModified === 'function' ? db.getRowsModified() : 1;
      if (rowsModified > 0) {
        // Queue all affected IDs for sync
        for (const recordId of affectedIds) {
          this._queueSync('DELETE', recordId, null);
        }
        saveDatabase();
      }
      return { data: null, error: null, count: count || undefined };
    } catch (e: any) {
      return { data: null, error: { message: e.message, code: e.code } };
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private _prepareForSqlite(data: Record<string, any>): Record<string, any> {
    const result: Record<string, any> = {};
    for (const [key, val] of Object.entries(data)) {
      if (val === undefined) continue;
      if (typeof val === 'boolean') {
        result[key] = val ? 1 : 0;
      } else if (typeof val === 'object' && val !== null && !(val instanceof Date)) {
        result[key] = JSON.stringify(val);
      } else {
        result[key] = val;
      }
    }
    return result;
  }

  private _queueSync(operation: string, recordId: string, payload: any): void {
    if (!recordId) return;
    try {
      const db = getDb();
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, ?, ?)`,
        [this._table, recordId, operation, payload ? JSON.stringify(payload) : null]
      );
    } catch (err: any) {
      syncQueueHealth.hasUnrecordedSync = true;
      syncQueueHealth.unrecordedCount++;
      syncQueueHealth.lastError = err?.message || String(err);
      syncQueueHealth.lastFailedAt = new Date().toISOString();
      console.error(
        `[local-db:sync_queue] CRITICAL: Failed to enqueue sync operation [${operation}] for table "${this._table}", recordId "${recordId}":`,
        err?.message || err
      );
    }
  }
}

// ─── Sync Queue Health Monitor ───────────────────────────────────────────────

export interface SyncQueueHealth {
  hasUnrecordedSync: boolean;
  unrecordedCount: number;
  lastError: string | null;
  lastFailedAt: string | null;
}

const syncQueueHealth: SyncQueueHealth = {
  hasUnrecordedSync: false,
  unrecordedCount: 0,
  lastError: null,
  lastFailedAt: null,
};

export function getSyncQueueHealth(): Readonly<SyncQueueHealth> {
  return { ...syncQueueHealth };
}

export function resetSyncQueueHealth(): void {
  syncQueueHealth.hasUnrecordedSync = false;
  syncQueueHealth.unrecordedCount = 0;
  syncQueueHealth.lastError = null;
  syncQueueHealth.lastFailedAt = null;
}

/**
 * Atomically adjust a product's stock by `delta` (negative to decrement),
 * refusing to go below zero. Mirrors the Postgres RPC of the same intent.
 * Returns the updated row, or null if the guard condition failed
 * (insufficient stock) or the product/tenant pair didn't match.
 */
export function adjustProductStockAtomic(
  productId: string,
  tenantId: string,
  delta: number
): Record<string, any> | null {
  const db = getDb();
  db.run(
    `UPDATE products SET stock = stock + ?, synced = 0 WHERE id = ? AND tenant_id = ? AND stock + ? >= 0`,
    [delta, productId, tenantId, delta]
  );
  const rowsModified = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
  if (rowsModified === 0) {
    return null;
  }
  const stmt = db.prepare('SELECT * FROM products WHERE id = ? AND tenant_id = ?');
  stmt.bind([productId, tenantId]);
  let row: Record<string, any> | null = null;
  if (stmt.step()) row = stmt.getAsObject();
  stmt.free();

  // Queue sync for the updated product so cloud receives the updated stock
  if (row) {
    try {
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, ?, ?)`,
        ['products', productId, 'UPDATE', JSON.stringify({ stock: row.stock })]
      );
    } catch (err: any) {
      syncQueueHealth.hasUnrecordedSync = true;
      syncQueueHealth.unrecordedCount++;
      syncQueueHealth.lastError = err?.message || String(err);
      syncQueueHealth.lastFailedAt = new Date().toISOString();
      console.error(`[local-db:sync_queue] Failed to enqueue stock update sync for product ${productId}:`, err);
    }
  }

  saveDatabase();
  return row;
}

/**
 * Atomically decrement a product's stock by `qty`, refusing to go below zero.
 * Returns the updated row, or null if insufficient stock.
 */
export function decrementProductStockAtomic(
  productId: string,
  tenantId: string,
  qty: number
): Record<string, any> | null {
  return adjustProductStockAtomic(productId, tenantId, -qty);
}

/**
 * Atomically increment a shift's total_revenue by `amount`.
 * Prevents Read-Modify-Write race conditions when sessions end concurrently.
 * Returns the updated row, or null if shift not found.
 */
export function incrementShiftRevenueAtomic(
  shiftId: string,
  tenantId: string | null | undefined,
  amount: number
): Record<string, any> | null {
  const db = getDb();
  if (tenantId) {
    db.run(
      `UPDATE shifts SET total_revenue = ROUND(MAX(0, COALESCE(total_revenue, 0) + ?), 2), synced = 0 WHERE id = ? AND tenant_id = ?`,
      [amount, shiftId, tenantId]
    );
  } else {
    db.run(
      `UPDATE shifts SET total_revenue = ROUND(MAX(0, COALESCE(total_revenue, 0) + ?), 2), synced = 0 WHERE id = ?`,
      [amount, shiftId]
    );
  }
  const rowsModified = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
  if (rowsModified === 0) {
    return null;
  }
  const stmt = tenantId
    ? db.prepare('SELECT * FROM shifts WHERE id = ? AND tenant_id = ?')
    : db.prepare('SELECT * FROM shifts WHERE id = ?');
  stmt.bind(tenantId ? [shiftId, tenantId] : [shiftId]);
  let row: Record<string, any> | null = null;
  if (stmt.step()) row = stmt.getAsObject();
  stmt.free();

  // Queue sync for the updated shift
  if (row) {
    try {
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, ?, ?)`,
        ['shifts', shiftId, 'UPDATE', JSON.stringify({ total_revenue: row.total_revenue })]
      );
    } catch (err: any) {
      syncQueueHealth.hasUnrecordedSync = true;
      syncQueueHealth.unrecordedCount++;
      syncQueueHealth.lastError = err?.message || String(err);
      syncQueueHealth.lastFailedAt = new Date().toISOString();
      console.error(`[local-db:sync_queue] Failed to enqueue shift revenue update sync for shift ${shiftId}:`, err);
    }
  }

  saveDatabase();
  return row;
}

/**
 * Atomically increment a shift's total_expenses by `amount`.
 * Prevents Read-Modify-Write race conditions when expenses are logged concurrently.
 * Returns the updated row, or null if shift not found.
 */
export function incrementShiftExpensesAtomic(
  shiftId: string,
  tenantId: string | null | undefined,
  amount: number
): Record<string, any> | null {
  const db = getDb();
  if (tenantId) {
    db.run(
      `UPDATE shifts SET total_expenses = ROUND(MAX(0, COALESCE(total_expenses, 0) + ?), 2), synced = 0 WHERE id = ? AND tenant_id = ?`,
      [amount, shiftId, tenantId]
    );
  } else {
    db.run(
      `UPDATE shifts SET total_expenses = ROUND(MAX(0, COALESCE(total_expenses, 0) + ?), 2), synced = 0 WHERE id = ?`,
      [amount, shiftId]
    );
  }
  const rowsModified = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
  if (rowsModified === 0) {
    return null;
  }
  const stmt = tenantId
    ? db.prepare('SELECT * FROM shifts WHERE id = ? AND tenant_id = ?')
    : db.prepare('SELECT * FROM shifts WHERE id = ?');
  stmt.bind(tenantId ? [shiftId, tenantId] : [shiftId]);
  let row: Record<string, any> | null = null;
  if (stmt.step()) row = stmt.getAsObject();
  stmt.free();

  // Queue sync for the updated shift
  if (row) {
    try {
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, ?, ?)`,
        ['shifts', shiftId, 'UPDATE', JSON.stringify({ total_expenses: row.total_expenses })]
      );
    } catch (err: any) {
      syncQueueHealth.hasUnrecordedSync = true;
      syncQueueHealth.unrecordedCount++;
      syncQueueHealth.lastError = err?.message || String(err);
      syncQueueHealth.lastFailedAt = new Date().toISOString();
      console.error(`[local-db:sync_queue] Failed to enqueue shift expenses update sync for shift ${shiftId}:`, err);
    }
  }

  saveDatabase();
  return row;
}

// ─── Atomic Kitchen Order RPCs (SQLite mirrors of Postgres migration 020) ────

function queryAllSql(db: ReturnType<typeof getDb>, sql: string, params: any[] = []): Record<string, any>[] {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows: Record<string, any>[] = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOneSql(db: ReturnType<typeof getDb>, sql: string, params: any[] = []): Record<string, any> | null {
  const rows = queryAllSql(db, sql, params);
  return rows[0] ?? null;
}

function enqueueSyncInTx(
  db: ReturnType<typeof getDb>,
  tableName: string,
  recordId: string,
  operation: 'INSERT' | 'UPDATE' | 'DELETE',
  payload: Record<string, any>
) {
  db.run(
    `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES (?, ?, ?, ?)`,
    [tableName, recordId, operation, JSON.stringify(payload)]
  );
}

function runInLocalTx<T>(db: ReturnType<typeof getDb>, spName: string, fn: () => T): T {
  let usedOuterBegin = false;
  let usedSavepoint = false;
  try {
    db.run('BEGIN;');
    usedOuterBegin = true;
    setSuppressSave(true);
  } catch (beginErr: any) {
    const msg = String(beginErr?.message || beginErr || '');
    if (!/within a transaction/i.test(msg)) throw beginErr;
    db.run(`SAVEPOINT ${spName};`);
    usedSavepoint = true;
  }

  try {
    const res = fn();
    if (usedOuterBegin) {
      db.run('COMMIT;');
      setSuppressSave(false);
      saveDatabase();
    } else if (usedSavepoint) {
      db.run(`RELEASE SAVEPOINT ${spName};`);
    }
    return res;
  } catch (err) {
    if (usedOuterBegin) {
      try { db.run('ROLLBACK;'); } catch { }
      setSuppressSave(false);
    } else if (usedSavepoint) {
      try { db.run(`ROLLBACK TO SAVEPOINT ${spName};`); } catch { }
      try { db.run(`RELEASE SAVEPOINT ${spName};`); } catch { }
    }
    throw err;
  }
}

export function createKitchenOrderAtomic(args: {
  p_tenant_id: string;
  p_session_id: string;
  p_user_id: string;
  p_items: Array<{ product_id: string; quantity: number; notes?: string | null }>;
  p_notes?: string | null;
  p_location_label?: string | null;
  p_client_request_id?: string | null;
  p_business_date?: string;
}): { order: Record<string, any>; items: Record<string, any>[]; duplicate: boolean } {
  const db = getDb();
  const {
    p_tenant_id: tenantId,
    p_session_id: sessionId,
    p_user_id: userId,
    p_items: rawItems,
    p_notes: notes,
    p_location_label: locationLabel,
    p_client_request_id: clientRequestId,
    p_business_date: businessDate = new Date().toISOString().slice(0, 10),
  } = args;

  const items = Array.isArray(rawItems) ? rawItems : [];
  if (items.length === 0) throw new Error('EMPTY_ITEMS');
  if (items.length > 30) throw new Error('TOO_MANY_ITEMS');

  // Idempotency check
  if (clientRequestId) {
    const existing = queryOneSql(
      db,
      `SELECT * FROM kitchen_orders WHERE tenant_id = ? AND client_request_id = ?`,
      [tenantId, clientRequestId]
    );
    if (existing) {
      const existingItems = queryAllSql(
        db,
        `SELECT * FROM kitchen_order_items WHERE order_id = ? ORDER BY created_at ASC`,
        [existing.id]
      );
      return { order: existing, items: existingItems, duplicate: true };
    }
  }

  const nowIso = new Date().toISOString();
  return runInLocalTx(db, 'sp_create_ko', () => {
    const session = queryOneSql(
      db,
      `SELECT id, status FROM sessions WHERE id = ? AND tenant_id = ?`,
      [sessionId, tenantId]
    );
    if (!session) throw new Error('SESSION_NOT_FOUND');
    if (session.status !== 'active') throw new Error('SESSION_ENDED');

    const maxRow = queryOneSql(
      db,
      `SELECT COALESCE(MAX(order_number), 0) AS max_num FROM kitchen_orders WHERE tenant_id = ? AND business_date = ?`,
      [tenantId, businessDate]
    );
    const orderNumber = Number(maxRow?.max_num || 0) + 1;
    const orderId = crypto.randomUUID();
    const cleanNotes = notes && notes.trim() ? notes.trim() : null;

    db.run(
      `INSERT INTO kitchen_orders (
        id, tenant_id, session_id, order_number, business_date, status,
        location_label, notes, total_amount, client_request_id, created_by,
        created_at, updated_at, synced
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, 0, ?, ?, ?, ?, 0)`,
      [orderId, tenantId, sessionId, orderNumber, businessDate, locationLabel || null, cleanNotes, clientRequestId || null, userId, nowIso, nowIso]
    );

    let totalCents = 0;
    const insertedItems: Record<string, any>[] = [];

    for (const item of items) {
      const qty = Number(item.quantity);
      if (!Number.isInteger(qty) || qty <= 0 || qty > 99) {
        throw new Error('INVALID_QUANTITY');
      }

      const prod = queryOneSql(
        db,
        `SELECT p.id, p.name, p.price, p.stock, p.is_available, p.category_id, c.name AS category_name
         FROM products p
         LEFT JOIN product_categories c ON c.id = p.category_id
         WHERE p.id = ? AND p.tenant_id = ?`,
        [item.product_id, tenantId]
      );
      if (!prod) throw new Error(`PRODUCT_NOT_FOUND|${item.product_id}`);
      if (prod.is_available === 0 || prod.is_available === false) {
        throw new Error(`PRODUCT_UNAVAILABLE|${prod.name}`);
      }
      if (Number(prod.stock) < qty) {
        throw new Error(`INSUFFICIENT_STOCK|${prod.name}|${prod.stock}|${qty}`);
      }

      const newStock = Number(prod.stock) - qty;
      db.run(
        `UPDATE products SET stock = ?, synced = 0 WHERE id = ? AND tenant_id = ?`,
        [newStock, prod.id, tenantId]
      );
      enqueueSyncInTx(db, 'products', String(prod.id), 'UPDATE', { stock: newStock });

      const unitPrice = Number(prod.price);
      const lineCents = Math.round(unitPrice * qty * 100);
      const lineTotal = lineCents / 100;
      totalCents += lineCents;

      const itemId = crypto.randomUUID();
      const itemNotes = item.notes && item.notes.trim() ? item.notes.trim() : null;
      db.run(
        `INSERT INTO kitchen_order_items (
          id, order_id, tenant_id, product_id, product_name,
          category_id, category_name, quantity, unit_price, total_price, notes, created_at, synced
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [itemId, orderId, tenantId, prod.id, prod.name, prod.category_id || null, prod.category_name || null, qty, unitPrice, lineTotal, itemNotes, nowIso]
      );
      enqueueSyncInTx(db, 'kitchen_order_items', itemId, 'INSERT', { order_id: orderId });

      const logId = crypto.randomUUID();
      db.run(
        `INSERT INTO product_stock_logs (
          id, product_id, tenant_id, actor_id, change_type, delta, balance_after, reason, created_at, synced
        ) VALUES (?, ?, ?, ?, 'sale', ?, ?, ?, ?, 0)`,
        [logId, prod.id, tenantId, userId, -qty, newStock, `Kitchen order #${orderNumber}`, nowIso]
      );
      enqueueSyncInTx(db, 'product_stock_logs', logId, 'INSERT', { product_id: prod.id });

      const inserted = queryOneSql(db, `SELECT * FROM kitchen_order_items WHERE id = ?`, [itemId]);
      if (inserted) insertedItems.push(inserted);
    }

    const totalAmount = totalCents / 100;
    db.run(
      `UPDATE kitchen_orders SET total_amount = ?, updated_at = ?, synced = 0 WHERE id = ?`,
      [totalAmount, nowIso, orderId]
    );
    enqueueSyncInTx(db, 'kitchen_orders', orderId, 'INSERT', { tenant_id: tenantId, status: 'pending' });

    const order = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ?`, [orderId])!;
    return { order, items: insertedItems, duplicate: false };
  });
}

export function transitionKitchenOrderAtomic(args: {
  p_order_id: string;
  p_tenant_id: string;
  p_user_id: string;
  p_from_status: string;
  p_to_status: string;
}): { order: Record<string, any>; items: Record<string, any>[] } {
  const db = getDb();
  const { p_order_id: orderId, p_tenant_id: tenantId, p_user_id: userId, p_from_status: fromStatus, p_to_status: toStatus } = args;

  const valid =
    (fromStatus === 'pending' && toStatus === 'preparing') ||
    (fromStatus === 'preparing' && toStatus === 'ready');
  if (!valid) throw new Error('INVALID_TRANSITION');

  const nowIso = new Date().toISOString();
  if (toStatus === 'preparing') {
    db.run(
      `UPDATE kitchen_orders
       SET status = 'preparing', preparing_by = ?, preparing_at = ?, updated_at = ?, synced = 0
       WHERE id = ? AND tenant_id = ? AND status = 'pending'`,
      [userId, nowIso, nowIso, orderId, tenantId]
    );
  } else {
    db.run(
      `UPDATE kitchen_orders
       SET status = 'ready', ready_by = ?, ready_at = ?, updated_at = ?, synced = 0
       WHERE id = ? AND tenant_id = ? AND status = 'preparing'`,
      [userId, nowIso, nowIso, orderId, tenantId]
    );
  }

  const modified = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 0;
  if (modified === 0) {
    const cur = queryOneSql(db, `SELECT status FROM kitchen_orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
    if (!cur) throw new Error('ORDER_NOT_FOUND');
    throw new Error(`INVALID_STATE|${cur.status}`);
  }

  enqueueSyncInTx(db, 'kitchen_orders', orderId, 'UPDATE', { status: toStatus });
  const order = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ?`, [orderId])!;
  const items = queryAllSql(db, `SELECT * FROM kitchen_order_items WHERE order_id = ? ORDER BY created_at ASC`, [orderId]);
  saveDatabase();
  return { order, items };
}

export function deliverKitchenOrderAtomic(args: {
  p_order_id: string;
  p_tenant_id: string;
  p_user_id: string;
  p_allow_from_any_active?: boolean;
}): { order: Record<string, any>; items: Record<string, any>[] } {
  const db = getDb();
  const { p_order_id: orderId, p_tenant_id: tenantId, p_user_id: userId, p_allow_from_any_active: allowAny = false } = args;
  const nowIso = new Date().toISOString();

  return runInLocalTx(db, 'sp_deliver_ko', () => {
    const order = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
    if (!order) throw new Error('ORDER_NOT_FOUND');

    const allowedStatuses = allowAny ? ['pending', 'preparing', 'ready'] : ['ready'];
    if (!allowedStatuses.includes(String(order.status))) {
      throw new Error(`INVALID_STATE|${order.status}`);
    }

    const session = queryOneSql(db, `SELECT id, status FROM sessions WHERE id = ? AND tenant_id = ?`, [order.session_id, tenantId]);
    if (!session) throw new Error('SESSION_NOT_FOUND');
    if (session.status !== 'active') throw new Error('SESSION_ENDED');

    const items = queryAllSql(db, `SELECT * FROM kitchen_order_items WHERE order_id = ? ORDER BY created_at ASC`, [orderId]);
    for (const item of items) {
      const existingSo = queryOneSql(db, `SELECT id FROM session_orders WHERE kitchen_order_item_id = ?`, [item.id]);
      if (!existingSo) {
        const soId = crypto.randomUUID();
        db.run(
          `INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, kitchen_order_item_id, created_at, synced)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          [soId, order.session_id, item.product_id, item.quantity, item.unit_price, item.total_price, item.id, nowIso]
        );
        enqueueSyncInTx(db, 'session_orders', soId, 'INSERT', { session_id: order.session_id, kitchen_order_item_id: item.id });
      }
    }

    db.run(
      `UPDATE kitchen_orders SET status = 'delivered', delivered_by = ?, delivered_at = ?, updated_at = ?, synced = 0 WHERE id = ?`,
      [userId, nowIso, nowIso, orderId]
    );
    enqueueSyncInTx(db, 'kitchen_orders', orderId, 'UPDATE', { status: 'delivered' });

    const updatedOrder = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ?`, [orderId])!;
    return { order: updatedOrder, items };
  });
}

export function cancelKitchenOrderAtomic(args: {
  p_order_id: string;
  p_tenant_id: string;
  p_user_id: string;
  p_reason?: string | null;
}): { order: Record<string, any>; items: Record<string, any>[] } {
  const db = getDb();
  const { p_order_id: orderId, p_tenant_id: tenantId, p_user_id: userId, p_reason: reason } = args;
  const nowIso = new Date().toISOString();
  const cleanReason = reason && reason.trim() ? reason.trim() : null;

  return runInLocalTx(db, 'sp_cancel_ko', () => {
    const order = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ? AND tenant_id = ?`, [orderId, tenantId]);
    if (!order) throw new Error('ORDER_NOT_FOUND');
    if (!['pending', 'preparing', 'ready'].includes(String(order.status))) {
      throw new Error(`INVALID_STATE|${order.status}`);
    }

    const prevStatus = String(order.status);
    const items = queryAllSql(db, `SELECT * FROM kitchen_order_items WHERE order_id = ? ORDER BY product_id ASC`, [orderId]);

    for (const item of items) {
      const prod = queryOneSql(db, `SELECT id, stock FROM products WHERE id = ? AND tenant_id = ?`, [item.product_id, tenantId]);
      if (prod) {
        const newStock = Number(prod.stock) + Number(item.quantity);
        db.run(`UPDATE products SET stock = ?, synced = 0 WHERE id = ? AND tenant_id = ?`, [newStock, prod.id, tenantId]);
        enqueueSyncInTx(db, 'products', String(prod.id), 'UPDATE', { stock: newStock });

        const logId = crypto.randomUUID();
        const logReason = `Cancelled kitchen order #${order.order_number}${cleanReason ? ` (${cleanReason})` : ''}`;
        db.run(
          `INSERT INTO product_stock_logs (id, product_id, tenant_id, actor_id, change_type, delta, balance_after, reason, created_at, synced)
           VALUES (?, ?, ?, ?, 'void_order', ?, ?, ?, ?, 0)`,
          [logId, prod.id, tenantId, userId, Number(item.quantity), newStock, logReason, nowIso]
        );
        enqueueSyncInTx(db, 'product_stock_logs', logId, 'INSERT', { product_id: prod.id });
      }
    }

    db.run(
      `UPDATE kitchen_orders
       SET status = 'cancelled', cancelled_by = ?, cancelled_at = ?, cancel_reason = ?, updated_at = ?, synced = 0
       WHERE id = ?`,
      [userId, nowIso, cleanReason, nowIso, orderId]
    );
    enqueueSyncInTx(db, 'kitchen_orders', orderId, 'UPDATE', { status: 'cancelled' });

    const auditId = crypto.randomUUID();
    db.run(
      `INSERT INTO session_audit_log (id, session_id, edited_by, field_changed, old_value, new_value, edited_at, synced)
       VALUES (?, ?, ?, 'cancel_kitchen_order', ?, ?, ?, 0)`,
      [
        auditId,
        order.session_id,
        userId,
        `#${order.order_number} (${prevStatus}) - ${order.total_amount}`,
        `cancelled${cleanReason ? `: ${cleanReason}` : ''}`,
        nowIso,
      ]
    );
    enqueueSyncInTx(db, 'session_audit_log', auditId, 'INSERT', { session_id: order.session_id });

    const updatedOrder = queryOneSql(db, `SELECT * FROM kitchen_orders WHERE id = ?`, [orderId])!;
    const itemsOrdered = queryAllSql(db, `SELECT * FROM kitchen_order_items WHERE order_id = ? ORDER BY created_at ASC`, [orderId]);
    return { order: updatedOrder, items: itemsOrdered };
  });
}

// ─── Supabase-compatible wrapper ─────────────────────────────────────────────

/**
 * Drop-in replacement for `supabase` — provides `.from(table)` with
 * the same chainable API that the controllers already use.
 */
class LocalSupabase {
  from(table: string): QueryBuilder {
    return new QueryBuilder(table);
  }

  /**
   * Execute RPC functions locally in offline SQLite mode.
   */
  async rpc(fnName: string, args: Record<string, any> = {}): Promise<{ data: any; error: any }> {
    try {
      if (fnName === 'decrement_product_stock') {
        const updated = decrementProductStockAtomic(args.p_product_id, args.p_tenant_id, Number(args.p_qty));
        return { data: updated ? [updated] : [], error: null };
      }
      if (fnName === 'adjust_product_stock') {
        const updated = adjustProductStockAtomic(args.p_product_id, args.p_tenant_id, Number(args.p_delta));
        return { data: updated ? [updated] : [], error: null };
      }
      if (fnName === 'increment_shift_revenue') {
        const updated = incrementShiftRevenueAtomic(args.p_shift_id, args.p_tenant_id, Number(args.p_amount));
        return { data: updated ? [updated] : [], error: null };
      }
      if (fnName === 'increment_shift_expenses') {
        const updated = incrementShiftExpensesAtomic(args.p_shift_id, args.p_tenant_id, Number(args.p_amount));
        return { data: updated ? [updated] : [], error: null };
      }
      if (fnName === 'create_kitchen_order') {
        const res = await withSqliteTransaction(() => createKitchenOrderAtomic(args as any));
        return { data: res, error: null };
      }
      if (fnName === 'transition_kitchen_order') {
        const res = transitionKitchenOrderAtomic(args as any);
        return { data: res, error: null };
      }
      if (fnName === 'deliver_kitchen_order') {
        const res = await withSqliteTransaction(() => deliverKitchenOrderAtomic(args as any));
        return { data: res, error: null };
      }
      if (fnName === 'cancel_kitchen_order') {
        const res = await withSqliteTransaction(() => cancelKitchenOrderAtomic(args as any));
        return { data: res, error: null };
      }
      return { data: null, error: { message: `Unknown RPC function: ${fnName}` } };
    } catch (err: any) {
      return { data: null, error: { message: err.message } };
    }
  }

  // Stub for supabase.auth — not used in local mode
  auth = {
    getUser: async (_token: string) => ({ data: { user: null }, error: { message: 'Use local auth' } }),
    signInWithPassword: async (_creds: any) => ({ data: { session: null, user: null }, error: { message: 'Use local auth' } }),
    signUp: async (_creds: any) => ({ data: { session: null, user: null }, error: { message: 'Use local auth' } }),
    refreshSession: async (_opts: any) => ({ data: { session: null, user: null }, error: { message: 'Use local auth' } }),
    signInWithOAuth: async (_opts: any) => ({ data: { url: null }, error: { message: 'Not available in desktop mode' } }),
    exchangeCodeForSession: async (_code: string) => ({ data: { session: null, user: null as any }, error: { message: 'Not available' } }),
    resetPasswordForEmail: async (_email: string, _opts?: any) => ({ error: null }),
    verifyOtp: async (_opts: any) => ({ data: { session: null, user: null as any }, error: { message: 'Use local auth' } }),
    updateUser: async (_data: any) => ({ error: null }),
    admin: {
      signOut: async (_token: string) => ({ error: null }),
    },
    persistSession: false,
    autoRefreshToken: false,
  };
}

export const localDb = new LocalSupabase();
export type { QueryBuilder, QueryResult, QueryError };
