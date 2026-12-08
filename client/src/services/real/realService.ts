import { http, clearStoredTokens } from '../http';
import { localDb } from '../localDb';
import { naturalCompare } from '../../utils/naturalSort';
import type { DataService } from '../api';
import type {
  User,
  Device,
  Session,
  Invoice,
  Reservation,
  RevenueReport,
  UsageReport,
  StartSessionPayload,
  CreateReservationPayload,
  CreateDevicePayload,
  SessionAuditLog,
  LeaderboardEntry,
  CustomerProfileData,
  Customer,
  Product,
  ProductCategory,
  ProductSalesReport,
  SessionOrder,
  KitchenOrder,
  WaiterActiveSession,
  WaiterMenuResponse,
  PricingTier,
  SessionPause,
  SessionSummary,
  StockLog,
  StandaloneOrder,
  GamingRoom,
  CafeTable,
  Shift,
  ShiftExpense,
  ShiftSummary,
  MonthlyClosingItem,
  MonthlyFinancialDetails,
  MonthlyClosingRecord,
  TenantSettings,
} from '../../types';

// The backend wraps every list response in { data: [...] }.
interface ListWrap<T> {
  data: T[];
}
interface OneWrap<T> {
  data: T;
}

export const realService: DataService = {
  // ─── Auth ───────────────────────────────────────────────────────────────

  async login(email, password, rememberMe = false) {
    const { data } = await http.post<{ user: User }>('/api/auth/login', {
      email,
      password,
      rememberMe,
    });
    return data;
  },

  async signup(email, password, fullName) {
    const { data } = await http.post<{
      user: User | null;
      requiresEmailVerification?: boolean;
      message: string;
    }>('/api/auth/signup', { email, password, fullName });
    return data;
  },

  async logout() {
    try {
      await http.post('/api/auth/logout');
    } finally {
      clearStoredTokens();
      try {
        await localDb.clearAllStores();
        await localDb.clearStore('sync_queue');
      } catch {
        // Ignore IndexedDB cleanup errors in restricted browsing modes
      }
    }
  },

  async getMe() {
    const { data } = await http.get<{ user: User }>('/api/auth/me');
    return data.user;
  },

  async refresh() {
    const { data } = await http.post<{ user: User }>('/api/auth/refresh');
    return data;
  },

  async forgotPassword(email) {
    const { data } = await http.post<{ message: string }>('/api/auth/forgot-password', { email });
    return data;
  },

  async resetPassword(token, newPassword) {
    const { data } = await http.post<{ message: string }>('/api/auth/reset-password', {
      token,
      newPassword,
    });
    return data;
  },

  async verifyEmail(token) {
    const { data } = await http.post<{ user: User; message: string }>('/api/auth/verify-email', {
      token,
    });
    return data;
  },

  async getGoogleOAuthUrl() {
    const { data } = await http.get<{ url: string }>('/api/auth/oauth/google');
    return data;
  },

  async getActivationStatus() {
    const { data } = await http.get('/api/auth/status');
    return data;
  },

  async getMachineIdInfo() {
    const { data } = await http.get('/api/auth/machine-id');
    return data;
  },

  async syncCloud() {
    const { data } = await http.post<{
      success: boolean;
      message: string;
      disabled?: boolean;
      authExpired?: boolean;
      pushed?: number;
      failedPush?: number;
      pulled?: boolean;
      error?: string;
    }>('/api/auth/sync', undefined, {
      timeout: 60000,
    });
    return data;
  },

  async activateTenant(email, password) {
    const { data } = await http.post<{ success: boolean; tenant: { id: string; name: string; status: string } }>('/api/auth/activate', { email, password });
    return data;
  },

  async activateOfflineLicense(payload) {
    const { data } = await http.post<{ success: boolean; message?: string; tenant: { id: string; name: string; status: string; plan?: string } }>('/api/auth/offline-activate', payload);
    return data;
  },

  async upgradeOfflineLicense(licenseKey: string) {
    const { data } = await http.post<{
      success: boolean;
      message?: string;
      tenant: { id: string; name: string; status: string; plan?: string; expires_at?: string | null };
    }>('/api/auth/offline-upgrade', { licenseKey });
    return data;
  },

  async getNetworkInfo() {
    const { data } = await http.get<{ data: any }>('/api/network/info');
    return data.data;
  },

  async downloadDatabaseBackup() {
    const { data } = await http.get('/api/network/backup', {
      responseType: 'blob',
      timeout: 60000,
    });
    return data as Blob;
  },

  async restoreDatabaseBackup(fileBase64: string) {
    const { data } = await http.post<{ success: boolean; message: string }>(
      '/api/network/restore',
      { fileBase64 },
      { timeout: 60000 }
    );
    return data;
  },

  async registerTenant(payload) {
    const { data } = await http.post<{ success: boolean; tenant: { id: string; name: string; owner_email: string; plan?: string; expires_at?: string; status?: string } }>('/api/auth/register-tenant', payload);
    return data;
  },

  async getTenants(secretKey: string) {
    const { data } = await http.get<{ success: boolean; tenants: any[] }>('/api/auth/tenants', {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async updateTenantStatus(id: string, updates: { status?: string; plan?: string; expires_at?: string } | string, secretKey: string) {
    const body = typeof updates === 'string' ? { status: updates } : updates;
    const { data } = await http.patch<{ success: boolean; tenant?: any }>(`/api/auth/tenants/${id}/status`, body, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async getPublicConfig() {
    const { data } = await http.get('/api/auth/public-config');
    return data;
  },

  async getMyLicense() {
    const { data } = await http.get('/api/auth/license');
    return data;
  },

  async signupSelfService(payload) {
    const { data } = await http.post('/api/auth/signup', payload);
    return data;
  },

  async verifySignupOtp(payload) {
    const { data } = await http.post('/api/auth/signup/verify-otp', payload);
    return data;
  },

  async resendSignupOtp(email: string) {
    const { data } = await http.post('/api/auth/signup/resend-otp', { email });
    return data;
  },

  async getSuperAdminOverview(secretKey: string) {
    const { data } = await http.get('/api/super-admin/overview', {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async listSuperAdminTenants(secretKey: string, params = {}) {
    const { data } = await http.get('/api/super-admin/tenants', {
      headers: { 'x-super-admin-key': secretKey },
      params,
    });
    return data;
  },

  async getSuperAdminTenantDetail(secretKey: string, id: string, eventType?: string) {
    const { data } = await http.get(`/api/super-admin/tenants/${id}`, {
      headers: { 'x-super-admin-key': secretKey },
      params: eventType ? { eventType } : undefined,
    });
    return data;
  },

  async superAdminActivatePlan(secretKey: string, id: string, payload) {
    const { data } = await http.post(`/api/super-admin/tenants/${id}/activate-plan`, payload, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async superAdminExtendTrial(secretKey: string, id: string, payload) {
    const { data } = await http.post(`/api/super-admin/tenants/${id}/extend-trial`, payload, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async superAdminBlockTenant(secretKey: string, id: string, reason?: string) {
    const { data } = await http.post(`/api/super-admin/tenants/${id}/block`, { reason }, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async superAdminUnblockTenant(secretKey: string, id: string, payload = {}) {
    const { data } = await http.post(`/api/super-admin/tenants/${id}/unblock`, payload, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async superAdminAddNote(secretKey: string, id: string, note: string) {
    const { data } = await http.post(`/api/super-admin/tenants/${id}/notes`, { note }, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async getSuperAdminSettings(secretKey: string) {
    const { data } = await http.get('/api/super-admin/settings', {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async updateSuperAdminSettings(secretKey: string, payload) {
    const { data } = await http.put('/api/super-admin/settings', payload, {
      headers: { 'x-super-admin-key': secretKey },
    });
    return data;
  },

  async listPublicEmployees() {
    const { data } = await http.get<{ users: User[] }>('/api/auth/employees-public');
    return data.users;
  },

  async listEmployees() {
    const { data } = await http.get<User[]>('/api/employees');
    return data;
  },

  async createEmployee(payload) {
    const { data } = await http.post<User>('/api/employees', payload);
    return data;
  },

  async updateEmployee(id, payload) {
    const { data } = await http.patch<User>(`/api/employees/${id}`, payload);
    return data;
  },

  async deleteEmployee(id) {
    await http.delete(`/api/employees/${id}`);
  },

  // ─── Devices ─────────────────────────────────────────────────────────────

  async listDevices() {
    const { data } = await http.get<ListWrap<Device>>('/api/devices');
    return [...(data.data ?? [])].sort((a, b) => naturalCompare(a.name, b.name));
  },
  async createDevice(payload: CreateDevicePayload) {
    const { data } = await http.post<OneWrap<Device>>('/api/devices', payload);
    return data.data;
  },
  async updateDevice(id, patch) {
    const { data } = await http.patch<OneWrap<Device>>(`/api/devices/${id}`, patch);
    return data.data;
  },
  async deleteDevice(id) {
    await http.delete(`/api/devices/${id}`);
  },

  // ─── Sessions ─────────────────────────────────────────────────────────────

  async listSessions(filter, opts) {
    const params = new URLSearchParams();
    if (filter) params.set('status', filter);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const url = qs ? `/api/sessions?${qs}` : '/api/sessions';
    const { data } = await http.get<ListWrap<Session>>(url);
    return data.data;
  },
  async startSession(payload: StartSessionPayload) {
    const { data } = await http.post<OneWrap<Session>>('/api/sessions', payload);
    return data.data;
  },
  async endSession(id, payload) {
    const { data } = await http.post<{
      data: Session;
      invoice: Invoice;
    }>(`/api/sessions/${id}/end`, payload, { timeout: 30000 });
    return { session: data.data, invoice: data.invoice };
  },
  async updateSession(id, patch) {
    const { data } = await http.patch<OneWrap<Session>>(`/api/sessions/${id}`, patch);
    return data.data;
  },
  async transferSession(id, payload) {
    const { data } = await http.post<{ data: Session; transfer: any }>(`/api/sessions/${id}/transfer`, payload, {
      timeout: 30000,
    });
    return { session: data.data, transfer: data.transfer };
  },
  async listSessionTransfers(id) {
    const { data } = await http.get<ListWrap<any>>(`/api/sessions/${id}/transfers`);
    return data.data;
  },
  async extendSession(id, additional_minutes) {
    const { data } = await http.post<OneWrap<Session>>(`/api/sessions/${id}/extend`, { additional_minutes });
    return data.data;
  },
  async pauseSession(id, reason) {
    const { data } = await http.post<OneWrap<Session>>(`/api/sessions/${id}/pause`, { reason });
    return data.data;
  },
  async resumeSession(id) {
    const { data } = await http.post<OneWrap<Session>>(`/api/sessions/${id}/resume`, {});
    return data.data;
  },
  async listSessionPauses(id) {
    const { data } = await http.get<ListWrap<SessionPause>>(`/api/sessions/${id}/pauses`);
    return data.data;
  },
  async getSessionSummary(id) {
    const { data } = await http.get<OneWrap<SessionSummary>>(`/api/sessions/${id}/summary`);
    return data.data;
  },
  async getSessionAuditLogs(id) {
    const { data } = await http.get<ListWrap<SessionAuditLog>>(`/api/sessions/${id}/audit-logs`);
    return data.data;
  },

  // ─── Billing ─────────────────────────────────────────────────────────────

  async listInvoices(filter, opts) {
    const params = new URLSearchParams();
    if (filter === 'paid') params.set('paid', 'true');
    else if (filter === 'unpaid') params.set('paid', 'false');
    if (opts?.since) params.set('since', opts.since);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const { data } = await http.get<ListWrap<Invoice>>(`/api/invoices${qs ? `?${qs}` : ''}`);
    return data.data;
  },
  async payInvoice(id) {
    const { data } = await http.patch<OneWrap<Invoice>>(`/api/invoices/${id}/pay`, {});
    return data.data;
  },

  // ─── Reservations ─────────────────────────────────────────────────────────

  async listReservations(status) {
    const url = status ? `/api/reservations?status=${encodeURIComponent(status)}` : '/api/reservations';
    const { data } = await http.get<ListWrap<Reservation>>(url);
    return data.data;
  },
  async createReservation(payload: CreateReservationPayload) {
    const { data } = await http.post<OneWrap<Reservation>>('/api/reservations', payload);
    return data.data;
  },
  async updateReservation(id, patch) {
    const { data } = await http.patch<OneWrap<Reservation>>(
      `/api/reservations/${id}`,
      patch
    );
    return data.data;
  },

  // ─── Reports ─────────────────────────────────────────────────────────────

  async revenueReport(opts) {
    const url = opts?.scope === 'today' ? '/api/reports/revenue?scope=today' : '/api/reports/revenue';
    const { data } = await http.get<{ data: RevenueReport }>(url);
    return data.data;
  },
  async usageReport() {
    const { data } = await http.get<{ data: UsageReport }>('/api/reports/usage');
    return data.data;
  },

  // ─── Customers ───────────────────────────────────────────────────────────

  async listCustomers() {
    const { data } = await http.get<ListWrap<Customer>>('/api/customers');
    return data.data;
  },
  async getLeaderboard(month) {
    const monthParam = month ? `?month=${month}` : '';
    const { data } = await http.get<ListWrap<LeaderboardEntry>>(`/api/customers/leaderboard${monthParam}`);
    return data.data;
  },
  async getCustomerProfile(id) {
    const { data } = await http.get<OneWrap<CustomerProfileData>>(`/api/customers/${id}/profile`);
    return data.data;
  },
  async listProducts() {
    const { data } = await http.get<ListWrap<Product>>('/api/products');
    return data.data;
  },
  async createProduct(payload) {
    const { data } = await http.post<OneWrap<Product>>('/api/products', payload);
    return data.data;
  },
  async updateProduct(id, patch) {
    const { data } = await http.patch<OneWrap<Product>>(`/api/products/${id}`, patch);
    return data.data;
  },
  async deleteProduct(id: string) {
    await http.delete(`/api/products/${id}`);
  },
  async adjustStock(id: string, delta: number, reason?: string, category?: string) {
    const { data } = await http.post<{ data: Product; log: StockLog }>(`/api/products/${id}/adjust-stock`, {
      delta,
      reason,
      category,
    });
    return { product: data.data, log: data.log };
  },
  async listStockLogs(id: string) {
    const { data } = await http.get<ListWrap<StockLog>>(`/api/products/${id}/stock-logs`);
    return data.data;
  },
  async createStandaloneSale(productId: string, quantity: number, paymentMethod = 'cash') {
    const { data } = await http.post<OneWrap<StandaloneOrder>>('/api/products/standalone-sale', {
      product_id: productId,
      quantity,
      payment_method: paymentMethod,
    });
    return data.data;
  },
  async getProductSalesReport() {
    const { data } = await http.get<OneWrap<ProductSalesReport>>('/api/products/sales-report');
    return data.data;
  },
  async addSessionOrder(sessionId, productId, quantity) {
    const { data } = await http.post<OneWrap<SessionOrder>>(`/api/sessions/${sessionId}/orders`, {
      product_id: productId,
      quantity,
    });
    return data.data;
  },
  async voidSessionOrder(sessionId, orderId) {
    await http.delete(`/api/sessions/${sessionId}/orders/${orderId}`);
  },
  async listSessionOrders(sessionId) {
    const { data } = await http.get<ListWrap<SessionOrder>>(`/api/sessions/${sessionId}/orders`);
    return data.data;
  },

  // ─── Product Categories ──────────────────────────────────────────────────

  async listProductCategories(includeInactive = true) {
    const qs = includeInactive ? '' : '?include_inactive=false';
    const { data } = await http.get<ListWrap<ProductCategory>>(`/api/product-categories${qs}`);
    return data.data;
  },
  async createProductCategory(payload) {
    const { data } = await http.post<OneWrap<ProductCategory>>('/api/product-categories', payload);
    return data.data;
  },
  async updateProductCategory(id, patch) {
    const { data } = await http.patch<OneWrap<ProductCategory>>(`/api/product-categories/${id}`, patch);
    return data.data;
  },
  async reorderProductCategories(order) {
    await http.patch('/api/product-categories/reorder', { order });
  },
  async deleteProductCategory(id) {
    await http.delete(`/api/product-categories/${id}`);
  },

  // ─── Waiter & Kitchen Orders ─────────────────────────────────────────────

  async listWaiterActiveSessions() {
    const { data } = await http.get<ListWrap<WaiterActiveSession>>('/api/waiter/active-sessions');
    return data.data;
  },
  async getWaiterMenu() {
    const { data } = await http.get<OneWrap<WaiterMenuResponse>>('/api/waiter/menu');
    return data.data;
  },
  async listKitchenOrders(params) {
    const sp = new URLSearchParams();
    if (params?.status) sp.append('status', params.status);
    if (params?.scope) sp.append('scope', params.scope);
    if (params?.date) sp.append('date', params.date);
    if (params?.session_id) sp.append('session_id', params.session_id);
    const qs = sp.toString() ? `?${sp.toString()}` : '';
    const { data } = await http.get<ListWrap<KitchenOrder>>(`/api/kitchen-orders${qs}`);
    return data.data;
  },
  async getKitchenOrder(id) {
    const { data } = await http.get<OneWrap<KitchenOrder>>(`/api/kitchen-orders/${id}`);
    return data.data;
  },
  async createKitchenOrder(payload) {
    const { data } = await http.post<OneWrap<KitchenOrder>>('/api/kitchen-orders', payload);
    return data.data;
  },
  async startKitchenOrder(id) {
    const { data } = await http.post<OneWrap<KitchenOrder>>(`/api/kitchen-orders/${id}/start`, {});
    return data.data;
  },
  async markKitchenOrderReady(id) {
    const { data } = await http.post<OneWrap<KitchenOrder>>(`/api/kitchen-orders/${id}/ready`, {});
    return data.data;
  },
  async deliverKitchenOrder(id, options) {
    const { data } = await http.post<OneWrap<KitchenOrder>>(`/api/kitchen-orders/${id}/deliver`, {
      allow_from_any_active: options?.allowFromAnyActive ?? false,
    });
    return data.data;
  },
  async cancelKitchenOrder(id, reason) {
    const { data } = await http.post<OneWrap<KitchenOrder>>(`/api/kitchen-orders/${id}/cancel`, {
      reason: reason ?? null,
    });
    return data.data;
  },
  async listSessionKitchenOrders(sessionId) {
    const { data } = await http.get<ListWrap<KitchenOrder>>(`/api/sessions/${sessionId}/kitchen-orders`);
    return data.data;
  },

  // ─── Pricing ─────────────────────────────────────────────────────────────

  async getPricing() {
    const { data } = await http.get<ListWrap<PricingTier>>('/api/pricing');
    return data.data;
  },
  async updateBulkPricing(type: string, rates: { hourly_rate?: number; hourly_rate_multi?: number }) {
    await http.patch('/api/pricing/bulk', { type, ...rates });
  },
  async updateDevicePricing(id: string, rates: { hourly_rate?: number; hourly_rate_multi?: number }) {
    await http.patch(`/api/pricing/device/${id}`, rates);
  },

  // ─── Rooms ───────────────────────────────────────────────────────────────

  async listRooms() {
    const { data } = await http.get<ListWrap<GamingRoom>>('/api/rooms');
    return [...(data.data ?? [])].sort((a, b) => naturalCompare(a.name, b.name));
  },
  async createRoom(payload) {
    const { data } = await http.post<OneWrap<GamingRoom>>('/api/rooms', payload);
    return data.data;
  },
  async updateRoom(id, patch) {
    const { data } = await http.patch<OneWrap<GamingRoom>>(`/api/rooms/${id}`, patch);
    return data.data;
  },
  async deleteRoom(id) {
    await http.delete(`/api/rooms/${id}`);
  },

  // ─── Café Tables ─────────────────────────────────────────────────────────

  async listCafeTables() {
    const { data } = await http.get<ListWrap<CafeTable>>('/api/cafe-tables');
    return [...(data.data ?? [])].sort((a, b) =>
      naturalCompare(a.table_number || a.name, b.table_number || b.name)
    );
  },
  async createCafeTable(payload) {
    const { data } = await http.post<OneWrap<CafeTable>>('/api/cafe-tables', payload);
    return data.data;
  },
  async updateCafeTable(id, patch) {
    const { data } = await http.patch<OneWrap<CafeTable>>(`/api/cafe-tables/${id}`, patch);
    return data.data;
  },
  async deleteCafeTable(id) {
    await http.delete(`/api/cafe-tables/${id}`);
  },

  // ─── Shifts ──────────────────────────────────────────────────────────────

  async listShifts(filter, userId) {
    const params = new URLSearchParams();
    if (filter) params.append('status', filter);
    if (userId) params.append('user_id', userId);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const { data } = await http.get<ListWrap<Shift>>(`/api/shifts${qs}`);
    return data.data;
  },

  async getActiveShift() {
    const { data } = await http.get<OneWrap<Shift | null>>('/api/shifts/active');
    return data.data;
  },

  async startShift(payload) {
    const { data } = await http.post<OneWrap<Shift>>('/api/shifts/start', payload || {});
    return data.data;
  },

  async closeShift(id, payload) {
    const { data } = await http.post<OneWrap<Shift>>(`/api/shifts/${id}/close`, payload || {});
    return data.data;
  },

  async getShiftSummary(id) {
    const { data } = await http.get<OneWrap<ShiftSummary>>(`/api/shifts/${id}/summary`);
    return data.data;
  },

  // ─── Expenses ────────────────────────────────────────────────────────────

  async listAllExpenses(shiftId, category) {
    const params = new URLSearchParams();
    if (shiftId) params.append('shift_id', shiftId);
    if (category) params.append('category', category);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const { data } = await http.get<ListWrap<ShiftExpense>>(`/api/shifts/expenses${qs}`);
    return data.data;
  },

  async listShiftExpenses(shiftId) {
    const { data } = await http.get<ListWrap<ShiftExpense>>(`/api/shifts/${shiftId}/expenses`);
    return data.data;
  },

  async createShiftExpense(shiftId, payload) {
    const { data } = await http.post<OneWrap<ShiftExpense>>(`/api/shifts/${shiftId}/expenses`, payload);
    return data.data;
  },

  async createQuickExpense(payload) {
    const { data } = await http.post<OneWrap<ShiftExpense>>('/api/shifts/expenses', payload);
    return data.data;
  },

  async deleteShiftExpense(shiftId, expenseId) {
    await http.delete(`/api/shifts/${shiftId}/expenses/${expenseId}`);
  },

  // ─── Monthly Financial Closings ──────────────────────────────────────────

  async listFinancialMonths() {
    const { data } = await http.get<ListWrap<MonthlyClosingItem>>('/api/financial-closings');
    return data.data;
  },

  async getMonthlyFinancialDetails(year, month) {
    const { data } = await http.get<OneWrap<MonthlyFinancialDetails>>(`/api/financial-closings/${year}/${month}`);
    return data.data;
  },

  async closeFinancialMonth(year, month, payload) {
    const { data } = await http.post<{ message: string; data: MonthlyClosingRecord }>(
      `/api/financial-closings/${year}/${month}/close`,
      payload || {}
    );
    return data;
  },

  async reopenFinancialMonth(year, month, reason) {
    const { data } = await http.post<{ message: string; data: MonthlyClosingRecord }>(
      `/api/financial-closings/${year}/${month}/reopen`,
      { reason }
    );
    return data;
  },

  // ─── Tenant Operational Settings ─────────────────────────────────────────

  async getTenantSettings() {
    const { data } = await http.get<OneWrap<TenantSettings>>('/api/tenant-settings');
    return data.data;
  },

  async updateTenantSettings(patch) {
    const { data } = await http.put<OneWrap<TenantSettings>>('/api/tenant-settings', patch);
    return data.data;
  },
};
