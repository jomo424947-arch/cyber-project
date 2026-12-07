import { useEffect, useMemo, useRef, useState } from 'react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { Select } from './ui/Select';
import { LoadingSpinner } from './ui/LoadingSpinner';
import { useLanguage } from '../context/LanguageContext';
import { useAuth } from '../context/AuthContext';
import { useSystemSettings } from '../context/SystemSettingsContext';
import { useIsMobile } from '../hooks/useIsMobile';
import { useTenantSettings } from '../hooks/useTenantSettings';
import { dataService } from '../services';
import { apiErrorMessage } from '../services/http';
import { formatCurrency, toDateTimeLocalValue, fromDateTimeLocalValue } from '../utils/format';
import { calculateNearestFiveRounding, roundCurrency } from '../utils/billing';
import { RoundingControlBox } from './RoundingControlBox';
import { PlayModeBadge, SessionSegmentsBreakdown } from './SessionSegmentsBreakdown';
import type {
  Device,
  Session,
  Customer,
  PaymentMethod,
  SessionAuditLog,
  SessionOrder,
  KitchenOrder,
  RoundingMode,
  SessionTimeSegment,
} from '../types';

// Helper to format Date objects for datetime-local inputs
const toLocalISOString = toDateTimeLocalValue;

export { TransferSessionModal } from './TransferSessionModal';
export function StartSessionModal({
  device,
  playMode = 'single',
  onClose,
  onDone,
}: {
  device: Device;
  playMode?: 'single' | 'multiplayer';
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, language, isRtl } = useLanguage();
  const [customers, setCustomers] = useState<Customer[] | null>(null);
  const [mode, setMode] = useState<'existing' | 'new'>('new');
  
  // Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [customerId, setCustomerId] = useState('');
  
  // Quick-create state
  const [name, setName] = useState('');

  // Session options
  const [sessionType, setSessionType] = useState<'open' | 'fixed'>('open');
  const [startedAt, setStartedAt] = useState(toDateTimeLocalValue(new Date()));
  const [hasCustomStart, setHasCustomStart] = useState(false);
  const [durationMinutes, setDurationMinutes] = useState('60');
  const [gracePeriod, setGracePeriod] = useState('0');
  
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [hasActiveShift, setHasActiveShift] = useState<boolean | null>(null);

  useEffect(() => {
    dataService.listCustomers().then(setCustomers).catch(() => setCustomers([]));
    dataService.getActiveShift().then((shift) => setHasActiveShift(!!shift)).catch(() => setHasActiveShift(true));
  }, []);

  const filteredCustomers = useMemo(() => {
    if (!customers) return [];
    const q = searchQuery.toLowerCase().trim();
    if (!q) return customers;
    return customers.filter((c) => 
      c.username.toLowerCase().includes(q) || 
      c.name.toLowerCase().includes(q)
    );
  }, [customers, searchQuery]);

  const computedScheduledEnd = useMemo(() => {
    if (sessionType !== 'fixed') return '';
    const startDate = hasCustomStart ? fromDateTimeLocalValue(startedAt) : new Date();
    const mins = parseInt(durationMinutes, 10) || 0;
    const endDate = new Date(startDate.getTime() + mins * 60000);
    return toDateTimeLocalValue(endDate);
  }, [sessionType, startedAt, durationMinutes, hasCustomStart]);

  const submit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setLoading(true);
    setErrorMsg('');
    try {
      const payload: any = {
        device_id: device.id,
        session_type: sessionType,
        play_mode: playMode,
        grace_period_minutes: sessionType === 'fixed' ? (parseInt(gracePeriod, 10) || 0) : 0,
      };

      if (mode === 'existing') {
        if (!customerId) throw new Error(language === 'ar' ? 'يرجى اختيار عميل مسجل' : 'Please select a customer');
        payload.customer_id = customerId;
      } else {
        payload.customer_name = name.trim() || undefined;
      }

      const now = new Date();
      if (hasCustomStart) {
        const start = fromDateTimeLocalValue(startedAt);
        if (start.getTime() > now.getTime() + 10000) {
          throw new Error(language === 'ar' ? 'وقت البدء لا يمكن أن يكون في المستقبل' : 'Start time cannot be in the future');
        }
        payload.started_at = start.toISOString();
      }

      if (sessionType === 'fixed') {
        payload.scheduled_end = fromDateTimeLocalValue(computedScheduledEnd).toISOString();
      }

      await dataService.startSession(payload);
      onDone();
    } catch (err: any) {
      const msg = apiErrorMessage(err, language === 'ar' ? 'فشل بدء الجلسة' : 'Could not start session');
      setErrorMsg(msg);
      if (err?.response?.data?.error?.code === 'NO_ACTIVE_SHIFT' || msg.includes('وردية') || msg.includes('shift')) {
        setHasActiveShift(false);
      }
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  if (hasActiveShift === false) {
    return (
      <Modal
        open
        title={language === 'ar' ? 'تنبيه: لا توجد وردية مفتوحة' : 'Warning: No Active Shift'}
        onClose={onClose}
        footer={
          <>
            <Button variant="ghost" onClick={onClose} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
              {t('cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                onClose();
                window.location.href = '/shifts';
              }}
              style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
            >
              {language === 'ar' ? 'الانتقال لصفحة الورديات لبدء الوردية' : 'Go to Shifts to Start'}
            </Button>
          </>
        }
      >
        <div style={{ textAlign: 'center', padding: '16px 8px' }}>
          <span className="material-symbols-outlined" style={{ fontSize: '48px', color: 'var(--accent-yellow)', marginBottom: '12px' }}>
            schedule
          </span>
          <h3 style={{ fontSize: '16px', fontWeight: 700, marginBottom: '8px', color: 'var(--text-primary)', fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
            {language === 'ar' ? 'يجب بدء الوردية أولاً' : 'Shift Required'}
          </h3>
          <p style={{ fontSize: '13px', color: 'var(--text-secondary)', lineHeight: 1.6, fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
            {language === 'ar'
              ? 'حسب قواعد النظام المحاسبي، لا يمكن بدء أي جلسات أو إصدار فواتير دون وجود وردية عمل مفتوحة للموظف لتسجيل العهدة والإيرادات.'
              : 'Per accounting rules, starting gaming sessions or generating invoices requires an active staff shift.'}
          </p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      title={language === 'ar' ? `بدء الجلسة · ${device.name}` : `Start Session · ${device.name}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>{t('cancel')}</Button>
          <Button
            loading={loading}
            disabled={mode === 'existing' && !customerId}
            onClick={submit}
            style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
          >
            {language === 'ar' ? 'بدء الجلسة' : 'Start Session'}
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', maxHeight: '70vh', overflowY: 'auto', paddingRight: '4px', textAlign: isRtl ? 'right' : 'left' }}>
        
        {/* Toggle Mode: Existing vs New Customer */}
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            className={mode === 'new' ? 'ccms-btn ccms-btn-primary' : 'ccms-btn ccms-btn-ghost'}
            style={{ flex: 1, fontSize: '13px', fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
            onClick={() => setMode('new')}
          >
            {language === 'ar' ? 'عميل جديد' : 'New Customer'}
          </button>
          <button
            type="button"
            className={mode === 'existing' ? 'ccms-btn ccms-btn-primary' : 'ccms-btn ccms-btn-ghost'}
            style={{ flex: 1, fontSize: '13px', fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
            onClick={() => setMode('existing')}
          >
            {language === 'ar' ? 'عميل مسجل' : 'Existing'}
          </button>
        </div>

        {mode === 'new' ? (
          <Input
            label={language === 'ar' ? 'اسم العميل (اختياري)' : 'Customer Display Name (optional)'}
            placeholder={language === 'ar' ? 'مثال: عمر خالد' : 'e.g. Omar Khalid'}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus
          />
        ) : (
          <>
            <Input
              label={language === 'ar' ? 'البحث عن عميل' : 'Search Customers'}
              placeholder={language === 'ar' ? 'اكتب اسم العميل...' : 'Type username...'}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCustomerId('');
              }}
            />
            <Select
              label={language === 'ar' ? 'اختر العميل*' : 'Select Customer*'}
              value={customerId}
              onChange={(e) => setCustomerId(e.target.value)}
              disabled={!customers || customers.length === 0}
            >
              <option value="">
                {customers === null 
                  ? (language === 'ar' ? 'جاري التحميل...' : 'Loading…') 
                  : filteredCustomers.length === 0 
                  ? (language === 'ar' ? 'لا توجد نتائج مطابقة' : 'No matching customers') 
                  : (language === 'ar' ? 'اختر عميلاً...' : 'Choose…')}
              </option>
              {filteredCustomers.map((c) => (
                <option key={c.id} value={c.id}>@{c.username} — {c.name}</option>
              ))}
            </Select>
          </>
        )}

        <hr style={{ border: '0', borderTop: '1px solid var(--border-default)', margin: '4px 0' }} />

        {/* Toggle Session Type */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <span className="ccms-eyebrow" style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
            {language === 'ar' ? 'نوع الجلسة' : 'Session Type'}
          </span>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              className={sessionType === 'open' ? 'ccms-btn ccms-btn-primary' : 'ccms-btn ccms-btn-ghost'}
              style={{ flex: 1, fontSize: '13px', fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
              onClick={() => setSessionType('open')}
            >
              {language === 'ar' ? 'وقت مفتوح' : 'Open Time'}
            </button>
            <button
              type="button"
              className={sessionType === 'fixed' ? 'ccms-btn ccms-btn-primary' : 'ccms-btn ccms-btn-ghost'}
              style={{ flex: 1, fontSize: '13px', fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}
              onClick={() => setSessionType('fixed')}
            >
              {language === 'ar' ? 'وقت محدد' : 'Fixed Time'}
            </button>
          </div>
        </div>

        {/* Start time */}
        <Input
          type="datetime-local"
          label={language === 'ar' ? 'وقت البدء (تعديل تاريخي)' : 'Start Time (Backdate)'}
          value={startedAt}
          max={toLocalISOString(new Date())}
          onChange={(e) => { setStartedAt(e.target.value); setHasCustomStart(true); }}
        />

        {sessionType === 'fixed' && (
          <>
            <div className="ccms-grid-form" style={{ gap: '12px' }}>
              <Input
                type="number"
                label={language === 'ar' ? 'المدة (بالدقائق)*' : 'Duration (minutes)*'}
                min="1"
                value={durationMinutes}
                onChange={(e) => setDurationMinutes(e.target.value)}
              />
              <Input
                type="number"
                label={language === 'ar' ? 'فترة السماح (بالدقائق)' : 'Grace Period (minutes)'}
                min="0"
                value={gracePeriod}
                onChange={(e) => setGracePeriod(e.target.value)}
              />
            </div>
            {durationMinutes && startedAt && (
              <div style={{ fontSize: '12px', color: 'var(--accent-cyan)' }}>
                {language === 'ar' ? 'نهاية الجلسة المجدولة:' : 'Scheduled End:'} <strong>{fromDateTimeLocalValue(computedScheduledEnd).toLocaleString(language === 'ar' ? 'ar-EG' : undefined)}</strong>
              </div>
            )}
          </>
        )}

        {errorMsg && (
          <div style={{ color: 'var(--accent-red)', fontSize: '13px', padding: '10px 12px', background: 'rgba(255, 68, 102, 0.1)', borderRadius: '8px', border: '1px solid rgba(255, 68, 102, 0.3)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div>{errorMsg}</div>
            {(errorMsg.includes('وردية') || errorMsg.includes('shift') || errorMsg.includes('400')) && (
              <Button
                variant="primary"
                onClick={() => {
                  onClose();
                  window.location.href = '/shifts';
                }}
                style={{ alignSelf: 'flex-start', fontSize: '12px', padding: '4px 12px', marginTop: '4px' }}
              >
                {language === 'ar' ? 'فتح صفحة الورديات لبدء الوردية' : 'Open Shifts to Start'}
              </Button>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ─── End Session modal ─────────────────────────────────────────────────
export function EndSessionModal({
  session,
  onClose,
  onDone,
}: {
  session: Session;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, language, isRtl } = useLanguage();
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const { walletQrUrl, walletPhoneNumber, bankDetails } = useSystemSettings();
  const { settings: tenantSettings } = useTenantSettings(true);
  const isAdmin = user?.role === 'admin';
  const canAdjustInvoice = isAdmin || Boolean(tenantSettings.staff_can_adjust_invoice);
  const canRoundInvoice = isAdmin || Boolean(tenantSettings.staff_can_round_invoice);
  const customerDisplay = (() => {
    const c = session.customer;
    if (c?.name && c.name !== 'Walk-in') return c.name;
    if (c?.username && !c.username.startsWith('walkin_')) return `@${c.username}`;
    return language === 'ar' ? 'عميل بدون حساب' : 'Walk-in';
  })();
  const [endedAt, setEndedAt] = useState(toDateTimeLocalValue(new Date()));
  const [hasCustomEnd, setHasCustomEnd] = useState(false);
  const [markPaid, setMarkPaid] = useState(true);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash');
  const [paymentRef, setPaymentRef] = useState('');
  const [showQrZoom, setShowQrZoom] = useState(false);
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [orders, setOrders] = useState<SessionOrder[] | null>(null);
  const [transfers, setTransfers] = useState<any[] | null>(null);
  const [pendingKitchenOrders, setPendingKitchenOrders] = useState<KitchenOrder[]>([]);
  const [resolvingOrderId, setResolvingOrderId] = useState<string | null>(null);

  // Discount state (percentage & fixed amount inputs)
  const [discountType, setDiscountType] = useState<'none' | 'percentage' | 'fixed'>('none');
  const [discountPercentVal, setDiscountPercentVal] = useState<string>('');
  const [discountFixedVal, setDiscountFixedVal] = useState<string>('');
  
  // Service fee state (percentage & fixed amount inputs)
  const [serviceType, setServiceType] = useState<'none' | 'percentage' | 'fixed'>('none');
  const [servicePercentVal, setServicePercentVal] = useState<string>('');
  const [serviceFixedVal, setServiceFixedVal] = useState<string>('');

  // Nearest-5 rounding mode state (server computes exact delta)
  const [roundingMode, setRoundingMode] = useState<RoundingMode>('none');

  const [invoiceNotes, setInvoiceNotes] = useState<string>('');

  useEffect(() => {
    if (!canAdjustInvoice) {
      setDiscountType('none');
      setDiscountPercentVal('');
      setDiscountFixedVal('');
      setServiceType('none');
      setServicePercentVal('');
      setServiceFixedVal('');
    }
  }, [canAdjustInvoice]);

  useEffect(() => {
    if (!canRoundInvoice) {
      setRoundingMode('none');
    }
  }, [canRoundInvoice]);

  const loadSessionOrderData = () => {
    dataService.listSessionOrders(session.id)
      .then(setOrders)
      .catch((err) => console.error('Failed to list session orders in end modal:', err));

    dataService.listSessionKitchenOrders(session.id)
      .then((list) => {
        setPendingKitchenOrders(list.filter((o) => ['pending', 'preparing', 'ready'].includes(o.status)));
      })
      .catch(() => {
        setPendingKitchenOrders([]);
      });
  };

  useEffect(() => {
    loadSessionOrderData();

    dataService.listSessionTransfers(session.id)
      .then(setTransfers)
      .catch((err) => console.error('Failed to list session transfers in end modal:', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);

  const handleResolveKitchenOrder = async (order: KitchenOrder, action: 'deliver' | 'cancel') => {
    setResolvingOrderId(order.id);
    setErrorMsg('');
    try {
      if (action === 'deliver') {
        await dataService.deliverKitchenOrder(order.id, { allowFromAnyActive: true });
      } else {
        await dataService.cancelKitchenOrder(
          order.id,
          language === 'ar' ? 'تم الإلغاء عند إنهاء الجلسة' : 'Cancelled at session checkout'
        );
      }
      loadSessionOrderData();
    } catch (err) {
      setErrorMsg(apiErrorMessage(err, 'Could not resolve kitchen order'));
    } finally {
      setResolvingOrderId(null);
    }
  };

  const startedTime = new Date(session.started_at).getTime();
  const endingTime = hasCustomEnd ? fromDateTimeLocalValue(endedAt).getTime() : Date.now();
  
  const pausedMinutes = session.total_paused_minutes || 0;
  const elapsedSec = Math.max(0, Math.floor((endingTime - startedTime) / 1000));
  const rawMinutes = elapsedSec > 0 ? Math.max(1, Math.round(elapsedSec / 60)) : 0;
  const effectiveMinutes = Math.max(0, rawMinutes - pausedMinutes);
  
  // Previous transfers (exact cent sum)
  const transfersCost = transfers
    ? transfers.reduce((sum, t) => sum + Math.round(Number(t.cost || 0) * 100), 0) / 100
    : 0;
  const transfersMinutes = transfers
    ? transfers.reduce((sum, t) => sum + Number(t.duration_minutes || 0), 0)
    : 0;
  
  const minBilling = 0;
  const billedMinutes = Math.max(minBilling, effectiveMinutes);
  const currentPlayMode: 'single' | 'multiplayer' =
    session.play_mode === 'multiplayer' ? 'multiplayer' : 'single';
  
  const rate = Number(
    session.hourly_rate_override !== null
      ? session.hourly_rate_override
      : (currentPlayMode === 'multiplayer' ? session.device?.hourly_rate_multi : session.device?.hourly_rate) ?? 0
  );

  let overtimeMinutes = 0;
  let overtimeCost = 0;

  if (session.session_type === 'fixed' && session.scheduled_end) {
    const scheduledMinutes = Math.max(0, Math.ceil((new Date(session.scheduled_end).getTime() - startedTime) / 60000));
    const graceMinutes = Number(session.grace_period_minutes || 0);
    overtimeMinutes = Math.max(0, effectiveMinutes - scheduledMinutes - graceMinutes);
    if (overtimeMinutes > 0) {
      overtimeCost = roundCurrency((overtimeMinutes / 60) * rate * 1.0);
    }
  }

  const baseMinutes = billedMinutes - overtimeMinutes;
  const baseCost = roundCurrency((baseMinutes / 60) * rate);
  const currentSegmentCost = roundCurrency(baseCost + overtimeCost);
  const totalDeviceCost = roundCurrency(currentSegmentCost + transfersCost);
  const totalPlayMinutes = billedMinutes + transfersMinutes;

  const allSegments: SessionTimeSegment[] = [
    ...(transfers ?? []).map((tr) => ({
      device_name: tr.from_device?.name ?? (language === 'ar' ? 'الجهاز السابق' : 'Previous Device'),
      play_mode: (tr.play_mode === 'multiplayer' ? 'multiplayer' : 'single') as 'single' | 'multiplayer',
      minutes: Number(tr.duration_minutes || 0),
      hourly_rate: Number(tr.hourly_rate || 0),
      cost: roundCurrency(Number(tr.cost || 0)),
      started_at: tr.started_at ?? null,
      ended_at: tr.transferred_at ?? null,
    })),
    {
      device_name: session.device?.name ?? (language === 'ar' ? 'الجهاز الحالي' : 'Current Device'),
      play_mode: currentPlayMode,
      minutes: billedMinutes,
      hourly_rate: rate,
      cost: currentSegmentCost,
      started_at: session.started_at ?? null,
      ended_at: null,
    },
  ];
  const sessionInitialStartIso =
    transfers && transfers.length > 0 && transfers[0].started_at
      ? transfers[0].started_at
      : session.started_at;

  // Café orders cost (exact cent sum)
  const cafeCost = orders
    ? orders.reduce((sum, ord) => sum + Math.round(Number(ord.total_price || 0) * 100), 0) / 100
    : 0;
  
  // Subtotal before discounts and fees
  const subtotal = roundCurrency(totalDeviceCost + cafeCost);

  // 1. Discount calculation (only if permitted)
  let parsedDiscountVal = 0;
  let discountAmount = 0;
  if (canAdjustInvoice && discountType === 'percentage') {
    parsedDiscountVal = parseFloat(discountPercentVal) || 0;
    if (parsedDiscountVal > 0) {
      discountAmount = roundCurrency(subtotal * (Math.min(100, parsedDiscountVal) / 100));
    }
  } else if (canAdjustInvoice && discountType === 'fixed') {
    parsedDiscountVal = parseFloat(discountFixedVal) || 0;
    if (parsedDiscountVal > 0) {
      discountAmount = Math.min(subtotal, roundCurrency(parsedDiscountVal));
    }
  }
  const afterDiscount = Math.max(0, roundCurrency(subtotal - discountAmount));

  // 2. Service fee calculation (only if permitted)
  let parsedServiceVal = 0;
  let serviceFee = 0;
  if (canAdjustInvoice && serviceType === 'percentage') {
    parsedServiceVal = parseFloat(servicePercentVal) || 0;
    if (parsedServiceVal > 0) {
      serviceFee = roundCurrency(afterDiscount * (parsedServiceVal / 100));
    }
  } else if (canAdjustInvoice && serviceType === 'fixed') {
    parsedServiceVal = parseFloat(serviceFixedVal) || 0;
    if (parsedServiceVal > 0) {
      serviceFee = roundCurrency(parsedServiceVal);
    }
  }
  const beforeRounding = Math.max(0, roundCurrency(afterDiscount + serviceFee));

  // 3. Nearest-5 cash rounding preview (server re-computes authoritatively from rounding_mode)
  const effectiveRoundingMode: RoundingMode = canRoundInvoice ? roundingMode : 'none';
  const roundingPreview = calculateNearestFiveRounding(beforeRounding, effectiveRoundingMode);
  const roundingDelta = roundingPreview.roundingDelta;
  const finalTotalCost = roundingPreview.roundedAmount;

  const submit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setLoading(true);
    setErrorMsg('');
    try {
      if (endingTime < startedTime) {
        throw new Error(language === 'ar' ? 'وقت الانتهاء لا يمكن أن يكون أقدم من بدء اللعب' : 'End time cannot be earlier than start time');
      }
      const now = new Date();
      if (endingTime > now.getTime() + 10000) {
        throw new Error(language === 'ar' ? 'وقت الانتهاء لا يمكن أن يكون في المستقبل' : 'End time cannot be in the future');
      }

      await dataService.endSession(session.id, {
        ended_at: hasCustomEnd ? fromDateTimeLocalValue(endedAt).toISOString() : new Date().toISOString(),
        mark_paid: markPaid,
        payment_method: paymentMethod,
        discount_type: canAdjustInvoice ? discountType : 'none',
        discount_value: canAdjustInvoice ? parsedDiscountVal : 0,
        service_fee: canAdjustInvoice ? serviceFee : 0,
        service_rate: canAdjustInvoice && serviceType === 'percentage' ? parsedServiceVal : 0,
        rounding_mode: effectiveRoundingMode,
        rounding_delta: 0,
        notes: invoiceNotes.trim() || undefined,
      });

      onDone();
    } catch (err: any) {
      const errCode = err?.response?.data?.error?.code;
      const errMessage = apiErrorMessage(err, err?.message || 'Could not end session');

      // Self-heal if the session was already ended on the server (e.g. stale UI or previous commit succeeded)
      if (errCode === 'SESSION_ENDED' || /session already ended/i.test(errMessage)) {
        onDone();
        return;
      }

      // On request timeout / transient network drop, verify whether the server actually committed the end
      if (!err?.response) {
        try {
          const activeList = await dataService.listSessions('active');
          if (!activeList.some((s) => s.id === session.id)) {
            onDone();
            return;
          }
        } catch {
          // Ignore verification error and show original error message
        }
      }

      if (errCode === 'KITCHEN_ORDERS_PENDING') {
        loadSessionOrderData();
      }
      setErrorMsg(errMessage);
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <>
      <Modal
        open
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: isMobile ? '10px' : '12px', minWidth: 0 }}>
            {!isMobile && (
              <div style={{
                width: '38px',
                height: '38px',
                borderRadius: '10px',
                background: 'linear-gradient(135deg, rgba(255, 68, 102, 0.2), rgba(255, 170, 0, 0.15))',
                border: '1px solid rgba(255, 68, 102, 0.4)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--accent-red)',
                flexShrink: 0,
              }}>
                <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>receipt_long</span>
              </div>
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: isMobile ? '15px' : '18px', fontWeight: 700, color: 'var(--text-primary)', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span>{language === 'ar' ? 'إنهاء الجلسة وإصدار الفاتورة' : 'End Session & Invoice'}</span>
                <span style={{
                  fontSize: '11px',
                  fontWeight: 600,
                  padding: '2px 10px',
                  borderRadius: '12px',
                  background: 'rgba(0, 194, 255, 0.15)',
                  color: 'var(--accent-cyan)',
                  border: '1px solid rgba(0, 194, 255, 0.3)',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}>
                  {session.device?.name ?? 'الجهاز'}
                </span>
              </div>
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '2px', overflowWrap: 'anywhere' }}>
                {language === 'ar'
                  ? `العميل: ${customerDisplay} · تسوية الحساب والوردية`
                  : `Customer: ${customerDisplay} · Checkout & Settlement`}
              </div>
            </div>
          </div>
        }
        onClose={onClose}
        width="min(1180px, 96vw)"
        bodyStyle={isMobile ? { padding: '12px 14px', overflowY: 'auto' } : { padding: '16px 20px', overflow: 'hidden' }}
        footer={
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: isMobile ? '10px' : '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span style={{ fontSize: isMobile ? '12px' : '13px', color: 'var(--text-secondary)' }}>
                {language === 'ar' ? 'المبلغ النهائي المطلوب:' : 'Final Amount Due:'}
              </span>
              <span style={{
                fontFamily: 'JetBrains Mono, monospace',
                fontSize: isMobile ? '16px' : '18px',
                fontWeight: 800,
                color: 'var(--accent-cyan)',
              }}>
                {formatCurrency(finalTotalCost)}
              </span>
            </div>
            <div style={{ display: 'flex', gap: '8px', width: isMobile ? '100%' : 'auto' }}>
              <Button variant="ghost" onClick={onClose} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
                {t('cancel')}
              </Button>
              <Button 
                variant="danger" 
                loading={loading} 
                disabled={session.is_paused || pendingKitchenOrders.length > 0}
                onClick={submit} 
                style={{
                  fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                  padding: isMobile ? '10px 14px' : '10px 24px',
                  fontWeight: 700,
                  fontSize: isMobile ? '13px' : '14px',
                  flex: isMobile ? 1 : undefined,
                  boxShadow: '0 0 16px rgba(255, 68, 102, 0.25)',
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span>
                {language === 'ar' ? `إنهاء ودفع (${formatCurrency(finalTotalCost)})` : `End & Checkout (${formatCurrency(finalTotalCost)})`}
              </Button>
            </div>
          </div>
        }
      >
        {/* 2-Column POS Checkout Layout (1-column single-scroll on mobile) */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: isMobile ? 'minmax(0, 1fr)' : 'minmax(0, 1.15fr) minmax(0, 1fr)',
            gap: isMobile ? '12px' : '20px',
            height: isMobile ? 'auto' : 'calc(78vh - 75px)',
            minHeight: isMobile ? 'unset' : '480px',
            maxHeight: isMobile ? 'none' : '660px',
            textAlign: isRtl ? 'right' : 'left',
          }}
        >
          {/* ================= COLUMN 1: SESSION CONSUMPTION & BREAKDOWN ================= */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              minHeight: 0,
              overflowY: isMobile ? 'visible' : 'auto',
              paddingRight: isMobile || isRtl ? 0 : '6px',
              paddingLeft: !isMobile && isRtl ? '6px' : 0,
            }}
          >
            {/* End Time Picker Row */}
            <div style={{
              padding: '12px 14px',
              background: 'var(--bg-surface)',
              borderRadius: '8px',
              border: '1px solid var(--border-default)',
            }}>
              <Input
                type="datetime-local"
                label={language === 'ar' ? 'وقت الانتهاء (تعديل وقت الحساب إذا لزم)' : 'End Time (Adjust if needed)'}
                value={endedAt}
                max={toLocalISOString(new Date())}
                onChange={(e) => { setEndedAt(e.target.value); setHasCustomEnd(true); }}
              />
            </div>

            {/* Session Consumption Breakdown Box */}
            <div
              style={{
                padding: '14px',
                background: 'var(--bg-surface)',
                borderRadius: '8px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                border: '1px solid var(--border-default)',
              }}
            >
              <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-cyan)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>timer</span>
                {language === 'ar' ? 'بيانات واستهلاك وقت الجلسة' : 'Session Duration & Device Usage'}
              </div>

              <Row label={language === 'ar' ? 'العميل' : 'Customer'} value={customerDisplay} />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '13px', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--text-secondary)' }}>{language === 'ar' ? 'الجهاز والنمط الحالي' : 'Current Device & Mode'}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--text-primary)', fontWeight: 600 }}>
                  <span>{session.device?.name}</span>
                  <PlayModeBadge mode={currentPlayMode} language={language} compact />
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', fontFamily: 'JetBrains Mono, monospace' }}>
                    ({formatCurrency(rate)}/{language === 'ar' ? 'س' : 'h'})
                  </span>
                </span>
              </div>
              <Row label={language === 'ar' ? 'تاريخ البدء' : 'Started At'} value={new Date(sessionInitialStartIso).toLocaleString(language === 'ar' ? 'ar-EG' : undefined)} />
              <Row 
                label={language === 'ar' ? 'الوقت المحسوب للمرحلة الحالية' : 'Current Segment Time'} 
                value={language === 'ar' 
                  ? `${effectiveMinutes} دقيقة`
                  : `${effectiveMinutes} minutes`
                } 
                valueColor="var(--accent-green)"
                isBold
              />
              {pausedMinutes > 0 && (
                <Row
                  label={language === 'ar' ? 'الوقت المعلّق' : 'Paused Time'}
                  value={`${pausedMinutes} ${language === 'ar' ? 'دقيقة' : 'min'}`}
                  valueColor="var(--accent-yellow)"
                />
              )}
              
              <Row label={language === 'ar' ? 'تكلفة المرحلة الحالية' : 'Current Segment Cost'} value={formatCurrency(currentSegmentCost)} isBold />

              {/* Full Ordered Play Segments & Single/Multiplayer Breakdown */}
              {transfers && transfers.length > 0 && (
                <>
                  <hr style={{ border: '0', borderTop: '1px dashed var(--border-default)', margin: '4px 0' }} />
                  <SessionSegmentsBreakdown
                    segments={allSegments}
                    totalMinutes={totalPlayMinutes}
                    totalCost={totalDeviceCost}
                  />
                </>
              )}

              {/* Overtime in fixed sessions */}
              {session.session_type === 'fixed' && overtimeMinutes > 0 && (
                <>
                  <hr style={{ border: '0', borderTop: '1px solid var(--border-default)', margin: '4px 0' }} />
                  <Row 
                    label={language === 'ar' ? 'دقائق الوقت الإضافي' : 'Overtime Minutes'} 
                    value={`${overtimeMinutes} دقيقة`} 
                    valueColor="var(--accent-red)"
                  />
                  <Row 
                    label={language === 'ar' ? 'تكلفة الوقت الإضافي' : 'Overtime Cost'} 
                    value={formatCurrency(overtimeCost)} 
                    valueColor="var(--accent-red)"
                  />
                </>
              )}

              {/* Café Orders */}
              {cafeCost > 0 && (
                <>
                  <hr style={{ border: '0', borderTop: '1px solid var(--border-default)', margin: '4px 0' }} />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <span style={{ fontSize: '11px', color: 'var(--accent-cyan)', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      {language === 'ar' ? `طلبات البوفيه (${orders?.length ?? 0} أصناف):` : 'Café Orders:'}
                    </span>
                    {(orders ?? []).map((ord) => (
                      <div key={ord.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--text-secondary)' }}>
                        <span>{ord.product?.name} (×{ord.quantity})</span>
                        <span style={{ fontFamily: 'JetBrains Mono, monospace' }}>{formatCurrency(ord.total_price)}</span>
                      </div>
                    ))}
                  </div>
                  <Row label={language === 'ar' ? 'إجمالي تكلفة البوفيه' : 'Total Café Cost'} value={formatCurrency(cafeCost)} valueColor="var(--accent-cyan)" isBold />
                </>
              )}

              <hr style={{ border: '0', borderTop: '1px solid var(--border-default)', margin: '4px 0' }} />
              
              {/* Subtotal */}
              <Row 
                label={language === 'ar' ? 'المجموع الفرعي (قبل الخصم والخدمة)' : 'Subtotal'} 
                value={formatCurrency(subtotal)} 
                valueColor="#FFFFFF" 
                isBold 
              />
            </div>

            {/* Invoice Notes Field */}
            <div style={{
              padding: '12px 14px',
              background: 'var(--bg-surface)',
              borderRadius: '8px',
              border: '1px solid var(--border-default)',
            }}>
              <Input
                label={language === 'ar' ? 'ملاحظات الفاتورة (اختياري)' : 'Invoice Notes (optional)'}
                placeholder={language === 'ar' ? 'مثال: سبب الخصم، العميل طلب كذا، ملاحظات خاصة...' : 'e.g. Discount reason...'}
                value={invoiceNotes}
                onChange={(e) => setInvoiceNotes(e.target.value)}
              />
            </div>
          </div>

          {/* ================= COLUMN 2: DISCOUNTS, FEES, PAYMENT & SETTLEMENT ================= */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              minHeight: 0,
              overflowY: isMobile ? 'visible' : 'auto',
              paddingRight: isMobile || isRtl ? 0 : '6px',
              paddingLeft: !isMobile && isRtl ? '6px' : 0,
            }}
          >
            {/* ─── SECTION 1: DISCOUNT / التخفيض ─── */}
            <div style={{ padding: '12px 14px', background: 'var(--bg-surface)', borderRadius: '8px', border: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: '10px', opacity: canAdjustInvoice ? 1 : 0.72 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: canAdjustInvoice ? 'var(--accent-cyan)' : 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>{canAdjustInvoice ? 'local_offer' : 'lock'}</span>
                  {language === 'ar' ? 'الخصم / التخفيض' : 'Discount'}
                </span>
                {!canAdjustInvoice ? (
                  <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--accent-red)', background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.3)', padding: '2px 8px', borderRadius: '999px' }}>
                    {language === 'ar' ? 'غير مسموح — تواصل مع المدير' : 'Locked — Contact Admin'}
                  </span>
                ) : discountAmount > 0 ? (
                  <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-green)', fontFamily: 'JetBrains Mono, monospace' }}>
                    - {formatCurrency(discountAmount)}
                  </span>
                ) : null}
              </div>

              {/* Side-by-Side: Percentage Box and Fixed Amount Box */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '10px', pointerEvents: canAdjustInvoice ? 'auto' : 'none', opacity: canAdjustInvoice ? 1 : 0.5 }}>
                {/* Field 1: Discount Percentage */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, color: discountType === 'percentage' ? 'var(--accent-cyan)' : 'var(--text-secondary)' }}>
                    {language === 'ar' ? 'نسبة مئوية (%)' : 'Percentage (%)'}
                  </label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="any"
                      placeholder="0"
                      disabled={!canAdjustInvoice}
                      value={discountPercentVal}
                      onChange={(e) => {
                        if (!canAdjustInvoice) return;
                        const v = e.target.value;
                        setDiscountPercentVal(v);
                        if (v && parseFloat(v) > 0) {
                          setDiscountType('percentage');
                          setDiscountFixedVal('');
                        } else if (!discountFixedVal) {
                          setDiscountType('none');
                        }
                      }}
                      style={{
                        width: '100%',
                        paddingTop: '8px', paddingBottom: '8px', paddingLeft: isRtl ? '30px' : '10px', paddingRight: isRtl ? '10px' : '30px',
                        background: discountType === 'percentage' ? 'rgba(0, 194, 255, 0.08)' : 'var(--bg-input)',
                        border: discountType === 'percentage' ? '1.5px solid var(--accent-cyan)' : '1px solid var(--border-default)',
                        borderRadius: '6px',
                        color: 'var(--text-primary)',
                        fontSize: '13px',
                        fontWeight: 700,
                        fontFamily: 'JetBrains Mono, monospace',
                        outline: 'none',
                      }}
                    />
                    <span style={{ position: 'absolute', [isRtl ? 'left' : 'right']: '8px', color: 'var(--text-muted)', fontSize: '12px', fontWeight: 700 }}>
                      %
                    </span>
                  </div>
                </div>

                {/* Field 2: Fixed Amount */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, color: discountType === 'fixed' ? 'var(--accent-cyan)' : 'var(--text-secondary)' }}>
                    {language === 'ar' ? 'مبلغ ثابت بالعملة (ج)' : 'Fixed Amount (EGP)'}
                  </label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      placeholder="0.00"
                      disabled={!canAdjustInvoice}
                      value={discountFixedVal}
                      onChange={(e) => {
                        if (!canAdjustInvoice) return;
                        const v = e.target.value;
                        setDiscountFixedVal(v);
                        if (v && parseFloat(v) > 0) {
                          setDiscountType('fixed');
                          setDiscountPercentVal('');
                        } else if (!discountPercentVal) {
                          setDiscountType('none');
                        }
                      }}
                      style={{
                        width: '100%',
                        paddingTop: '8px', paddingBottom: '8px', paddingLeft: isRtl ? '34px' : '10px', paddingRight: isRtl ? '10px' : '34px',
                        background: discountType === 'fixed' ? 'rgba(0, 194, 255, 0.08)' : 'var(--bg-input)',
                        border: discountType === 'fixed' ? '1.5px solid var(--accent-cyan)' : '1px solid var(--border-default)',
                        borderRadius: '6px',
                        color: 'var(--text-primary)',
                        fontSize: '13px',
                        fontWeight: 700,
                        fontFamily: 'JetBrains Mono, monospace',
                        outline: 'none',
                      }}
                    />
                    <span style={{ position: 'absolute', [isRtl ? 'left' : 'right']: '8px', color: 'var(--text-muted)', fontSize: '11px' }}>
                      {language === 'ar' ? 'ج' : 'EGP'}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* ─── SECTION 2: SERVICE FEE / خدمة الصالة ─── */}
            <div style={{ padding: '12px 14px', background: 'var(--bg-surface)', borderRadius: '8px', border: '1px solid var(--border-default)', display: 'flex', flexDirection: 'column', gap: '10px', opacity: canAdjustInvoice ? 1 : 0.72 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '12px', fontWeight: 700, color: canAdjustInvoice ? 'var(--accent-yellow)' : 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>{canAdjustInvoice ? 'room_service' : 'lock'}</span>
                  {language === 'ar' ? 'رسوم الخدمة / خدمة الصالة' : 'Service Fee'}
                </span>
                {!canAdjustInvoice ? (
                  <span style={{ fontSize: '11px', fontWeight: 700, color: 'var(--accent-red)', background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.3)', padding: '2px 8px', borderRadius: '999px' }}>
                    {language === 'ar' ? 'غير مسموح — تواصل مع المدير' : 'Locked — Contact Admin'}
                  </span>
                ) : serviceFee > 0 ? (
                  <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-yellow)', fontFamily: 'JetBrains Mono, monospace' }}>
                    + {formatCurrency(serviceFee)}
                  </span>
                ) : null}
              </div>

              {/* Side-by-Side: Percentage Box and Fixed Amount Box */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '10px', pointerEvents: canAdjustInvoice ? 'auto' : 'none', opacity: canAdjustInvoice ? 1 : 0.5 }}>
                {/* Field 1: Service Percentage */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, color: serviceType === 'percentage' ? 'var(--accent-yellow)' : 'var(--text-secondary)' }}>
                    {language === 'ar' ? 'نسبة مئوية (%)' : 'Percentage (%)'}
                  </label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="any"
                      placeholder="0"
                      disabled={!canAdjustInvoice}
                      value={servicePercentVal}
                      onChange={(e) => {
                        if (!canAdjustInvoice) return;
                        const v = e.target.value;
                        setServicePercentVal(v);
                        if (v && parseFloat(v) > 0) {
                          setServiceType('percentage');
                          setServiceFixedVal('');
                        } else if (!serviceFixedVal) {
                          setServiceType('none');
                        }
                      }}
                      style={{
                        width: '100%',
                        paddingTop: '8px', paddingBottom: '8px', paddingLeft: isRtl ? '30px' : '10px', paddingRight: isRtl ? '10px' : '30px',
                        background: serviceType === 'percentage' ? 'rgba(245, 158, 11, 0.08)' : 'var(--bg-input)',
                        border: serviceType === 'percentage' ? '1.5px solid var(--accent-yellow)' : '1px solid var(--border-default)',
                        borderRadius: '6px',
                        color: 'var(--text-primary)',
                        fontSize: '13px',
                        fontWeight: 700,
                        fontFamily: 'JetBrains Mono, monospace',
                        outline: 'none',
                      }}
                    />
                    <span style={{ position: 'absolute', [isRtl ? 'left' : 'right']: '8px', color: 'var(--text-muted)', fontSize: '12px', fontWeight: 700 }}>
                      %
                    </span>
                  </div>
                </div>

                {/* Field 2: Fixed Service Amount */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label style={{ fontSize: '11px', fontWeight: 600, color: serviceType === 'fixed' ? 'var(--accent-yellow)' : 'var(--text-secondary)' }}>
                    {language === 'ar' ? 'مبلغ ثابت بالعملة (ج)' : 'Fixed Amount (EGP)'}
                  </label>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      placeholder="0.00"
                      disabled={!canAdjustInvoice}
                      value={serviceFixedVal}
                      onChange={(e) => {
                        if (!canAdjustInvoice) return;
                        const v = e.target.value;
                        setServiceFixedVal(v);
                        if (v && parseFloat(v) > 0) {
                          setServiceType('fixed');
                          setServicePercentVal('');
                        } else if (!servicePercentVal) {
                          setServiceType('none');
                        }
                      }}
                      style={{
                        width: '100%',
                        paddingTop: '8px', paddingBottom: '8px', paddingLeft: isRtl ? '34px' : '10px', paddingRight: isRtl ? '10px' : '34px',
                        background: serviceType === 'fixed' ? 'rgba(245, 158, 11, 0.08)' : 'var(--bg-input)',
                        border: serviceType === 'fixed' ? '1.5px solid var(--accent-yellow)' : '1px solid var(--border-default)',
                        borderRadius: '6px',
                        color: 'var(--text-primary)',
                        fontSize: '13px',
                        fontWeight: 700,
                        fontFamily: 'JetBrains Mono, monospace',
                        outline: 'none',
                      }}
                    />
                    <span style={{ position: 'absolute', [isRtl ? 'left' : 'right']: '8px', color: 'var(--text-muted)', fontSize: '11px' }}>
                      {language === 'ar' ? 'ج' : 'EGP'}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* ─── SECTION 2.5: NEAREST-5 ROUNDING / تقريب الفكة ─── */}
            <RoundingControlBox
              beforeRounding={beforeRounding}
              roundingMode={effectiveRoundingMode}
              onChangeMode={setRoundingMode}
              allowed={canRoundInvoice}
            />

            {/* ─── SECTION 3: FINAL NET TOTAL BOX ─── */}
            <div
              style={{
                padding: '14px 16px',
                background: 'linear-gradient(135deg, rgba(0, 194, 255, 0.1) 0%, rgba(0, 102, 255, 0.04) 100%)',
                border: '1.5px solid rgba(0, 194, 255, 0.35)',
                borderRadius: '10px',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
                boxShadow: '0 0 15px rgba(0, 194, 255, 0.1)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '14px', fontWeight: 800, color: '#FFFFFF' }}>
                  {language === 'ar' ? 'الإجمالي الصافي المطلوب دفعه:' : 'Net Total Due:'}
                </span>
                <span
                  style={{
                    fontSize: '26px',
                    fontWeight: 900,
                    color: 'var(--accent-cyan)',
                    fontFamily: 'JetBrains Mono, monospace',
                    textShadow: '0 0 14px rgba(0, 194, 255, 0.4)',
                  }}
                >
                  {formatCurrency(finalTotalCost)}
                </span>
              </div>

              {(discountAmount > 0 || serviceFee > 0 || roundingDelta !== 0) && (
                <div style={{ display: 'flex', gap: '12px', fontSize: '12px', color: 'var(--text-secondary)', flexWrap: 'wrap', paddingTop: '4px', borderTop: '1px dashed rgba(255,255,255,0.1)' }}>
                  <span>{language === 'ar' ? 'المجموع الفرعي:' : 'Subtotal:'} {formatCurrency(subtotal)}</span>
                  {discountAmount > 0 && <span style={{ color: 'var(--accent-green)', fontWeight: 600 }}>{language === 'ar' ? 'خصم:' : 'Discount:'} -{formatCurrency(discountAmount)}</span>}
                  {serviceFee > 0 && <span style={{ color: 'var(--accent-yellow)', fontWeight: 600 }}>{language === 'ar' ? 'خدمة:' : 'Service:'} +{formatCurrency(serviceFee)}</span>}
                  {roundingDelta !== 0 && (
                    <span style={{ color: roundingDelta < 0 ? 'var(--accent-green)' : '#38bdf8', fontWeight: 600 }}>
                      {language === 'ar' ? 'تقريب:' : 'Rounding:'} {roundingDelta < 0 ? `-${formatCurrency(Math.abs(roundingDelta))}` : `+${formatCurrency(roundingDelta)}`}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* ─── SECTION 4: PAYMENT METHOD & SETTLEMENT ─── */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', padding: '12px 14px', background: 'var(--bg-surface)', borderRadius: '8px', border: '1px solid var(--border-default)' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: 600, color: 'var(--text-primary)' }}>
                <input 
                  type="checkbox" 
                  checked={markPaid} 
                  onChange={(e) => setMarkPaid(e.target.checked)} 
                />
                {language === 'ar' ? 'تسجيل الفاتورة كمدفوعة فوراً في الوردية' : 'Mark as Paid Immediately in Shift'}
              </label>
              
              {markPaid && (
                <>
                  <Select
                    label={language === 'ar' ? 'طريقة الدفع' : 'Payment Method'}
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                  >
                    <option value="cash">{language === 'ar' ? 'نقدي (Cash)' : 'Cash'}</option>
                    <option value="card">{language === 'ar' ? 'فيزا / كارت ائتمان (POS)' : 'Credit/Debit Card'}</option>
                    <option value="transfer">{language === 'ar' ? 'تحويل بنكي / InstaPay' : 'Bank Transfer'}</option>
                    <option value="wallet">{language === 'ar' ? 'محفظة إلكترونية (فودافون كاش)' : 'Digital Wallet'}</option>
                  </Select>

                  {/* Wallet Details & QR Code display */}
                  {paymentMethod === 'wallet' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '6px', padding: '12px', background: 'var(--bg-input)', border: '1px solid rgba(34, 197, 94, 0.3)', borderRadius: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--accent-green)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>qr_code_2</span>
                          {language === 'ar' ? 'سداد عبر المحفظة الإلكترونية (فودافون كاش)' : 'Pay via E-Wallet (Vodafone Cash)'}
                        </span>
                        {walletQrUrl && (
                          <button 
                            type="button" 
                            className="ccms-btn ccms-btn-ghost" 
                            style={{ fontSize: '11px', padding: '2px 8px', color: 'var(--accent-green)' }}
                            onClick={() => setShowQrZoom(true)}
                          >
                            {language === 'ar' ? 'تكبير الـ QR' : 'Zoom QR'}
                          </button>
                        )}
                      </div>

                      {walletQrUrl ? (
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'center', background: '#FFFFFF', padding: '10px', borderRadius: '8px', border: '1px solid rgba(0,0,0,0.1)' }}>
                          <img 
                            src={walletQrUrl} 
                            alt="Vodafone Cash QR" 
                            style={{ width: '80px', height: '80px', objectFit: 'contain', cursor: 'pointer', borderRadius: '4px' }} 
                            onClick={() => setShowQrZoom(true)}
                          />
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', color: '#1E293B' }}>
                            <span style={{ fontSize: '12px', fontWeight: 700, color: '#0F172A' }}>
                              {language === 'ar' ? 'امسح الـ QR للتحويل الفوري' : 'Scan QR code to pay'}
                            </span>
                            {walletPhoneNumber ? (
                              <span style={{ fontSize: '13px', fontWeight: 800, color: '#D97706', fontFamily: 'JetBrains Mono, monospace', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>phone_iphone</span>
                                {walletPhoneNumber}
                              </span>
                            ) : (
                              <span style={{ fontSize: '11px', color: '#475569' }}>
                                {language === 'ar' ? 'حوالة فودافون كاش المباشرة' : 'Vodafone Cash Direct Wallet'}
                              </span>
                            )}
                            <span style={{ fontSize: '10px', color: '#64748B' }}>
                              {language === 'ar' ? 'تأكد من مطابقة المبلغ قبل إتمام العملية' : 'Please verify amount before transfer'}
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div style={{ padding: '10px', background: 'rgba(234, 179, 8, 0.1)', border: '1px solid rgba(234, 179, 8, 0.3)', borderRadius: '6px', fontSize: '12px', color: 'var(--accent-yellow)', lineHeight: '1.5', display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>info</span>
                          <span>{language === 'ar' ? 'لم يتم تعيين صورة الـ QR للمحفظة في الإعدادات بعد.' : 'No E-Wallet QR image set in settings yet.'}</span>
                        </div>
                      )}

                      <Input
                        label={language === 'ar' ? 'رقم عملية المحفظة / رقم المحوّل (اختياري)' : 'Wallet Transaction Ref / Phone (optional)'}
                        placeholder={language === 'ar' ? 'مثال: 010xxx أو رقم العملية' : 'e.g. 010xxx or TxID'}
                        value={paymentRef}
                        onChange={(e) => setPaymentRef(e.target.value)}
                      />
                    </div>
                  )}

                  {/* Card POS Details */}
                  {paymentMethod === 'card' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px', padding: '12px', background: 'rgba(0, 194, 255, 0.05)', border: '1px solid rgba(0, 194, 255, 0.2)', borderRadius: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700, color: 'var(--accent-cyan)' }}>
                        <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>credit_card</span>
                        {language === 'ar' ? 'دفع عبر ماكينة الفيزا (POS)' : 'Card Terminal (POS)'}
                      </div>
                      <Input
                        label={language === 'ar' ? 'رقم العملية / مرجع ماكينة الـ POS (اختياري)' : 'POS Transaction Ref / Auth Code (optional)'}
                        placeholder={language === 'ar' ? 'مثال: Auth Code #123456' : 'e.g. Auth Code #123456'}
                        value={paymentRef}
                        onChange={(e) => setPaymentRef(e.target.value)}
                      />
                    </div>
                  )}

                  {/* Bank Transfer Details */}
                  {paymentMethod === 'transfer' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px', padding: '12px', background: 'rgba(168, 85, 247, 0.08)', border: '1px solid rgba(168, 85, 247, 0.3)', borderRadius: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700, color: '#c084fc' }}>
                        <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>account_balance</span>
                        {language === 'ar' ? 'تحويل بنكي / InstaPay' : 'Bank Transfer / InstaPay'}
                      </div>
                      {bankDetails ? (
                        <div style={{ fontSize: '12px', background: '#111', padding: '8px', borderRadius: '6px', border: '1px solid var(--border-default)', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap' }}>
                          {bankDetails}
                        </div>
                      ) : (
                        <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {language === 'ar' ? 'يمكنك تدوين بيانات الحساب البنكي من صفحة الإعدادات.' : 'You can configure bank details in Settings.'}
                        </div>
                      )}
                      <Input
                        label={language === 'ar' ? 'رقم مرجع التحويل / اسم المحوّل (اختياري)' : 'Bank Reference / Sender Name (optional)'}
                        placeholder={language === 'ar' ? 'رقم الحوالة أو الاسم' : 'Transfer Ref or Name'}
                        value={paymentRef}
                        onChange={(e) => setPaymentRef(e.target.value)}
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Pending Kitchen Orders Blocker Panel */}
            {pendingKitchenOrders.length > 0 && (
              <div
                style={{
                  padding: '12px 14px',
                  borderRadius: '10px',
                  background: 'rgba(255, 122, 0, 0.1)',
                  border: '1.5px solid rgba(255, 122, 0, 0.5)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--accent-orange)', fontWeight: 800, fontSize: '13px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>skillet</span>
                  <span>
                    {language === 'ar'
                      ? `توجد ${pendingKitchenOrders.length} طلبات مطبخ مفتوحة لهذه الجلسة! يجب تسليمها أو إلغاؤها قبل إنهاء الجلسة:`
                      : `${pendingKitchenOrders.length} open kitchen order(s) must be delivered or cancelled before checkout:`}
                  </span>
                </div>
                {pendingKitchenOrders.map((ko) => (
                  <div
                    key={ko.id}
                    style={{
                      padding: '10px 12px',
                      borderRadius: '8px',
                      background: 'var(--bg-surface)',
                      border: '1px solid var(--border-default)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '10px',
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ fontSize: '12px' }}>
                      <strong style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '14px' }}>#{ko.order_number}</strong>{' '}
                      <span style={{ color: 'var(--accent-green)', fontWeight: 700, fontFamily: 'JetBrains Mono, monospace' }}>
                        ({formatCurrency(ko.total_amount)})
                      </span>{' '}
                      <span style={{ color: 'var(--text-secondary)' }}>
                        · {ko.status === 'ready'
                          ? (language === 'ar' ? 'جاهز للاستلام' : 'Ready')
                          : ko.status === 'preparing'
                            ? (language === 'ar' ? 'جاري التجهيز' : 'Preparing')
                            : (language === 'ar' ? 'بانتظار المطبخ' : 'Pending')}
                      </span>
                      {ko.items && ko.items.length > 0 && (
                        <div style={{ fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
                          {ko.items.map((it) => `${it.quantity}× ${it.product_name}`).join('، ')}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <Button
                        loading={resolvingOrderId === ko.id}
                        onClick={() => handleResolveKitchenOrder(ko, 'deliver')}
                        style={{
                          minHeight: '30px',
                          padding: '4px 10px',
                          fontSize: '11px',
                          background: 'rgba(34, 197, 94, 0.16)',
                          borderColor: 'rgba(34, 197, 94, 0.45)',
                          color: '#4ADE80',
                        }}
                      >
                        {language === 'ar' ? 'تسليم وإضافة للفاتورة' : 'Deliver & Bill'}
                      </Button>
                      <Button
                        variant="danger"
                        loading={resolvingOrderId === ko.id}
                        onClick={() => handleResolveKitchenOrder(ko, 'cancel')}
                        style={{ minHeight: '30px', padding: '4px 10px', fontSize: '11px' }}
                      >
                        {language === 'ar' ? 'إلغاء الطلب' : 'Cancel'}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Session Paused Alert */}
            {session.is_paused && (
              <div style={{ color: 'var(--accent-yellow)', fontSize: '13px', padding: '10px 12px', background: 'rgba(245, 158, 11, 0.1)', borderRadius: '6px', border: '1px solid var(--accent-yellow)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>pause_circle</span>
                <span>{language === 'ar' ? 'الجلسة معلّقة حالياً. يرجى استئناف الجلسة أولاً قبل إنهائها.' : 'Session is currently paused. Please resume the session before ending it.'}</span>
              </div>
            )}

            {/* Error Message */}
            {errorMsg && (
              <div style={{ color: 'var(--accent-red)', fontSize: '13px', padding: '10px 12px', background: 'rgba(255, 68, 102, 0.12)', borderRadius: '6px', border: '1px solid rgba(255, 68, 102, 0.35)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>error</span>
                <span>{errorMsg}</span>
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* QR Code Zoom Popup Modal */}
      {/* QR Code Zoom Popup Modal */}
      {showQrZoom && walletQrUrl && (
        <Modal
          open
          title={language === 'ar' ? 'رمز QR المحفظة الإلكترونية (فودافون كاش)' : 'E-Wallet QR Code (Vodafone Cash)'}
          onClose={() => setShowQrZoom(false)}
          width={380}
          footer={
            <Button onClick={() => setShowQrZoom(false)} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
              {language === 'ar' ? 'إغلاق' : 'Close'}
            </Button>
          }
        >
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '14px', padding: '10px' }}>
            <div style={{ background: '#FFFFFF', padding: '16px', borderRadius: '16px', boxShadow: '0 0 24px rgba(34, 197, 94, 0.3)' }}>
              <img src={walletQrUrl} alt="QR Code Large" style={{ width: '240px', height: '240px', objectFit: 'contain' }} />
            </div>
            {walletPhoneNumber && (
              <div style={{ fontSize: '16px', fontWeight: 800, color: 'var(--accent-green)', fontFamily: 'JetBrains Mono, monospace', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>phone_iphone</span>
                {walletPhoneNumber}
              </div>
            )}
            <p style={{ fontSize: '12px', color: 'var(--text-secondary)', textAlign: 'center', margin: 0 }}>
              {language === 'ar' ? 'قم بمسح الكود من تطبيق محفظتك الإلكترونية على الهاتف لإكمال عملية التحويل.' : 'Scan code using your mobile wallet app to complete payment.'}
            </p>
          </div>
        </Modal>
      )}
    </>
  );
}

// ─── Edit Session modal ─────────────────────────────────────────────────
export function EditSessionModal({
  session,
  onClose,
  onDone,
}: {
  session: Session;
  onClose: () => void;
  onDone: () => void;
}) {
  const { t, language, isRtl } = useLanguage();
  const [startedAt, setStartedAt] = useState(toLocalISOString(new Date(session.started_at)));
  const [scheduledEnd, setScheduledEnd] = useState(session.scheduled_end ? toLocalISOString(new Date(session.scheduled_end)) : '');
  const [gracePeriod, setGracePeriod] = useState(session.grace_period_minutes.toString());
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const submit = async () => {
    setLoading(true);
    setErrorMsg('');
    try {
      const start = fromDateTimeLocalValue(startedAt);
      const origStart = new Date(session.started_at);
      const now = new Date();
      if (start.getTime() > now.getTime() + 10000) {
        throw new Error(language === 'ar' ? 'وقت البدء لا يمكن أن يكون في المستقبل' : 'Start time cannot be in the future');
      }

      if (start.getTime() > origStart.getTime() + 1000) {
        throw new Error(
          language === 'ar'
            ? 'غير مسموح بتقديم وقت البدء لزمن أحدث من الوقت الأصلي لمنع التلاعب بالحسابات (يُسمح فقط بالتأريخ التراجعي Backdate).'
            : 'Start time cannot be moved forward to a later time than the original start time.'
        );
      }

      const patch: any = {
        started_at: start.toISOString(),
      };

      if (session.session_type === 'fixed') {
        if (!scheduledEnd) throw new Error(language === 'ar' ? 'وقت الانتهاء المجدول مطلوب للجلسات المحددة' : 'Scheduled end is required for fixed sessions');
        const end = fromDateTimeLocalValue(scheduledEnd);
        if (end.getTime() <= start.getTime()) {
          throw new Error(language === 'ar' ? 'وقت الانتهاء المجدول يجب أن يكون بعد وقت البدء' : 'Scheduled end must be after started_at');
        }
        patch.scheduled_end = end.toISOString();
        patch.grace_period_minutes = parseInt(gracePeriod, 10) || 0;
      }

      await dataService.updateSession(session.id, patch);
      onDone();
    } catch (err: any) {
      setErrorMsg(err.message || apiErrorMessage(err, 'Could not update session'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open
      title={language === 'ar' ? `تعديل الجلسة النشطة · ${session.device?.name ?? 'الجهاز'}` : `Edit Active Session · ${session.device?.name ?? 'Device'}`}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>{t('cancel')}</Button>
          <Button loading={loading} onClick={submit} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>
            {language === 'ar' ? 'حفظ التغييرات' : 'Save Changes'}
          </Button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', textAlign: isRtl ? 'right' : 'left' }}>
        <p style={{ color: 'var(--text-secondary)', fontSize: '13px' }}>
          {language === 'ar' 
            ? 'تعديل خيارات الجلسة الحالية. سيتم تسجيل أي تغيير في سجل التدقيق لأمان النظام.'
            : 'Adjust active session parameters. Every change will be logged in the audit trail.'}
        </p>

        <Input
          type="datetime-local"
          label={language === 'ar' ? 'وقت البدء (تأريخ تراجعي فقط - Backdate Only)' : 'Start Time (Backdate Only)'}
          value={startedAt}
          max={toLocalISOString(new Date(session.started_at))}
          onChange={(e) => setStartedAt(e.target.value)}
        />

        {session.session_type === 'fixed' && (
          <>
            <Input
              type="datetime-local"
              label={language === 'ar' ? 'نهاية الجلسة المجدولة' : 'Scheduled End Time'}
              value={scheduledEnd}
              onChange={(e) => setScheduledEnd(e.target.value)}
            />
            <Input
              type="number"
              label={language === 'ar' ? 'فترة السماح (بالدقائق)' : 'Grace Period (minutes)'}
              min="0"
              value={gracePeriod}
              onChange={(e) => setGracePeriod(e.target.value)}
            />
          </>
        )}

        {errorMsg && (
          <div style={{ color: 'var(--accent-red)', fontSize: '13px', padding: '8px', background: 'rgba(255, 68, 102, 0.1)', borderRadius: '6px', border: '1px solid rgba(255, 68, 102, 0.3)' }}>
            {errorMsg}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ─── Local Sub-Modal to view Audit Logs ───────────────────────────────
export function AuditLogModal({ 
  session, 
  onClose 
}: { 
  session: Session; 
  onClose: () => void 
}) {
  const { language, isRtl } = useLanguage();
  const [logs, setLogs] = useState<SessionAuditLog[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    dataService.getSessionAuditLogs(session.id)
      .then(setLogs)
      .catch(() => setLogs([]))
      .finally(() => setLoading(false));
  }, [session.id]);

  return (
    <Modal
      open
      title={language === 'ar' ? `سجل تدقيق وتغييرات الجلسة · @${session.customer?.username ?? 'walkin'}` : `Session Audit Trail · @${session.customer?.username ?? 'walkin'}`}
      onClose={onClose}
      footer={<Button onClick={onClose} style={{ fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit' }}>{language === 'ar' ? 'إغلاق' : 'Close'}</Button>}
    >
      {loading ? (
        <LoadingSpinner label={language === 'ar' ? 'جاري جلب سجلات التدقيق...' : 'Fetching audit logs…'} />
      ) : !logs || logs.length === 0 ? (
        <p style={{ color: 'var(--text-secondary)', fontSize: '13px', textAlign: 'center', padding: '16px' }}>
          {language === 'ar' ? 'لم يتم العثور على أي تغييرات مسجلة.' : 'No audit records found.'}
        </p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: '50vh', overflowY: 'auto', paddingRight: '4px', textAlign: isRtl ? 'right' : 'left' }}>
          {logs.map((log) => (
            <div 
              key={log.id} 
              style={{
                padding: '10px 12px',
                background: 'var(--bg-input)',
                borderRadius: '8px',
                border: '1px solid var(--border-default)',
                fontSize: '12px'
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--accent-cyan)', marginBottom: '4px' }}>
                <span style={{ fontWeight: 'bold' }}>{language === 'ar' ? `تم تعديل حقل: ${log.field_changed}` : `Changed: ${log.field_changed}`}</span>
                <span style={{ color: 'var(--text-secondary)' }}>{new Date(log.edited_at).toLocaleString(language === 'ar' ? 'ar-EG' : undefined)}</span>
              </div>
              <div style={{ color: 'var(--text-primary)', wordBreak: 'break-all' }}>
                <strong>{language === 'ar' ? 'القيمة السابقة:' : 'Old:'}</strong> {log.old_value !== null ? log.old_value : '—'} <br />
                <strong>{language === 'ar' ? 'القيمة الجديدة:' : 'New:'}</strong> {log.new_value !== null ? log.new_value : '—'}
              </div>
              {log.editor?.full_name && (
                <div style={{ color: 'var(--text-secondary)', fontSize: '11px', marginTop: '6px', textAlign: isRtl ? 'left' : 'right' }}>
                  {language === 'ar' ? `تم التعديل بواسطة الموظف: ` : `Edited by: `}<strong>{log.editor.full_name}</strong>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

function Row({ 
  label, 
  value, 
  valueColor = 'var(--text-primary)', 
  isBold = false 
}: { 
  label: string; 
  value: string; 
  valueColor?: string; 
  isBold?: boolean 
}) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '12px', flexWrap: 'wrap', fontSize: '13px' }}>
      <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
      <span style={{ color: valueColor, fontWeight: isBold ? 700 : 500, overflowWrap: 'anywhere' }}>{value}</span>
    </div>
  );
}
