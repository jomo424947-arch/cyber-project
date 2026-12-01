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

const EVENT_LABELS: Record<string, { ar: string; color: string }> = {
  signup: { ar: 'تسجيل حساب جديد', color: '#38bdf8' },
  email_verified: { ar: 'تفعيل البريد (OTP)', color: '#4ade80' },
  login_success: { ar: 'تسجيل دخول ناجح', color: '#22c55e' },
  login_failed: { ar: 'محاولة دخول فاشلة', color: '#f87171' },
  trial_started: { ar: 'بدء الفترة التجريبية', color: '#00C2FF' },
  trial_expired: { ar: 'انتهاء الفترة التجريبية', color: '#fbbf24' },
  trial_blocked_duplicate: { ar: 'منع تجربة مكررة', color: '#f97316' },
  trial_duplicate_signal: { ar: 'إشارة تكرار (تحذير)', color: '#fbbf24' },
  license_check_failed: { ar: 'فشل التحقق من الترخيص', color: '#f87171' },
  plan_activated: { ar: 'تفعيل باقة مدفوعة', color: '#4ade80' },
  plan_extended: { ar: 'تمديد الفترة التجريبية', color: '#38bdf8' },
  account_blocked: { ar: 'حظر الحساب', color: '#ef4444' },
  account_unblocked: { ar: 'فك حظر الحساب', color: '#22c55e' },
  first_session_created: { ar: 'أول جلسة تشغيل', color: '#a78bfa' },
  first_invoice_created: { ar: 'أول فاتورة صادرة', color: '#a78bfa' },
};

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
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusMeta(status: string): { label: string; dot: string; bg: string; text: string; border: string } {
  switch (status) {
    case 'active':
      return {
        label: 'نشط (مدفوع)',
        dot: '#22C55E',
        bg: 'rgba(34, 197, 94, 0.12)',
        text: '#4ade80',
        border: 'rgba(34, 197, 94, 0.3)',
      };
    case 'trial':
      return {
        label: 'فترة تجريبية',
        dot: '#00C2FF',
        bg: 'rgba(0, 194, 255, 0.12)',
        text: '#38bdf8',
        border: 'rgba(0, 194, 255, 0.3)',
      };
    case 'expired':
      return {
        label: 'منتهي',
        dot: '#F59E0B',
        bg: 'rgba(245, 158, 11, 0.12)',
        text: '#fbbf24',
        border: 'rgba(245, 158, 11, 0.3)',
      };
    case 'blocked':
    case 'suspended':
      return {
        label: 'محظور',
        dot: '#EF4444',
        bg: 'rgba(239, 68, 68, 0.12)',
        text: '#f87171',
        border: 'rgba(239, 68, 68, 0.3)',
      };
    default:
      return {
        label: status,
        dot: '#A1A1AA',
        bg: 'rgba(161, 161, 170, 0.12)',
        text: '#d4d4d8',
        border: 'rgba(161, 161, 170, 0.25)',
      };
  }
}

function planLabel(planId: string | undefined, plans: CommercialPlan[]): string {
  if (!planId) return '—';
  if (planId === 'trial') return 'تجريبي';
  if (planId === 'grandfathered') return 'عميل سابق';
  const found = plans.find((p) => p.id === planId);
  if (found) return `${found.name_ar} (${found.price} ج.م)`;
  return planId;
}

function WhatsAppIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12.031 2C6.504 2 2.008 6.494 2.008 12.018c0 1.766.461 3.49 1.337 5.011L2 22l5.106-1.339a9.978 9.978 0 004.925 1.298h.004c5.524 0 10.02-4.494 10.02-10.018C22.055 6.494 17.558 2 12.031 2zm5.847 14.165c-.246.692-1.434 1.325-1.978 1.404-.507.074-1.15.106-1.857-.117-.429-.136-.98-.317-1.685-.622-2.966-1.281-4.904-4.274-5.052-4.471-.148-.197-1.206-1.605-1.206-3.062 0-1.456.762-2.172 1.033-2.468.271-.296.591-.37.788-.37.197 0 .394.002.567.01.182.009.426-.069.666.508.246.592.838 2.049.912 2.197.074.148.123.32.025.518-.099.197-.148.32-.296.493-.148.172-.311.385-.444.517-.148.148-.302.309-.13.605.172.296.767 1.266 1.648 2.05 1.132 1.008 2.087 1.321 2.383 1.469.296.148.468.123.641-.074.172-.197.739-.863.936-1.159.197-.296.394-.246.665-.148.271.099 1.724.813 2.02.961.296.148.493.222.567.345.074.123.074.714-.172 1.406z" />
    </svg>
  );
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
  const [showAdvFilters, setShowAdvFilters] = useState(false);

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

  // Detail drawer state
  const [selectedTenantId, setSelectedTenantId] = useState<string | null>(null);
  const [detail, setDetail] = useState<TenantDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<'controls' | 'activity' | 'history'>('controls');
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

  useEffect(() => {
    if (adminSecret) {
      void loadDashboard(adminSecret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    setDetailTab('controls');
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

  const hasActiveFilters = Boolean(search || statusFilter !== 'all' || planFilter !== 'all' || dateFrom || dateTo);

  const resetFilters = () => {
    setSearch('');
    setStatusFilter('all');
    setPlanFilter('all');
    setDateFrom('');
    setDateTo('');
    setSortBy('created_at');
    setSortDir('desc');
    setPage(1);
  };

  // ─── Admin Actions inside Detail Drawer ──────────────────────────────────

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
      t.last_sync_at || t.last_seen_at || '',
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

  // ─── LOCKED VIEW (Matches CCMS Obsidian Identity) ────────────────────────
  if (!unlocked) {
    return (
      <div
        dir="rtl"
        className="sa-root min-h-screen flex items-center justify-center p-4"
        style={{
          background:
            'radial-gradient(circle at 50% 0%, rgba(0, 194, 255, 0.12) 0%, transparent 45%), var(--bg-base)',
        }}
      >
        <form onSubmit={handleUnlock} className="sa-lock-card">
          <div className="sa-lock-head">
            <div className="sa-lock-logo-wrap">
              <img src={ccmsLogo} alt="CCMS" className="w-10 h-10 object-contain" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-extrabold text-white">بوابة السوبر أدمن</h1>
                <span className="sa-chip-cyan">ADMIN</span>
              </div>
              <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                إدارة التسجيلات الذاتية، التجارب، التراخيص، وسجل النشاط
              </p>
            </div>
          </div>

          {authError && (
            <div className="sa-alert-err">
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>error</span>
              <span>{authError}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <label className="block text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
              مفتاح الوصول السري (SUPER_ADMIN_KEY)
            </label>
            <div className="relative">
              <input
                type={showSecret ? 'text' : 'password'}
                dir="ltr"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                placeholder="أدخل مفتاح الوصول..."
                className="ccms-input pl-11"
                autoFocus
              />
              <button
                type="button"
                onClick={() => setShowSecret((s) => !s)}
                className="absolute left-3 top-1/2 -translate-y-1/2 p-1 rounded-md transition"
                style={{ color: 'var(--text-secondary)' }}
                aria-label="Toggle passcode visibility"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
                  {showSecret ? 'visibility_off' : 'visibility'}
                </span>
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading || !keyInput.trim()}
            className="sa-primary-btn w-full"
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
              {loading ? 'progress_activity' : 'shield_person'}
            </span>
            <span>{loading ? 'جاري التحقق...' : 'دخول إلى لوحة الإدارة'}</span>
          </button>
        </form>
        <style>{saStyles}</style>
      </div>
    );
  }

  // ─── MAIN DASHBOARD VIEW ─────────────────────────────────────────────────
  const statusChips = [
    { id: 'all', label: 'الكل', count: overview?.total_tenants },
    { id: 'trial', label: 'تجريبي نشط', count: overview?.active_trials },
    { id: 'active', label: 'مدفوع نشط', count: overview?.paying_customers },
    { id: 'expired', label: 'منتهي', count: overview?.expired_trials },
    { id: 'expiring', label: 'قريب الانتهاء' },
    { id: 'blocked', label: 'محظور', count: overview?.blocked_accounts },
  ];

  return (
    <div dir="rtl" className="sa-root min-h-screen pb-10">
      {/* ─── Sticky Obsidian Glass Header ─── */}
      <header className="sa-header">
        <div className="sa-header-inner">
          <div className="flex items-center gap-3 min-w-0">
            <div className="sa-brand-badge">
              <img src={ccmsLogo} alt="CCMS" className="w-7 h-7 object-contain" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="text-sm sm:text-base font-extrabold text-white truncate">
                  CCMS Super Admin
                </h1>
                <span className="sa-chip-cyan hidden sm:inline-flex">PORTAL</span>
              </div>
              <p className="text-[11px] truncate hidden sm:block" style={{ color: 'var(--text-secondary)' }}>
                متابعة العملاء، التجارب المجانية، التراخيص، وسجل النشاط
              </p>
            </div>
          </div>

          {/* Desktop Center Navigation */}
          <nav className="sa-nav-pills hidden md:inline-flex" aria-label="Super Admin Sections">
            <button
              type="button"
              onClick={() => setActiveTab('users')}
              className={`sa-nav-pill ${activeTab === 'users' ? 'is-active' : ''}`}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>groups</span>
              <span>العملاء والكافيهات</span>
              <span className="sa-nav-count">{overview?.total_tenants ?? tenants.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('add')}
              className={`sa-nav-pill ${activeTab === 'add' ? 'is-active' : ''}`}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_business</span>
              <span>تسجيل يدوي</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className={`sa-nav-pill ${activeTab === 'settings' ? 'is-active' : ''}`}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>tune</span>
              <span>الأسعار والإعدادات</span>
            </button>
          </nav>

          {/* Header Actions */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadDashboard(adminSecret)}
              disabled={loading}
              className="sa-icon-btn"
              title="تحديث البيانات"
            >
              <span
                className={`material-symbols-outlined ${loading ? 'animate-spin' : ''}`}
                style={{ fontSize: '19px' }}
              >
                refresh
              </span>
              <span className="hidden sm:inline text-xs font-semibold">تحديث</span>
            </button>
            <button
              type="button"
              onClick={handleLock}
              className="sa-lock-btn"
              title="قفل البوابة"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>logout</span>
              <span className="hidden sm:inline text-xs font-semibold">قفل</span>
            </button>
          </div>
        </div>

        {/* Mobile Segmented Navigation Bar */}
        <nav className="sa-mobile-nav md:hidden" aria-label="Mobile Navigation">
          <button
            type="button"
            onClick={() => setActiveTab('users')}
            className={`sa-mobile-tab ${activeTab === 'users' ? 'is-active' : ''}`}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>groups</span>
            <span>العملاء ({overview?.total_tenants ?? tenants.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('add')}
            className={`sa-mobile-tab ${activeTab === 'add' ? 'is-active' : ''}`}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>add_business</span>
            <span>إضافة</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            className={`sa-mobile-tab ${activeTab === 'settings' ? 'is-active' : ''}`}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>tune</span>
            <span>الإعدادات</span>
          </button>
        </nav>
      </header>

      {/* Toast Notification */}
      {toastMsg && (
        <div className={`sa-toast ${toastMsg.type === 'ok' ? 'ok' : 'err'}`} role="status">
          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
            {toastMsg.type === 'ok' ? 'check_circle' : 'error'}
          </span>
          <span>{toastMsg.text}</span>
        </div>
      )}

      <main className="max-w-[1560px] mx-auto px-3 sm:px-6 pt-5 space-y-5">
        {/* ─── Summary KPI Bento Strip (Clickable to quick-filter!) ─── */}
        {overview && (
          <section className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            <KpiCard
              icon="person_add"
              accent="#00C2FF"
              title="التسجيلات (اليوم / 7 / 30)"
              value={
                <span className="flex items-baseline gap-1.5 flex-wrap">
                  <span className="text-2xl font-extrabold text-white">{overview.signups_today}</span>
                  <span className="text-xs font-bold" style={{ color: '#00C2FF' }}>/ {overview.signups_7d}</span>
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>/ {overview.signups_30d}</span>
                </span>
              }
              caption={
                overview.pending_unverified_signups > 0
                  ? `${overview.pending_unverified_signups} بانتظار كود OTP`
                  : `إجمالي الكافيهات: ${overview.total_tenants}`
              }
              captionTone={overview.pending_unverified_signups > 0 ? 'warn' : 'muted'}
              onClick={() => {
                setActiveTab('users');
                setStatusFilter('all');
                setPage(1);
              }}
            />

            <KpiCard
              icon="hourglass_top"
              accent="#38bdf8"
              title="تجارب نشطة"
              value={<span className="text-2xl font-extrabold" style={{ color: '#38bdf8' }}>{overview.active_trials}</span>}
              caption="فترة تجريبية سارية"
              active={activeTab === 'users' && statusFilter === 'trial'}
              onClick={() => {
                setActiveTab('users');
                setStatusFilter('trial');
                setPage(1);
              }}
            />

            <KpiCard
              icon="timer_off"
              accent="#F59E0B"
              title="منتهية"
              value={<span className="text-2xl font-extrabold" style={{ color: '#fbbf24' }}>{overview.expired_trials}</span>}
              caption="بانتظار التفعيل"
              active={activeTab === 'users' && statusFilter === 'expired'}
              onClick={() => {
                setActiveTab('users');
                setStatusFilter('expired');
                setPage(1);
              }}
            />

            <KpiCard
              icon="verified"
              accent="#22C55E"
              title="عملاء مشتركين"
              value={<span className="text-2xl font-extrabold" style={{ color: '#4ade80' }}>{overview.paying_customers}</span>}
              caption={`منهم ${overview.grandfathered_active} عميل سابق`}
              active={activeTab === 'users' && statusFilter === 'active'}
              onClick={() => {
                setActiveTab('users');
                setStatusFilter('active');
                setPage(1);
              }}
            />

            <KpiCard
              icon="trending_up"
              accent="#8B5CF6"
              title="نسبة التحويل"
              value={<span className="text-2xl font-extrabold" style={{ color: '#c4b5fd' }}>{overview.conversion_rate}%</span>}
              caption="من تجريبي إلى مدفوع"
            />

            <KpiCard
              icon="block"
              accent="#EF4444"
              title="محظورة"
              value={<span className="text-2xl font-extrabold" style={{ color: '#f87171' }}>{overview.blocked_accounts}</span>}
              caption="حسابات موقوفة"
              active={activeTab === 'users' && statusFilter === 'blocked'}
              onClick={() => {
                setActiveTab('users');
                setStatusFilter('blocked');
                setPage(1);
              }}
            />
          </section>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            TAB 1: USERS & TENANTS (Desktop Table + Mobile Cards)
           ═══════════════════════════════════════════════════════════════════ */}
        {activeTab === 'users' && (
          <section className="sa-panel overflow-hidden">
            {/* Search & Quick Filter Bar */}
            <div className="p-3.5 sm:p-4 space-y-3" style={{ borderBottom: '1px solid var(--border-default)' }}>
              <div className="flex flex-col sm:flex-row gap-2.5">
                {/* Search Input */}
                <div className="relative flex-1">
                  <span
                    className="material-symbols-outlined absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    style={{ fontSize: '19px', color: 'var(--text-muted)' }}
                  >
                    search
                  </span>
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setPage(1);
                    }}
                    placeholder="ابحث باسم الكافيه، المالك، الإيميل، أو رقم الموبايل..."
                    className="ccms-input pr-10 pl-9"
                  />
                  {search && (
                    <button
                      type="button"
                      onClick={() => {
                        setSearch('');
                        setPage(1);
                      }}
                      className="absolute left-2.5 top-1/2 -translate-y-1/2 p-1 rounded-md hover:bg-white/10"
                      style={{ color: 'var(--text-muted)' }}
                      aria-label="Clear search"
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>close</span>
                    </button>
                  )}
                </div>

                {/* Toolbar Buttons */}
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAdvFilters((v) => !v)}
                    className={`sa-ghost-btn flex-1 sm:flex-none ${showAdvFilters ? 'is-active' : ''}`}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>filter_list</span>
                    <span>فلاتر متقدمة</span>
                  </button>

                  <button
                    type="button"
                    onClick={exportCsv}
                    className="sa-ghost-btn flex-1 sm:flex-none"
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>download</span>
                    <span>تصدير CSV</span>
                  </button>
                </div>
              </div>

              {/* Quick Status Chips (horizontal scroll on mobile) */}
              <div className="flex items-center gap-2 overflow-x-auto pb-1 sa-no-scrollbar">
                {statusChips.map((chip) => {
                  const isSel = statusFilter === chip.id;
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      onClick={() => {
                        setStatusFilter(chip.id);
                        setPage(1);
                      }}
                      className={`sa-filter-chip ${isSel ? 'is-active' : ''}`}
                    >
                      <span>{chip.label}</span>
                      {typeof chip.count === 'number' && (
                        <span className="sa-filter-count">{chip.count}</span>
                      )}
                    </button>
                  );
                })}

                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    className="sa-filter-reset"
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>restart_alt</span>
                    <span>مسح الفلاتر</span>
                  </button>
                )}
              </div>

              {/* Collapsible Advanced Filters Row */}
              {showAdvFilters && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 pt-2.5" style={{ borderTop: '1px solid var(--border-default)' }}>
                  <div>
                    <label className="sa-mini-label">الباقة</label>
                    <select
                      value={planFilter}
                      onChange={(e) => {
                        setPlanFilter(e.target.value);
                        setPage(1);
                      }}
                      className="ccms-input text-xs"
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
                  </div>

                  <div>
                    <label className="sa-mini-label">الترتيب حسب</label>
                    <select
                      value={`${sortBy}:${sortDir}`}
                      onChange={(e) => {
                        const [sb, sd] = e.target.value.split(':');
                        setSortBy(sb);
                        setSortDir(sd as 'asc' | 'desc');
                      }}
                      className="ccms-input text-xs"
                    >
                      <option value="created_at:desc">الأحدث تسجيلاً</option>
                      <option value="created_at:asc">الأقدم تسجيلاً</option>
                      <option value="last_login_at:desc">آخر تسجيل دخول</option>
                      <option value="last_seen_at:desc">آخر ظهور / مزامنة</option>
                      <option value="expires_at:asc">الأقرب انتهاءً</option>
                      <option value="name:asc">الاسم (أ-ي)</option>
                    </select>
                  </div>

                  <div>
                    <label className="sa-mini-label">من تاريخ التسجيل</label>
                    <input
                      type="date"
                      value={dateFrom}
                      onChange={(e) => {
                        setDateFrom(e.target.value);
                        setPage(1);
                      }}
                      className="ccms-input text-xs"
                    />
                  </div>

                  <div>
                    <label className="sa-mini-label">إلى تاريخ التسجيل</label>
                    <input
                      type="date"
                      value={dateTo}
                      onChange={(e) => {
                        setDateTo(e.target.value);
                        setPage(1);
                      }}
                      className="ccms-input text-xs"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Loading / Empty States */}
            {loading && tenants.length === 0 ? (
              <div className="py-16 text-center space-y-2" style={{ color: 'var(--text-secondary)' }}>
                <span className="material-symbols-outlined animate-spin" style={{ fontSize: '28px', color: 'var(--accent-cyan)' }}>
                  progress_activity
                </span>
                <div className="text-sm">جاري تحميل بيانات العملاء...</div>
              </div>
            ) : tenants.length === 0 ? (
              <div className="py-16 text-center space-y-2" style={{ color: 'var(--text-secondary)' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '34px', color: 'var(--text-muted)' }}>
                  search_off
                </span>
                <div className="text-sm font-semibold">لا توجد نتائج مطابقة للبحث الحالي</div>
                {hasActiveFilters && (
                  <button type="button" onClick={resetFilters} className="sa-ghost-btn mt-2">
                    عرض جميع العملاء
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* ── DESKTOP TABLE VIEW (lg+) ── */}
                <div className="hidden lg:block overflow-x-auto">
                  <table className="w-full text-right text-sm border-collapse">
                    <thead>
                      <tr className="sa-table-head">
                        <th className="px-4 py-3.5">الكافيه والمالك</th>
                        <th className="px-4 py-3.5">التواصل (واتساب)</th>
                        <th className="px-4 py-3.5">التسجيل</th>
                        <th className="px-4 py-3.5">الحالة</th>
                        <th className="px-4 py-3.5">الباقة / الانتهاء</th>
                        <th className="px-4 py-3.5">آخر نشاط</th>
                        <th className="px-4 py-3.5">الإصدار</th>
                        <th className="px-4 py-3.5 text-center">إدارة</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tenants.map((t) => {
                        const sm = statusMeta(t.status);
                        const initial = (t.name || t.owner_full_name || 'C').trim().charAt(0).toUpperCase();
                        return (
                          <tr
                            key={t.id}
                            className="sa-table-row"
                            onClick={() => openDetail(t.id)}
                          >
                            <td className="px-4 py-3.5">
                              <div className="flex items-center gap-3">
                                <div className="sa-avatar">{initial}</div>
                                <div className="min-w-0">
                                  <div className="font-bold text-white flex items-center gap-1.5 flex-wrap">
                                    <span className="truncate max-w-[200px]">{t.name}</span>
                                    {t.is_grandfathered && <span className="sa-tag-purple">سابق</span>}
                                    {t.has_duplicate_signal && (
                                      <span className="sa-tag-amber" title="إشارة تكرار للتجربة">تكرار</span>
                                    )}
                                  </div>
                                  <div className="text-xs truncate max-w-[220px]" style={{ color: 'var(--text-secondary)' }}>
                                    {t.owner_full_name}
                                  </div>
                                </div>
                              </div>
                            </td>

                            <td className="px-4 py-3.5" onClick={(e) => e.stopPropagation()}>
                              <div className="text-xs font-mono text-white/90 truncate max-w-[220px]" dir="ltr" style={{ textAlign: 'right' }}>
                                {t.owner_email}
                              </div>
                              {t.phone ? (
                                <div className="mt-1.5 flex items-center gap-2">
                                  <span className="text-xs font-mono" style={{ color: 'var(--text-secondary)' }} dir="ltr">
                                    {t.phone}
                                  </span>
                                  {t.whatsapp_url && (
                                    <a
                                      href={t.whatsapp_url}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="sa-wa-pill"
                                      title="مراسلة على واتساب"
                                    >
                                      <WhatsAppIcon size={13} />
                                      <span>واتساب</span>
                                    </a>
                                  )}
                                </div>
                              ) : (
                                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>بدون رقم</span>
                              )}
                            </td>

                            <td className="px-4 py-3.5 text-xs">
                              <div className="text-white/90">{fmtDate(t.created_at)}</div>
                              <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                                {t.signup_source === 'self_service' ? 'تسجيل ذاتي' : 'إضافة يدوية'}
                              </div>
                            </td>

                            <td className="px-4 py-3.5">
                              <span
                                className="sa-status-badge"
                                style={{ background: sm.bg, color: sm.text, borderColor: sm.border }}
                              >
                                <span className="sa-status-dot" style={{ background: sm.dot }} />
                                {sm.label}
                              </span>
                              {t.days_remaining !== null && (t.status === 'trial' || t.status === 'active') && (
                                <div className="text-[11px] mt-1" style={{ color: 'var(--text-secondary)' }}>
                                  متبقي {t.days_remaining} يوم
                                </div>
                              )}
                            </td>

                            <td className="px-4 py-3.5 text-xs">
                              <div className="font-semibold text-white/90">{planLabel(t.plan, commercialCfg.plans)}</div>
                              {t.plan === 'permanent' ? (
                                <div className="text-[11px] mt-0.5" style={{ color: '#c4b5fd' }}>دائم بلا انتهاء</div>
                              ) : t.plan_ends_at ? (
                                <div className="text-[11px] mt-0.5" style={{ color: '#4ade80' }}>
                                  ينتهي: {fmtDate(t.plan_ends_at)}
                                </div>
                              ) : t.trial_ends_at ? (
                                <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                                  تجربة حتى: {fmtDate(t.trial_ends_at)}
                                </div>
                              ) : null}
                            </td>

                            <td className="px-4 py-3.5 text-xs">
                              <div className="text-white/85">دخول: {fmtDateTime(t.last_login_at)}</div>
                              <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                                مزامنة: {fmtDateTime(t.last_sync_at || t.last_seen_at)}
                              </div>
                            </td>

                            <td className="px-4 py-3.5 text-xs font-mono" style={{ color: 'var(--text-secondary)' }}>
                              {t.last_app_version ? `v${t.last_app_version}` : '—'}
                            </td>

                            <td className="px-4 py-3.5 text-center" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                onClick={() => openDetail(t.id)}
                                className="sa-manage-btn"
                              >
                                <span>التفاصيل</span>
                                <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>chevron_left</span>
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* ── MOBILE & TABLET CARD LIST (< lg) ── */}
                <div className="lg:hidden p-3 space-y-3">
                  {tenants.map((t) => {
                    const sm = statusMeta(t.status);
                    const initial = (t.name || t.owner_full_name || 'C').trim().charAt(0).toUpperCase();
                    return (
                      <div
                        key={t.id}
                        className="sa-mobile-card"
                        onClick={() => openDetail(t.id)}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className="sa-avatar">{initial}</div>
                            <div className="min-w-0">
                              <div className="font-bold text-white text-sm flex items-center gap-1.5 flex-wrap">
                                <span className="truncate">{t.name}</span>
                                {t.is_grandfathered && <span className="sa-tag-purple">سابق</span>}
                                {t.has_duplicate_signal && <span className="sa-tag-amber">تكرار</span>}
                              </div>
                              <div className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>
                                {t.owner_full_name}
                              </div>
                            </div>
                          </div>

                          <span
                            className="sa-status-badge shrink-0"
                            style={{ background: sm.bg, color: sm.text, borderColor: sm.border }}
                          >
                            <span className="sa-status-dot" style={{ background: sm.dot }} />
                            {sm.label}
                          </span>
                        </div>

                        <div className="sa-mobile-meta-grid">
                          <div>
                            <span className="sa-mobile-k">البريد الإلكتروني</span>
                            <div className="text-xs font-mono text-white/90 truncate" dir="ltr" style={{ textAlign: 'right' }}>
                              {t.owner_email}
                            </div>
                          </div>
                          <div>
                            <span className="sa-mobile-k">الباقة / الانتهاء</span>
                            <div className="text-xs font-semibold text-white/90">
                              {planLabel(t.plan, commercialCfg.plans)}
                            </div>
                            {t.days_remaining !== null && (t.status === 'trial' || t.status === 'active') && (
                              <div className="text-[11px]" style={{ color: 'var(--accent-cyan)' }}>
                                متبقي {t.days_remaining} يوم
                              </div>
                            )}
                          </div>
                          <div>
                            <span className="sa-mobile-k">تاريخ التسجيل</span>
                            <div className="text-xs text-white/85">{fmtDate(t.created_at)}</div>
                          </div>
                          <div>
                            <span className="sa-mobile-k">آخر دخول</span>
                            <div className="text-xs text-white/85">{fmtDateTime(t.last_login_at)}</div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 pt-2.5" style={{ borderTop: '1px solid var(--border-default)' }} onClick={(e) => e.stopPropagation()}>
                          {t.whatsapp_url ? (
                            <a
                              href={t.whatsapp_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="sa-wa-mobile-btn"
                            >
                              <WhatsAppIcon size={16} />
                              <span dir="ltr">{t.phone}</span>
                            </a>
                          ) : (
                            <span className="text-xs px-2" style={{ color: 'var(--text-muted)' }}>بدون موبايل</span>
                          )}

                          <button
                            type="button"
                            onClick={() => openDetail(t.id)}
                            className="sa-manage-btn mr-auto"
                          >
                            <span>التفاصيل والتحكم</span>
                            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>chevron_left</span>
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Pagination */}
            {pagination.totalPages > 1 && (
              <div
                className="px-4 py-3 flex items-center justify-between text-xs"
                style={{ borderTop: '1px solid var(--border-default)', color: 'var(--text-secondary)' }}
              >
                <span>
                  صفحة {pagination.page} من {pagination.totalPages} (إجمالي {pagination.total})
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="sa-ghost-btn py-1.5 px-3 disabled:opacity-40"
                  >
                    السابق
                  </button>
                  <button
                    type="button"
                    disabled={page >= pagination.totalPages}
                    onClick={() => setPage((p) => p + 1)}
                    className="sa-ghost-btn py-1.5 px-3 disabled:opacity-40"
                  >
                    التالي
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            TAB 2: MANUAL REGISTER TENANT
           ═══════════════════════════════════════════════════════════════════ */}
        {activeTab === 'add' && (
          <section className="max-w-2xl mx-auto sa-panel p-5 sm:p-6">
            <div className="flex items-center gap-3 mb-5 pb-4" style={{ borderBottom: '1px solid var(--border-default)' }}>
              <div className="sa-section-icon" style={{ background: 'rgba(0, 194, 255, 0.12)', color: '#00C2FF' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>add_business</span>
              </div>
              <div>
                <h2 className="text-base font-extrabold text-white">تسجيل كافيه جديد يدوياً</h2>
                <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                  إنشاء حساب عميل وتفعيل باقته فوراً بدون الحاجة لانتظار كود OTP.
                </p>
              </div>
            </div>

            <form onSubmit={handleManualRegister} className="space-y-4">
              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="sa-field-label">اسم الكافيه / الصالة *</label>
                  <input
                    required
                    value={regCafeName}
                    onChange={(e) => setRegCafeName(e.target.value)}
                    placeholder="مثال: سايبر الأبطال"
                    className="ccms-input"
                  />
                </div>
                <div>
                  <label className="sa-field-label">اسم المالك الكامل *</label>
                  <input
                    required
                    value={regOwnerName}
                    onChange={(e) => setRegOwnerName(e.target.value)}
                    placeholder="مثال: أحمد محمد"
                    className="ccms-input"
                  />
                </div>
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                <div>
                  <label className="sa-field-label">البريد الإلكتروني *</label>
                  <input
                    type="email"
                    dir="ltr"
                    required
                    value={regOwnerEmail}
                    onChange={(e) => setRegOwnerEmail(e.target.value)}
                    placeholder="owner@cafe.com"
                    className="ccms-input"
                  />
                </div>
                <div>
                  <label className="sa-field-label">رقم الموبايل / واتساب</label>
                  <input
                    dir="ltr"
                    value={regOwnerPhone}
                    onChange={(e) => setRegOwnerPhone(e.target.value)}
                    placeholder="010xxxxxxxx"
                    className="ccms-input"
                  />
                </div>
              </div>

              <div>
                <label className="sa-field-label">كلمة المرور * (8 أحرف على الأقل)</label>
                <input
                  required
                  minLength={8}
                  value={regOwnerPassword}
                  onChange={(e) => setRegOwnerPassword(e.target.value)}
                  placeholder="••••••••"
                  className="ccms-input"
                />
              </div>

              <div className="grid sm:grid-cols-3 gap-4">
                <div>
                  <label className="sa-field-label">الباقة</label>
                  <select
                    value={regPlan}
                    onChange={(e) => setRegPlan(e.target.value)}
                    className="ccms-input"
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
                  <label className="sa-field-label">الحالة</label>
                  <select
                    value={regPlan === 'trial' ? 'trial' : regStatus}
                    disabled={regPlan === 'trial'}
                    onChange={(e) => setRegStatus(e.target.value as 'active' | 'trial')}
                    className="ccms-input disabled:opacity-50"
                  >
                    <option value="active">نشط (Active)</option>
                    <option value="trial">تجريبي (Trial)</option>
                  </select>
                </div>
                <div>
                  <label className="sa-field-label">تاريخ انتهاء مخصص</label>
                  <input
                    type="date"
                    disabled={regPlan === 'permanent'}
                    value={regPlan === 'permanent' ? '' : regExpiry}
                    onChange={(e) => setRegExpiry(e.target.value)}
                    className="ccms-input disabled:opacity-40"
                  />
                </div>
              </div>

              <button type="submit" disabled={regBusy} className="sa-primary-btn w-full">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span>
                <span>{regBusy ? 'جاري التسجيل...' : 'إنشاء الكافيه وتفعيله الآن'}</span>
              </button>
            </form>
          </section>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            TAB 3: SETTINGS (PRICES, WHATSAPP, TRIAL & OFFLINE RULES)
           ═══════════════════════════════════════════════════════════════════ */}
        {activeTab === 'settings' && (
          <form onSubmit={handleSaveSettings} className="max-w-4xl mx-auto space-y-5">
            {/* Plans */}
            <div className="sa-panel p-5 sm:p-6 space-y-4">
              <div className="flex items-center gap-3">
                <div className="sa-section-icon" style={{ background: 'rgba(0, 194, 255, 0.12)', color: '#00C2FF' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>payments</span>
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-white">باقات الاشتراك والأسعار</h2>
                  <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    تُعرض هذه الأسعار ديناميكياً في شاشة الاشتراك للمستخدمين وصفحة الهبوط
                  </p>
                </div>
              </div>

              <div className="grid sm:grid-cols-2 gap-3.5">
                {commercialCfg.plans.map((p, idx) => (
                  <div key={p.id} className="sa-subcard space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="sa-chip-cyan font-mono">{p.id}</span>
                      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {p.is_permanent ? 'ترخيص دائم' : `${p.duration_days} يوم`}
                      </span>
                    </div>
                    <input
                      value={p.name_ar}
                      onChange={(e) => {
                        const next = [...commercialCfg.plans];
                        next[idx] = { ...p, name_ar: e.target.value };
                        setCommercialCfg({ ...commercialCfg, plans: next });
                      }}
                      className="ccms-input text-sm"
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
                        className="ccms-input w-32 font-extrabold"
                      />
                      <span className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                        جنيه مصري (EGP)
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* WhatsApp numbers */}
            <div className="sa-panel p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-3">
                  <div className="sa-section-icon" style={{ background: 'rgba(37, 211, 102, 0.14)', color: '#4ade80' }}>
                    <WhatsAppIcon size={20} />
                  </div>
                  <div>
                    <h2 className="text-base font-extrabold text-white">أرقام الواتساب للدعم والتفعيل</h2>
                    <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      تظهر في شاشة التسجيل، شاشة الاشتراك، ونافذة الدعم الفني
                    </p>
                  </div>
                </div>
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
                  className="sa-ghost-btn text-xs"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>add</span>
                  <span>إضافة رقم</span>
                </button>
              </div>

              <div className="space-y-2.5">
                {commercialCfg.whatsapp_numbers.map((w, idx) => (
                  <div key={idx} className="sa-subcard grid sm:grid-cols-12 gap-2.5 items-center">
                    <input
                      value={w.label}
                      onChange={(e) => {
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, label: e.target.value };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="التسمية (مثلاً: المبيعات والدعم)"
                      className="ccms-input sm:col-span-4 text-xs"
                    />
                    <input
                      dir="ltr"
                      value={w.phone}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/\D/g, '');
                        const wa = digits.startsWith('01') ? `2${digits}` : digits;
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, phone: e.target.value, wa };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="010xxxxxxxx"
                      className="ccms-input sm:col-span-3 text-xs font-mono"
                    />
                    <input
                      dir="ltr"
                      value={w.wa}
                      onChange={(e) => {
                        const next = [...commercialCfg.whatsapp_numbers];
                        next[idx] = { ...w, wa: e.target.value.replace(/\D/g, '') };
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      placeholder="2010xxxxxxxx"
                      className="ccms-input sm:col-span-3 text-xs font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = commercialCfg.whatsapp_numbers.filter((_, i) => i !== idx);
                        setCommercialCfg({ ...commercialCfg, whatsapp_numbers: next });
                      }}
                      className="sa-danger-soft-btn sm:col-span-2"
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>delete</span>
                      <span>حذف</span>
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Trial & Offline rules */}
            <div className="sa-panel p-5 sm:p-6 space-y-4">
              <div className="flex items-center gap-3">
                <div className="sa-section-icon" style={{ background: 'rgba(139, 92, 246, 0.14)', color: '#c4b5fd' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>security</span>
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-white">قواعد التجربة، الأوفلاين، ومنع التحايل</h2>
                  <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                    تحكم كامل في مدة التجربة ونوافذ العمل بدون إنترنت ونطاقات البريد المؤقت
                  </p>
                </div>
              </div>

              <div className="grid sm:grid-cols-3 gap-4">
                <div>
                  <label className="sa-field-label">مدة التجربة المجانية (أيام)</label>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={licensingCfg.trial_days}
                    onChange={(e) => setLicensingCfg({ ...licensingCfg, trial_days: Number(e.target.value) })}
                    className="ccms-input"
                  />
                </div>
                <div>
                  <label className="sa-field-label">أقصى مدة أوفلاين (افتراضي 14 يوم)</label>
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={licensingCfg.max_offline_days}
                    onChange={(e) => setLicensingCfg({ ...licensingCfg, max_offline_days: Number(e.target.value) })}
                    className="ccms-input"
                  />
                </div>
                <div>
                  <label className="sa-field-label">أقصى أوفلاين للدائم/السابق (30 يوم)</label>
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
                    className="ccms-input"
                  />
                </div>
              </div>

              <div className="space-y-2.5 pt-1">
                <label className="sa-toggle-row">
                  <input
                    type="checkbox"
                    checked={Boolean(licensingCfg.block_duplicate_device_trial)}
                    onChange={(e) =>
                      setLicensingCfg({ ...licensingCfg, block_duplicate_device_trial: e.target.checked })
                    }
                    className="sa-checkbox"
                  />
                  <div>
                    <div className="text-sm font-semibold text-white">إنهاء التجربة تلقائياً عند تكرار معرف الجهاز (device_id)</div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      يمكنك تجاوزه يدوياً لأي عميل عبر زر تمديد التجربة
                    </div>
                  </div>
                </label>

                <label className="sa-toggle-row">
                  <input
                    type="checkbox"
                    checked={Boolean(licensingCfg.block_duplicate_phone_trial)}
                    onChange={(e) =>
                      setLicensingCfg({ ...licensingCfg, block_duplicate_phone_trial: e.target.checked })
                    }
                    className="sa-checkbox"
                  />
                  <div>
                    <div className="text-sm font-semibold text-white">إنهاء التجربة تلقائياً عند تكرار رقم الموبايل</div>
                    <div className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                      عند تعطيله، يتم تسجيله كإشارة تحذيرية فقط في سجل النشاط
                    </div>
                  </div>
                </label>
              </div>

              <div>
                <label className="sa-field-label">نطاقات البريد المؤقت المحظورة (نطاق واحد في كل سطر)</label>
                <textarea
                  rows={5}
                  dir="ltr"
                  value={disposableText}
                  onChange={(e) => setDisposableText(e.target.value)}
                  className="ccms-input font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button type="submit" disabled={savingSettings} className="sa-primary-btn w-full sm:w-auto px-8">
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>save</span>
                <span>{savingSettings ? 'جاري الحفظ...' : 'حفظ جميع الإعدادات'}</span>
              </button>
            </div>
          </form>
        )}
      </main>

      {/* ═════════════════════════════════════════════════════════════════════
          TENANT DETAIL SLIDE-OVER DRAWER (Full-Screen Sheet on Mobile!)
         ═════════════════════════════════════════════════════════════════════ */}
      {selectedTenantId && (
        <div
          className="fixed inset-0 z-50 flex justify-end"
          style={{ background: 'rgba(0, 0, 0, 0.78)', backdropFilter: 'blur(6px)' }}
          onClick={() => setSelectedTenantId(null)}
        >
          <div
            className="sa-drawer"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Drawer Header */}
            <div className="sa-drawer-head">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base sm:text-lg font-extrabold text-white truncate">
                    {detail?.tenant?.name || 'تفاصيل العميل'}
                  </h2>
                  {detail?.license?.effective_status && (() => {
                    const sm = statusMeta(detail.license.effective_status);
                    return (
                      <span
                        className="sa-status-badge"
                        style={{ background: sm.bg, color: sm.text, borderColor: sm.border }}
                      >
                        <span className="sa-status-dot" style={{ background: sm.dot }} />
                        {sm.label}
                      </span>
                    );
                  })()}
                </div>
                <p className="text-xs font-mono truncate mt-0.5" style={{ color: 'var(--text-secondary)' }} dir="ltr">
                  {detail?.tenant?.owner_email}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {detail?.tenant?.whatsapp_url && (
                  <a
                    href={detail.tenant.whatsapp_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="sa-wa-cta"
                    title="محادثة واتساب"
                  >
                    <WhatsAppIcon size={16} />
                    <span className="hidden sm:inline">واتساب</span>
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setSelectedTenantId(null)}
                  className="sa-icon-btn"
                  aria-label="إغلاق"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
                </button>
              </div>
            </div>

            {/* Drawer Body */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
              {detailLoading && !detail ? (
                <div className="py-20 text-center space-y-2" style={{ color: 'var(--text-secondary)' }}>
                  <span className="material-symbols-outlined animate-spin" style={{ fontSize: '28px', color: 'var(--accent-cyan)' }}>
                    progress_activity
                  </span>
                  <div className="text-sm">جاري تحميل الملف الكامل وسجل النشاط...</div>
                </div>
              ) : detail ? (
                <>
                  {/* Compact Profile + License Summary */}
                  <div className="grid sm:grid-cols-3 gap-3 sa-subcard text-xs">
                    <div className="space-y-1">
                      <span className="sa-mobile-k">المالك والموبايل</span>
                      <div className="text-sm font-bold text-white">{detail.tenant.owner_full_name}</div>
                      <div className="font-mono" style={{ color: 'var(--text-secondary)' }} dir="ltr">
                        {detail.tenant.phone || 'بدون رقم'}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <span className="sa-mobile-k">الباقة والانتهاء</span>
                      <div className="text-sm font-bold text-white">
                        {planLabel(detail.license.plan, commercialCfg.plans)}
                      </div>
                      <div style={{ color: 'var(--text-secondary)' }}>
                        {detail.license.effective_ends_at
                          ? `ينتهي: ${fmtDateTime(detail.license.effective_ends_at)}`
                          : 'دائم / غير محدد'}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <span className="sa-mobile-k">آخر نشاط وإصدار</span>
                      <div className="text-white/90">دخول: {fmtDateTime(detail.tenant.last_login_at)}</div>
                      <div style={{ color: 'var(--text-secondary)' }}>
                        مزامنة: {fmtDateTime(detail.tenant.last_sync_at || detail.tenant.last_seen_at)}
                        {detail.tenant.last_app_version ? ` • v${detail.tenant.last_app_version}` : ''}
                      </div>
                    </div>
                  </div>

                  {/* Usage Telemetry Strip */}
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <h3 className="text-xs font-bold" style={{ color: 'var(--text-secondary)' }}>
                        مؤشرات الاستخدام الفعلي للنظام
                      </h3>
                    </div>
                    <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
                      {[
                        { label: 'الأجهزة', val: detail.usage.devices, icon: 'computer' },
                        { label: 'الجلسات', val: detail.usage.sessions, icon: 'sports_esports' },
                        { label: 'الفواتير', val: detail.usage.invoices, icon: 'receipt_long' },
                        { label: 'الورديات', val: detail.usage.shifts, icon: 'schedule' },
                        { label: 'الموظفون', val: detail.usage.employees, icon: 'badge' },
                        { label: 'المنتجات', val: detail.usage.products, icon: 'local_cafe' },
                      ].map((u) => (
                        <div key={u.label} className="sa-usage-box">
                          <span
                            className="material-symbols-outlined"
                            style={{ fontSize: '16px', color: u.val > 0 ? '#4ade80' : 'var(--text-muted)' }}
                          >
                            {u.icon}
                          </span>
                          <div
                            className="text-lg font-extrabold mt-0.5"
                            style={{ color: u.val > 0 ? '#4ade80' : 'var(--text-muted)' }}
                          >
                            {u.val}
                          </div>
                          <div className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>{u.label}</div>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Drawer Segmented Tabs */}
                  <div className="sa-drawer-tabs" role="tablist">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'controls'}
                      onClick={() => setDetailTab('controls')}
                      className={`sa-drawer-tab ${detailTab === 'controls' ? 'is-active' : ''}`}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>admin_panel_settings</span>
                      <span>التحكم والترخيص</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'activity'}
                      onClick={() => setDetailTab('activity')}
                      className={`sa-drawer-tab ${detailTab === 'activity' ? 'is-active' : ''}`}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>timeline</span>
                      <span>النشاط ({detail.activity_logs.length})</span>
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'history'}
                      onClick={() => setDetailTab('history')}
                      className={`sa-drawer-tab ${detailTab === 'history' ? 'is-active' : ''}`}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>history</span>
                      <span>السجل والملاحظات ({detail.license_history.length + detail.notes.length})</span>
                    </button>
                  </div>

                  {/* Drawer Tab 1: Controls */}
                  {detailTab === 'controls' && (
                    <div className="grid md:grid-cols-3 gap-3.5">
                      {/* Activate Paid Plan */}
                      <form onSubmit={handleActivatePlan} className="sa-action-card" style={{ borderColor: 'rgba(34, 197, 94, 0.28)' }}>
                        <div className="flex items-center gap-2 text-sm font-bold" style={{ color: '#4ade80' }}>
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified</span>
                          <span>تفعيل باقة مدفوعة</span>
                        </div>
                        <select
                          value={actPlan}
                          onChange={(e) => setActPlan(e.target.value)}
                          className="ccms-input text-xs"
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
                          className="ccms-input text-xs disabled:opacity-40"
                          title="تاريخ انتهاء مخصص (اختياري)"
                        />
                        <input
                          value={actNote}
                          onChange={(e) => setActNote(e.target.value)}
                          placeholder="ملاحظة (مثلاً: فودافون كاش)"
                          className="ccms-input text-xs"
                        />
                        <button
                          type="submit"
                          disabled={actionBusy}
                          className="sa-action-submit green"
                        >
                          تفعيل الباقة الآن
                        </button>
                      </form>

                      {/* Extend Trial */}
                      <form onSubmit={handleExtendTrial} className="sa-action-card" style={{ borderColor: 'rgba(0, 194, 255, 0.28)' }}>
                        <div className="flex items-center gap-2 text-sm font-bold" style={{ color: '#38bdf8' }}>
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>more_time</span>
                          <span>تمديد الفترة التجريبية</span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5">
                          {['2', '7', '14'].map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => {
                                setExtDays(d);
                                setExtEndsAt('');
                              }}
                              className={`py-2 rounded-lg text-xs font-bold transition ${
                                extDays === d && !extEndsAt
                                  ? 'bg-[#0066CC] text-white'
                                  : 'bg-white/5 text-zinc-300 hover:bg-white/10'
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
                          className="ccms-input text-xs"
                        />
                        <input
                          value={extNote}
                          onChange={(e) => setExtNote(e.target.value)}
                          placeholder="سبب التمديد (اختياري)"
                          className="ccms-input text-xs"
                        />
                        <button
                          type="submit"
                          disabled={actionBusy}
                          className="sa-action-submit cyan"
                        >
                          تمديد التجربة
                        </button>
                      </form>

                      {/* Block / Unblock */}
                      <div
                        className="sa-action-card justify-between"
                        style={{ borderColor: 'rgba(239, 68, 68, 0.28)' }}
                      >
                        <div className="space-y-2.5">
                          <div className="flex items-center gap-2 text-sm font-bold" style={{ color: '#f87171' }}>
                            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                              {detail.license.effective_status === 'blocked' ? 'lock_open' : 'block'}
                            </span>
                            <span>
                              {detail.license.effective_status === 'blocked' ? 'فك حظر الحساب' : 'حظر الحساب'}
                            </span>
                          </div>
                          <textarea
                            rows={3}
                            value={blockReason}
                            onChange={(e) => setBlockReason(e.target.value)}
                            placeholder={
                              detail.license.effective_status === 'blocked'
                                ? 'ملاحظة فك الحظر...'
                                : 'سبب الحظر (مثلاً: إساءة استخدام)...'
                            }
                            className="ccms-input text-xs"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={handleToggleBlock}
                          className={`sa-action-submit ${detail.license.effective_status === 'blocked' ? 'green' : 'red'}`}
                        >
                          {detail.license.effective_status === 'blocked' ? 'فك الحظر واستعادة الحساب' : 'حظر الحساب فوراً'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Drawer Tab 2: Activity Timeline */}
                  {detailTab === 'activity' && (
                    <div className="sa-subcard space-y-3">
                      <div className="flex items-center justify-between gap-3 flex-wrap">
                        <h3 className="text-sm font-bold text-white">
                          سجل النشاط الزمني ({detail.activity_logs.length})
                        </h3>
                        <select
                          value={activityFilter}
                          onChange={(e) => setActivityFilter(e.target.value)}
                          className="ccms-input w-auto text-xs py-1.5 min-h-[36px]"
                        >
                          <option value="all">كل الأحداث</option>
                          {Object.entries(EVENT_LABELS).map(([k, v]) => (
                            <option key={k} value={k}>
                              {v.ar} ({k})
                            </option>
                          ))}
                        </select>
                      </div>

                      {detail.activity_logs.length === 0 ? (
                        <p className="text-xs py-6 text-center" style={{ color: 'var(--text-muted)' }}>
                          لا توجد أحداث مسجلة مطابقة للفلتر.
                        </p>
                      ) : (
                        <div className="space-y-2.5 max-h-[460px] overflow-y-auto pr-1">
                          {detail.activity_logs.map((ev: any) => {
                            const meta = EVENT_LABELS[ev.event_type] || { ar: ev.event_type, color: '#00C2FF' };
                            return (
                              <div key={ev.id} className="sa-timeline-item">
                                <span className="sa-timeline-dot" style={{ background: meta.color }} />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="text-xs font-bold text-white">{meta.ar}</span>
                                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/5" style={{ color: meta.color }}>
                                        {ev.event_type}
                                      </span>
                                    </div>
                                    <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                      {fmtDateTime(ev.created_at)}
                                    </span>
                                  </div>
                                  {(ev.ip || ev.app_version || ev.device_info) && (
                                    <div className="text-[11px] font-mono mt-1 flex flex-wrap gap-3" style={{ color: 'var(--text-secondary)' }}>
                                      {ev.ip && <span>IP: {ev.ip}</span>}
                                      {ev.app_version && <span>v{ev.app_version}</span>}
                                      {ev.device_info && <span className="truncate max-w-[260px]">{ev.device_info}</span>}
                                    </div>
                                  )}
                                  {ev.metadata && Object.keys(ev.metadata).length > 0 && (
                                    <pre dir="ltr" className="sa-meta-pre">
                                      {JSON.stringify(ev.metadata)}
                                    </pre>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Drawer Tab 3: License History & Internal Notes */}
                  {detailTab === 'history' && (
                    <div className="space-y-4">
                      {/* Internal Notes */}
                      <div className="sa-subcard space-y-3">
                        <h3 className="text-sm font-bold text-white">ملاحظات داخلية (للإدارة فقط)</h3>
                        <form onSubmit={handleAddNote} className="flex gap-2">
                          <input
                            value={newNoteText}
                            onChange={(e) => setNewNoteText(e.target.value)}
                            placeholder="أضف ملاحظة متابعة للعميل..."
                            className="ccms-input text-xs flex-1"
                          />
                          <button
                            type="submit"
                            disabled={actionBusy || !newNoteText.trim()}
                            className="sa-primary-btn px-4 text-xs"
                          >
                            إضافة
                          </button>
                        </form>
                        {detail.notes.length === 0 ? (
                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>لا توجد ملاحظات بعد.</p>
                        ) : (
                          <div className="space-y-2 max-h-48 overflow-y-auto">
                            {detail.notes.map((n: any) => (
                              <div key={n.id} className="sa-history-item">
                                <div className="text-xs text-white/90">{n.note}</div>
                                <div className="text-[10px] mt-1" style={{ color: 'var(--text-muted)' }}>
                                  {fmtDateTime(n.created_at)}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* License History */}
                      <div className="sa-subcard space-y-3">
                        <h3 className="text-sm font-bold text-white">
                          سجل تغييرات الترخيص ({detail.license_history.length})
                        </h3>
                        {detail.license_history.length === 0 ? (
                          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>لا توجد سجلات بعد.</p>
                        ) : (
                          <div className="space-y-2 max-h-64 overflow-y-auto">
                            {detail.license_history.map((h: any) => (
                              <div key={h.id} className="sa-history-item flex flex-wrap justify-between gap-2">
                                <div className="text-xs">
                                  <span className="font-bold" style={{ color: 'var(--accent-cyan)' }}>{h.action}</span>
                                  <span className="mx-2" style={{ color: 'var(--text-secondary)' }}>
                                    {h.previous_status || '—'} ← {h.new_status || '—'} ({h.new_plan || '—'})
                                  </span>
                                  {h.note && <div className="text-white/85 mt-1">{h.note}</div>}
                                </div>
                                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                                  {fmtDateTime(h.created_at)}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      <style>{saStyles}</style>
    </div>
  );
}

// ─── KPI Card Subcomponent ────────────────────────────────────────────────────

function KpiCard({
  icon,
  accent,
  title,
  value,
  caption,
  captionTone = 'muted',
  active = false,
  onClick,
}: {
  icon: string;
  accent: string;
  title: string;
  value: React.ReactNode;
  caption: string;
  captionTone?: 'muted' | 'warn';
  active?: boolean;
  onClick?: () => void;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={`sa-kpi-card text-right ${onClick ? 'cursor-pointer' : ''} ${active ? 'is-active' : ''}`}
      style={active ? { borderColor: accent } : undefined}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-semibold truncate" style={{ color: 'var(--text-secondary)' }}>
          {title}
        </span>
        <span
          className="sa-kpi-icon"
          style={{ background: `${accent}1A`, color: accent }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>{icon}</span>
        </span>
      </div>
      <div className="mt-2 tabular-nums">{value}</div>
      <div
        className="mt-1 text-[11px] truncate"
        style={{ color: captionTone === 'warn' ? '#fbbf24' : 'var(--text-muted)' }}
      >
        {caption}
      </div>
    </Tag>
  );
}

// ─── Scoped CCMS-Native Styles ────────────────────────────────────────────────

const saStyles = `
.sa-root {
  background-color: var(--bg-base);
  color: var(--text-primary);
}

/* Lock screen */
.sa-lock-card {
  width: 100%;
  max-width: 430px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-top: 1px solid rgba(0, 194, 255, 0.32);
  border-radius: 20px;
  padding: 28px 24px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.sa-lock-head {
  display: flex;
  align-items: center;
  gap: 14px;
}

.sa-lock-logo-wrap {
  width: 52px;
  height: 52px;
  border-radius: 14px;
  background: var(--bg-base);
  border: 1px solid rgba(0, 194, 255, 0.3);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  box-shadow: 0 0 20px rgba(0, 194, 255, 0.14);
}

.sa-alert-err {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-radius: 11px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.3);
  color: #fca5a5;
  font-size: 13px;
}

/* Header */
.sa-header {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(17, 17, 17, 0.9);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border-default);
}

.sa-header-inner {
  max-width: 1560px;
  margin: 0 auto;
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.sa-brand-badge {
  width: 38px;
  height: 38px;
  border-radius: 11px;
  background: var(--bg-base);
  border: 1px solid rgba(0, 194, 255, 0.3);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.sa-chip-cyan {
  font-size: 10px;
  font-weight: 800;
  letter-spacing: 0.08em;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(0, 194, 255, 0.12);
  color: var(--accent-cyan);
  border: 1px solid rgba(0, 194, 255, 0.28);
}

.sa-nav-pills {
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
}

.sa-nav-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 8px 14px;
  border-radius: 9px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  transition: all 0.2s;
}

.sa-nav-pill:hover {
  color: var(--text-primary);
  background: rgba(255, 255, 255, 0.04);
}

.sa-nav-pill.is-active {
  background: #0066CC;
  color: #ffffff;
  box-shadow: 0 2px 14px rgba(0, 102, 204, 0.38);
}

.sa-nav-count {
  font-size: 11px;
  font-weight: 700;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
}

/* Mobile Nav */
.sa-mobile-nav {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
  padding: 0 12px 10px;
}

.sa-mobile-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 40px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-secondary);
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  transition: all 0.2s;
}

.sa-mobile-tab.is-active {
  background: #0066CC;
  color: #ffffff;
  border-color: rgba(0, 194, 255, 0.45);
}

/* Buttons */
.sa-primary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 44px;
  padding: 10px 18px;
  border-radius: 11px;
  background: linear-gradient(135deg, #0077e6 0%, #005bb5 100%);
  color: #ffffff;
  font-size: 13.5px;
  font-weight: 700;
  box-shadow: 0 4px 18px rgba(0, 102, 204, 0.35);
  transition: filter 0.15s, transform 0.15s;
}

.sa-primary-btn:hover:not(:disabled) {
  filter: brightness(1.08);
  transform: translateY(-1px);
}

.sa-primary-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.sa-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-default);
  color: var(--text-secondary);
  transition: all 0.15s;
}

.sa-icon-btn:hover {
  color: var(--text-primary);
  border-color: var(--border-glow);
}

.sa-lock-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 12px;
  border-radius: 10px;
  background: rgba(239, 68, 68, 0.1);
  border: 1px solid rgba(239, 68, 68, 0.28);
  color: #f87171;
  transition: background 0.15s;
}

.sa-lock-btn:hover {
  background: rgba(239, 68, 68, 0.2);
}

.sa-ghost-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 42px;
  padding: 0 14px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-default);
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 600;
  white-space: nowrap;
  transition: all 0.15s;
}

.sa-ghost-btn:hover,
.sa-ghost-btn.is-active {
  color: var(--accent-cyan);
  border-color: rgba(0, 194, 255, 0.4);
  background: rgba(0, 194, 255, 0.08);
}

.sa-danger-soft-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 40px;
  border-radius: 9px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.28);
  color: #f87171;
  font-size: 12px;
  font-weight: 700;
}

/* Panels & Cards */
.sa-panel {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 16px;
  box-shadow: var(--shadow-card);
}

.sa-subcard {
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  border-radius: 13px;
  padding: 14px;
}

.sa-section-icon {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* KPI Cards */
.sa-kpi-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 15px;
  padding: 14px 16px;
  transition: border-color 0.2s, transform 0.15s, background 0.2s;
  width: 100%;
}

.sa-kpi-card:hover {
  border-color: var(--border-glow);
  background: var(--bg-elevated);
}

.sa-kpi-card.is-active {
  background: var(--bg-elevated);
  box-shadow: 0 0 0 1px rgba(0, 194, 255, 0.2);
}

.sa-kpi-icon {
  width: 32px;
  height: 32px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* Quick Filter Chips */
.sa-no-scrollbar::-webkit-scrollbar { display: none; }
.sa-no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }

.sa-filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  color: var(--text-secondary);
  transition: all 0.15s;
}

.sa-filter-chip:hover {
  color: var(--text-primary);
  border-color: rgba(255, 255, 255, 0.22);
}

.sa-filter-chip.is-active {
  background: rgba(0, 194, 255, 0.14);
  border-color: rgba(0, 194, 255, 0.45);
  color: #7dd3fc;
}

.sa-filter-count {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
}

.sa-filter-reset {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  color: #f87171;
  white-space: nowrap;
}

.sa-mini-label {
  display: block;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 5px;
}

.sa-field-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 6px;
}

/* Table */
.sa-table-head {
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-default);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 700;
}

.sa-table-row {
  border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  cursor: pointer;
  transition: background 0.15s;
}

.sa-table-row:hover {
  background: rgba(0, 194, 255, 0.04);
}

.sa-avatar {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: linear-gradient(135deg, rgba(0, 194, 255, 0.18), rgba(0, 102, 204, 0.25));
  border: 1px solid rgba(0, 194, 255, 0.28);
  color: #7dd3fc;
  font-weight: 800;
  font-size: 14px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.sa-tag-purple {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(139, 92, 246, 0.16);
  color: #c4b5fd;
  border: 1px solid rgba(139, 92, 246, 0.3);
}

.sa-tag-amber {
  font-size: 10px;
  font-weight: 700;
  padding: 1px 6px;
  border-radius: 6px;
  background: rgba(245, 158, 11, 0.16);
  color: #fbbf24;
  border: 1px solid rgba(245, 158, 11, 0.3);
}

.sa-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 700;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid transparent;
  white-space: nowrap;
}

.sa-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.sa-wa-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 7px;
  background: rgba(37, 211, 102, 0.14);
  border: 1px solid rgba(37, 211, 102, 0.32);
  color: #4ade80;
  font-size: 11px;
  font-weight: 700;
  transition: background 0.15s;
}

.sa-wa-pill:hover {
  background: rgba(37, 211, 102, 0.24);
}

.sa-manage-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 7px 12px;
  border-radius: 9px;
  background: rgba(0, 194, 255, 0.1);
  border: 1px solid rgba(0, 194, 255, 0.28);
  color: #7dd3fc;
  font-size: 12px;
  font-weight: 700;
  transition: all 0.15s;
}

.sa-manage-btn:hover {
  background: rgba(0, 194, 255, 0.2);
}

/* Mobile Tenant Card */
.sa-mobile-card {
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  border-radius: 14px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  cursor: pointer;
  transition: border-color 0.2s;
}

.sa-mobile-card:active {
  border-color: var(--border-glow);
}

.sa-mobile-meta-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.sa-mobile-k {
  display: block;
  font-size: 10.5px;
  color: var(--text-muted);
  margin-bottom: 2px;
}

.sa-wa-mobile-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 9px;
  background: rgba(37, 211, 102, 0.14);
  border: 1px solid rgba(37, 211, 102, 0.35);
  color: #4ade80;
  font-size: 12px;
  font-weight: 700;
  font-family: 'JetBrains Mono', monospace;
}

/* Toggle Row */
.sa-toggle-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px;
  border-radius: 12px;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  cursor: pointer;
}

.sa-checkbox {
  width: 18px;
  height: 18px;
  margin-top: 2px;
  accent-color: var(--accent-cyan);
  flex-shrink: 0;
}

/* Drawer */
.sa-drawer {
  width: 100%;
  max-width: 820px;
  height: 100%;
  background: var(--bg-surface);
  border-inline-start: 1px solid var(--border-default);
  display: flex;
  flex-direction: column;
  box-shadow: -20px 0 60px rgba(0, 0, 0, 0.65);
}

.sa-drawer-head {
  padding: 16px 20px;
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-default);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.sa-wa-cta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 38px;
  padding: 0 14px;
  border-radius: 10px;
  background: #25D366;
  color: #052e16;
  font-size: 12.5px;
  font-weight: 800;
}

.sa-usage-box {
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  border-radius: 11px;
  padding: 10px 8px;
  text-align: center;
}

.sa-drawer-tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
  padding: 4px;
  border-radius: 12px;
  background: var(--bg-base);
  border: 1px solid var(--border-default);
}

.sa-drawer-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 9px 10px;
  border-radius: 9px;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-secondary);
  transition: all 0.15s;
}

.sa-drawer-tab.is-active {
  background: #0066CC;
  color: #ffffff;
}

.sa-action-card {
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  border-radius: 14px;
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sa-action-submit {
  width: 100%;
  min-height: 40px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 800;
  transition: filter 0.15s;
}
.sa-action-submit:hover:not(:disabled) { filter: brightness(1.08); }
.sa-action-submit:disabled { opacity: 0.5; cursor: not-allowed; }
.sa-action-submit.green { background: #22C55E; color: #052e16; }
.sa-action-submit.cyan { background: #0066CC; color: #ffffff; }
.sa-action-submit.red { background: #EF4444; color: #ffffff; }

.sa-timeline-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 11px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
}

.sa-timeline-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  margin-top: 5px;
  flex-shrink: 0;
}

.sa-meta-pre {
  margin-top: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--bg-base);
  border: 1px solid rgba(255, 255, 255, 0.06);
  font-size: 10.5px;
  color: var(--text-secondary);
  overflow-x: auto;
}

.sa-history-item {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
}

/* Toast */
.sa-toast {
  position: fixed;
  bottom: calc(20px + var(--safe-bottom, 0px));
  left: 20px;
  z-index: 60;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 12px 16px;
  border-radius: 12px;
  font-size: 13px;
  font-weight: 700;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
}

.sa-toast.ok {
  background: #062816;
  border: 1px solid rgba(34, 197, 94, 0.45);
  color: #86efac;
}

.sa-toast.err {
  background: #2b0a0d;
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fca5a5;
}
`;
