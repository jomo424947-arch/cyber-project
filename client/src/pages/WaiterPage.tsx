import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { EmptyState } from '../components/ui/EmptyState';
import { OrderComposerModal } from '../components/waiter/OrderComposerModal';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { useToast } from '../context/ToastContext';
import { useKitchenEvents, type KitchenStreamEvent } from '../hooks/useKitchenEvents';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { formatCurrency } from '../utils/format';
import {
  flashDocumentTitle,
  loadKitchenSettings,
  playCancelChime,
  playOrderReadyChime,
  saveKitchenSettings,
  triggerVibration,
  unlockAudio,
} from '../utils/notify';
import type { KitchenOrder, WaiterActiveSession } from '../types';

function formatElapsedShort(iso: string, nowMs: number, ar: boolean): string {
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  const mins = Math.floor(diffSec / 60);
  const hrs = Math.floor(mins / 60);
  if (hrs > 0) return ar ? `${hrs} س ${mins % 60} د` : `${hrs}h ${mins % 60}m`;
  if (mins > 0) return ar ? `${mins} د` : `${mins}m`;
  return ar ? 'الآن' : 'Just now';
}

export default function WaiterPage() {
  const { user, isStaffOrAdmin, logout } = useAuth();
  const { language, isRtl, setLanguage } = useLanguage();
  const toggleLanguage = () => setLanguage(language === 'ar' ? 'en' : 'ar');
  const { systemName } = useSystemSettings();
  const { toast } = useToast();
  const navigate = useNavigate();

  const [locationFilter, setLocationFilter] = useState<'all' | 'room' | 'table' | 'device'>('all');
  const [search, setSearch] = useState('');
  const [orderScope, setOrderScope] = useState<'mine' | 'all'>('mine');
  const [showHistory, setShowHistory] = useState(false);
  const [isWide, setIsWide] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 960 : true
  );
  const ordersPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 960px)');
    const onChange = (e: MediaQueryListEvent) => setIsWide(e.matches);
    setIsWide(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const scrollToOrders = () => {
    ordersPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const [sessions, setSessions] = useState<WaiterActiveSession[]>([]);
  const [orders, setOrders] = useState<KitchenOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [composerSession, setComposerSession] = useState<WaiterActiveSession | null>(null);
  const [confirmDeliverOrder, setConfirmDeliverOrder] = useState<KitchenOrder | null>(null);
  const [confirmCancelOrder, setConfirmCancelOrder] = useState<KitchenOrder | null>(null);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);

  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => loadKitchenSettings().soundEnabled);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const soundEnabledRef = useRef(soundEnabled);
  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  // Tick elapsed timers every 15s
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 15000);
    return () => window.clearInterval(id);
  }, []);

  // Unlock Web Audio on first user interaction
  useEffect(() => {
    const handleFirstTouch = () => {
      unlockAudio();
      window.removeEventListener('pointerdown', handleFirstTouch);
    };
    window.addEventListener('pointerdown', handleFirstTouch);
    return () => window.removeEventListener('pointerdown', handleFirstTouch);
  }, []);

  const fetchAll = useCallback(async () => {
    try {
      const [sessData, ordersData] = await Promise.all([
        dataService.listWaiterActiveSessions(),
        dataService.listKitchenOrders({ status: 'all', scope: orderScope }),
      ]);
      setSessions(sessData);
      setOrders(ordersData);
    } catch (err) {
      console.warn('[WaiterPage] refresh failed:', err);
    } finally {
      setLoading(false);
    }
  }, [orderScope]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  // Track already-alerted ready order IDs to avoid duplicate chimes on polling + SSE
  const alertedReadyIdsRef = useRef<Set<string>>(new Set());

  const handleStreamEvent = useCallback(
    (evt: KitchenStreamEvent) => {
      const payload = evt.payload || {};
      const isMine = !payload.created_by || payload.created_by === user?.id;

      if (evt.type === 'order.status_changed' && payload.status === 'ready' && (isMine || orderScope === 'all')) {
        if (payload.order_id) alertedReadyIdsRef.current.add(String(payload.order_id));
        const num = payload.order_number ?? '';
        const loc = payload.location_label ?? '';
        const msg =
          language === 'ar'
            ? `الطلب #${num} (${loc}) جاهز للاستلام الآن`
            : `Order #${num} (${loc}) is READY for pickup`;
        toast(msg, 'success');
        if (soundEnabledRef.current) {
          playOrderReadyChime();
        }
        triggerVibration([220, 100, 220, 100, 260]);
        flashDocumentTitle(`#${num} ${loc}`);
      } else if (evt.type === 'order.cancelled' && isMine) {
        const num = payload.order_number ?? '';
        const reason = payload.cancel_reason ? ` — ${payload.cancel_reason}` : '';
        toast(
          language === 'ar'
            ? `تم إلغاء الطلب #${num}${reason}`
            : `Order #${num} cancelled${reason}`,
          'error'
        );
        if (soundEnabledRef.current) {
          playCancelChime();
        }
      }
    },
    [language, orderScope, toast, user?.id]
  );

  const { connectionState } = useKitchenEvents({
    enabled: true,
    onEvent: handleStreamEvent,
    onRefresh: fetchAll,
    fallbackPollMs: 8000,
  });

  // Also alert if a newly ready order appears via fallback polling
  useEffect(() => {
    for (const o of orders) {
      if (o.status === 'ready' && !alertedReadyIdsRef.current.has(o.id)) {
        alertedReadyIdsRef.current.add(o.id);
        // Only chime if it became ready recently (within 2 minutes) to avoid blasting on initial page load
        const readyMs = o.ready_at ? new Date(o.ready_at).getTime() : 0;
        if (readyMs && Date.now() - readyMs < 120_000) {
          if (soundEnabledRef.current) playOrderReadyChime();
          triggerVibration([200, 100, 200]);
        }
      }
    }
  }, [orders]);

  // Repeat gentle chime every 2 minutes if a ready order sits undelivered
  const readyOrders = useMemo(() => orders.filter((o) => o.status === 'ready'), [orders]);
  useEffect(() => {
    if (readyOrders.length === 0) return;
    const id = window.setInterval(() => {
      if (soundEnabledRef.current) {
        playOrderReadyChime();
        triggerVibration([150, 80, 150]);
      }
    }, 120_000);
    return () => window.clearInterval(id);
  }, [readyOrders.length]);

  const activeKitchenOrders = useMemo(
    () => orders.filter((o) => o.status === 'pending' || o.status === 'preparing'),
    [orders]
  );
  const completedOrders = useMemo(
    () => orders.filter((o) => o.status === 'delivered' || o.status === 'cancelled'),
    [orders]
  );

  // Compact personal daily revenue counter for the logged-in waiter (delivered orders created today)
  const myTodayRevenue = useMemo(() => {
    let todayYmd: string;
    try {
      todayYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date(nowMs));
    } catch {
      const d = new Date(nowMs);
      todayYmd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    let total = 0;
    let count = 0;
    for (const o of orders) {
      if (o.status !== 'delivered') continue;
      if (user?.id && o.created_by !== user.id) continue;
      const orderDay = o.business_date || (o.delivered_at || o.created_at || '').slice(0, 10);
      if (orderDay && orderDay !== todayYmd) continue;
      total += Number(o.total_amount || 0);
      count += 1;
    }
    return { total, count };
  }, [orders, user?.id, nowMs]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (locationFilter !== 'all' && s.location_type !== locationFilter) return false;
      if (!q) return true;
      return (
        s.location_label.toLowerCase().includes(q) ||
        (s.customer_name || '').toLowerCase().includes(q) ||
        s.device_name.toLowerCase().includes(q)
      );
    });
  }, [sessions, locationFilter, search]);

  const executeDeliver = async (order: KitchenOrder) => {
    setBusyOrderId(order.id);
    try {
      await dataService.deliverKitchenOrder(order.id);
      setConfirmDeliverOrder(null);
      toast(
        language === 'ar'
          ? `تم تسليم الطلب #${order.order_number} وإضافة ${formatCurrency(order.total_amount)} للفاتورة`
          : `Order #${order.order_number} delivered & added to invoice`,
        'success'
      );
      await fetchAll();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to deliver order'), 'error');
    } finally {
      setBusyOrderId(null);
    }
  };

  const executeCancelPending = async (order: KitchenOrder) => {
    setBusyOrderId(order.id);
    try {
      await dataService.cancelKitchenOrder(order.id, language === 'ar' ? 'إلغاء من الويتر' : 'Cancelled by waiter');
      setConfirmCancelOrder(null);
      toast(language === 'ar' ? `تم إلغاء الطلب #${order.order_number}` : `Order #${order.order_number} cancelled`, 'info');
      await fetchAll();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to cancel order'), 'error');
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleToggleSound = () => {
    unlockAudio();
    const next = !soundEnabled;
    setSoundEnabled(next);
    saveKitchenSettings({ soundEnabled: next });
    if (next) playOrderReadyChime();
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  const connColor =
    connectionState === 'live' ? '#22C55E' : connectionState === 'polling' ? '#F59E0B' : '#EF4444';
  const connLabel =
    connectionState === 'live'
      ? (language === 'ar' ? 'مباشر' : 'Live')
      : connectionState === 'polling'
        ? (language === 'ar' ? 'تحديث تلقائي' : 'Auto-Sync')
        : (language === 'ar' ? 'منقطع' : 'Offline');

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg-base)',
        color: 'var(--text-primary)',
        display: 'flex',
        flexDirection: 'column',
        direction: isRtl ? 'rtl' : 'ltr',
      }}
    >
      {/* Top Header */}
      <header
        style={{
          position: 'sticky',
          top: 0,
          zIndex: 50,
          background: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-default)',
          padding: '12px 16px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: 'rgba(34, 197, 94, 0.14)',
              border: '1px solid rgba(34, 197, 94, 0.35)',
              color: 'var(--accent-green)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>room_service</span>
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '15px', fontWeight: 800, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>{systemName || 'CCMS'}</span>
              <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: 'rgba(34, 197, 94, 0.14)', color: 'var(--accent-green)' }}>
                {language === 'ar' ? 'شاشة الويتر' : 'Waiter'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>{user?.full_name || user?.email}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', color: connColor, fontWeight: 700 }}>
                <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: connColor, display: 'inline-block' }} />
                {connLabel}
              </span>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          {/* Compact Personal Today Revenue Pill */}
          <div
            title={
              language === 'ar'
                ? `إجمالي إيراد طلباتك المُسلّمة اليوم (${myTodayRevenue.count} طلب)`
                : `Your delivered orders revenue today (${myTodayRevenue.count} orders)`
            }
            style={{
              height: '38px',
              padding: '0 11px',
              borderRadius: '10px',
              border: '1px solid rgba(34, 197, 94, 0.35)',
              background: 'rgba(34, 197, 94, 0.1)',
              color: '#4ADE80',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '12px',
              fontWeight: 700,
              whiteSpace: 'nowrap',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>payments</span>
            <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>
              {language === 'ar' ? 'إيراد اليوم:' : 'Today:'}
            </span>
            <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 800, color: '#4ADE80' }}>
              {formatCurrency(myTodayRevenue.total)}
            </span>
          </div>

          {/* Ready Bell */}
          <button
            type="button"
            onClick={scrollToOrders}
            style={{
              position: 'relative',
              height: '38px',
              padding: '0 12px',
              borderRadius: '10px',
              border: readyOrders.length > 0 ? '1.5px solid #22C55E' : '1px solid var(--border-default)',
              background: readyOrders.length > 0 ? 'rgba(34, 197, 94, 0.18)' : 'var(--bg-elevated)',
              color: readyOrders.length > 0 ? '#22C55E' : 'var(--text-secondary)',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontWeight: 800,
              fontSize: '13px',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
              {readyOrders.length > 0 ? 'notifications_active' : 'notifications'}
            </span>
            {readyOrders.length > 0 && <span>{readyOrders.length}</span>}
          </button>

          {/* Sound Toggle */}
          <button
            type="button"
            onClick={handleToggleSound}
            title={soundEnabled ? (language === 'ar' ? 'كتم الصوت' : 'Mute sound') : (language === 'ar' ? 'تفعيل الصوت' : 'Enable sound')}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-elevated)',
              color: soundEnabled ? 'var(--accent-cyan)' : 'var(--text-muted)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
              {soundEnabled ? 'volume_up' : 'volume_off'}
            </span>
          </button>

          {/* Refresh */}
          <button
            type="button"
            onClick={fetchAll}
            title={language === 'ar' ? 'تحديث' : 'Refresh'}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>refresh</span>
          </button>

          {/* Language Toggle */}
          <button
            type="button"
            onClick={toggleLanguage}
            style={{
              height: '38px',
              padding: '0 10px',
              borderRadius: '10px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-elevated)',
              color: 'var(--text-secondary)',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {language === 'ar' ? 'EN' : 'عربي'}
          </button>

          {isStaffOrAdmin && (
            <button
              type="button"
              onClick={() => navigate('/dashboard')}
              title={language === 'ar' ? 'العودة للوحة التحكم' : 'Back to Dashboard'}
              style={{
                height: '38px',
                padding: '0 12px',
                borderRadius: '10px',
                border: '1px solid rgba(0, 194, 255, 0.35)',
                background: 'rgba(0, 194, 255, 0.1)',
                color: 'var(--accent-cyan)',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>dashboard</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleLogout}
            title={language === 'ar' ? 'تسجيل الخروج' : 'Logout'}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              background: 'rgba(239, 68, 68, 0.08)',
              color: 'var(--accent-red)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>logout</span>
          </button>
        </div>
      </header>

      {/* Sticky Ready-Orders Urgent Banner */}
      {readyOrders.length > 0 && (
        <div
          style={{
            background: 'linear-gradient(135deg, rgba(34, 197, 94, 0.22), rgba(16, 185, 129, 0.14))',
            borderBottom: '1px solid rgba(34, 197, 94, 0.45)',
            padding: '10px 16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontWeight: 700, fontSize: '14px', color: '#4ADE80' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>notifications_active</span>
            <span>
              {readyOrders.length === 1
                ? (language === 'ar'
                    ? `الطلب #${readyOrders[0].order_number} (${readyOrders[0].location_label}) جاهز للاستلام الآن!`
                    : `Order #${readyOrders[0].order_number} (${readyOrders[0].location_label}) is READY!`)
                : (language === 'ar'
                    ? `يوجد ${readyOrders.length} طلبات جاهزة للاستلام من المطبخ الآن!`
                    : `${readyOrders.length} orders are READY for pickup!`)}
            </span>
          </div>
          {readyOrders.length === 1 ? (
            <Button
              loading={busyOrderId === readyOrders[0].id}
              onClick={() => setConfirmDeliverOrder(readyOrders[0])}
              style={{
                background: '#22C55E',
                borderColor: '#16A34A',
                color: '#041309',
                fontWeight: 800,
                minHeight: '36px',
                padding: '0 16px',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>check_circle</span>
              {language === 'ar' ? 'تم التسليم' : 'Delivered'}
            </Button>
          ) : (
            <Button
              onClick={scrollToOrders}
              style={{
                background: '#22C55E',
                borderColor: '#16A34A',
                color: '#041309',
                fontWeight: 800,
                minHeight: '36px',
                padding: '0 16px',
              }}
            >
              {language === 'ar' ? 'عرض الطلبات الجاهزة' : 'View Ready Orders'}
            </Button>
          )}
        </div>
      )}

      {/* Unified Single-Page Split Workspace */}
      <main
        style={{
          flex: 1,
          padding: isWide ? '18px 20px' : '14px',
          maxWidth: '1600px',
          width: '100%',
          margin: '0 auto',
        }}
      >
        {loading ? (
          <LoadingSpinner label={language === 'ar' ? 'جاري التحميل...' : 'Loading...'} />
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: isWide ? 'minmax(0, 1.25fr) minmax(370px, 0.95fr)' : 'minmax(0, 1fr)',
              gap: '20px',
              alignItems: 'start',
            }}
          >
            {/* ─── PANEL 1: ACTIVE SESSIONS ─── */}
            <section
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '14px',
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  paddingBottom: '10px',
                  borderBottom: '1px solid var(--border-default)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '21px', color: 'var(--accent-cyan)' }}>
                    meeting_room
                  </span>
                  <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: 'var(--text-primary)' }}>
                    {language === 'ar' ? 'الجلسات النشطة' : 'Active Sessions'}
                  </h2>
                  <span
                    style={{
                      fontSize: '12px',
                      fontWeight: 800,
                      padding: '2px 9px',
                      borderRadius: '999px',
                      background: 'rgba(0, 194, 255, 0.14)',
                      color: 'var(--accent-cyan)',
                      fontFamily: 'JetBrains Mono, monospace',
                    }}
                  >
                    {sessions.length}
                  </span>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                  {([
                    ['all', language === 'ar' ? 'الكل' : 'All'],
                    ['room', language === 'ar' ? 'غرف' : 'Rooms'],
                    ['table', language === 'ar' ? 'طاولات' : 'Tables'],
                    ['device', language === 'ar' ? 'أجهزة' : 'Devices'],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setLocationFilter(key)}
                      style={{
                        padding: '6px 12px',
                        borderRadius: '999px',
                        border: locationFilter === key ? '1px solid var(--accent-cyan)' : '1px solid var(--border-default)',
                        background: locationFilter === key ? 'rgba(0, 194, 255, 0.14)' : 'var(--bg-surface)',
                        color: locationFilter === key ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                        fontSize: '12px',
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Search input */}
              <div style={{ position: 'relative' }}>
                <span
                  className="material-symbols-outlined"
                  style={{
                    position: 'absolute',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    [isRtl ? 'right' : 'left']: '12px',
                    fontSize: '18px',
                    color: 'var(--text-muted)',
                    pointerEvents: 'none',
                  }}
                >
                  search
                </span>
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={language === 'ar' ? 'بحث برقم الروم أو الطاولة أو العميل...' : 'Search room, table, customer...'}
                  style={{
                    width: '100%',
                    padding: isRtl ? '9px 38px 9px 14px' : '9px 14px 9px 38px',
                    borderRadius: '10px',
                    border: '1px solid var(--border-default)',
                    background: 'var(--bg-surface)',
                    color: 'var(--text-primary)',
                    fontSize: '13px',
                    outline: 'none',
                  }}
                />
              </div>

              {filteredSessions.length === 0 ? (
                <div className="ccms-card">
                  <EmptyState
                    icon="meeting_room"
                    title={language === 'ar' ? 'لا توجد جلسات نشطة حالياً' : 'No active sessions right now'}
                    description={
                      language === 'ar'
                        ? 'بمجرد بدء الكاشير لأي جلسة في غرفة أو طاولة أو جهاز ستظهر هنا فوراً لإضافة الطلبات.'
                        : 'Active rooms, café tables, and gaming devices will appear here automatically.'
                    }
                  />
                </div>
              ) : (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(min(240px, 100%), 1fr))',
                    gap: '12px',
                  }}
                >
                  {filteredSessions.map((sess) => {
                    const hasReady = sess.ready_orders_count > 0;
                    return (
                      <div
                        key={sess.id}
                        className="ccms-card"
                        style={{
                          padding: '16px',
                          borderRadius: '14px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '12px',
                          border: hasReady
                            ? '1.5px solid rgba(34, 197, 94, 0.6)'
                            : '1px solid var(--border-default)',
                          background: hasReady
                            ? 'linear-gradient(165deg, rgba(34, 197, 94, 0.08), var(--bg-surface))'
                            : 'var(--bg-surface)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 }}>
                            <div
                              style={{
                                width: '42px',
                                height: '42px',
                                borderRadius: '11px',
                                background: 'rgba(0, 194, 255, 0.12)',
                                border: '1px solid rgba(0, 194, 255, 0.25)',
                                color: 'var(--accent-cyan)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                flexShrink: 0,
                              }}
                            >
                              <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>
                                {sess.location_icon}
                              </span>
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: '17px', fontWeight: 800, color: 'var(--text-primary)' }}>
                                {sess.location_label}
                              </div>
                              <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px' }}>
                                {sess.customer_name || (language === 'ar' ? 'عميل حالي' : 'Active Guest')} · {formatElapsedShort(sess.started_at, nowMs, language === 'ar')}
                              </div>
                            </div>
                          </div>

                          {sess.is_paused && (
                            <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: 'rgba(245, 158, 11, 0.16)', color: 'var(--accent-yellow)' }}>
                              {language === 'ar' ? 'معلقة' : 'Paused'}
                            </span>
                          )}
                        </div>

                        {/* Open Orders Badges */}
                        {sess.open_orders_count > 0 && (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                            {sess.ready_orders_count > 0 && (
                              <span style={{ fontSize: '11px', fontWeight: 800, padding: '3px 9px', borderRadius: '999px', background: 'rgba(34, 197, 94, 0.18)', color: '#4ADE80', border: '1px solid rgba(34, 197, 94, 0.4)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>notifications_active</span>
                                {sess.ready_orders_count} {language === 'ar' ? 'جاهز' : 'Ready'}
                              </span>
                            )}
                            {sess.preparing_orders_count > 0 && (
                              <span style={{ fontSize: '11px', fontWeight: 700, padding: '3px 9px', borderRadius: '999px', background: 'rgba(255, 122, 0, 0.16)', color: 'var(--accent-orange)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>skillet</span>
                                {sess.preparing_orders_count} {language === 'ar' ? 'جاري التجهيز' : 'Preparing'}
                              </span>
                            )}
                            {sess.pending_orders_count > 0 && (
                              <span style={{ fontSize: '11px', fontWeight: 700, padding: '3px 9px', borderRadius: '999px', background: 'rgba(0, 194, 255, 0.14)', color: 'var(--accent-cyan)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                                <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>schedule</span>
                                {sess.pending_orders_count} {language === 'ar' ? 'بانتظار المطبخ' : 'Pending'}
                              </span>
                            )}
                          </div>
                        )}

                        <Button
                          onClick={() => {
                            unlockAudio();
                            setComposerSession(sess);
                          }}
                          style={{
                            width: '100%',
                            minHeight: '44px',
                            fontSize: '14px',
                            fontWeight: 800,
                            marginTop: 'auto',
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '8px',
                          }}
                        >
                          <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>add_shopping_cart</span>
                          {language === 'ar' ? 'إضافة طلب' : 'Add Order'}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* ─── PANEL 2: LIVE ORDERS COLUMN ─── */}
            <aside
              ref={ordersPanelRef}
              style={{
                background: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: '16px',
                padding: '16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '16px',
                minWidth: 0,
                ...(isWide
                  ? {
                      position: 'sticky',
                      top: '76px',
                      maxHeight: 'calc(100vh - 96px)',
                      overflowY: 'auto',
                    }
                  : {}),
              }}
            >
              {/* Orders Column Header + Scope Toggle */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '10px',
                  flexWrap: 'wrap',
                  paddingBottom: '12px',
                  borderBottom: '1px solid var(--border-default)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '21px', color: 'var(--accent-green)' }}>
                    receipt_long
                  </span>
                  <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: 'var(--text-primary)' }}>
                    {language === 'ar' ? 'الطلبات' : 'Orders'}
                  </h2>
                  {(readyOrders.length > 0 || activeKitchenOrders.length > 0) && (
                    <span
                      style={{
                        fontSize: '12px',
                        fontWeight: 800,
                        padding: '2px 9px',
                        borderRadius: '999px',
                        background: readyOrders.length > 0 ? '#22C55E' : 'rgba(255, 122, 0, 0.2)',
                        color: readyOrders.length > 0 ? '#041309' : 'var(--accent-orange)',
                        fontFamily: 'JetBrains Mono, monospace',
                      }}
                    >
                      {readyOrders.length + activeKitchenOrders.length}
                    </span>
                  )}
                </div>

                <div
                  style={{
                    display: 'inline-flex',
                    padding: '3px',
                    borderRadius: '10px',
                    background: 'var(--bg-base)',
                    border: '1px solid var(--border-default)',
                    gap: '2px',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setOrderScope('mine')}
                    style={{
                      padding: '5px 10px',
                      borderRadius: '7px',
                      border: 'none',
                      background: orderScope === 'mine' ? 'rgba(0, 194, 255, 0.16)' : 'transparent',
                      color: orderScope === 'mine' ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                      fontSize: '12px',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {language === 'ar' ? 'طلباتي' : 'Mine'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setOrderScope('all')}
                    style={{
                      padding: '5px 10px',
                      borderRadius: '7px',
                      border: 'none',
                      background: orderScope === 'all' ? 'rgba(0, 194, 255, 0.16)' : 'transparent',
                      color: orderScope === 'all' ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                      fontSize: '12px',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    {language === 'ar' ? 'كل الطلبات' : 'All'}
                  </button>
                </div>
              </div>

              {/* Section 1: Ready for Pickup */}
              {readyOrders.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <h3 style={{ fontSize: '14px', fontWeight: 800, color: '#4ADE80', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>notifications_active</span>
                    {language === 'ar' ? `جاهز للاستلام (${readyOrders.length})` : `Ready for Pickup (${readyOrders.length})`}
                  </h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {readyOrders.map((ord) => (
                      <WaiterOrderCard
                        key={ord.id}
                        order={ord}
                        nowMs={nowMs}
                        language={language}
                        canDeliver
                        canCancel={false}
                        busy={busyOrderId === ord.id}
                        onDeliver={() => setConfirmDeliverOrder(ord)}
                        onCancel={() => {}}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Section 2: Pending & Preparing */}
              {activeKitchenOrders.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <h3 style={{ fontSize: '14px', fontWeight: 800, color: 'var(--accent-orange)', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>skillet</span>
                    {language === 'ar' ? `في المطبخ (${activeKitchenOrders.length})` : `In Kitchen (${activeKitchenOrders.length})`}
                  </h3>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {activeKitchenOrders.map((ord) => (
                      <WaiterOrderCard
                        key={ord.id}
                        order={ord}
                        nowMs={nowMs}
                        language={language}
                        canDeliver={false}
                        canCancel={ord.status === 'pending' && (ord.created_by === user?.id || isStaffOrAdmin)}
                        busy={busyOrderId === ord.id}
                        onDeliver={() => {}}
                        onCancel={() => setConfirmCancelOrder(ord)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Empty active orders state */}
              {readyOrders.length === 0 && activeKitchenOrders.length === 0 && (
                <div
                  style={{
                    padding: '28px 16px',
                    textAlign: 'center',
                    borderRadius: '12px',
                    background: 'var(--bg-base)',
                    border: '1px dashed var(--border-default)',
                    color: 'var(--text-muted)',
                    fontSize: '13px',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    gap: '6px',
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '28px', opacity: 0.5 }}>receipt_long</span>
                  <span>
                    {language === 'ar' ? 'لا توجد طلبات نشطة حالياً' : 'No active orders right now'}
                  </span>
                </div>
              )}

              {/* Section 3: Delivered / Cancelled Today (Collapsible) */}
              {completedOrders.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', borderTop: '1px solid var(--border-default)', paddingTop: '12px' }}>
                  <button
                    type="button"
                    onClick={() => setShowHistory((v) => !v)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      width: '100%',
                      padding: '8px 10px',
                      borderRadius: '10px',
                      border: '1px solid var(--border-default)',
                      background: 'var(--bg-elevated)',
                      color: 'var(--text-secondary)',
                      fontSize: '13px',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>history</span>
                      {language === 'ar' ? `السجل اليوم (${completedOrders.length})` : `Completed Today (${completedOrders.length})`}
                    </span>
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                      {showHistory ? 'expand_less' : 'expand_more'}
                    </span>
                  </button>
                  {showHistory && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {completedOrders.map((ord) => (
                        <WaiterOrderCard
                          key={ord.id}
                          order={ord}
                          nowMs={nowMs}
                          language={language}
                          canDeliver={false}
                          canCancel={false}
                          busy={false}
                          onDeliver={() => {}}
                          onCancel={() => {}}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </aside>
          </div>
        )}
      </main>

      {/* Full-Screen Order Composer */}
      {composerSession && (
        <OrderComposerModal
          session={composerSession}
          onClose={() => setComposerSession(null)}
          onOrderCreated={() => {
            setComposerSession(null);
            fetchAll();
          }}
        />
      )}

      {/* In-App Deliver Confirmation Modal */}
      {confirmDeliverOrder && (
        <Modal
          open
          onClose={() => setConfirmDeliverOrder(null)}
          title={language === 'ar' ? `تأكيد تسليم الطلب #${confirmDeliverOrder.order_number}` : `Confirm Delivery #${confirmDeliverOrder.order_number}`}
          width={440}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmDeliverOrder(null)} disabled={busyOrderId === confirmDeliverOrder.id}>
                {language === 'ar' ? 'إلغاء' : 'Cancel'}
              </Button>
              <Button
                loading={busyOrderId === confirmDeliverOrder.id}
                onClick={() => executeDeliver(confirmDeliverOrder)}
                style={{
                  background: 'linear-gradient(135deg, #22C55E, #16A34A)',
                  borderColor: '#16A34A',
                  color: '#fff',
                  fontWeight: 800,
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span>
                {language === 'ar' ? 'تأكيد التسليم وإضافة للفاتورة' : 'Confirm & Add to Bill'}
              </Button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: isRtl ? 'right' : 'left' }}>
            <div
              style={{
                padding: '12px 14px',
                borderRadius: '10px',
                background: 'rgba(34, 197, 94, 0.08)',
                border: '1px solid rgba(34, 197, 94, 0.3)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '20px', color: 'var(--accent-green)' }}>room_service</span>
                <strong>{confirmDeliverOrder.location_label || '—'}</strong>
              </div>
              <span style={{ fontFamily: 'JetBrains Mono, monospace', fontWeight: 800, fontSize: '16px', color: 'var(--accent-green)' }}>
                {formatCurrency(confirmDeliverOrder.total_amount)}
              </span>
            </div>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              {language === 'ar'
                ? 'بالضغط على تأكيد سيتم تسجيل تسليم الطلب للعميل وإضافة قيمته بالكامل إلى فاتورة الجلسة تلقائياً.'
                : 'Confirming will mark this order delivered and automatically add its full total to the session invoice.'}
            </p>
          </div>
        </Modal>
      )}

      {/* In-App Cancel Confirmation Modal */}
      {confirmCancelOrder && (
        <Modal
          open
          onClose={() => setConfirmCancelOrder(null)}
          title={language === 'ar' ? `إلغاء الطلب #${confirmCancelOrder.order_number}` : `Cancel Order #${confirmCancelOrder.order_number}`}
          width={420}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirmCancelOrder(null)} disabled={busyOrderId === confirmCancelOrder.id}>
                {language === 'ar' ? 'تراجع' : 'Back'}
              </Button>
              <Button
                variant="danger"
                loading={busyOrderId === confirmCancelOrder.id}
                onClick={() => executeCancelPending(confirmCancelOrder)}
              >
                {language === 'ar' ? 'تأكيد الإلغاء' : 'Confirm Cancel'}
              </Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6, textAlign: isRtl ? 'right' : 'left' }}>
            {language === 'ar'
              ? `هل تريد إلغاء الطلب #${confirmCancelOrder.order_number} (${confirmCancelOrder.location_label})؟ سيتم إرجاع جميع الكميات للمخزون تلقائياً.`
              : `Cancel Order #${confirmCancelOrder.order_number} (${confirmCancelOrder.location_label})? All item quantities will be restored to inventory.`}
          </p>
        </Modal>
      )}
    </div>
  );
}

function WaiterOrderCard({
  order,
  nowMs,
  language,
  canDeliver,
  canCancel,
  busy,
  onDeliver,
  onCancel,
}: {
  order: KitchenOrder;
  nowMs: number;
  language: string;
  canDeliver: boolean;
  canCancel: boolean;
  busy: boolean;
  onDeliver: () => void;
  onCancel: () => void;
}) {
  const statusStyles: Record<string, { labelAr: string; labelEn: string; icon: string; color: string; bg: string; border: string }> = {
    pending: { labelAr: 'بانتظار المطبخ', labelEn: 'Pending', icon: 'schedule', color: 'var(--accent-cyan)', bg: 'rgba(0, 194, 255, 0.14)', border: 'rgba(0, 194, 255, 0.3)' },
    preparing: { labelAr: 'جاري التجهيز', labelEn: 'Preparing', icon: 'skillet', color: 'var(--accent-orange)', bg: 'rgba(255, 122, 0, 0.16)', border: 'rgba(255, 122, 0, 0.4)' },
    ready: { labelAr: 'جاهز للاستلام', labelEn: 'Ready', icon: 'notifications_active', color: '#4ADE80', bg: 'rgba(34, 197, 94, 0.2)', border: 'rgba(34, 197, 94, 0.6)' },
    delivered: { labelAr: 'تم التسليم', labelEn: 'Delivered', icon: 'check_circle', color: 'var(--text-secondary)', bg: 'rgba(255,255,255,0.06)', border: 'var(--border-default)' },
    cancelled: { labelAr: 'ملغي', labelEn: 'Cancelled', icon: 'cancel', color: 'var(--accent-red)', bg: 'rgba(239, 68, 68, 0.12)', border: 'rgba(239, 68, 68, 0.35)' },
  };
  const st = statusStyles[order.status] ?? statusStyles.pending;

  return (
    <div
      className="ccms-card"
      style={{
        padding: '16px',
        borderRadius: '14px',
        border: order.status === 'ready' ? '2px solid rgba(34, 197, 94, 0.7)' : `1px solid ${st.border}`,
        opacity: order.status === 'delivered' || order.status === 'cancelled' ? 0.78 : 1,
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '20px', fontWeight: 900, color: 'var(--text-primary)' }}>
            #{order.order_number}
          </span>
          <span style={{ fontSize: '14px', fontWeight: 700, padding: '3px 10px', borderRadius: '8px', background: 'var(--bg-elevated)', color: 'var(--accent-cyan)' }}>
            {order.location_label || '—'}
          </span>
        </div>
        <span style={{ fontSize: '12px', fontWeight: 800, padding: '4px 10px', borderRadius: '999px', background: st.bg, color: st.color, display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>{st.icon}</span>
          {language === 'ar' ? st.labelAr : st.labelEn}
        </span>
      </div>

      <div style={{ fontSize: '12px', color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
        <span>{order.waiter_name ? (language === 'ar' ? `الويتر: ${order.waiter_name}` : `Waiter: ${order.waiter_name}`) : ''}</span>
        <span>{formatElapsedShort(order.created_at, nowMs, language === 'ar')}</span>
      </div>

      {/* Items */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', padding: '10px', borderRadius: '10px', background: 'var(--bg-elevated)' }}>
        {(order.items ?? []).map((item) => (
          <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: '2px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '13px', fontWeight: 600 }}>
              <span>
                <strong style={{ color: 'var(--accent-cyan)', fontFamily: 'JetBrains Mono, monospace' }}>{item.quantity}×</strong>{' '}
                {item.product_name}
              </span>
              <span style={{ fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-secondary)' }}>
                {formatCurrency(item.total_price)}
              </span>
            </div>
            {item.notes && (
              <div style={{ fontSize: '11px', color: 'var(--accent-yellow)', paddingInlineStart: '22px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>sticky_note_2</span>
                <span>{item.notes}</span>
              </div>
            )}
          </div>
        ))}
        {order.notes && (
          <div style={{ marginTop: '4px', paddingTop: '6px', borderTop: '1px dashed var(--border-default)', fontSize: '12px', color: 'var(--accent-yellow)', display: 'flex', alignItems: 'center', gap: '5px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>chat</span>
            <span>{order.notes}</span>
          </div>
        )}
      </div>

      {order.status === 'cancelled' && order.cancel_reason && (
        <div style={{ fontSize: '12px', color: 'var(--accent-red)', padding: '8px 10px', borderRadius: '8px', background: 'rgba(239, 68, 68, 0.1)' }}>
          {language === 'ar' ? `سبب الإلغاء: ${order.cancel_reason}` : `Cancel reason: ${order.cancel_reason}`}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginTop: 'auto' }}>
        <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px', fontWeight: 800, color: 'var(--accent-green)' }}>
          {formatCurrency(order.total_amount)}
        </span>

        {canDeliver && (
          <Button
            loading={busy}
            onClick={onDeliver}
            style={{
              background: 'linear-gradient(135deg, #22C55E, #16A34A)',
              borderColor: '#16A34A',
              color: '#fff',
              fontWeight: 800,
              minHeight: '42px',
              padding: '0 18px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span>
            {language === 'ar' ? 'تم التسليم' : 'Delivered'}
          </Button>
        )}

        {canCancel && (
          <Button
            variant="danger"
            loading={busy}
            onClick={onCancel}
            style={{ minHeight: '36px', fontSize: '12px', padding: '0 14px' }}
          >
            {language === 'ar' ? 'إلغاء الطلب' : 'Cancel'}
          </Button>
        )}
      </div>
    </div>
  );
}
