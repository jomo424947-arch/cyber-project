import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { useToast } from '../context/ToastContext';
import { useKitchenEvents, type KitchenStreamEvent } from '../hooks/useKitchenEvents';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import {
  flashDocumentTitle,
  loadKitchenSettings,
  playNewKitchenOrderChime,
  saveKitchenSettings,
  triggerVibration,
  unlockAudio,
} from '../utils/notify';
import type { KitchenOrder, ProductCategory } from '../types';

const QUICK_REJECT_REASONS_AR = ['نفد الصنف من المطبخ', 'غير متوفر حالياً', 'طلب مكرر / بالخطأ'];
const QUICK_REJECT_REASONS_EN = ['Item out of stock', 'Unavailable in kitchen', 'Duplicate / mistaken order'];

function elapsedMinutes(iso: string, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 60000));
}

function formatTimer(iso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export default function KitchenPage() {
  const { user, isStaffOrAdmin, logout } = useAuth();
  const { language, isRtl, setLanguage } = useLanguage();
  const toggleLanguage = () => setLanguage(language === 'ar' ? 'en' : 'ar');
  const { systemName } = useSystemSettings();
  const { toast } = useToast();
  const navigate = useNavigate();

  const [orders, setOrders] = useState<KitchenOrder[]>([]);
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [busyOrderId, setBusyOrderId] = useState<string | null>(null);
  const [cancelTarget, setCancelTarget] = useState<KitchenOrder | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  const [settings, setSettings] = useState(() => loadKitchenSettings());
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const wakeLockRef = useRef<any>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const soundEnabledRef = useRef(settings.soundEnabled);
  useEffect(() => {
    soundEnabledRef.current = settings.soundEnabled;
  }, [settings.soundEnabled]);

  // Tick every 5 seconds for crisp kitchen timers & clock
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, []);

  // Unlock audio on first click/touch
  useEffect(() => {
    const onInteract = () => {
      unlockAudio();
      window.removeEventListener('pointerdown', onInteract);
    };
    window.addEventListener('pointerdown', onInteract);
    return () => window.removeEventListener('pointerdown', onInteract);
  }, []);

  // Track fullscreen changes
  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Wake Lock management (keeps kitchen tablet screen awake)
  const requestWakeLock = useCallback(async () => {
    try {
      const nav = navigator as any;
      if (nav?.wakeLock?.request) {
        wakeLockRef.current = await nav.wakeLock.request('screen');
        setWakeLockActive(true);
        wakeLockRef.current.addEventListener?.('release', () => setWakeLockActive(false));
      }
    } catch {
      setWakeLockActive(false);
    }
  }, []);

  useEffect(() => {
    requestWakeLock();
    const onVis = () => {
      if (document.visibilityState === 'visible') requestWakeLock();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      wakeLockRef.current?.release?.().catch?.(() => {});
    };
  }, [requestWakeLock]);

  const seenPendingIdsRef = useRef<Set<string>>(new Set());
  const initialLoadedRef = useRef(false);

  const fetchAll = useCallback(async () => {
    try {
      const [ordersData, catsData] = await Promise.all([
        dataService.listKitchenOrders({ status: 'active' }),
        dataService.listProductCategories(false).catch(() => []),
      ]);

      // Sound alert for newly discovered pending orders via polling fallback too
      if (initialLoadedRef.current) {
        for (const o of ordersData) {
          if (o.status === 'pending' && !seenPendingIdsRef.current.has(o.id)) {
            seenPendingIdsRef.current.add(o.id);
            if (soundEnabledRef.current) playNewKitchenOrderChime();
            triggerVibration([200, 80, 200]);
          }
        }
      } else {
        for (const o of ordersData) {
          seenPendingIdsRef.current.add(o.id);
        }
        initialLoadedRef.current = true;
      }

      setOrders(ordersData);
      setCategories(catsData);
    } catch (err) {
      console.warn('[KitchenPage] refresh failed:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  const handleStreamEvent = useCallback(
    (evt: KitchenStreamEvent) => {
      const payload = evt.payload || {};
      if (evt.type === 'order.created') {
        if (payload.order_id) seenPendingIdsRef.current.add(String(payload.order_id));
        const num = payload.order_number ?? '';
        const loc = payload.location_label ?? '';
        toast(
          language === 'ar'
            ? `طلب جديد #${num} — ${loc}`
            : `New Order #${num} — ${loc}`,
          'info'
        );
        if (soundEnabledRef.current) playNewKitchenOrderChime();
        triggerVibration([220, 100, 220]);
        flashDocumentTitle(`#${num} ${loc}`);
      }
    },
    [language, toast]
  );

  const { connectionState } = useKitchenEvents({
    enabled: true,
    onEvent: handleStreamEvent,
    onRefresh: fetchAll,
    fallbackPollMs: 6000,
  });

  // Filter orders by selected category (keep order if ANY of its items belongs to the selected category)
  const visibleOrders = useMemo(() => {
    if (categoryFilter === 'all') return orders;
    return orders.filter((o) =>
      (o.items ?? []).some((item) => item.category_id === categoryFilter)
    );
  }, [orders, categoryFilter]);

  const pendingOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === 'pending'),
    [visibleOrders]
  );
  const preparingOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === 'preparing'),
    [visibleOrders]
  );
  const readyOrders = useMemo(
    () => visibleOrders.filter((o) => o.status === 'ready'),
    [visibleOrders]
  );

  const handleStart = async (order: KitchenOrder) => {
    setBusyOrderId(order.id);
    try {
      await dataService.startKitchenOrder(order.id);
      toast(
        language === 'ar' ? `بدأ تجهيز الطلب #${order.order_number}` : `Started preparing Order #${order.order_number}`,
        'info'
      );
      await fetchAll();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to start order'), 'error');
      fetchAll();
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleReady = async (order: KitchenOrder) => {
    setBusyOrderId(order.id);
    try {
      await dataService.markKitchenOrderReady(order.id);
      toast(
        language === 'ar'
          ? `الطلب #${order.order_number} جاهز وتم إرسال إشعار للويتر`
          : `Order #${order.order_number} marked ready and waiter notified`,
        'success'
      );
      await fetchAll();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to mark ready'), 'error');
      fetchAll();
    } finally {
      setBusyOrderId(null);
    }
  };

  const handleConfirmCancel = async () => {
    if (!cancelTarget || !cancelReason.trim()) return;
    setBusyOrderId(cancelTarget.id);
    try {
      await dataService.cancelKitchenOrder(cancelTarget.id, cancelReason.trim());
      toast(
        language === 'ar'
          ? `تم رفض وإلغاء الطلب #${cancelTarget.order_number} وإرجاع المخزون`
          : `Order #${cancelTarget.order_number} cancelled & stock restored`,
        'info'
      );
      setCancelTarget(null);
      setCancelReason('');
      await fetchAll();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to cancel order'), 'error');
    } finally {
      setBusyOrderId(null);
    }
  };

  const toggleSound = () => {
    unlockAudio();
    const updated = saveKitchenSettings({ soundEnabled: !settings.soundEnabled });
    setSettings(updated);
    if (updated.soundEnabled) playNewKitchenOrderChime();
  };

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // ignore if unsupported
    }
  };

  const handleLogout = async () => {
    await logout();
    navigate('/login', { replace: true });
  };

  const clockStr = new Date(nowMs).toLocaleTimeString(language === 'ar' ? 'ar-EG' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
  });

  const connColor =
    connectionState === 'live' ? '#22C55E' : connectionState === 'polling' ? '#F59E0B' : '#EF4444';

  return (
    <div
      style={{
        minHeight: '100vh',
        background: '#08090C',
        color: '#F8FAFC',
        display: 'flex',
        flexDirection: 'column',
        direction: isRtl ? 'rtl' : 'ltr',
      }}
    >
      {/* Kitchen Top Bar */}
      <header
        style={{
          padding: '12px 18px',
          background: '#111318',
          borderBottom: '1px solid rgba(255, 255, 255, 0.1)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div
            style={{
              width: '42px',
              height: '42px',
              borderRadius: '12px',
              background: 'rgba(255, 122, 0, 0.18)',
              border: '1px solid rgba(255, 122, 0, 0.45)',
              color: '#FF7A00',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '24px' }}>skillet</span>
          </div>
          <div>
            <div style={{ fontSize: '17px', fontWeight: 900, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span>{systemName || 'CCMS'}</span>
              <span style={{ fontSize: '12px', fontWeight: 800, padding: '2px 10px', borderRadius: '999px', background: 'rgba(255, 122, 0, 0.18)', color: '#FF7A00' }}>
                {language === 'ar' ? 'شاشة المطبخ (KDS)' : 'Kitchen Display (KDS)'}
              </span>
            </div>
            <div style={{ fontSize: '12px', color: '#94A3B8', display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span>{user?.full_name || user?.email}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: connColor, fontWeight: 700 }}>
                <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: connColor }} />
                {connectionState === 'live'
                  ? (language === 'ar' ? 'مباشر' : 'Live')
                  : connectionState === 'polling'
                    ? (language === 'ar' ? 'تحديث تلقائي' : 'Auto-Sync')
                    : (language === 'ar' ? 'منقطع' : 'Offline')}
              </span>
              {wakeLockActive && (
                <span style={{ fontSize: '11px', color: '#38BDF8', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>wb_sunny</span>
                  {language === 'ar' ? 'الشاشة نشطة' : 'Screen Awake'}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Center/Right Controls */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span
            style={{
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: '16px',
              fontWeight: 800,
              padding: '6px 12px',
              borderRadius: '10px',
              background: '#181B22',
              border: '1px solid rgba(255,255,255,0.1)',
              color: '#00C2FF',
            }}
          >
            {clockStr}
          </span>

          <button
            type="button"
            onClick={toggleSound}
            title={settings.soundEnabled ? 'Mute' : 'Unmute'}
            style={{
              height: '38px',
              padding: '0 12px',
              borderRadius: '10px',
              border: '1px solid rgba(255,255,255,0.12)',
              background: settings.soundEnabled ? 'rgba(0, 194, 255, 0.14)' : '#181B22',
              color: settings.soundEnabled ? '#00C2FF' : '#64748B',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              cursor: 'pointer',
              fontWeight: 700,
              fontSize: '12px',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
              {settings.soundEnabled ? 'volume_up' : 'volume_off'}
            </span>
          </button>

          <button
            type="button"
            onClick={toggleFullscreen}
            title={language === 'ar' ? 'ملء الشاشة' : 'Fullscreen'}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              border: '1px solid rgba(255,255,255,0.12)',
              background: '#181B22',
              color: '#CBD5E1',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
              {isFullscreen ? 'fullscreen_exit' : 'fullscreen'}
            </span>
          </button>

          <button
            type="button"
            onClick={fetchAll}
            title={language === 'ar' ? 'تحديث' : 'Refresh'}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              border: '1px solid rgba(255,255,255,0.12)',
              background: '#181B22',
              color: '#CBD5E1',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>refresh</span>
          </button>

          <button
            type="button"
            onClick={toggleLanguage}
            style={{
              height: '38px',
              padding: '0 10px',
              borderRadius: '10px',
              border: '1px solid rgba(255,255,255,0.12)',
              background: '#181B22',
              color: '#CBD5E1',
              fontWeight: 700,
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            {language === 'ar' ? 'EN' : 'عربي'}
          </button>

          {isStaffOrAdmin && (
            <button
              type="button"
              onClick={() => navigate('/dashboard')}
              title={language === 'ar' ? 'لوحة التحكم' : 'Dashboard'}
              style={{
                height: '38px',
                padding: '0 12px',
                borderRadius: '10px',
                border: '1px solid rgba(0, 194, 255, 0.35)',
                background: 'rgba(0, 194, 255, 0.12)',
                color: '#00C2FF',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                cursor: 'pointer',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>dashboard</span>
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
              border: '1px solid rgba(239, 68, 68, 0.35)',
              background: 'rgba(239, 68, 68, 0.1)',
              color: '#F87171',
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

      {/* Optional Dynamic Category Filter Strip */}
      {categories.length > 0 && (
        <div
          style={{
            padding: '10px 18px',
            background: '#0D1015',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            overflowX: 'auto',
          }}
        >
          <span style={{ fontSize: '12px', fontWeight: 700, color: '#94A3B8', whiteSpace: 'nowrap' }}>
            {language === 'ar' ? 'القسم:' : 'Station:'}
          </span>
          <button
            type="button"
            onClick={() => setCategoryFilter('all')}
            style={{
              padding: '6px 14px',
              borderRadius: '999px',
              border: categoryFilter === 'all' ? '1.5px solid #00C2FF' : '1px solid rgba(255,255,255,0.12)',
              background: categoryFilter === 'all' ? 'rgba(0, 194, 255, 0.16)' : '#151922',
              color: categoryFilter === 'all' ? '#00C2FF' : '#CBD5E1',
              fontSize: '13px',
              fontWeight: 700,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {language === 'ar' ? 'كل الأقسام' : 'All'} ({orders.length})
          </button>
          {categories.map((cat) => {
            const active = categoryFilter === cat.id;
            const cColor = cat.color || '#00C2FF';
            return (
              <button
                key={cat.id}
                type="button"
                onClick={() => setCategoryFilter(cat.id)}
                style={{
                  padding: '6px 14px',
                  borderRadius: '999px',
                  border: active ? `1.5px solid ${cColor}` : '1px solid rgba(255,255,255,0.12)',
                  background: active ? `${cColor}26` : '#151922',
                  color: active ? cColor : '#CBD5E1',
                  fontSize: '13px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  whiteSpace: 'nowrap',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>{cat.icon || 'restaurant'}</span>
                {cat.name}
              </button>
            );
          })}
        </div>
      )}

      {/* 3-Column Kanban Board */}
      {loading ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <LoadingSpinner label={language === 'ar' ? 'جاري تحميل طلبات المطبخ...' : 'Loading kitchen orders...'} />
        </div>
      ) : (
        <main
          style={{
            flex: 1,
            padding: '16px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(340px, 100%), 1fr))',
            gap: '16px',
            alignItems: 'start',
          }}
        >
          {/* Column 1: NEW (pending) */}
          <KitchenColumn
            title={language === 'ar' ? 'طلبات جديدة' : 'New Orders'}
            icon="notifications_active"
            accent="#00C2FF"
            count={pendingOrders.length}
            emptyText={language === 'ar' ? 'لا توجد طلبات جديدة' : 'No new orders'}
          >
            {pendingOrders.map((order) => (
              <KitchenTicket
                key={order.id}
                order={order}
                nowMs={nowMs}
                warnMinutes={settings.warnMinutes}
                urgentMinutes={settings.urgentMinutes}
                language={language}
                busy={busyOrderId === order.id}
                primaryLabel={language === 'ar' ? 'بدء التجهيز' : 'Start Preparing'}
                primaryIcon="local_fire_department"
                primaryColor="#FF7A00"
                onPrimary={() => handleStart(order)}
                onReject={() => {
                  setCancelTarget(order);
                  setCancelReason('');
                }}
              />
            ))}
          </KitchenColumn>

          {/* Column 2: PREPARING */}
          <KitchenColumn
            title={language === 'ar' ? 'جاري التجهيز' : 'Preparing'}
            icon="local_fire_department"
            accent="#FF7A00"
            count={preparingOrders.length}
            emptyText={language === 'ar' ? 'لا توجد طلبات قيد التجهيز' : 'Nothing preparing'}
          >
            {preparingOrders.map((order) => (
              <KitchenTicket
                key={order.id}
                order={order}
                nowMs={nowMs}
                warnMinutes={settings.warnMinutes}
                urgentMinutes={settings.urgentMinutes}
                language={language}
                busy={busyOrderId === order.id}
                primaryLabel={language === 'ar' ? 'جاهز للاستلام' : 'Mark Ready'}
                primaryIcon="check_circle"
                primaryColor="#22C55E"
                onPrimary={() => handleReady(order)}
                onReject={() => {
                  setCancelTarget(order);
                  setCancelReason('');
                }}
              />
            ))}
          </KitchenColumn>

          {/* Column 3: READY FOR PICKUP */}
          <KitchenColumn
            title={language === 'ar' ? 'جاهز للاستلام' : 'Ready for Pickup'}
            icon="done_all"
            accent="#22C55E"
            count={readyOrders.length}
            emptyText={language === 'ar' ? 'لا توجد طلبات جاهزة للاستلام' : 'No orders waiting pickup'}
          >
            {readyOrders.map((order) => (
              <KitchenTicket
                key={order.id}
                order={order}
                nowMs={nowMs}
                warnMinutes={settings.warnMinutes}
                urgentMinutes={settings.urgentMinutes}
                language={language}
                busy={false}
                readyWaiting
              />
            ))}
          </KitchenColumn>
        </main>
      )}

      {/* Reject / Cancel Modal (reason required for kitchen) */}
      {cancelTarget && (
        <Modal
          open
          onClose={() => setCancelTarget(null)}
          title={
            language === 'ar'
              ? `رفض / إلغاء الطلب #${cancelTarget.order_number} (${cancelTarget.location_label})`
              : `Reject / Cancel Order #${cancelTarget.order_number}`
          }
          width={460}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCancelTarget(null)}>
                {language === 'ar' ? 'تراجع' : 'Back'}
              </Button>
              <Button
                variant="danger"
                loading={busyOrderId === cancelTarget.id}
                disabled={!cancelReason.trim()}
                onClick={handleConfirmCancel}
              >
                {language === 'ar' ? 'تأكيد الإلغاء وإرجاع المخزون' : 'Confirm Cancel & Restore Stock'}
              </Button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', textAlign: isRtl ? 'right' : 'left' }}>
            <p style={{ fontSize: '13px', color: 'var(--text-secondary)', margin: 0 }}>
              {language === 'ar'
                ? 'اختر سبب الإلغاء (سيظهر للويتر فوراً وسيتم إرجاع الكميات للمخزون):'
                : 'Select or enter a reason (shown to waiter immediately, stock will be restored):'}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              {(language === 'ar' ? QUICK_REJECT_REASONS_AR : QUICK_REJECT_REASONS_EN).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setCancelReason(preset)}
                  style={{
                    padding: '7px 12px',
                    borderRadius: '999px',
                    border: cancelReason === preset ? '1.5px solid var(--accent-red)' : '1px solid var(--border-default)',
                    background: cancelReason === preset ? 'rgba(239, 68, 68, 0.16)' : 'var(--bg-elevated)',
                    color: cancelReason === preset ? 'var(--accent-red)' : 'var(--text-primary)',
                    fontSize: '12px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {preset}
                </button>
              ))}
            </div>
            <textarea
              rows={2}
              maxLength={200}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder={language === 'ar' ? 'أو اكتب السبب هنا...' : 'Or enter custom reason...'}
              style={{
                width: '100%',
                padding: '10px 12px',
                borderRadius: '8px',
                border: '1px solid var(--border-default)',
                background: 'var(--bg-input)',
                color: 'var(--text-primary)',
                fontSize: '13px',
                outline: 'none',
              }}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}

function KitchenColumn({
  title,
  icon,
  accent,
  count,
  emptyText,
  children,
}: {
  title: string;
  icon: string;
  accent: string;
  count: number;
  emptyText: string;
  children: React.ReactNode;
}) {
  return (
    <section
      style={{
        background: '#11141B',
        border: `1px solid ${accent}33`,
        borderRadius: '16px',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 'calc(100vh - 150px)',
      }}
    >
      <div
        style={{
          padding: '14px 16px',
          background: `${accent}16`,
          borderBottom: `2px solid ${accent}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 900, fontSize: '16px', color: accent }}>
          <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>{icon}</span>
          <span>{title}</span>
        </div>
        <span
          style={{
            minWidth: '30px',
            height: '28px',
            padding: '0 10px',
            borderRadius: '999px',
            background: accent,
            color: '#08090C',
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: '14px',
            fontWeight: 900,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {count}
        </span>
      </div>

      <div style={{ padding: '14px', display: 'flex', flexDirection: 'column', gap: '14px', flex: 1 }}>
        {count === 0 ? (
          <div style={{ textAlign: 'center', padding: '48px 16px', color: '#475569', fontSize: '14px', fontWeight: 600 }}>
            {emptyText}
          </div>
        ) : (
          children
        )}
      </div>
    </section>
  );
}

function KitchenTicket({
  order,
  nowMs,
  warnMinutes,
  urgentMinutes,
  language,
  busy,
  primaryLabel,
  primaryIcon,
  primaryColor,
  onPrimary,
  onReject,
  readyWaiting,
}: {
  order: KitchenOrder;
  nowMs: number;
  warnMinutes: number;
  urgentMinutes: number;
  language: string;
  busy: boolean;
  primaryLabel?: string;
  primaryIcon?: string;
  primaryColor?: string;
  onPrimary?: () => void;
  onReject?: () => void;
  readyWaiting?: boolean;
}) {
  const mins = elapsedMinutes(order.created_at, nowMs);
  const isUrgent = !readyWaiting && mins >= urgentMinutes;
  const isWarn = !readyWaiting && !isUrgent && mins >= warnMinutes;

  const timerBg = isUrgent ? 'rgba(239, 68, 68, 0.25)' : isWarn ? 'rgba(245, 158, 11, 0.22)' : 'rgba(255, 255, 255, 0.08)';
  const timerColor = isUrgent ? '#FCA5A5' : isWarn ? '#FCD34D' : '#CBD5E1';
  const cardBorder = isUrgent
    ? '2px solid #EF4444'
    : isWarn
      ? '2px solid #F59E0B'
      : readyWaiting
        ? '1.5px solid rgba(34, 197, 94, 0.5)'
        : '1px solid rgba(255, 255, 255, 0.12)';

  return (
    <div
      style={{
        background: '#171B24',
        border: cardBorder,
        borderRadius: '14px',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        boxShadow: isUrgent ? '0 0 22px rgba(239, 68, 68, 0.25)' : '0 4px 16px rgba(0,0,0,0.35)',
      }}
    >
      {/* Ticket Header: Big #Number, Location & Elapsed Timer */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span
            style={{
              fontFamily: 'JetBrains Mono, monospace',
              fontSize: '28px',
              fontWeight: 900,
              lineHeight: 1,
              color: '#FFFFFF',
            }}
          >
            #{order.order_number}
          </span>
          <span
            style={{
              fontSize: '15px',
              fontWeight: 800,
              padding: '4px 12px',
              borderRadius: '8px',
              background: 'rgba(0, 194, 255, 0.16)',
              color: '#38BDF8',
              border: '1px solid rgba(0, 194, 255, 0.35)',
            }}
          >
            {order.location_label || '—'}
          </span>
        </div>

        <span
          style={{
            fontFamily: 'JetBrains Mono, monospace',
            fontSize: '15px',
            fontWeight: 900,
            padding: '5px 10px',
            borderRadius: '8px',
            background: timerBg,
            color: timerColor,
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>timer</span>
          {formatTimer(order.created_at, nowMs)}
        </span>
      </div>

      {order.waiter_name && (
        <div style={{ fontSize: '12px', color: '#94A3B8', fontWeight: 600 }}>
          {language === 'ar' ? `الويتر: ${order.waiter_name}` : `Waiter: ${order.waiter_name}`}
        </div>
      )}

      {/* High-legibility Items List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px', borderRadius: '10px', background: '#0E1117' }}>
        {(order.items ?? []).map((item) => (
          <div key={item.id} style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span
                  style={{
                    minWidth: '34px',
                    height: '30px',
                    padding: '0 8px',
                    borderRadius: '8px',
                    background: 'rgba(0, 194, 255, 0.18)',
                    color: '#00C2FF',
                    fontFamily: 'JetBrains Mono, monospace',
                    fontSize: '16px',
                    fontWeight: 900,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                  }}
                >
                  {item.quantity}×
                </span>
                <span style={{ fontSize: '17px', fontWeight: 800, color: '#F8FAFC' }}>
                  {item.product_name}
                </span>
              </div>
              {item.category_name && (
                <span style={{ fontSize: '11px', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: 'rgba(255,255,255,0.08)', color: '#CBD5E1' }}>
                  {item.category_name}
                </span>
              )}
            </div>

            {item.notes && (
              <div
                style={{
                  marginInlineStart: '44px',
                  padding: '6px 10px',
                  borderRadius: '8px',
                  background: 'rgba(245, 158, 11, 0.18)',
                  border: '1px solid rgba(245, 158, 11, 0.45)',
                  color: '#FDE047',
                  fontSize: '13px',
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '15px', flexShrink: 0 }}>priority_high</span>
                <span>{item.notes}</span>
              </div>
            )}
          </div>
        ))}

        {order.notes && (
          <div
            style={{
              marginTop: '4px',
              padding: '8px 10px',
              borderRadius: '8px',
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px dashed rgba(245, 158, 11, 0.5)',
              color: '#FDE047',
              fontSize: '13px',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '15px', flexShrink: 0 }}>chat</span>
            <span>{language === 'ar' ? `ملاحظة: ${order.notes}` : `Note: ${order.notes}`}</span>
          </div>
        )}
      </div>

      {/* Action Buttons */}
      {readyWaiting ? (
        <div
          style={{
            padding: '10px 12px',
            borderRadius: '10px',
            background: 'rgba(34, 197, 94, 0.14)',
            border: '1px solid rgba(34, 197, 94, 0.35)',
            color: '#4ADE80',
            fontSize: '13px',
            fontWeight: 800,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>notifications_active</span>
            {language === 'ar' ? 'في انتظار استلام الويتر...' : 'Waiting for waiter pickup...'}
          </span>
          {order.ready_at && (
            <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '12px' }}>
              {formatTimer(order.ready_at, nowMs)}
            </span>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', gap: '8px' }}>
          {onPrimary && (
            <Button
              loading={busy}
              onClick={onPrimary}
              style={{
                flex: 1,
                minHeight: '48px',
                fontSize: '15px',
                fontWeight: 900,
                background: primaryColor,
                borderColor: primaryColor,
                color: '#08090C',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
              }}
            >
              {primaryIcon && <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>{primaryIcon}</span>}
              {primaryLabel}
            </Button>
          )}
          {onReject && (
            <button
              type="button"
              disabled={busy}
              onClick={onReject}
              title={language === 'ar' ? 'رفض / إلغاء الطلب' : 'Reject / Cancel'}
              style={{
                minWidth: '48px',
                minHeight: '48px',
                padding: '0 12px',
                borderRadius: '10px',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                background: 'rgba(239, 68, 68, 0.12)',
                color: '#F87171',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>cancel</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
