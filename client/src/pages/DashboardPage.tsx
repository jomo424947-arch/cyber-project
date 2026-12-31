import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { StatCard } from '../components/StatCard';
import { Table } from '../components/ui/Table';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { EmptyState } from '../components/ui/EmptyState';
import { StatusBadge } from '../components/StatusBadge';
import { SessionOrdersRow } from '../components/SessionOrdersRow';
import { EndSessionModal, TransferSessionModal } from '../components/SessionModals';
import { LiveSessionTimer } from '../components/LiveSessionTimer';
import { useAsync } from '../hooks/useAsync';
import { usePolling } from '../hooks/usePolling';
import { useKitchenEvents } from '../hooks/useKitchenEvents';
import { useIsMobile } from '../hooks/useIsMobile';
import { useToast } from '../context/ToastContext';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { formatCurrency, formatDateTime } from '../utils/format';
import { AddCafeModal } from '../components/AddCafeModal';
import { NewYearGreetingBanner } from '../components/NewYearGreetingBanner';
import { StartShiftModal, CloseShiftModal, ExpenseModal, ShiftDetailsModal } from '../components/ShiftModals';
import type { Session } from '../types';

export default function DashboardPage() {
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const { toast } = useToast();
  const { t, language, isRtl } = useLanguage();
  const { isAdmin } = useAuth();
  const [cafeTarget, setCafeTarget] = useState<Session | null>(null);
  const [endTarget, setEndTarget] = useState<Session | null>(null);
  const [transferTarget, setTransferTarget] = useState<Session | null>(null);
  const [syncing, setSyncing] = useState(false);

  // Shift Modals state
  const [showStartShiftModal, setShowStartShiftModal] = useState(false);
  const [showCloseShiftModal, setShowCloseShiftModal] = useState(false);
  const [showExpenseModal, setShowExpenseModal] = useState(false);
  const [showDetailsModal, setShowDetailsModal] = useState(false);

  const handlePause = async (session: Session) => {
    try {
      await dataService.pauseSession(session.id);
      toast(language === 'ar' ? 'تم تعليق الجلسة' : 'Session paused', 'success');
      refetch();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not pause session'), 'error');
    }
  };

  const handleResume = async (session: Session) => {
    try {
      await dataService.resumeSession(session.id);
      toast(language === 'ar' ? 'تم استئناف الجلسة' : 'Session resumed', 'success');
      refetch();
    } catch (err) {
      toast(apiErrorMessage(err, 'Could not resume session'), 'error');
    }
  };

  const handleRefresh = async () => {
    setSyncing(true);
    try {
      if (dataService.syncCloud) {
        const syncRes = await dataService.syncCloud();
        if (syncRes && syncRes.success === false && !syncRes.disabled) {
          toast(
            syncRes.message ||
              (language === 'ar'
                ? 'تعذرت المزامنة مع السحابة حالياً، تم عرض البيانات المحلية.'
                : 'Cloud sync failed, showing local data.'),
            'error'
          );
        } else if (syncRes && syncRes.failedPush && syncRes.failedPush > 0) {
          toast(
            language === 'ar'
              ? `تمت المزامنة مع وجود ${syncRes.failedPush} سجل قيد إعادة المحاولة.`
              : `Synced with ${syncRes.failedPush} item(s) pending retry.`,
            'info'
          );
        }
      }
    } catch (e) {
      // ignore network error, still refetch local state
    }
    await refetch();
    setSyncing(false);
  };

  // Fetch everything in parallel via a single async wrapper.
  // Skip fetching the entire historical invoices table on every 15s poll:
  // Admins get accurate today revenue from revenueReport(); only fetch today's paid invoices as a lightweight fallback.
  const { data, loading, error, refetch } = useAsync(async () => {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayStartIso = todayStart.toISOString();

    const [devices, sessions, reservations, revReport, activeShift, cafeTables, openKitchenOrders] = await Promise.all([
      dataService.listDevices(),
      dataService.listSessions('active'),
      dataService.listReservations('pending'),
      isAdmin ? dataService.revenueReport({ scope: 'today' }).catch(() => null) : Promise.resolve(null),
      dataService.getActiveShift().catch(() => null),
      dataService.listCafeTables().catch(() => []),
      dataService.listKitchenOrders({ status: 'active' }).catch(() => []),
    ]);

    const invoices = revReport?.totals
      ? []
      : await dataService.listInvoices('paid', { since: todayStartIso, limit: 250 }).catch(() => []);

    return {
      devices,
      sessions,
      invoices,
      reservations,
      revReport,
      activeShift,
      cafeTables: cafeTables || [],
      openKitchenOrders: openKitchenOrders || [],
    };
  }, [isAdmin]);

  // Single 15s poller + live debounced SSE push (no duplicate fallback timer or duplicate visibility listeners)
  usePolling(refetch, 15000);
  useKitchenEvents({
    enabled: true,
    onRefresh: refetch,
    enableFallbackPolling: false,
    enableVisibilityRefresh: false,
  });

  const stats = useMemo(() => {
    if (!data) return {
      active: 0,
      available: 0,
      occupiedTables: 0,
      totalTables: 0,
      availableTables: 0,
      tableOrdersTotal: 0,
      revenue: 0,
      deviceRevenue: 0,
      cafeRevenue: 0,
      pending: 0,
    };

    // Filter gaming devices vs table backing devices
    const gamingDevices = data.devices.filter((d) => (d as any).type !== 'table');
    const activeGamingSessions = data.sessions.filter((s) => (s.device as any)?.type !== 'table');
    const availableGamingDevices = gamingDevices.filter((d) => d.status === 'available').length;

    // Cafe Tables stats
    const tables = data.cafeTables || [];
    const totalTables = tables.length;
    const occupiedTables = tables.filter((t) => t.device?.status === 'in_use' || !!t.active_session).length;
    const availableTables = Math.max(0, totalTables - occupiedTables);
    const tableOrdersTotal = tables.reduce((sum, t) => sum + Number(t.active_session?.current_orders_total || 0), 0);

    let cafeRevenue = 0;
    let deviceRevenue = 0;
    let revenue = 0;

    if (data.revReport?.totals) {
      cafeRevenue = Number(data.revReport.totals.today_cafe || 0);
      deviceRevenue = Number(data.revReport.totals.today_device || 0);
      revenue = Number(data.revReport.totals.today ?? (deviceRevenue + cafeRevenue));
    } else {
      // Fallback for offline/local if report endpoint fails: calculate strictly from today's paid invoices
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);

      const invoiceRevenue = (data.invoices || [])
        .filter((i) => i.paid && i.paid_at && new Date(i.paid_at) >= todayStart)
        .reduce((sum, i) => sum + Number(i.amount || 0), 0);

      deviceRevenue = invoiceRevenue;
      cafeRevenue = 0;
      revenue = invoiceRevenue;
    }

    const pending = (data.reservations || []).filter((r) => r.status === 'pending').length;
    return {
      active: activeGamingSessions.length,
      available: availableGamingDevices,
      occupiedTables,
      totalTables,
      availableTables,
      tableOrdersTotal,
      revenue: Math.round(revenue * 100) / 100,
      deviceRevenue: Math.round(deviceRevenue * 100) / 100,
      cafeRevenue: Math.round(cafeRevenue * 100) / 100,
      pending,
    };
  }, [data]);

  if (loading) {
    return (
      <Layout title={t('dashboard_title')} subtitle={t('dashboard_subtitle')}>
        <LoadingSpinner label={t('loading')} />
      </Layout>
    );
  }

  if (error || !data) {
    return (
      <Layout title={t('dashboard_title')} subtitle={t('dashboard_subtitle')}>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '80px 24px',
            gap: '16px',
            textAlign: 'center',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '40px', color: 'var(--accent-red)' }}>
            warning
          </span>
          <h2 style={{ fontSize: '20px', fontWeight: 600, color: 'var(--text-primary)', margin: 0, fontFamily: 'Space Grotesk, sans-serif' }}>
            {t('failed_load_dashboard')}
          </h2>
          <p style={{ fontSize: '14px', color: 'var(--text-secondary)', maxWidth: '480px', margin: 0 }}>
            {error ?? 'An unexpected error occurred.'}
          </p>
          <button className="ccms-btn ccms-btn-primary" onClick={refetch} style={{ marginTop: '8px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>refresh</span>
            {t('try_again')}
          </button>
        </div>
      </Layout>
    );
  }

  const activeSessions = data.sessions;

  return (
    <Layout
      title=""
      subtitle=""
      currentShift={data.activeShift}
      actions={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: isMobile ? '8px' : '10px',
            flexWrap: 'wrap',
            width: isMobile ? '100%' : 'auto',
            maxWidth: '100%',
          }}
        >
          {data.activeShift ? (
            <>
              <button
                className="ccms-btn ccms-btn-ghost"
                onClick={() => setShowExpenseModal(true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  minHeight: '38px',
                  padding: '8px 12px',
                  fontSize: '12px',
                  flex: isMobile ? '1 1 calc(50% - 4px)' : 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px', color: 'var(--accent-red)' }}>receipt_long</span>
                <span>{language === 'ar' ? 'تسجيل مصروف' : 'Expense'}</span>
              </button>
              <button
                className="ccms-btn ccms-btn-danger"
                onClick={() => setShowCloseShiftModal(true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '6px',
                  minHeight: '38px',
                  padding: '8px 12px',
                  fontSize: '12px',
                  fontWeight: 600,
                  flex: isMobile ? '1 1 calc(50% - 4px)' : 'none',
                  whiteSpace: 'nowrap',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>lock_clock</span>
                <span>{language === 'ar' ? 'إغلاق الوردية' : 'End Shift'}</span>
              </button>
            </>
          ) : (
            <button
              onClick={() => setShowStartShiftModal(true)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                background: '#0066FF',
                color: '#FFFFFF',
                border: 'none',
                borderRadius: '8px',
                padding: '8px 16px',
                fontSize: '13px',
                fontWeight: 700,
                fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                cursor: 'pointer',
                boxShadow: '0 2px 10px rgba(0, 102, 255, 0.3)',
                transition: 'all 0.2s ease',
                flex: isMobile ? '1 1 100%' : 'none',
                minHeight: '38px',
                whiteSpace: 'nowrap',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = '#0052CC')}
              onMouseLeave={(e) => (e.currentTarget.style.background = '#0066FF')}
            >
              <span style={{ fontSize: '16px', fontWeight: 900, lineHeight: 1 }}>+</span>
              <span>{language === 'ar' ? 'بدء وردية جديدة' : 'Start Shift'}</span>
            </button>
          )}

          <button
            className="ccms-btn ccms-btn-ghost"
            onClick={() => setShowDetailsModal(true)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              minHeight: '38px',
              padding: '8px 12px',
              fontSize: '12px',
              fontWeight: 600,
              color: 'var(--accent-cyan)',
              border: '1px solid rgba(0, 194, 255, 0.3)',
              background: 'rgba(0, 194, 255, 0.08)',
              fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
              cursor: 'pointer',
              flex: isMobile ? '1 1 calc(50% - 4px)' : 'none',
              whiteSpace: 'nowrap',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>analytics</span>
            <span>{language === 'ar' ? 'تفاصيل الوردية' : 'Shift Details'}</span>
          </button>

          <button
            className="ccms-btn ccms-btn-ghost"
            onClick={handleRefresh}
            disabled={syncing}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              minHeight: '38px',
              padding: '8px 12px',
              fontSize: '12px',
              flex: isMobile ? '1 1 calc(50% - 4px)' : 'none',
              whiteSpace: 'nowrap',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '16px', animation: syncing ? 'spin 1s linear infinite' : 'none' }}>sync</span>
            <span>{language === 'ar' ? (syncing ? 'مزامنة...' : 'تحديث') : (syncing ? 'Syncing…' : 'Refresh')}</span>
          </button>
        </div>
      }
    >
      {/* Subtle, dismissible New Year 2027 greeting (Jan 1 only, Cairo time) */}
      <NewYearGreetingBanner />

      {/* Shift Alert Banner if no active shift */}
      {!data.activeShift && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            padding: '14px 20px',
            marginBottom: '20px',
            borderRadius: '12px',
            background: 'linear-gradient(135deg, rgba(234, 179, 8, 0.12) 0%, rgba(234, 179, 8, 0.05) 100%)',
            border: '1px solid rgba(234, 179, 8, 0.35)',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '26px', color: 'var(--accent-yellow)' }}>
            warning_amber
          </span>
          <div>
            <strong style={{ fontSize: '14px', color: 'var(--text-primary)', display: 'block' }}>
              {language === 'ar' ? 'لا توجد وردية عمل مفتوحة حالياً' : 'No Active Work Shift'}
            </strong>
            <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
              {language === 'ar'
                ? 'لبدء تسجيل فواتير اللعب وحركة النقدية بالدرج، اضغط على زر بدء الوردية.'
                : 'Start a work shift to log cashier revenue and register receipts.'}
            </span>
          </div>
        </div>
      )}
      {/* Stat cards */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', marginBottom: '20px' }}>
        {/* Row 1: Operations (Gaming Active, Available PCs, Cafe Tables) */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: stats.totalTables > 0 
              ? 'repeat(auto-fit, minmax(260px, 1fr))' 
              : 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: '14px',
          }}
        >
          <StatCard
            index={0}
            icon="history_toggle_off"
            label={t('active_sessions_title')}
            value={stats.active}
            accent="var(--accent-red)"
            hint={language === 'ar' ? 'أجهزة تعمل الآن' : 'PCs in session'}
            onClick={() => navigate('/sessions')}
          />
          <StatCard
            index={1}
            icon="devices"
            label={language === 'ar' ? 'الأجهزة المتاحة' : 'Available PCs'}
            value={stats.available}
            accent="var(--accent-green)"
            hint={language === 'ar' ? 'جاهزة للبدء' : 'Ready to start'}
            onClick={() => navigate('/devices')}
          />
          {stats.totalTables > 0 && (
            <StatCard
              index={2}
              icon="table_restaurant"
              label={language === 'ar' ? 'طاولات الكافيه' : 'Café Tables'}
              value={`${stats.occupiedTables} / ${stats.totalTables}`}
              accent="var(--accent-cyan)"
              hint={
                language === 'ar'
                  ? `${stats.availableTables} متاحة · ${stats.occupiedTables} مشغولة`
                  : `${stats.availableTables} free · ${stats.occupiedTables} in use`
              }
              onClick={() => navigate('/cafe-tables')}
            />
          )}
        </div>

        {/* Row 2: Financial Breakdown (3 Cards) */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '14px',
          }}
        >
          <StatCard index={3} icon="sports_esports" label={language === 'ar' ? 'أرباح الأجهزة اليوم' : 'Device Revenue Today'} value={formatCurrency(stats.deviceRevenue)} accent="#8b5cf6" />
          <StatCard index={4} icon="local_cafe" label={language === 'ar' ? 'أرباح الكافيه اليوم' : 'Café Revenue Today'} value={formatCurrency(stats.cafeRevenue)} accent="#ffaa00" />
          <StatCard index={5} icon="payments" label={language === 'ar' ? 'إجمالي أرباح اليوم' : 'Total Revenue Today'} value={formatCurrency(stats.revenue)} accent="var(--accent-cyan)" />
        </div>
      </div>

      {/* Active sessions */}
      <div className="ccms-card" style={{ padding: '0', overflow: 'hidden' }}>
        <div
          style={{
            padding: '20px 24px',
            borderBottom: '1px solid var(--border-default)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div>
            <h2 style={{ fontFamily: 'Space Grotesk, sans-serif', fontSize: '18px', fontWeight: 600, color: 'var(--text-primary)', margin: 0 }}>
              {t('active_sessions_title')}
            </h2>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', marginTop: '4px', margin: 0 }}>
              {activeSessions.length} {language === 'ar' ? 'جلسة تعمل الآن' : `session${activeSessions.length === 1 ? '' : 's'} running now`}
            </p>
          </div>
          <button
            className="ccms-btn ccms-btn-ghost"
            style={{ fontSize: '12px', padding: '8px 16px', minHeight: '36px' }}
            onClick={() => navigate('/sessions')}
          >
            {language === 'ar' ? 'عرض الكل ←' : 'View all →'}
          </button>
        </div>

        {activeSessions.length === 0 ? (
          <EmptyState
            icon="sports_esports"
            title={language === 'ar' ? 'لا توجد جلسات نشطة' : 'No active sessions'}
            description={language === 'ar' ? 'ابدأ جلسة من صفحة الأجهزة لرؤيتها هنا.' : 'Start a session from the Devices page to see it here.'}
          />
        ) : (
          <Table
            columns={[
              {
                key: 'device',
                header: language === 'ar' ? 'الجهاز / الطاولة' : 'Device / Table',
                render: (s) => {
                  const linkedTable = data?.cafeTables?.find(
                    (t) => (s.device?.id && t.device_id === s.device?.id) || t.active_session?.id === s.id
                  );
                  const isTable = (s.device as any)?.type === 'table' || Boolean(linkedTable);
                  const rawName = linkedTable?.table_number || s.device?.name || '—';
                  let displayName = rawName;
                  if (isTable && rawName !== '—') {
                    const trimmed = rawName.trim();
                    const prefix = language === 'ar' ? 'طاولة' : 'Table';
                    displayName = trimmed.toLowerCase().startsWith('table') || trimmed.startsWith('طاولة')
                      ? trimmed
                      : `${prefix} ${trimmed}`;
                  }

                  const openOrders = (data?.openKitchenOrders ?? []).filter((o) => o.session_id === s.id);
                  const readyCount = openOrders.filter((o) => o.status === 'ready').length;
                  const prepCount = openOrders.length - readyCount;

                  return (
                    <span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                      {isTable ? (
                        <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--accent-cyan)' }}>table_restaurant</span>
                      ) : (
                        <span className="material-symbols-outlined" style={{ fontSize: '18px', color: 'var(--accent-green)' }}>sports_esports</span>
                      )}
                      <span>{displayName}</span>
                      {readyCount > 0 && (
                        <span
                          style={{
                            fontSize: '10px',
                            fontWeight: 800,
                            padding: '2px 7px',
                            borderRadius: '999px',
                            background: 'rgba(34, 197, 94, 0.18)',
                            color: '#4ADE80',
                            border: '1px solid rgba(34, 197, 94, 0.4)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '12px' }}>notifications_active</span>
                          {readyCount} {language === 'ar' ? 'جاهز' : 'Ready'}
                        </span>
                      )}
                      {prepCount > 0 && (
                        <span
                          style={{
                            fontSize: '10px',
                            fontWeight: 700,
                            padding: '2px 7px',
                            borderRadius: '999px',
                            background: 'rgba(255, 122, 0, 0.16)',
                            color: 'var(--accent-orange)',
                            border: '1px solid rgba(255, 122, 0, 0.35)',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '12px' }}>skillet</span>
                          {prepCount} {language === 'ar' ? 'في المطبخ' : 'Kitchen'}
                        </span>
                      )}
                    </span>
                  );
                },
              },
              {
                key: 'customer',
                header: language === 'ar' ? 'العميل' : 'Customer',
                render: (s) => (
                  s.customer?.name && s.customer.name !== 'Walk-in'
                    ? s.customer.name
                    : s.customer?.username && !s.customer.username.startsWith('walkin_')
                      ? `@${s.customer.username}`
                      : (language === 'ar' ? 'عميل بدون حساب' : 'Walk-in')
                ),
              },
              {
                key: 'started',
                header: language === 'ar' ? 'البدء' : 'Started',
                render: (s) => formatDateTime(s.started_at),
              },
              {
                key: 'elapsed',
                header: language === 'ar' ? 'الوقت المنقضي' : 'Elapsed',
                render: (s) => <LiveSessionTimer session={s} language={language} mode="elapsed" />,
              },
              {
                key: 'rate',
                header: language === 'ar' ? 'السعر / التكلفة' : 'Rate / Cost',
                align: 'right',
                render: (s) => {
                  const linkedTable = data?.cafeTables?.find(
                    (t) => (s.device?.id && t.device_id === s.device?.id) || t.active_session?.id === s.id
                  );
                  const isTable = (s.device as any)?.type === 'table' || Boolean(linkedTable);

                  if (isTable) {
                    const ordersTotal = Number(linkedTable?.active_session?.current_orders_total || 0);

                    return (
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: isRtl ? 'flex-end' : 'flex-start', gap: '2px' }}>
                        <span style={{
                          fontFamily: 'JetBrains Mono, monospace',
                          fontWeight: 700,
                          fontSize: '13px',
                          color: ordersTotal > 0 ? 'var(--accent-green)' : 'var(--text-secondary)',
                        }}>
                          {formatCurrency(ordersTotal)}
                        </span>
                        <span style={{ fontSize: '10px', color: 'var(--accent-cyan)', fontWeight: 600 }}>
                          {language === 'ar' ? 'استهلاك الطلبات' : 'Orders total'}
                        </span>
                      </div>
                    );
                  }
                  const rate = s.hourly_rate_override !== null
                    ? s.hourly_rate_override
                    : (s.play_mode === 'multiplayer' ? s.device?.hourly_rate_multi : s.device?.hourly_rate) ?? 0;
                  return (
                    <span style={{ fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-secondary)' }}>
                      {formatCurrency(rate)}/{language === 'ar' ? 'ساعة' : 'hr'}
                    </span>
                  );
                },
              },
              {
                key: 'status',
                header: language === 'ar' ? 'الحالة' : 'Status',
                align: 'right',
                render: (s) => s.device && <StatusBadge status="in_use" />,
              },
              {
                key: 'actions',
                header: language === 'ar' ? 'التحكم' : 'Actions',
                align: 'right',
                render: (s) => (
                  <div style={{ display: 'flex', gap: '6px', justifyContent: isMobile ? 'flex-start' : 'flex-end', alignItems: 'center', flexWrap: isMobile ? 'wrap' : 'nowrap', width: isMobile ? '100%' : 'auto' }}>
                    {/* Pause / Resume Button */}
                    {!s.is_paused ? (
                      <button
                        type="button"
                        className="ccms-btn ccms-btn-ghost"
                        style={{
                          padding: '4px 8px',
                          fontSize: '11px',
                          minHeight: '28px',
                          color: 'var(--accent-yellow)',
                          borderColor: 'rgba(245, 158, 11, 0.4)',
                          fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          whiteSpace: 'nowrap',
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePause(s);
                        }}
                        title={language === 'ar' ? 'تعليق الجلسة' : 'Pause Session'}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>pause</span>
                        <span>{language === 'ar' ? 'تعليق' : 'Pause'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ccms-btn ccms-btn-ghost"
                        style={{
                          padding: '4px 8px',
                          fontSize: '11px',
                          minHeight: '28px',
                          color: 'var(--accent-green)',
                          borderColor: 'rgba(34, 197, 94, 0.4)',
                          fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          whiteSpace: 'nowrap',
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleResume(s);
                        }}
                        title={language === 'ar' ? 'استئناف الجلسة' : 'Resume Session'}
                      >
                        <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>play_arrow</span>
                        <span>{language === 'ar' ? 'استئناف' : 'Resume'}</span>
                      </button>
                    )}

                    {/* Transfer Button */}
                    <button
                      type="button"
                      className="ccms-btn ccms-btn-ghost"
                      style={{
                        padding: '4px 8px',
                        fontSize: '11px',
                        minHeight: '28px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        borderColor: 'rgba(168, 85, 247, 0.4)',
                        color: 'var(--accent-purple)',
                        fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                        whiteSpace: 'nowrap',
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setTransferTarget(s);
                      }}
                      title={language === 'ar' ? 'تحويل لجهاز أو غرفة أخرى' : 'Transfer Session'}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>swap_horiz</span>
                      {language === 'ar' ? 'تحويل' : 'Transfer'}
                    </button>

                    {/* Add Cafe Button */}
                    <button
                      type="button"
                      className="ccms-btn ccms-btn-ghost"
                      style={{
                        padding: '4px 8px',
                        fontSize: '11px',
                        minHeight: '28px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        borderColor: 'var(--accent-cyan)',
                        color: 'var(--accent-cyan)',
                        fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                        whiteSpace: 'nowrap',
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCafeTarget(s);
                      }}
                      title={language === 'ar' ? 'إضافة طلب كافيه' : 'Add Café Item'}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>local_cafe</span>
                      {language === 'ar' ? 'مشروب +' : '+ Café'}
                    </button>

                    {/* End Session Button */}
                    <button
                      type="button"
                      disabled={s.is_paused}
                      className="ccms-btn ccms-btn-ghost"
                      style={{
                        padding: '4px 10px',
                        fontSize: '11px',
                        minHeight: '28px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        borderColor: 'rgba(239, 68, 68, 0.45)',
                        background: 'rgba(239, 68, 68, 0.14)',
                        color: 'var(--accent-red)',
                        fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                        fontWeight: 700,
                        whiteSpace: 'nowrap',
                        opacity: s.is_paused ? 0.5 : 1,
                        cursor: s.is_paused ? 'not-allowed' : 'pointer',
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (!s.is_paused) setEndTarget(s);
                      }}
                      title={s.is_paused ? (language === 'ar' ? 'استأنف الجلسة أولاً قبل الإنهاء' : 'Resume session before ending') : (language === 'ar' ? 'إنهاء الجلسة' : 'End Session')}
                    >
                      <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>stop_circle</span>
                      {language === 'ar' ? 'إنهاء' : 'End'}
                    </button>
                  </div>
                ),
              },
            ]}
            data={activeSessions}
            rowKey={(s) => s.id}
            renderExpandedRow={(s, expanded) => (
              <SessionOrdersRow session={s} expanded={expanded} onEndSession={(s) => setEndTarget(s)} />
            )}
          />
        )}
      </div>
      {cafeTarget && (
        <AddCafeModal
          session={cafeTarget}
          onClose={() => setCafeTarget(null)}
          onDone={refetch}
        />
      )}
      {transferTarget && (
        <TransferSessionModal
          session={transferTarget}
          onClose={() => setTransferTarget(null)}
          onDone={() => {
            setTransferTarget(null);
            toast(language === 'ar' ? 'تم تحويل الجلسة بنجاح' : 'Session transferred successfully', 'success');
            refetch();
          }}
        />
      )}
      {endTarget && (
        <EndSessionModal
          session={endTarget}
          onClose={() => setEndTarget(null)}
          onDone={() => {
            setEndTarget(null);
            toast(language === 'ar' ? 'تم إنهاء الجلسة وحساب الفاتورة بنجاح' : 'Session ended successfully', 'success');
            refetch();
          }}
        />
      )}
      {/* Shift Modals */}
      <StartShiftModal
        open={showStartShiftModal}
        onClose={() => setShowStartShiftModal(false)}
        onStarted={() => {
          setShowStartShiftModal(false);
          refetch();
        }}
      />
      <CloseShiftModal
        open={showCloseShiftModal}
        shift={data?.activeShift || null}
        onClose={() => setShowCloseShiftModal(false)}
        onClosed={() => {
          setShowCloseShiftModal(false);
          refetch();
        }}
      />
      <ExpenseModal
        open={showExpenseModal}
        shift={data?.activeShift || null}
        onClose={() => setShowExpenseModal(false)}
        onAdded={() => {
          setShowExpenseModal(false);
          refetch();
        }}
      />
      <ShiftDetailsModal
        open={showDetailsModal}
        shift={data?.activeShift || null}
        onClose={() => setShowDetailsModal(false)}
      />
    </Layout>
  );
}
