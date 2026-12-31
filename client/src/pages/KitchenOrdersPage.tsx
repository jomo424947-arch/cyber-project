import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Layout } from '../components/Layout';
import { Button } from '../components/ui/Button';
import { Modal } from '../components/ui/Modal';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { EmptyState } from '../components/ui/EmptyState';
import { StatCard } from '../components/StatCard';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import { useKitchenEvents } from '../hooks/useKitchenEvents';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { formatCurrency, formatDateTime } from '../utils/format';
import type { KitchenOrder, KitchenOrderStatus } from '../types';

function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export default function KitchenOrdersPage() {
  const { isAdmin } = useAuth();
  const { language, isRtl } = useLanguage();
  const { toast } = useToast();
  const navigate = useNavigate();

  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | KitchenOrderStatus>('all');
  const [dateFilter, setDateFilter] = useState<string>(todayIsoDate());
  const followingTodayRef = useRef<boolean>(true);
  const [search, setSearch] = useState('');
  const [orders, setOrders] = useState<KitchenOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deliverTarget, setDeliverTarget] = useState<KitchenOrder | null>(null);
  const [cancelTarget, setCancelTarget] = useState<KitchenOrder | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  const fetchOrders = useCallback(async () => {
    try {
      const data = await dataService.listKitchenOrders({
        status: statusFilter,
        date: dateFilter || undefined,
      });
      setOrders(data);
    } catch (err) {
      console.warn('[KitchenOrdersPage] fetch failed:', err);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, dateFilter]);

  useEffect(() => {
    setLoading(true);
    fetchOrders();
  }, [fetchOrders]);

  // Automatically advance the default date filter when the local day crosses midnight
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!followingTodayRef.current) return;
      const currentToday = todayIsoDate();
      setDateFilter((prev) => (prev !== currentToday ? currentToday : prev));
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  const { connectionState } = useKitchenEvents({
    enabled: true,
    onRefresh: fetchOrders,
    fallbackPollMs: 10000,
  });

  const stats = useMemo(() => {
    let pending = 0;
    let preparing = 0;
    let ready = 0;
    let delivered = 0;
    let deliveredTotal = 0;
    for (const o of orders) {
      if (o.status === 'pending') pending++;
      else if (o.status === 'preparing') preparing++;
      else if (o.status === 'ready') ready++;
      else if (o.status === 'delivered') {
        delivered++;
        deliveredTotal += Number(o.total_amount || 0);
      }
    }
    return { pending, preparing, ready, delivered, deliveredTotal };
  }, [orders]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return orders;
    return orders.filter(
      (o) =>
        String(o.order_number).includes(q) ||
        (o.location_label || '').toLowerCase().includes(q) ||
        (o.waiter_name || '').toLowerCase().includes(q) ||
        (o.items ?? []).some((i) => i.product_name.toLowerCase().includes(q))
    );
  }, [orders, search]);

  const executeDeliver = async (order: KitchenOrder) => {
    setBusyId(order.id);
    try {
      await dataService.deliverKitchenOrder(order.id, { allowFromAnyActive: true });
      setDeliverTarget(null);
      toast(language === 'ar' ? `تم تسليم الطلب #${order.order_number} وإضافته للفاتورة` : `Order #${order.order_number} delivered`, 'success');
      fetchOrders();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to deliver order'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const executeCancel = async () => {
    if (!cancelTarget) return;
    setBusyId(cancelTarget.id);
    try {
      await dataService.cancelKitchenOrder(cancelTarget.id, cancelReason.trim() || undefined);
      setCancelTarget(null);
      setCancelReason('');
      toast(language === 'ar' ? `تم إلغاء الطلب #${cancelTarget.order_number} وإرجاع المخزون` : `Order #${cancelTarget.order_number} cancelled`, 'info');
      fetchOrders();
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to cancel order'), 'error');
    } finally {
      setBusyId(null);
    }
  };

  const statusMeta: Record<KitchenOrderStatus, { ar: string; en: string; color: string; bg: string }> = {
    pending: { ar: 'جديد', en: 'Pending', color: 'var(--accent-cyan)', bg: 'rgba(0, 194, 255, 0.14)' },
    preparing: { ar: 'جاري التجهيز', en: 'Preparing', color: 'var(--accent-orange)', bg: 'rgba(255, 122, 0, 0.16)' },
    ready: { ar: 'جاهز للاستلام', en: 'Ready', color: '#4ADE80', bg: 'rgba(34, 197, 94, 0.18)' },
    delivered: { ar: 'تم التسليم', en: 'Delivered', color: 'var(--text-secondary)', bg: 'rgba(255,255,255,0.08)' },
    cancelled: { ar: 'ملغي', en: 'Cancelled', color: 'var(--accent-red)', bg: 'rgba(239, 68, 68, 0.14)' },
  };

  return (
    <Layout
      title={language === 'ar' ? 'مراقبة طلبات المطبخ والويتر' : 'Kitchen & Waiter Orders'}
      subtitle={
        language === 'ar'
          ? `متابعة لحظية لطلبات المطبخ (${connectionState === 'live' ? 'متصل مباشر' : 'تحديث تلقائي'})`
          : `Live kitchen order monitor (${connectionState === 'live' ? 'Live' : 'Auto-sync'})`
      }
      actions={
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button
            variant="ghost"
            onClick={() => navigate('/waiter')}
            style={{ borderColor: 'var(--accent-green)', color: 'var(--accent-green)', minHeight: '36px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>room_service</span>
            {language === 'ar' ? 'شاشة الويتر' : 'Waiter Screen'}
          </Button>
          {isAdmin && (
            <Button
              variant="ghost"
              onClick={() => navigate('/kitchen')}
              style={{ borderColor: 'var(--accent-orange)', color: 'var(--accent-orange)', minHeight: '36px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>skillet</span>
              {language === 'ar' ? 'شاشة المطبخ' : 'Kitchen Display'}
            </Button>
          )}
        </div>
      }
    >
      {/* Summary Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '14px',
          marginBottom: '22px',
        }}
      >
        <StatCard label={language === 'ar' ? 'جديد' : 'Pending'} value={String(stats.pending)} icon="notifications_active" accent="var(--accent-cyan)" index={0} />
        <StatCard label={language === 'ar' ? 'جاري التجهيز' : 'Preparing'} value={String(stats.preparing)} icon="local_fire_department" accent="var(--accent-orange)" index={1} />
        <StatCard label={language === 'ar' ? 'جاهز للاستلام' : 'Ready'} value={String(stats.ready)} icon="check_circle" accent="var(--accent-green)" index={2} />
        <StatCard
          label={language === 'ar' ? 'مسلّم (مضاف للفواتير)' : 'Delivered (Billed)'}
          value={`${stats.delivered} · ${formatCurrency(stats.deliveredTotal)}`}
          icon="receipt_long"
          accent="var(--accent-purple)"
          index={3}
        />
      </div>

      {/* Filters */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '10px',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: '18px',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
          {([
            ['all', language === 'ar' ? 'الكل' : 'All'],
            ['active', language === 'ar' ? 'النشطة فقط' : 'Active Only'],
            ['pending', language === 'ar' ? 'جديد' : 'Pending'],
            ['preparing', language === 'ar' ? 'جاري التجهيز' : 'Preparing'],
            ['ready', language === 'ar' ? 'جاهز' : 'Ready'],
            ['delivered', language === 'ar' ? 'تم التسليم' : 'Delivered'],
            ['cancelled', language === 'ar' ? 'ملغي' : 'Cancelled'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              style={{
                padding: '7px 13px',
                borderRadius: '999px',
                border: statusFilter === key ? '1px solid var(--accent-cyan)' : '1px solid var(--border-default)',
                background: statusFilter === key ? 'rgba(0, 194, 255, 0.14)' : 'var(--bg-surface)',
                color: statusFilter === key ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => {
              const next = e.target.value;
              followingTodayRef.current = next === todayIsoDate();
              setDateFilter(next);
            }}
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-surface)',
              color: 'var(--text-primary)',
              fontSize: '13px',
            }}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={language === 'ar' ? 'بحث برقم الطلب أو الروم أو الصنف...' : 'Search #, room, item...'}
            style={{
              minWidth: '210px',
              padding: '8px 12px',
              borderRadius: '8px',
              border: '1px solid var(--border-default)',
              background: 'var(--bg-surface)',
              color: 'var(--text-primary)',
              fontSize: '13px',
            }}
          />
        </div>
      </div>

      {/* Orders List */}
      {loading ? (
        <LoadingSpinner label={language === 'ar' ? 'جاري تحميل الطلبات...' : 'Loading orders...'} />
      ) : filtered.length === 0 ? (
        <div className="ccms-card">
          <EmptyState
            icon="skillet"
            title={language === 'ar' ? 'لا توجد طلبات مطبخ مطابقة' : 'No matching kitchen orders'}
            description={language === 'ar' ? 'ستظهر هنا كل طلبات الويتر والمطبخ فور تسجيلها.' : 'Orders placed by waiters will appear here in real time.'}
          />
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {filtered.map((ord) => {
            const st = statusMeta[ord.status];
            const isOpen = ord.status === 'pending' || ord.status === 'preparing' || ord.status === 'ready';
            return (
              <div
                key={ord.id}
                className="ccms-card"
                style={{
                  padding: '16px 18px',
                  borderRadius: '14px',
                  border: ord.status === 'ready' ? '1.5px solid rgba(34, 197, 94, 0.55)' : '1px solid var(--border-default)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  textAlign: isRtl ? 'right' : 'left',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '18px', fontWeight: 900 }}>
                      #{ord.order_number}
                    </span>
                    <span style={{ fontSize: '13px', fontWeight: 700, padding: '3px 10px', borderRadius: '8px', background: 'var(--bg-elevated)', color: 'var(--accent-cyan)' }}>
                      {ord.location_label || '—'}
                    </span>
                    <span style={{ fontSize: '12px', fontWeight: 800, padding: '3px 10px', borderRadius: '999px', background: st.bg, color: st.color }}>
                      {language === 'ar' ? st.ar : st.en}
                    </span>
                    <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                      {formatDateTime(ord.created_at)}
                    </span>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '16px', fontWeight: 800, color: 'var(--accent-green)' }}>
                      {formatCurrency(ord.total_amount)}
                    </span>
                    {isOpen && (
                      <>
                        <Button
                          loading={busyId === ord.id}
                          onClick={() => setDeliverTarget(ord)}
                          style={{
                            minHeight: '32px',
                            padding: '0 12px',
                            fontSize: '12px',
                            background: 'rgba(34, 197, 94, 0.16)',
                            borderColor: 'rgba(34, 197, 94, 0.45)',
                            color: '#4ADE80',
                          }}
                        >
                          {language === 'ar' ? 'تسليم وإضافة للفاتورة' : 'Deliver & Bill'}
                        </Button>
                        <Button
                          variant="danger"
                          loading={busyId === ord.id}
                          onClick={() => {
                            setCancelTarget(ord);
                            setCancelReason('');
                          }}
                          style={{ minHeight: '32px', padding: '0 12px', fontSize: '12px' }}
                        >
                          {language === 'ar' ? 'إلغاء' : 'Cancel'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {/* Items */}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                  {(ord.items ?? []).map((item) => (
                    <span
                      key={item.id}
                      style={{
                        fontSize: '12px',
                        padding: '5px 10px',
                        borderRadius: '8px',
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-default)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <strong style={{ color: 'var(--accent-cyan)', fontFamily: 'JetBrains Mono, monospace' }}>{item.quantity}×</strong>
                      <span>{item.product_name}</span>
                      {item.notes && <span style={{ color: 'var(--accent-yellow)' }}>({item.notes})</span>}
                    </span>
                  ))}
                </div>

                {/* Staff audit metadata */}
                <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--text-muted)' }}>
                  {ord.waiter_name && <span>{language === 'ar' ? `الويتر: ${ord.waiter_name}` : `Waiter: ${ord.waiter_name}`}</span>}
                  {ord.chef_name && <span>{language === 'ar' ? `الشيف: ${ord.chef_name}` : `Chef: ${ord.chef_name}`}</span>}
                  {ord.delivered_by_name && <span>{language === 'ar' ? `سلّمه: ${ord.delivered_by_name}` : `Delivered by: ${ord.delivered_by_name}`}</span>}
                  {ord.cancel_reason && (
                    <span style={{ color: 'var(--accent-red)' }}>
                      {language === 'ar' ? `سبب الإلغاء: ${ord.cancel_reason}` : `Cancelled: ${ord.cancel_reason}`}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* In-App Deliver Confirmation Modal */}
      {deliverTarget && (
        <Modal
          open
          onClose={() => setDeliverTarget(null)}
          title={language === 'ar' ? `تأكيد تسليم الطلب #${deliverTarget.order_number}` : `Confirm Delivery #${deliverTarget.order_number}`}
          width={430}
          footer={
            <>
              <Button variant="ghost" onClick={() => setDeliverTarget(null)} disabled={busyId === deliverTarget.id}>
                {language === 'ar' ? 'إلغاء' : 'Cancel'}
              </Button>
              <Button
                loading={busyId === deliverTarget.id}
                onClick={() => executeDeliver(deliverTarget)}
                style={{ background: '#22C55E', borderColor: '#16A34A', color: '#041309', fontWeight: 800 }}
              >
                {language === 'ar' ? 'تسليم وإضافة للفاتورة' : 'Deliver & Add to Bill'}
              </Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6, textAlign: isRtl ? 'right' : 'left' }}>
            {language === 'ar'
              ? `تأكيد تسليم الطلب #${deliverTarget.order_number} (${deliverTarget.location_label}) وإضافة ${formatCurrency(deliverTarget.total_amount)} إلى فاتورة الجلسة؟`
              : `Deliver Order #${deliverTarget.order_number} (${deliverTarget.location_label}) and add ${formatCurrency(deliverTarget.total_amount)} to the session invoice?`}
          </p>
        </Modal>
      )}

      {/* In-App Cancel Modal */}
      {cancelTarget && (
        <Modal
          open
          onClose={() => setCancelTarget(null)}
          title={language === 'ar' ? `إلغاء الطلب #${cancelTarget.order_number}` : `Cancel Order #${cancelTarget.order_number}`}
          width={430}
          footer={
            <>
              <Button variant="ghost" onClick={() => setCancelTarget(null)} disabled={busyId === cancelTarget.id}>
                {language === 'ar' ? 'تراجع' : 'Back'}
              </Button>
              <Button variant="danger" loading={busyId === cancelTarget.id} onClick={executeCancel}>
                {language === 'ar' ? 'تأكيد الإلغاء وإرجاع المخزون' : 'Confirm Cancel & Restore Stock'}
              </Button>
            </>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', textAlign: isRtl ? 'right' : 'left' }}>
            <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)' }}>
              {language === 'ar'
                ? 'سبب الإلغاء (اختياري) — سيتم إرجاع جميع الكميات للمخزون تلقائياً:'
                : 'Cancellation reason (optional) — all quantities will be restored to stock:'}
            </p>
            <textarea
              rows={2}
              maxLength={200}
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              placeholder={language === 'ar' ? 'اكتب السبب هنا...' : 'Enter reason...'}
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
    </Layout>
  );
}
