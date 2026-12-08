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
  PaymentMethod,
  SessionAuditLog,
  LeaderboardEntry,
  CustomerProfileData,
  Customer,
  Product,
  ProductCategory,
  ProductSalesReport,
  SessionOrder,
  KitchenOrder,
  KitchenOrderStatus,
  WaiterActiveSession,
  WaiterMenuResponse,
  CreateKitchenOrderPayload,
  SessionTransfer,
  TransferSessionPayload,
  EndSessionPayload,
  PricingTier,
  SessionPause,
  SessionSummary,
  StockLog,
  StandaloneOrder,
  GamingRoom,
  CreateRoomPayload,
  CafeTable,
  CreateCafeTablePayload,
  UpdateCafeTablePayload,
  Shift,
  ShiftExpense,
  ShiftSummary,
  StartShiftPayload,
  CloseShiftPayload,
  CreateExpensePayload,
  MonthlyClosingItem,
  MonthlyFinancialDetails,
  MonthlyClosingRecord,
  CloseMonthPayload,
  TenantSettings,
} from '../types';

/**
 * DataService — the single contract every page calls.
 * The real implementation in `real/realService.ts` talks to the Express API.
 */
export interface DataService {
  // auth
  login(email: string, password: string, rememberMe?: boolean): Promise<{ user: User }>;
  signup(email: string, password: string, fullName?: string): Promise<{ user: User | null; requiresEmailVerification?: boolean; message: string }>;
  logout(): Promise<void>;
  getMe(): Promise<User>;
  refresh(): Promise<{ user: User }>;
  forgotPassword(email: string): Promise<{ message: string }>;
  resetPassword(token: string, newPassword: string): Promise<{ message: string }>;
  verifyEmail(token: string): Promise<{ user: User; message: string }>;
  getGoogleOAuthUrl(): Promise<{ url: string }>;
  getActivationStatus(): Promise<{
    status: string;
    tenant: {
      tenant_id: string;
      name: string;
      owner_email: string;
      status?: string;
      plan?: string;
      expires_at?: string | null;
    } | null;
    offlineEdition?: boolean;
    cloudSyncDisabled?: boolean;
    machineId?: string;
    code?: string | null;
    readOnly?: boolean;
    licenseEnforcementV2?: boolean;
  }>;
  getMachineIdInfo(): Promise<{
    machineId: string;
    offlineMode: boolean;
    offlineEdition: boolean;
    cloudSyncDisabled: boolean;
  }>;
  activateTenant(email: string, password: string): Promise<{ success: boolean; tenant: { id: string; name: string; status: string } }>;
  activateOfflineLicense(payload: {
    licenseKey: string;
    adminEmail: string;
    adminPassword: string;
    adminName?: string;
    cafeName?: string;
  }): Promise<{ success: boolean; message?: string; tenant: { id: string; name: string; status: string; plan?: string } }>;
  upgradeOfflineLicense(licenseKey: string): Promise<{
    success: boolean;
    message?: string;
    tenant: { id: string; name: string; status: string; plan?: string; expires_at?: string | null };
  }>;
  getNetworkInfo(): Promise<{
    hostname: string;
    machineId: string;
    port: number;
    hostBind: string;
    lanEnabled: boolean;
    offlineMode: boolean;
    offlineEdition: boolean;
    cloudSyncDisabled: boolean;
    ips: string[];
    primaryUrl: string;
    urls: string[];
    hostnameUrl: string;
    connectedRealtimeClients: number;
    backups: Array<{ filename: string; sizeBytes: number; modifiedAt: string }>;
    backupsDir: string | null;
    dbPath: string | null;
  }>;
  downloadDatabaseBackup(): Promise<Blob>;
  restoreDatabaseBackup(fileBase64: string): Promise<{ success: boolean; message: string }>;
  registerTenant(payload: {
    tenantName: string;
    ownerFullName: string;
    ownerEmail: string;
    ownerPassword: string;
    ownerPhone?: string;
    status?: string;
    plan?: string;
    expires_at?: string | null;
    secretKey: string;
  }): Promise<{ success: boolean; tenant: { id: string; name: string; owner_email: string; phone?: string | null; plan?: string; expires_at?: string | null; status?: string } }>;
  getTenants(secretKey: string): Promise<{ success: boolean; tenants: any[] }>;
  updateTenantStatus(id: string, updates: { status?: string; plan?: string; expires_at?: string } | string, secretKey: string): Promise<{ success: boolean; tenant?: any }>;

  // Public commercial config & self-service OTP signup
  getPublicConfig(): Promise<{
    commercial: {
      currency: string;
      currency_ar: string;
      trial_days: number;
      whatsapp_numbers: Array<{ label: string; label_en: string; phone: string; wa: string }>;
      plans: Array<{
        id: string;
        name_ar: string;
        name_en: string;
        price: number;
        duration_days: number | null;
        is_popular?: boolean;
        is_best_value?: boolean;
        is_permanent?: boolean;
      }>;
    };
    publicKeys?: Record<string, string>;
    licenseEnforcementV2: boolean;
    serverTime: string;
  }>;
  getMyLicense(): Promise<{
    license: any;
    signedLicenseToken: string | null;
    licenseKeyId: string | null;
    commercial: any;
    publicKeys?: Record<string, string>;
    licenseEnforcementV2: boolean;
    serverTime: string;
  }>;
  signupSelfService(payload: {
    fullName: string;
    cafeName: string;
    phone: string;
    email: string;
    password: string;
    deviceId?: string;
  }): Promise<{
    requiresVerification: boolean;
    email: string;
    expiresInSeconds: number;
    resendCooldownSeconds: number;
    message: string;
  }>;
  verifySignupOtp(payload: {
    email: string;
    code: string;
    password?: string;
    deviceId?: string;
  }): Promise<{
    user: User;
    tenant: any;
    license: any;
    signedLicenseToken?: string | null;
    trialBlocked?: boolean;
    message: string;
  }>;
  resendSignupOtp(email: string): Promise<{
    message: string;
    expiresInSeconds?: number;
    resendCooldownSeconds: number;
  }>;

  // Super Admin V2 visibility & actions
  getSuperAdminOverview(secretKey: string): Promise<{ success: boolean; overview: any }>;
  listSuperAdminTenants(
    secretKey: string,
    params?: {
      search?: string;
      status?: string;
      plan?: string;
      from?: string;
      to?: string;
      sortBy?: string;
      sortDir?: 'asc' | 'desc';
      page?: number;
      pageSize?: number;
    }
  ): Promise<{ success: boolean; tenants: any[]; pagination: { page: number; pageSize: number; total: number; totalPages: number } }>;
  getSuperAdminTenantDetail(secretKey: string, id: string, eventType?: string): Promise<{
    success: boolean;
    tenant: any;
    license: any;
    users: any[];
    usage: { devices: number; sessions: number; invoices: number; shifts: number; employees: number; products: number };
    license_history: any[];
    notes: any[];
    activity_logs: any[];
  }>;
  superAdminActivatePlan(secretKey: string, id: string, payload: { plan: string; endsAt?: string | null; note?: string }): Promise<{ success: boolean; license: any }>;
  superAdminExtendTrial(secretKey: string, id: string, payload: { days?: number; endsAt?: string; note?: string }): Promise<{ success: boolean; license: any }>;
  superAdminBlockTenant(secretKey: string, id: string, reason?: string): Promise<{ success: boolean; license: any }>;
  superAdminUnblockTenant(secretKey: string, id: string, payload?: { restoreStatus?: string; note?: string }): Promise<{ success: boolean; license: any }>;
  superAdminAddNote(secretKey: string, id: string, note: string): Promise<{ success: boolean; note: any }>;
  getSuperAdminSettings(secretKey: string): Promise<{ success: boolean; settings: { commercial_config: any; licensing_config: any; disposable_email_domains: string[] } }>;
  updateSuperAdminSettings(secretKey: string, payload: { commercial_config?: any; licensing_config?: any; disposable_email_domains?: string[] }): Promise<{ success: boolean; updatedKeys: string[] }>;
  listPublicEmployees(): Promise<User[]>;
  syncCloud?(): Promise<{
    success: boolean;
    message: string;
    disabled?: boolean;
    authExpired?: boolean;
    pushed?: number;
    failedPush?: number;
    pulled?: boolean;
    error?: string;
  }>;

  // employees management
  listEmployees(): Promise<User[]>;
  createEmployee(payload: any): Promise<User>;
  updateEmployee(id: string, payload: any): Promise<User>;
  deleteEmployee(id: string): Promise<void>;


  // devices
  listDevices(): Promise<Device[]>;
  createDevice(payload: CreateDevicePayload): Promise<Device>;
  updateDevice(id: string, patch: Partial<Device>): Promise<Device>;
  deleteDevice(id: string): Promise<void>;

  // sessions
  listSessions(filter?: 'active' | 'ended', opts?: { limit?: number }): Promise<Session[]>;
  startSession(payload: StartSessionPayload): Promise<Session>;
  endSession(id: string, payload?: EndSessionPayload): Promise<{ session: Session; invoice: Invoice }>;
  updateSession(id: string, patch: { started_at?: string; scheduled_end?: string | null; hourly_rate_override?: number | null; grace_period_minutes?: number }): Promise<Session>;
  transferSession(id: string, payload: TransferSessionPayload): Promise<{ session: Session; transfer: SessionTransfer }>;
  listSessionTransfers(id: string): Promise<SessionTransfer[]>;
  extendSession(id: string, additional_minutes: number): Promise<Session>;
  pauseSession(id: string, reason?: string): Promise<Session>;
  resumeSession(id: string): Promise<Session>;
  listSessionPauses(id: string): Promise<SessionPause[]>;
  getSessionAuditLogs(id: string): Promise<SessionAuditLog[]>;
  getSessionSummary(id: string): Promise<SessionSummary>;

  // billing
  listInvoices(filter?: 'paid' | 'unpaid', opts?: { since?: string; limit?: number }): Promise<Invoice[]>;
  payInvoice(id: string): Promise<Invoice>;

  // reservations
  listReservations(status?: 'pending' | 'active' | 'cancelled' | 'completed'): Promise<Reservation[]>;
  createReservation(payload: CreateReservationPayload): Promise<Reservation>;
  updateReservation(id: string, patch: Partial<Reservation>): Promise<Reservation>;

  // reports
  revenueReport(opts?: { scope?: 'today' | 'full' }): Promise<RevenueReport>;
  usageReport(): Promise<UsageReport>;

  // customers (for the start-session / reservation modals)
  listCustomers(): Promise<Customer[]>;
  getLeaderboard(month?: string): Promise<LeaderboardEntry[]>;
  getCustomerProfile(id: string): Promise<CustomerProfileData>;

  // cafe / products
  listProducts(): Promise<Product[]>;
  createProduct(payload: {
    name: string;
    price: number;
    cost_price?: number | null;
    stock?: number;
    category_id?: string | null;
    is_available?: boolean;
  }): Promise<Product>;
  updateProduct(
    id: string,
    patch: {
      name?: string;
      price?: number;
      cost_price?: number | null;
      stock?: number;
      category_id?: string | null;
      is_available?: boolean;
    }
  ): Promise<Product>;
  deleteProduct(id: string): Promise<void>;
  adjustStock(id: string, delta: number, reason?: string, category?: string): Promise<{ product: Product; log: StockLog }>;
  listStockLogs(id: string): Promise<StockLog[]>;
  createStandaloneSale(productId: string, quantity: number, paymentMethod?: PaymentMethod): Promise<StandaloneOrder>;
  getProductSalesReport(): Promise<ProductSalesReport>;
  addSessionOrder(sessionId: string, productId: string, quantity: number): Promise<SessionOrder>;
  voidSessionOrder(sessionId: string, orderId: string): Promise<void>;
  listSessionOrders(sessionId: string): Promise<SessionOrder[]>;

  // product categories
  listProductCategories(includeInactive?: boolean): Promise<ProductCategory[]>;
  createProductCategory(payload: {
    name: string;
    icon?: string;
    color?: string;
    sort_order?: number;
    is_active?: boolean;
  }): Promise<ProductCategory>;
  updateProductCategory(
    id: string,
    patch: Partial<{ name: string; icon: string; color: string | null; sort_order: number; is_active: boolean }>
  ): Promise<ProductCategory>;
  reorderProductCategories(order: Array<{ id: string; sort_order: number }>): Promise<void>;
  deleteProductCategory(id: string): Promise<void>;

  // waiter & kitchen orders
  listWaiterActiveSessions(): Promise<WaiterActiveSession[]>;
  getWaiterMenu(): Promise<WaiterMenuResponse>;
  listKitchenOrders(params?: {
    status?: KitchenOrderStatus | 'active' | 'all';
    scope?: 'mine' | 'all';
    date?: string;
    session_id?: string;
  }): Promise<KitchenOrder[]>;
  getKitchenOrder(id: string): Promise<KitchenOrder>;
  createKitchenOrder(payload: CreateKitchenOrderPayload): Promise<KitchenOrder>;
  startKitchenOrder(id: string): Promise<KitchenOrder>;
  markKitchenOrderReady(id: string): Promise<KitchenOrder>;
  deliverKitchenOrder(id: string, options?: { allowFromAnyActive?: boolean }): Promise<KitchenOrder>;
  cancelKitchenOrder(id: string, reason?: string): Promise<KitchenOrder>;
  listSessionKitchenOrders(sessionId: string): Promise<KitchenOrder[]>;

  // pricing
  getPricing(): Promise<PricingTier[]>;
  updateBulkPricing(type: string, rates: { hourly_rate?: number; hourly_rate_multi?: number }): Promise<void>;
  updateDevicePricing(id: string, rates: { hourly_rate?: number; hourly_rate_multi?: number }): Promise<void>;

  // rooms
  listRooms(): Promise<GamingRoom[]>;
  createRoom(payload: CreateRoomPayload): Promise<GamingRoom>;
  updateRoom(id: string, patch: Partial<{ name: string; icon: string; device_id: string | null; hourly_rate: number; hourly_rate_multi: number }>): Promise<GamingRoom>;
  deleteRoom(id: string): Promise<void>;

  // cafe tables
  listCafeTables(): Promise<CafeTable[]>;
  createCafeTable(payload: CreateCafeTablePayload): Promise<CafeTable>;
  updateCafeTable(id: string, patch: UpdateCafeTablePayload): Promise<CafeTable>;
  deleteCafeTable(id: string): Promise<void>;

  // shifts
  listShifts(filter?: 'active' | 'closed', userId?: string): Promise<Shift[]>;
  getActiveShift(): Promise<Shift | null>;
  startShift(payload?: StartShiftPayload): Promise<Shift>;
  closeShift(id: string, payload?: CloseShiftPayload): Promise<Shift>;
  getShiftSummary(id: string): Promise<ShiftSummary>;

  // expenses
  listAllExpenses(shiftId?: string, category?: string): Promise<ShiftExpense[]>;
  listShiftExpenses(shiftId: string): Promise<ShiftExpense[]>;
  createShiftExpense(shiftId: string, payload: CreateExpensePayload): Promise<ShiftExpense>;
  createQuickExpense(payload: CreateExpensePayload): Promise<ShiftExpense>;
  deleteShiftExpense(shiftId: string, expenseId: string): Promise<void>;

  // monthly financial closings
  listFinancialMonths(): Promise<MonthlyClosingItem[]>;
  getMonthlyFinancialDetails(year: number, month: number): Promise<MonthlyFinancialDetails>;
  closeFinancialMonth(year: number, month: number, payload?: CloseMonthPayload): Promise<{ message: string; data: MonthlyClosingRecord }>;
  reopenFinancialMonth(year: number, month: number, reason?: string): Promise<{ message: string; data: MonthlyClosingRecord }>;

  // tenant settings (server-side per-tenant operational permissions)
  getTenantSettings(): Promise<TenantSettings>;
  updateTenantSettings(patch: Partial<Pick<TenantSettings, 'staff_can_adjust_invoice' | 'staff_can_round_invoice'>>): Promise<TenantSettings>;
}
