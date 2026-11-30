import React, { useState, useEffect, useCallback } from 'react';
import ccmsLogo from '../assets/ccms-logo.png';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';

export type PlanType = 'monthly' | 'quarterly' | 'yearly' | 'permanent' | 'trial';
export type StatusType = 'active' | 'trial' | 'expired' | 'blocked';

interface CommercialPlan {
  id: string;
  name_ar: string;
  name_en: string;
  price: number;
  duration_days: number | null;
  is_popular?: boolean;
  is_best_value?: boolean;
  is_permanent?: boolean;
}

interface WhatsAppContact {
  label: string;
  label_en: string;
  phone: string;
  wa: string;
}

interface OverviewStats {
  total_tenants: number;
  signups_today: number;
  signups_7d: number;
  signups_30d: number;
  active_trials: number;
  expired_trials: number;
  paying_customers: number;
  grandfathered_active: number;
  blocked_accounts: number;
  conversion_rate: number;
  pending_unverified_signups: number;
}

interface SuperAdminTenantRow {
  id: string;
  name: string;
  owner_email: string;
  owner_full_name: string;
  phone: string | null;
  phone_normalized: string | null;
  whatsapp_url: string | null;
  signup_source: string;
  created_at: string;
  status: StatusType;
  plan: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  plan_started_at: string | null;
  plan_ends_at: string | null;
  expires_at: string | null;
  days_remaining: number | null;
  is_grandfathered: boolean;
  blocked_reason: string | null;
  last_login_at: string | null;
  last_seen_at: string | null;
  last_sync_at: string | null;
  last_app_version: string | null;
  first_session_at: string | null;
  first_invoice_at: string | null;
  has_duplicate_signal: boolean;
}

interface TenantDetailPayload {
  tenant: any;
  license: any;
  users: any[];
  usage: {
    devices: number;
    sessions: number;
    invoices: number;
    shifts: number;
    employees: number;
    products: number;
  };
  license_history: any[];
  notes: any[];
  activity_logs: any[];
}

const FALLBACK_PLANS: CommercialPlan[] = [
  { id: 'monthly', name_ar: 'الباقة الشهرية', name_en: 'Monthly Plan', price: 299, duration_days: 30, is_popular: true },
  { id: 'quarterly', name_ar: 'باقة 3 شهور', name_en: '3 Months Plan', price: 799, duration_days: 90 },
  { id: 'yearly', name_ar: 'الباقة السنوية', name_en: 'Yearly Plan', price: 2299, duration_days: 365, is_best_value: true },
  { id: 'permanent', name_ar: 'ترخيص دائم', name_en: 'Permanent License', price: 4500, duration_days: null, is_permanent: true },
];

function fmtDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('ar-EG', { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ar-EG', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusBadgeMeta(status: string): { label: string; cls: string } {
  switch (status) {
    case 'active':
      return { label: 'نشط (مدفوع)', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' };
    case 'trial':
      return { label: 'فترة تجريبية', cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' };
    case 'expired':
      return { label: 'منتهي', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' };
    case 'blocked':
    case 'suspended':
      return { label: 'محظور', cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30' };
    default:
      return { label: status, cls: 'bg-slate-500/15 text-slate-300 border-slate-500/30' };
  }
}

function planLabel(planId: string | undefined, plans: CommercialPlan[]): string {
  if (!planId) return '—';
  if (planId === 'trial') return 'تجريبي';
  if (planId === 'grandfathered') return 'عميل سابق (Grandfathered)';
  const found = plans.find((p) => p.id === planId);
  if (found) return `${found.name_ar} (${found.price} ج.م)`;
  return planId;
}

export default function SuperAdminPage() {
  const [adminSecret, setAdminSecret] = useState(() => sessionStorage.getItem('ccms_super_admin_key') || '');
  const [keyInput, setKeyInput] = useState(() => sessionStorage.getItem('ccms_super_admin_key') || '');
  const [showSecret, setShowSecret] = useState(false);
  const [unlocked, setUnlocked] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<'users' | 'add' | 'settings'>('users');
  const [overview, setOverview] = useState<OverviewStats | null>(null);
  const [tenants, setTenants] = useState<SuperAdminTenantRow[]>([]);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 50, total: 0, totalPages: 1 });
  const [loading, setLoading] = useState(false);
  const [toastMsg, setToastMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Filters & sorting
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [planFilter, setPlanFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState('created_at');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);

  // Plans & settings loaded from DB
  const [commercialCfg, setCommercialCfg] = useState<{
    currency: string;
    currency_ar: string;
    trial_days: number;
    whatsapp_numbers: WhatsAppContact[];
    plans: CommercialPlan[];
  }>({
    currency: 'EGP',
    currency_ar: 'ج.م',
    trial_days: 2,
    whatsapp_numbers: [],
    plans: FALLBACK_PLANS,
  });
  const [licensingCfg, setLicensingCfg] = useState<any>({
    trial_days: 2,
    max_offline_days: 14,
    max_offline_days_permanent: 30,
    max_offline_days_grandfathered: 30,
    clock_rollback_tolerance_minutes: 5,
    block_duplicate_device_trial: true,
    block_duplicate_phone_trial: false,
  });
  const [disposableText, setDisposableText] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  // Detail modal state
  const [selectedTenantId, setSelectedTenantId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TenantDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activityFilter, setActivityFilter] = useState('all');

  // Detail action states
  const [actPlan, setActPlan] = useState('monthly');
  const [actEndsAt, setActEndsAt] = useState('');
  const [actNote, setActNote] = useState('');
  const [extDays, setExtDays] = useState('2');
  const [extEndsAt, setExtEndsAt] = useState('');
  const [extNote, setExtNote] = useState('');
  const [blockReason, setBlockReason] = useState('');
  const [newNoteText, setNewNoteText] = useState('');
  const [actionBusy, setActionBusy] = useState(false);

  // Manual register tenant form state
  const [regCafeName, setRegCafeName] = useState('');
  const [regOwnerName, setRegOwnerName] = useState('');
  const [regOwnerEmail, setRegOwnerEmail] = useState('');
  const [regOwnerPhone, setRegOwnerPhone] = useState('');
  const [regOwnerPassword, setRegOwnerPassword] = useState('');
  const [regPlan, setRegPlan] = useState('monthly');
  const [regStatus, setRegStatus] = useState<'active' | 'trial'>('active');
  const [regExpiry, setRegExpiry] = useState('');
  const [regBusy, setRegBusy] = useState(false);

  const showToast = (type: 'ok' | 'err', text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 4500);
  };

  const loadDashboard = useCallback(
    async (keyToUse: string) => {
      if (!keyToUse.trim()) return;
      setLoading(true);
      setAuthError(null);
      try {
        const [ovRes, listRes, setRes] = await Promise.all([
          dataService.getSuperAdminOverview(keyToUse),
          dataService.listSuperAdminTenants(keyToUse, {
            search: search.trim() || undefined,
            status: statusFilter,
            plan: planFilter,
            from: dateFrom || undefined,
            to: dateTo || undefined,
            sortBy,
            sortDir,
            page,
            pageSize: 50,
          }),
          dataService.getSuperAdminSettings(keyToUse),
        ]);
        setOverview(ovRes.overview);
        setTenants(listRes.tenants || []);
        setPagination(listRes.pagination || { page: 1, pageSize: 50, total: 0, totalPages: 1 });
        if (setRes.settings?.commercial_config) {
          setCommercialCfg(setRes.settings.commercial_config);
        }
        if (setRes.settings?.licensing_config) {
          setLicensingCfg(setRes.settings.licensing_config);
        }
        if (Array.isArray(setRes.settings?.disposable_email_domains)) {
          setDisposableText(setRes.settings.disposable_email_domains.join('\n'));
        }
        setUnlocked(true);
        sessionStorage.setItem('ccms_super_admin_key', keyToUse);
        setAdminSecret(keyToUse);
      } catch (err) {
        setAuthError(apiErrorMessage(err, 'مفتاح السوبر أدمن غير صحيح أو تعذر الاتصال بالسيرفر'));
        setUnlocked(false);
      } finally {
        setLoading(false);
      }
    },
    [search, statusFilter, planFilter, dateFrom, dateTo, sortBy, sortDir, page]
  );

  // Auto-load if key is already saved in sessionStorage
  useEffect(() => {
    if (adminSecret) {
      void loadDashboard(adminSecret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reload tenant list when filters/sorting/page change while unlocked
  useEffect(() => {
    if (!unlocked || !adminSecret) return;
    const t = setTimeout(() => {
      void loadDashboard(adminSecret);
    }, 220);
    return () => clearTimeout(t);
  }, [unlocked, adminSecret, search, statusFilter, planFilter, dateFrom, dateTo, sortBy, sortDir, page, loadDashboard]);

  const loadTenantDetail = useCallback(
    async (tenantId: string, evFilter = activityFilter) => {
      if (!adminSecret) return;
      setDetailLoading(true);
      try {
        const res = await dataService.getSuperAdminTenantDetail(adminSecret, tenantId, evFilter);
        setDetail(res);
      } catch (err) {
        showToast('err', apiErrorMessage(err, 'تعذر تحميل تفاصيل العميل'));
      } finally {
        setDetailLoading(false);
      }
    },
    [adminSecret, activityFilter]
  );

  const openDetail = (id: string) => {
    setSelectedTenantId(id);
    setActivityFilter('all');
    setActPlan('monthly');
    setActEndsAt('');
    setActNote('');
    setExtDays('2');
    setExtEndsAt('');
    setExtNote('');
    setBlockReason('');
    setNewNoteText('');
    void loadTenantDetail(id, 'all');
  };

  useEffect(() => {
    if (selectedTenantId && unlocked) {
      void loadTenantDetail(selectedTenantId, activityFilter);
    }
  }, [activityFilter, selectedTenantId, unlocked, loadTenantDetail]);

  const handleUnlock = (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyInput.trim()) return;
    void loadDashboard(keyInput.trim());
  };

  const handleLock = () => {
    sessionStorage.removeItem('ccms_super_admin_key');
    setAdminSecret('');
    setKeyInput('');
    setUnlocked(false);
    setSelectedTenantId(null);
    setDetail(null);
  };

  // ─── Admin Actions inside Detail Modal ───────────────────────────────────

  const handleActivatePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTenantId) return;
    setActionBusy(true);
    try {
      await dataService.superAdminActivatePlan(adminSecret, selectedTenantId, {
        plan: actPlan,
        endsAt: actPlan === 'permanent' ? null : (actEndsAt ? new Date(`${actEndsAt}T23:59:59Z`).toISOString() : undefined),
        note: actNote.trim() || undefined,
      });
      showToast('ok', 'تم تفعيل الباقة بنجاح وتسجيلها في سجل النشاط.');
      setActNote('');
      setActEndsAt('');
      await Promise.all([loadTenantDetail(selectedTenantId), loadDashboard(adminSecret)]);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'فشل تفعيل الباقة'));
    } finally {
      setActionBusy(false);
    }
  };

  const handleExtendTrial = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTenantId) return;
    setActionBusy(true);
    try {
      await dataService.superAdminExtendTrial(adminSecret, selectedTenantId, {
        days: extEndsAt ? undefined : Number(extDays) || 2,
        endsAt: extEndsAt ? new Date(`${extEndsAt}T23:59:59Z`).toISOString() : undefined,
        note: extNote.trim() || undefined,
      });
      showToast('ok', 'تم تمديد الفترة التجريبية بنجاح.');
      setExtNote('');
      setExtEndsAt('');
      await Promise.all([loadTenantDetail(selectedTenantId), loadDashboard(adminSecret)]);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'فشل تمديد الفترة التجريبية'));
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleBlock = async () => {
    if (!selectedTenantId || !detail) return;
    const isBlocked = detail.license?.effective_status === 'blocked';
    setActionBusy(true);
    try {
      if (isBlocked) {
        await dataService.superAdminUnblockTenant(adminSecret, selectedTenantId, {
          note: blockReason.trim() || undefined,
        });
        showToast('ok', 'تم فك حظر الحساب بنجاح.');
      } else {
        await dataService.superAdminBlockTenant(adminSecret, selectedTenantId, blockReason.trim() || 'Blocked by Super Admin');
        showToast('ok', 'تم حظر الحساب بنجاح.');
      }
      setBlockReason('');
      await Promise.all([loadTenantDetail(selectedTenantId), loadDashboard(adminSecret)]);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'فشل تحديث حالة الحظر'));
    } finally {
      setActionBusy(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTenantId || !newNoteText.trim()) return;
    setActionBusy(true);
    try {
      await dataService.superAdminAddNote(adminSecret, selectedTenantId, newNoteText.trim());
      setNewNoteText('');
      showToast('ok', 'تم حفظ الملاحظة الداخلية.');
      await loadTenantDetail(selectedTenantId);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'تعذر إضافة الملاحظة'));
    } finally {
      setActionBusy(false);
    }
  };

  // ─── Manual Register Tenant ──────────────────────────────────────────────

  const handleManualRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegBusy(true);
    try {
      await dataService.registerTenant({
        tenantName: regCafeName.trim(),
        ownerFullName: regOwnerName.trim(),
        ownerEmail: regOwnerEmail.trim(),
        ownerPhone: regOwnerPhone.trim() || undefined,
        ownerPassword: regOwnerPassword,
        plan: regPlan,
        status: regPlan === 'trial' ? 'trial' : regStatus,
        expires_at: regPlan === 'permanent' ? null : (regExpiry ? new Date(`${regExpiry}T23:59:59Z`).toISOString() : undefined),
        secretKey: adminSecret,
      });
      showToast('ok', `تم إنشاء حساب "${regCafeName}" بنجاح.`);
      setRegCafeName('');
      setRegOwnerName('');
      setRegOwnerEmail('');
      setRegOwnerPhone('');
      setRegOwnerPassword('');
      setRegExpiry('');
      setActiveTab('users');
      await loadDashboard(adminSecret);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'فشل تسجيل الكافيه'));
    } finally {
      setRegBusy(false);
    }
  };

  // ─── Save Settings ───────────────────────────────────────────────────────

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const domains = disposableText
        .split(/[\n,]/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

      await dataService.updateSuperAdminSettings(adminSecret, {
        commercial_config: {
          ...commercialCfg,
          trial_days: Number(licensingCfg.trial_days) || 2,
        },
        licensing_config: {
          ...licensingCfg,
          trial_days: Number(licensingCfg.trial_days) || 2,
          max_offline_days: Number(licensingCfg.max_offline_days) || 14,
          max_offline_days_permanent: Number(licensingCfg.max_offline_days_permanent) || 30,
          max_offline_days_grandfathered: Number(licensingCfg.max_offline_days_grandfathered) || 30,
          clock_rollback_tolerance_minutes: Number(licensingCfg.clock_rollback_tolerance_minutes) || 5,
        },
        disposable_email_domains: domains,
      });
      showToast('ok', 'تم حفظ إعدادات الأسعار والواتساب والتجربة بنجاح.');
      await loadDashboard(adminSecret);
    } catch (err) {
      showToast('err', apiErrorMessage(err, 'فشل حفظ الإعدادات'));
    } finally {
      setSavingSettings(false);
    }
  };

  const exportCsv = () => {
    const header = ['Cafe Name', 'Owner Name', 'Email', 'Phone', 'Status', 'Plan', 'Signup Date', 'Trial Ends', 'Plan Ends', 'Last Login', 'Last Sync', 'App Version'];
    const rows = tenants.map((t) => [
      t.name,
      t.owner_full_name,
      t.owner_email,
      t.phone || '',
      t.status,
      t.plan,
      t.created_at || '',
      t.trial_ends_at || '',
      t.plan_ends_at || '',
      t.last_login_at || '',
      t.last_sync_at || '',
      t.last_app_version || '',
    ]);
    const csv = [header, ...rows]
      .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ccms-tenants-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ─── Locked View ─────────────────────────────────────────────────────────
  if (!unlocked) {
    return (
      <div dir="rtl" className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <form
          onSubmit={handleUnlock}
          className="w-full max-w-md bg-slate-900/90 border border-slate-800 rounded-2xl p-8 shadow-2xl space-y-5"
        >
          <div className="flex items-center gap-3">
            <img src={ccmsLogo} alt="CCMS" className="w-11 h-11 rounded-xl object-contain bg-slate-800 p-1.5" />
            <div>
              <h1 className="text-xl font-bold text-white">لوحة تحكم السوبر أدمن</h1>
              <p className="text-xs text-slate-400">CCMS Super Admin — إدارة التسجيلات والتراخيص</p>
            </div>
          </div>

          {authError && (
            <div className="p-3 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-300 text-sm">
              {authError}
            </div>
          )}

          <div>
            <label className="block text-sm text-slate-300 mb-1.5">مفتاح السوبر أدمن (SUPER_ADMIN_KEY)</label>
            <div className="relative">
              <input
                type={showSecret ? 'text' : 'password'}
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder="أدخل مفتاح الوصول..."
                className="w-full px-4 py-3 rounded-xl bg-slate-950 border border-slate-700 text-white focus:outline-none focus:border-sky-500"
                autoFocus
              />
              <button
                type="button"
                onClick={() => setShowSecret((s) => !s)}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-white"
              >
                {showSecret ? 'إخفاء' : 'إظهار'}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading || !keyInput.trim()}
            className="w-full py-3 rounded-xl bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 font-bold transition"
          >
            {loading ? 'جاري التحقق...' : 'دخول إلى لوحة الإدارة'}
          </button>
        </form>
      </div>
    );
  }

  // ─── Main Dashboard View ─────────────────────────────────────────────────
  return (
    <div dir="rtl" className="min-h-screen bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="sticky top-0 z-30 bg-slate-900/95 backdrop-blur border-b border-slate-800 px-6 py-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <img src={ccmsLogo} alt="CCMS" className="w-10 h-10 rounded-xl bg-slate-800 p-1 object-contain" />
          <div>
            <h1 className="text-lg font-bold text-white">CCMS Super Admin Portal</h1>
            <p className="text-xs text-slate-400">متابعة التسجيلات الذاتية، التجارب، التراخيص، وسجل النشاط الكامل</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => setActiveTab('users')}
            className={`px-4 py-2 rounded-xl text-sm font-semibold transition ${
              activeTab === 'users' ? 'bg-sky-500 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            المستخدمون والكافيهات ({overview?.total_tenants ?? tenants.length})
          </button>
          <button
            onClick={() => setActiveTab('add')}
            className={`px-4 py-2 rounded-xl text-sm font-semibold transition ${
              activeTab === 'add' ? 'bg-sky-500 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            + تسجيل كافيه يدوياً
          </button>
          <button
            onClick={() => setActiveTab('settings')}
            className={`px-4 py-2 rounded-xl text-sm font-semibold transition ${
              activeTab === 'settings' ? 'bg-sky-500 text-slate-950' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
            }`}
          >
            الأسعار والواتساب والإعدادات
          </button>
          <button
            onClick={() => void loadDashboard(adminSecret)}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm"
            title="تحديث"
          >
            تحديث
          </button>
          <button
            onClick={handleLock}
            className="px-3 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-sm border border-rose-500/30"
          >
            قفل
          </button>
        </div>
      </header>

      {/* Toast */}
      {toastMsg && (
        <div
          className={`fixed bottom-6 left-6 z-50 px-5 py-3 rounded-xl shadow-xl border text-sm font-semibold ${
            toastMsg.type === 'ok'
              ? 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
              : 'bg-rose-950/95 border-rose-500/40 text-rose-200'
          }`}
        >
          {toastMsg.text}
        </div>
      )}

      <main className="max-w-[1600px] mx-auto p-6 space-y-6">
        {/* Summary KPI Cards */}
        {overview && (
          <section className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4">
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4">
              <div className="text-xs text-slate-400">تسجيلات اليوم / 7 أيام / 30 يوم</div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="text-2xl font-extrabold text-white">{overview.signups_today}</span>
                <span className="text-xs text-sky-400">/ {overview.signups_7d}</span>
                <span className="text-xs text-slate-400">/ {overview.signups_30d}</span>
              </div>
              {overview.pending_unverified_signups > 0 && (
                <div className="mt-1 text-[11px] text-amber-400">
                  {overview.pending_unverified_signups} بانتظار كود OTP
                </div>
              )}
            </div>

            <div className="bg-slate-900 border border-sky-500/25 rounded-2xl p-4">
              <div className="text-xs text-sky-300">تجارب نشطة</div>
              <div className="mt-2 text-2xl font-extrabold text-sky-400">{overview.active_trials}</div>
              <div className="mt-1 text-[11px] text-slate-400">فترة تجريبية سارية</div>
            </div>

            <div className="bg-slate-900 border border-amber-500/25 rounded-2xl p-4">
              <div className="text-xs text-amber-300">تجارب / اشتراكات منتهية</div>
              <div className="mt-2 text-2xl font-extrabold text-amber-400">{overview.expired_trials}</div>
              <div className="mt-1 text-[11px] text-slate-400">بانتظار التفعيل</div>
            </div>

            <div className="bg-slate-900 border border-emerald-500/25 rounded-2xl p-4">
              <div className="text-xs text-emerald-300">عملاء مشتركين (نشط)</div>
              <div className="mt-2 text-2xl font-extrabold text-emerald-400">{overview.paying_customers}</div>
              <div className="mt-1 text-[11px] text-slate-400">
                منهم {overview.grandfathered_active} عميل سابق
              </div>
            </div>

            <div className="bg-slate-900 border border-indigo-500/25 rounded-2xl p-4">
              <div className="text-xs text-indigo-300">نسبة التحويل (Conversion)</div>
              <div className="mt-2 text-2xl font-extrabold text-indigo-400">{overview.conversion_rate}%</div>
              <div className="mt-1 text-[11px] text-slate-400">من تجريبي إلى مدفوع</div>
            </div>

            <div className="bg-slate-900 border border-rose-500/25 rounded-2xl p-4">
              <div className="text-xs text-rose-300">حسابات محظورة</div>
              <div className="mt-2 text-2xl font-extrabold text-rose-400">{overview.blocked_accounts}</div>
              <div className="mt-1 text-[11px] text-slate-400">إجمالي الكافيهات: {overview.total_tenants}</div>
            </div>
          </section>
        )}

        {/* ─── TAB 1: USERS & TENANTS TABLE ─── */}
        {activeTab === 'users' && (
          <section className="bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden">
            {/* Filters toolbar */}
            <div className="p-4 border-b border-slate-800 flex flex-wrap items-center gap-3">
              <input
                type="text"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="بحث بالاسم، البريد، اسم الكافيه، أو الموبايل..."
                className="flex-1 min-w-[240px] px-4 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white focus:outline-none focus:border-sky-500"
              />

              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
                className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-200"
              >
                <option value="all">كل الحالات</option>
                <option value="trial">تجريبي نشط</option>
                <option value="active">مدفوع نشط</option>
                <option value="expired">منتهي</option>
                <option value="blocked">محظور</option>
                <option value="expiring">قريب الانتهاء (≤ 5 أيام)</option>
              </select>

              <select
                value={planFilter}
                onChange={(e) => {
                  setPlanFilter(e.target.value);
                  setPage(1);
                }}
                className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-200"
              >
                <option value="all">كل الباقات</option>
                <option value="trial">تجريبي</option>
                {commercialCfg.plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name_ar} ({p.price} ج.م)
                  </option>
                ))}
                <option value="grandfathered">عملاء سابقين</option>
              </select>

              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                title="من تاريخ التسجيل"
                className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-200"
              />
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                title="إلى تاريخ التسجيل"
                className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-200"
              />

              <select
                value={`${sortBy}:${sortDir}`}
                onChange={(e) => {
                  const [sb, sd] = e.target.value.split(':');
                  setSortBy(sb);
                  setSortDir(sd as 'asc' | 'desc');
                }}
                className="px-3 py-2 rounded-xl bg-slate-950 border border-slate-700 text-sm text-slate-200"
              >
                <option value="created_at:desc">الأحدث تسجيلاً</option>
                <option value="created_at:asc">الأقدم تسجيلاً</option>
                <option value="last_login_at:desc">آخر تسجيل دخول</option>
                <option value="last_seen_at:desc">آخر ظهور / مزامنة</option>
                <option value="expires_at:asc">الأقرب انتهاءً</option>
                <option value="name:asc">الاسم (أ-ي)</option>
              </select>

              <button
                onClick={exportCsv}
                className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200"
              >
                تصدير CSV
              </button>
            </div>

            {/* Table */}
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-950/70 text-slate-400 text-xs uppercase border-b border-slate-800">
                  <tr>
                    <th className="px-4 py-3">الكافيه والمالك</th>
                    <th className="px-4 py-3">البريد والموبايل (واتساب)</th>
                    <th className="px-4 py-3">تاريخ التسجيل</th>
                    <th className="px-4 py-3">الحالة</th>
                    <th className="px-4 py-3">التجربة / الباقة</th>
                    <th className="px-4 py-3">آخر دخول / مزامنة</th>
                    <th className="px-4 py-3">الإصدار</th>
                    <th className="px-4 py-3">إجراءات</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {loading && tenants.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-12 text-center text-slate-400">
                        جاري تحميل بيانات العملاء...
                      </td>
                    </tr>
                  ) : tenants.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-12 text-center text-slate-400">
                        لا توجد نتائج مطابقة للبحث.
                      </td>
                    </tr>
                  ) : (
                    tenants.map((t) => {
                      const badge = statusBadgeMeta(t.status);
                      return (
                        <tr
                          key={t.id}
                          className="hover:bg-slate-800/40 transition cursor-pointer"
                          onClick={() => openDetail(t.id)}
                        >
                          <td className="px-4 py-3">
                            <div className="font-bold text-white flex items-center gap-1.5 flex-wrap">
                              <span>{t.name}</span>
                              {t.is_grandfathered && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30">
                                  سابق
                                </span>
                              )}
                              {t.has_duplicate_signal && (
                                <span
                                  className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30"
                                  title="تم رصد إشارة تكرار للتجربة المجانية"
                                >
                                  تكرار
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-400">{t.owner_full_name}</div>
                          </td>

                          <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                            <div className="text-xs text-slate-200 font-mono">{t.owner_email}</div>
                            {t.phone ? (
                              <div className="mt-1 flex items-center gap-2">
                                <span className="text-xs text-slate-400 font-mono">{t.phone}</span>
                                {t.whatsapp_url && (
                                  <a
                                    href={t.whatsapp_url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[11px] px-2 py-0.5 rounded-lg bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30 border border-emerald-500/30 font-semibold"
                                  >
                                    واتساب
                                  </a>
                                )}
                              </div>
                            ) : (
                              <div className="text-[11px] text-slate-500 mt-0.5">بدون رقم</div>
                            )}
                          </td>

                          <td className="px-4 py-3 text-xs text-slate-300">
                            <div>{fmtDate(t.created_at)}</div>
                            <div className="text-[10px] text-slate-500">
                              {t.signup_source === 'self_service' ? 'تسجيل ذاتي' : 'يدوي'}
                            </div>
                          </td>

                          <td className="px-4 py-3">
                            <span className={`inline-block text-xs px-2.5 py-1 rounded-full border font-semibold ${badge.cls}`}>
                              {badge.label}
                            </span>
                            {t.days_remaining !== null && (t.status === 'trial' || t.status === 'active') && (
                              <div className="text-[11px] text-slate-400 mt-1">متبقي {t.days_remaining} يوم</div>
                            )}
                          </td>

                          <td className="px-4 py-3 text-xs">
                            <div className="text-slate-200 font-semibold">{planLabel(t.plan, commercialCfg.plans)}</div>
                            {t.trial_started_at && (
                              <div className="text-[11px] text-slate-400">
                                تجربة: {fmtDate(t.trial_started_at)} ← {fmtDate(t.trial_ends_at)}
                              </div>
                            )}
                            {t.plan_ends_at && (
                              <div className="text-[11px] text-emerald-400">ينتهي: {fmtDate(t.plan_ends_at)}</div>
                            )}
                            {t.plan === 'permanent' && (
                              <div className="text-[11px] text-purple-300">ترخيص دائم بلا انتهاء</div>
                            )}
                          </td>

                          <td className="px-4 py-3 text-xs text-slate-300">
                            <div>دخول: {fmtDateTime(t.last_login_at)}</div>
                            <div className="text-slate-400">مزامنة: {fmtDateTime(t.last_sync_at || t.last_seen_at)}</div>
                          </td>

                          <td className="px-4 py-3 text-xs font-mono text-slate-400">
                            {t.last_app_version || '—'}
                          </td>

                          <td className="px-4 py-3" onClick={(e) => e.stopPropagation()}>
                            <button
                              onClick={() => openDetail(t.id)}
                              className="px-3 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30 text-xs font-semibold"
                            >
                              التفاصيل والتحكم
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination */}
            {pagination.totalPages > 1 && (
              <div className="p-4 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                <span>
                  صفحة {pagination.page} من {pagination.totalPages} (إجمالي {pagination.total})
                </span>
                <div className="flex gap-2">
                  <button
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="px-3 py-1 rounded-lg bg-slate-800 disabled:opacity-40"
                  >
                    السابق
                  </button>
                  <button
                    disabled={page >= pagination.totalPages}
                    onClick={() => setPage((p) => p + 1)}
                    className="px-3 py-1 rounded-lg bg-slate-800 disabled:opacity-40"
                  >
                    التالي
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* ─── TAB 2: MANUAL REGISTER TENANT ─── */}
        {activeTab === 'add' && (
          <section className="max-w-2xl mx-auto bg-slate-900 border border-slate-800 rounded-2xl p-6">
            <h2 className="text-lg font-bold text-white mb-1">تسجيل كافيه جديد يدوياً</h2>
            <p className="text-xs text-slate-400 mb-6">لإضافة عميل مباشرة وتفعيل باقته بدون انتظار OTP.</p>

            <form onSubmit={handleManualRegister} className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">اسم الكافيه / الصالة *</label>
                  <input
                    required
                    value={regCafeName}
                    onChange={(e) => setRegCafeName(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">اسم المالك الكامل *</label>
                  <input
                    required
                    value={regOwnerName}
                    onChange={(e) => setRegOwnerName(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">البريد الإلكتروني *</label>
                  <input
                    type="email"
                    required
                    value={regOwnerEmail}
                    onChange={(e) => setRegOwnerEmail(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">رقم الموبايل / واتساب</label>
                  <input
                    value={regOwnerPhone}
                    onChange={(e) => setRegOwnerPhone(e.target.value)}
                    placeholder="010xxxxxxxx"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-300 mb-1">كلمة المرور *</label>
                <input
                  required
                  minLength={8}
                  value={regOwnerPassword}
                  onChange={(e) => setRegOwnerPassword(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                />
              </div>

              <div className="grid sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">الباقة</label>
                  <select
                    value={regPlan}
                    onChange={(e) => setRegPlan(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  >
                    {commercialCfg.plans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name_ar} — {p.price} {commercialCfg.currency_ar}
                      </option>
                    ))}
                    <option value="trial">تجريبي ({licensingCfg.trial_days} أيام)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">الحالة</label>
                  <select
                    value={regPlan === 'trial' ? 'trial' : regStatus}
                    disabled={regPlan === 'trial'}
                    onChange={(e) => setRegStatus(e.target.value as 'active' | 'trial')}
                    className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white"
                  >
                    <option value="active">نشط (Active)</option>
                    <option value="trial">تجريبي (Trial)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">تاريخ انتهاء مخصص (اختياري)</label>
                  <input
                    type="date"
                    disabled={regPlan === 'permanent'}
                    value={regPlan === 'permanent' ? '' : regExpiry}
                    onChange={(e) => setRegExpiry(e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white disabled:opacity-40"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={regBusy}
                className="w-full py-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold text-sm disabled:opacity-50"
              >
                {regBusy ? 'جاري التسجيل...' : 'إنشاء الكافيه وتفعيله الآن'}
              </button>
            </form>
          </section>
        )}

        {/* ─── TAB 3: SETTINGS (PRICES, WHATSAPP, TRIAL & OFFLINE RULES) ─── */}
        {activeTab === 'settings' && (
          <form onSubmit={handleSaveSettings} className="max-w-4xl mx-auto space-y-6">
            {/* Plans */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <h2 className="text-base font-bold text-white">باقات الاشتراك والأسعار (تظهر في شاشة الاشتراك للمستخدمين)</h2>
              <div className="grid sm:grid-cols-2 gap-4">
                {commercialCfg.plans.map((p, idx) => (
                  <div key={p.id} className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-mono text-sky-400">{p.id}</span>
                      <span className="text-xs text-slate-400">
                        {p.is_permanent ? 'دائم' : `${p.duration_days} يوم`}
                      </span>
                    </div>
                    <input
                      value={p.name_ar}
                      onChange={(e) => {
                        const next = [...commercialCfg.plans];
                        next[idx] = { ...p, name_ar: e.target.value };
                        setCommercialCfg({ ...commercialCfg, plans: next });
                      }}
                      className="w-full px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white"
                      placeholder="الاسم بالعربي"
                    />
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        value={p.price}
                        onChange={(e) => {
                          const next = [...commercialCfg.plans];
                          next[idx] = { ...p, price: Number(e.target.value) || 0 };
                          setCommercialCfg({ ...commercialCfg, plans: next });
                        }}
                        className="w-32 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-sm text-white font-bold"
                      />
                      <span className="text-xs text-slate-400">جنيه مصري (EGP)</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* WhatsApp numbers */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-base font-bold text-white">أرقام الواتساب للتواصل والتفعيل</h2>
                <button
                  type="button"
                  onClick={() =>
                    setCommercialCfg({
                      ...commercialCfg,
                      whatsapp_numbers: [
                        ...commercialCfg.whatsapp_numbers,
                        { label: 'دعم جديد', label_en: 'Support', phone: '', wa: '' },
                      ],
                    })
                  }
                  className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-sky-300"
                >
                  + إضافة رقم
                </button>
              </div>
              <div className="space-y-3">
                {commercialCfg.whatsapp_numbers.map((w, idx) => (
                  <div key={idx} className="grid sm:grid-cols-4 gap-2 items-center">
                    <input
                      value={w.label}
                      onChange={(e) => {
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, label: e.target.value };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="التسمية"
                      className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white"
                    />
                    <input
                      value={w.phone}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/\D/g, '');
                        const wa = digits.startsWith('01') ? `2${digits}` : digits;
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, phone: e.target.value, wa };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="010xxxxxxxx"
                      className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white font-mono"
                    />
                    <input
                      value={w.wa}
                      onChange={(e) => {
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, wa: e.target.value.replace(/\D/g, '') };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="2010xxxxxxxx"
                      className="px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-slate-300 font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = commercialCfg.whatsapp_numbers.filter((_, i) => i !== idx);
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      className="px-3 py-2 rounded-lg bg-rose-500/15 text-rose-300 text-xs"
                    >
                      حذف
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Trial & Offline rules */}
            <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4">
              <h2 className="text-base font-bold text-white">إعدادات الفترة التجريبية والعمل بدون إنترنت ومنع التحايل</h2>
              <div className="grid sm:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">مدة التجربة المجانية (أيام)</label>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={licensingCfg.trial_days}
                    onChange={(e) => setLicensingCfg({ ...licensingCfg, trial_days: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">أقصى مدة أوفلاين (أيام - افتراضي 14)</label>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={licensingCfg.max_offline_days}
                    onChange={(e) => setLicensingCfg({ ...licensingCfg, max_offline_days: Number(e.target.value) })}
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">أقصى مدة أوفلاين للدائم/السابق (30)</label>
                  <input
                    type="number"
                    min={1}
                    max={180}
                    value={licensingCfg.max_offline_days_permanent}
                    onChange={(e) =>
                      setLicensingCfg({
                        ...licensingCfg,
                        max_offline_days_permanent: Number(e.target.value),
                        max_offline_days_grandfathered: Number(e.target.value),
                      })
                    }
                    className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-sm text-white"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-2 pt-2">
                <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(licensingCfg.block_duplicate_device_trial)}
                    onChange={(e) =>
                      setLicensingCfg({ ...licensingCfg, block_duplicate_device_trial: e.target.checked })
                    }
                  />
                  <span>إنهاء التجربة تلقائياً عند تكرار معرف الجهاز (device_id) — يمكن تجاوزه يدوياً بـ Extend Trial</span>
                </label>
                <label className="flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(licensingCfg.block_duplicate_phone_trial)}
                    onChange={(e) =>
                      setLicensingCfg({ ...licensingCfg, block_duplicate_phone_trial: e.target.checked })
                    }
                  />
                  <span>إنهاء التجربة تلقائياً عند تكرار رقم الموبايل (عند الإلغاء يكون إشارة تحذيرية مسجلة فقط)</span>
                </label>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  نطاقات البريد المؤقت المحظورة (نطاق واحد في كل سطر)
                </label>
                <textarea
                  rows={5}
                  dir="ltr"
                  value={disposableText}
                  onChange={(e) => setDisposableText(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs font-mono text-slate-200"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={savingSettings}
              className="px-8 py-3 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold text-sm disabled:opacity-50"
            >
              {savingSettings ? 'جاري الحفظ...' : 'حفظ جميع الإعدادات'}
            </button>
          </form>
        )}
      </main>

      {/* ─── USER / TENANT DETAIL DRAWER MODAL ─── */}
      {selectedTenantId && (
        <div
          className="fixed inset-0 z-40 bg-black/75 backdrop-blur-sm flex justify-end"
          onClick={() => setSelectedTenantId(null)}
        >
          <div
            className="w-full max-w-4xl bg-slate-900 border-r border-slate-800 h-full overflow-y-auto p-6 space-y-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                <h2 className="text-xl font-bold text-white">
                  {detail?.tenant?.name || 'تفاصيل العميل'}
                </h2>
                <p className="text-xs text-slate-400 font-mono mt-0.5">
                  {detail?.tenant?.owner_email} • ID: {selectedTenantId}
                </p>
              </div>
              <button
                onClick={() => setSelectedTenantId(null)}
                className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm"
              >
                إغلاق ✕
              </button>
            </div>

            {detailLoading && !detail ? (
              <div className="py-16 text-center text-slate-400">جاري تحميل الملف الكامل وسجل النشاط...</div>
            ) : detail ? (
              <>
                {/* Profile + WhatsApp */}
                <div className="grid sm:grid-cols-3 gap-4 bg-slate-950/70 p-4 rounded-2xl border border-slate-800 text-xs">
                  <div>
                    <div className="text-slate-400">اسم المالك</div>
                    <div className="text-sm font-bold text-white mt-0.5">{detail.tenant.owner_full_name}</div>
                    <div className="mt-2 text-slate-400">الموبايل / واتساب</div>
                    <div className="mt-0.5 flex items-center gap-2">
                      <span className="font-mono text-slate-200">{detail.tenant.phone || '—'}</span>
                      {detail.tenant.whatsapp_url && (
                        <a
                          href={detail.tenant.whatsapp_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-semibold"
                        >
                          محادثة واتساب
                        </a>
                      )}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">حالة الترخيص والباقة</div>
                    <div className="mt-1">
                      <span className={`inline-block px-2.5 py-0.5 rounded-full border font-semibold ${statusBadgeMeta(detail.license.effective_status).cls}`}>
                        {statusBadgeMeta(detail.license.effective_status).label}
                      </span>
                    </div>
                    <div className="mt-1.5 text-slate-200">{planLabel(detail.license.plan, commercialCfg.plans)}</div>
                    <div className="text-slate-400 mt-0.5">
                      الانتهاء: {detail.license.effective_ends_at ? fmtDateTime(detail.license.effective_ends_at) : 'دائم / غير محدد'}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">آخر نشاط</div>
                    <div className="text-slate-200 mt-0.5">دخول: {fmtDateTime(detail.tenant.last_login_at)}</div>
                    <div className="text-slate-200">مزامنة: {fmtDateTime(detail.tenant.last_sync_at || detail.tenant.last_seen_at)}</div>
                    <div className="text-slate-400 mt-1">الإصدار: {detail.tenant.last_app_version || '—'}</div>
                  </div>
                </div>

                {/* Usage counts (Did they actually try CCMS?) */}
                <div>
                  <h3 className="text-sm font-bold text-white mb-2">مؤشرات الاستخدام الفعلي للنظام</h3>
                  <div className="grid grid-cols-3 sm:grid-cols-6 gap-3">
                    {[
                      { label: 'الأجهزة / PCs', val: detail.usage.devices },
                      { label: 'الجلسات', val: detail.usage.sessions },
                      { label: 'الفواتير', val: detail.usage.invoices },
                      { label: 'الورديات', val: detail.usage.shifts },
                      { label: 'الموظفون', val: detail.usage.employees },
                      { label: 'المنتجات', val: detail.usage.products },
                    ].map((u) => (
                      <div key={u.label} className="bg-slate-950 border border-slate-800 rounded-xl p-3 text-center">
                        <div className={`text-xl font-extrabold ${u.val > 0 ? 'text-emerald-400' : 'text-slate-500'}`}>
                          {u.val}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{u.label}</div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Admin Actions Grid */}
                <div className="grid md:grid-cols-3 gap-4">
                  {/* Activate Plan */}
                  <form onSubmit={handleActivatePlan} className="bg-slate-950 border border-emerald-500/25 rounded-2xl p-4 space-y-2.5">
                    <h4 className="text-sm font-bold text-emerald-300">تفعيل باقة مدفوعة</h4>
                    <select
                      value={actPlan}
                      onChange={(e) => setActPlan(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                    >
                      {commercialCfg.plans.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name_ar} — {p.price} ج.م
                        </option>
                      ))}
                    </select>
                    <input
                      type="date"
                      disabled={actPlan === 'permanent'}
                      value={actPlan === 'permanent' ? '' : actEndsAt}
                      onChange={(e) => setActEndsAt(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white disabled:opacity-40"
                      title="تاريخ انتهاء مخصص (اختياري)"
                    />
                    <input
                      value={actNote}
                      onChange={(e) => setActNote(e.target.value)}
                      placeholder="ملاحظة (مثلاً: فودافون كاش)"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                    />
                    <button
                      type="submit"
                      disabled={actionBusy}
                      className="w-full py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs"
                    >
                      تفعيل الباقة
                    </button>
                  </form>

                  {/* Extend Trial */}
                  <form onSubmit={handleExtendTrial} className="bg-slate-950 border border-sky-500/25 rounded-2xl p-4 space-y-2.5">
                    <h4 className="text-sm font-bold text-sky-300">تمديد الفترة التجريبية</h4>
                    <div className="flex gap-1.5">
                      {['2', '7', '14'].map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => {
                            setExtDays(d);
                            setExtEndsAt('');
                          }}
                          className={`flex-1 py-1.5 rounded-lg text-xs font-semibold ${
                            extDays === d && !extEndsAt ? 'bg-sky-500 text-slate-950' : 'bg-slate-800 text-slate-300'
                          }`}
                        >
                          +{d} يوم
                        </button>
                      ))}
                    </div>
                    <input
                      type="date"
                      value={extEndsAt}
                      onChange={(e) => setExtEndsAt(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                    />
                    <input
                      value={extNote}
                      onChange={(e) => setExtNote(e.target.value)}
                      placeholder="سبب التمديد (اختياري)"
                      className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                    />
                    <button
                      type="submit"
                      disabled={actionBusy}
                      className="w-full py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 font-bold text-xs"
                    >
                      تمديد التجربة
                    </button>
                  </form>

                  {/* Block / Unblock */}
                  <div className="bg-slate-950 border border-rose-500/25 rounded-2xl p-4 space-y-2.5 flex flex-col justify-between">
                    <div className="space-y-2.5">
                      <h4 className="text-sm font-bold text-rose-300">
                        {detail.license.effective_status === 'blocked' ? 'فك حظر الحساب' : 'حظر الحساب'}
                      </h4>
                      <textarea
                        rows={3}
                        value={blockReason}
                        onChange={(e) => setBlockReason(e.target.value)}
                        placeholder={
                          detail.license.effective_status === 'blocked'
                            ? 'ملاحظة فك الحظر...'
                            : 'سبب الحظر (مثلاً: إساءة استخدام)...'
                        }
                        className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={handleToggleBlock}
                      className={`w-full py-2 rounded-lg font-bold text-xs ${
                        detail.license.effective_status === 'blocked'
                          ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                          : 'bg-rose-500 hover:bg-rose-400 text-white'
                      }`}
                    >
                      {detail.license.effective_status === 'blocked' ? 'فك الحظر واستعادة الحساب' : 'حظر الحساب فوراً'}
                    </button>
                  </div>
                </div>

                {/* Internal Notes */}
                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 space-y-3">
                  <h3 className="text-sm font-bold text-white">ملاحظات داخلية (للإدارة فقط)</h3>
                  <form onSubmit={handleAddNote} className="flex gap-2">
                    <input
                      value={newNoteText}
                      onChange={(e) => setNewNoteText(e.target.value)}
                      placeholder="أضف ملاحظة متابعة للعميل..."
                      className="flex-1 px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-white"
                    />
                    <button
                      type="submit"
                      disabled={actionBusy || !newNoteText.trim()}
                      className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-white disabled:opacity-40"
                    >
                      إضافة
                    </button>
                  </form>
                  {detail.notes.length === 0 ? (
                    <p className="text-xs text-slate-500">لا توجد ملاحظات بعد.</p>
                  ) : (
                    <div className="space-y-2 max-h-40 overflow-y-auto">
                      {detail.notes.map((n: any) => (
                        <div key={n.id} className="p-2.5 rounded-lg bg-slate-900 border border-slate-800 text-xs">
                          <div className="text-slate-200">{n.note}</div>
                          <div className="text-[10px] text-slate-500 mt-1">{fmtDateTime(n.created_at)}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* License History */}
                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 space-y-3">
                  <h3 className="text-sm font-bold text-white">سجل تغييرات الترخيص ({detail.license_history.length})</h3>
                  {detail.license_history.length === 0 ? (
                    <p className="text-xs text-slate-500">لا توجد سجلات.</p>
                  ) : (
                    <div className="space-y-2 max-h-56 overflow-y-auto">
                      {detail.license_history.map((h: any) => (
                        <div key={h.id} className="p-2.5 rounded-lg bg-slate-900 border border-slate-800 text-xs flex flex-wrap justify-between gap-2">
                          <div>
                            <span className="font-bold text-sky-300">{h.action}</span>
                            <span className="text-slate-400 mx-2">
                              {h.previous_status || '—'} ← {h.new_status || '—'} ({h.new_plan || '—'})
                            </span>
                            {h.note && <div className="text-slate-300 mt-0.5">{h.note}</div>}
                          </div>
                          <div className="text-[11px] text-slate-500">{fmtDateTime(h.created_at)}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Activity Timeline */}
                <div className="bg-slate-950 border border-slate-800 rounded-2xl p-4 space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="text-sm font-bold text-white">سجل النشاط الزمني ({detail.activity_logs.length})</h3>
                    <select
                      value={activityFilter}
                      onChange={(e) => setActivityFilter(e.target.value)}
                      className="px-2.5 py-1 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200"
                    >
                      <option value="all">كل الأحداث</option>
                      <option value="signup">signup</option>
                      <option value="email_verified">email_verified</option>
                      <option value="login_success">login_success</option>
                      <option value="login_failed">login_failed</option>
                      <option value="trial_started">trial_started</option>
                      <option value="trial_expired">trial_expired</option>
                      <option value="trial_blocked_duplicate">trial_blocked_duplicate</option>
                      <option value="trial_duplicate_signal">trial_duplicate_signal</option>
                      <option value="license_check_failed">license_check_failed</option>
                      <option value="plan_activated">plan_activated</option>
                      <option value="plan_extended">plan_extended</option>
                      <option value="account_blocked">account_blocked</option>
                      <option value="first_session_created">first_session_created</option>
                      <option value="first_invoice_created">first_invoice_created</option>
                    </select>
                  </div>

                  {detail.activity_logs.length === 0 ? (
                    <p className="text-xs text-slate-500">لا توجد أحداث مسجلة.</p>
                  ) : (
                    <div className="space-y-2 max-h-72 overflow-y-auto">
                      {detail.activity_logs.map((ev: any) => (
                        <div key={ev.id} className="p-2.5 rounded-lg bg-slate-900 border border-slate-800 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-bold text-emerald-300">{ev.event_type}</span>
                            <span className="text-[10px] text-slate-500">{fmtDateTime(ev.created_at)}</span>
                          </div>
                          <div className="text-[11px] text-slate-400 mt-1 flex flex-wrap gap-3 font-mono">
                            {ev.ip && <span>IP: {ev.ip}</span>}
                            {ev.app_version && <span>v{ev.app_version}</span>}
                            {ev.device_info && <span className="truncate max-w-xs">{ev.device_info}</span>}
                          </div>
                          {ev.metadata && Object.keys(ev.metadata).length > 0 && (
                            <pre
                              dir="ltr"
                              className="mt-1.5 p-2 rounded bg-slate-950 text-[10px] text-slate-300 overflow-x-auto"
                            >
                              {JSON.stringify(ev.metadata)}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
