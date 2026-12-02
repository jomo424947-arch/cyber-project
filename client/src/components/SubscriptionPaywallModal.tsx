import { useState } from 'react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import { apiErrorMessage, isLocalNetworkHost } from '../services/http';

interface SubscriptionPaywallModalProps {
  open: boolean;
  onClose: () => void;
  canDismiss?: boolean;
}

export function SubscriptionPaywallModal({
  open,
  onClose,
  canDismiss = true,
}: SubscriptionPaywallModalProps) {
  const { language } = useLanguage();
  const { toast } = useToast();
  const { user, isAdmin, tenant, licenseInfo, publicConfig, refreshLicenseNow, upgradeOffline, offlineEdition, cloudSyncDisabled, machineId } = useAuth();
  const isAr = language === 'ar';

  const [selectedPlanId, setSelectedPlanId] = useState<string>('monthly');
  const [refreshing, setRefreshing] = useState(false);
  const [offlineKeyInput, setOfflineKeyInput] = useState('');
  const [upgradingOffline, setUpgradingOffline] = useState(false);

  const isLocalInstall =
    offlineEdition ||
    cloudSyncDisabled ||
    (typeof window !== 'undefined' && (!!(window as any).electronAPI || isLocalNetworkHost(window.location.hostname)));

  const handleApplyOfflineKey = async () => {
    const trimmed = offlineKeyInput.trim();
    if (!trimmed) {
      toast(isAr ? 'يرجى لصق كود الترخيص الأوفلاين أولاً' : 'Please paste your signed offline license key first', 'error');
      return;
    }
    setUpgradingOffline(true);
    try {
      const res = await upgradeOffline(trimmed);
      setOfflineKeyInput('');
      toast(
        res?.message || (isAr ? 'تم تفعيل وترقية الترخيص الأوفلاين بنجاح!' : 'Offline license upgraded successfully!'),
        'success'
      );
      onClose();
    } catch (err) {
      toast(apiErrorMessage(err, isAr ? 'فشل تفعيل كود الترخيص الأوفلاين' : 'Failed to verify offline license key'), 'error');
    } finally {
      setUpgradingOffline(false);
    }
  };

  const commercial = publicConfig?.commercial;
  const plans = commercial?.plans ?? [];
  const whatsappNumbers = commercial?.whatsapp_numbers ?? [];
  const currencyLabel = isAr ? (commercial?.currency_ar || 'ج.م') : (commercial?.currency || 'EGP');

  const effectiveStatus = licenseInfo?.effective_status || licenseInfo?.status || tenant?.status || 'expired';
  const selectedPlan = plans.find((p) => p.id === selectedPlanId) || plans[0];

  const buildWaLink = (waDigits: string) => {
    const cafe = licenseInfo?.tenant_name || tenant?.name || '—';
    const email = licenseInfo?.owner_email || tenant?.owner_email || user?.email || '—';
    const phone = licenseInfo?.phone || tenant?.phone || '—';
    const planText = selectedPlan
      ? `${isAr ? selectedPlan.name_ar : selectedPlan.name_en} (${selectedPlan.price} ${currencyLabel})`
      : selectedPlanId;

    const msg = isAr
      ? `مرحباً، أريد الاشتراك وتفعيل نظام CCMS.\nاسم المكان: ${cafe}\nالبريد: ${email}\nالموبايل: ${phone}\nالباقة المطلوبة: ${planText}`
      : `Hello, I would like to subscribe and activate CCMS.\nCafe: ${cafe}\nEmail: ${email}\nMobile: ${phone}\nPlan: ${planText}`;

    return `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
  };

  const handleCheckActivation = async () => {
    setRefreshing(true);
    try {
      const updated = await refreshLicenseNow();
      if (updated && (updated.effective_status === 'active' || updated.effective_status === 'trial') && !updated.read_only) {
        toast(
          isAr ? 'تم تفعيل اشتراكك بنجاح! يمكنك متابعة العمل الآن.' : 'Your license is active! You can continue working now.',
          'success'
        );
        onClose();
      } else {
        toast(
          isAr ? 'لم يتم تفعيل الباقة بعد. تواصل معنا عبر واتساب للتفعيل الفوري.' : 'License is not active yet. Contact us on WhatsApp for instant activation.',
          'info'
        );
      }
    } catch {
      toast(
        isAr ? 'تعذر التحقق من الاتصال. تأكد من وجود إنترنت وحاول مرة أخرى.' : 'Could not reach the server. Check your internet connection and retry.',
        'error'
      );
    } finally {
      setRefreshing(false);
    }
  };

  const handleCopy = (num: string) => {
    navigator.clipboard?.writeText(num);
    toast(isAr ? `تم نسخ الرقم ${num}` : `Copied ${num}`, 'success');
  };

  let headerTitle = isAr ? 'اشترك وفعّل نظام CCMS' : 'Subscribe & Activate CCMS';
  let statusNotice = isAr
    ? 'انتهت الفترة التجريبية أو الاشتراك الحالي. جميع بياناتك وفواتيرك السابقة محفوظة ويمكنك عرضها للقراءة فقط (يمكنك أيضاً إنهاء الجلسات المفتوحة وإغلاق الوردية الحالية).'
    : 'Your trial or subscription has ended. All existing data remains safely visible in read-only mode (you can still end in-progress sessions and close open shifts).';

  if (effectiveStatus === 'clock_tampered') {
    headerTitle = isAr ? 'تنبيه: تغيير في وقت الجهاز' : 'System Clock Rollback Detected';
    statusNotice = isAr
      ? 'تم اكتشاف إرجاع ساعة الجهاز للخلف. يرجى ضبط تاريخ ووقت الجهاز بشكل صحيح ثم الضغط على "تحديث حالة الترخيص" أثناء الاتصال بالإنترنت.'
      : 'System clock rollback was detected. Please restore the correct system date/time and click "Check Activation & Sync" while online.';
  } else if (effectiveStatus === 'sync_required') {
    headerTitle = isAr ? 'مطلوب مزامنة سحابية للترخيص' : 'Online Sync Required';
    statusNotice = isAr
      ? 'تجاوز التطبيق الحد المسموح للعمل بدون إنترنت. اتصل بالإنترنت واضغط على "تحديث حالة الترخيص" للاستمرار.'
      : 'The maximum offline window has been reached. Please connect to the internet and click "Check Activation & Sync" to continue.';
  } else if (effectiveStatus === 'blocked') {
    headerTitle = isAr ? 'الحساب محظور' : 'Account Blocked';
    statusNotice = isAr
      ? 'تم إيقاف هذا الحساب من قِبل الإدارة. يرجى التواصل مع الدعم الفني عبر واتساب.'
      : 'This account has been blocked by the administrator. Please contact support on WhatsApp.';
  } else if (effectiveStatus === 'trial') {
    headerTitle = isAr ? 'ترقية اشتراك CCMS' : 'Upgrade Your CCMS Plan';
    statusNotice = isAr
      ? 'اختر الباقة المناسبة لصالتك وتواصل معنا على واتساب للتفعيل الفوري بدون فقدان أي بيانات أو إعادة تثبيت.'
      : 'Choose a plan and message us on WhatsApp for instant activation with zero data loss and no reinstall required.';
  }

  return (
    <Modal
      open={open}
      title={headerTitle}
      onClose={canDismiss ? onClose : () => {}}
      width={680}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3 w-full">
          {!offlineEdition && (
            <Button variant="primary" onClick={handleCheckActivation} disabled={refreshing}>
              {refreshing
                ? (isAr ? 'جاري التحقق والمزامنة...' : 'Checking & Syncing...')
                : (isAr ? 'تحديث حالة الترخيص / مزامنة الآن' : 'Check Activation & Sync Now')}
            </Button>
          )}
          {canDismiss && (
            <Button variant="ghost" onClick={onClose}>
              {isAr ? 'متابعة بوضع القراءة فقط' : 'Continue in Read-Only Mode'}
            </Button>
          )}
        </div>
      }
    >
      <div dir={isAr ? 'rtl' : 'ltr'} className="space-y-5">
        {/* Status Banner */}
        <div
          className={`p-4 rounded-xl border text-sm leading-relaxed ${
            effectiveStatus === 'blocked' || effectiveStatus === 'clock_tampered'
              ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              : effectiveStatus === 'trial'
                ? 'bg-sky-500/10 border-sky-500/30 text-sky-200'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
          }`}
        >
          {statusNotice}
        </div>

        {/* Offline Signed License Key Upgrade Box (for Offline LAN / Local Desktop installs) */}
        {isLocalInstall && isAdmin && (
          <div className="p-4 rounded-xl border border-emerald-500/35 bg-emerald-500/10 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-sm font-bold text-emerald-300">
                {isAr ? 'تحديث / ترقية كود الترخيص الأوفلاين (بدون إنترنت)' : 'Upgrade / Renew Offline License Key'}
              </div>
              {machineId && (
                <button
                  type="button"
                  onClick={() => handleCopy(machineId)}
                  className="text-[11px] font-mono px-2.5 py-1 rounded-lg bg-slate-900/80 border border-emerald-500/30 text-sky-300 hover:bg-slate-800"
                  dir="ltr"
                  title={isAr ? 'اضغط لنسخ بصمة الجهاز' : 'Click to copy Machine ID'}
                >
                  {machineId} ({isAr ? 'نسخ' : 'Copy'})
                </button>
              )}
            </div>
            <p className="text-xs text-slate-300 leading-relaxed m-0">
              {isAr
                ? 'الصق كود الترخيص الجديد (مثلاً كود Lifetime الدائم) وسيتم التفعيل فوراً مع الاحتفاظ بجميع بياناتك وفواتيرك.'
                : 'Paste your new signed key (e.g. Lifetime key) to activate immediately without losing any data.'}
            </p>
            <textarea
              dir="ltr"
              rows={2}
              value={offlineKeyInput}
              onChange={(e) => setOfflineKeyInput(e.target.value)}
              placeholder="CCMS2-..."
              className="w-full rounded-lg bg-slate-950/90 border border-slate-700 px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-emerald-400"
            />
            <Button
              variant="primary"
              onClick={handleApplyOfflineKey}
              disabled={upgradingOffline || !offlineKeyInput.trim()}
            >
              {upgradingOffline
                ? (isAr ? 'جاري التحقق والتفعيل...' : 'Verifying & Activating...')
                : (isAr ? 'تفعيل كود الترخيص الآن (حفظ كافة البيانات)' : 'Apply Offline License Key')}
            </Button>
          </div>
        )}

        {/* Dynamic Plans Grid */}
        {plans.length > 0 && (
          <div>
            <div className="text-xs font-semibold text-slate-400 mb-2.5">
              {isAr ? 'اختر الباقة المناسبة لك:' : 'Select your plan:'}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {plans.map((p) => {
                const isSelected = selectedPlan?.id === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setSelectedPlanId(p.id)}
                    className={`text-right p-4 rounded-xl border transition-all flex flex-col justify-between gap-2 ${
                      isSelected
                        ? 'bg-sky-500/15 border-sky-400 ring-1 ring-sky-400/50'
                        : 'bg-slate-900/70 border-slate-700/80 hover:border-slate-500'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full gap-2">
                      <span className="font-bold text-sm text-white">
                        {isAr ? p.name_ar : p.name_en}
                      </span>
                      {p.is_popular && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-400/30 font-bold">
                          {isAr ? 'الأكثر طلباً' : 'Popular'}
                        </span>
                      )}
                      {p.is_best_value && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 font-bold">
                          {isAr ? 'أفضل توفير' : 'Best Value'}
                        </span>
                      )}
                      {p.is_permanent && (
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-purple-500/20 text-purple-300 border border-purple-400/30 font-bold">
                          {isAr ? 'مدى الحياة' : 'Lifetime'}
                        </span>
                      )}
                    </div>

                    <div className="flex items-baseline gap-1.5">
                      <span className="text-2xl font-extrabold text-sky-400">{p.price}</span>
                      <span className="text-xs text-slate-300">{currencyLabel}</span>
                      <span className="text-xs text-slate-400 ms-auto">
                        {p.is_permanent
                          ? (isAr ? 'دفعة واحدة للأبد' : 'One-time forever')
                          : p.duration_days === 30
                            ? (isAr ? '/ شهر' : '/ month')
                            : p.duration_days === 90
                              ? (isAr ? '/ 3 شهور' : '/ 3 months')
                              : p.duration_days === 365
                                ? (isAr ? '/ سنة' : '/ year')
                                : `/ ${p.duration_days} ${isAr ? 'يوم' : 'days'}`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Dynamic WhatsApp Contact Buttons */}
        <div className="space-y-2.5">
          <div className="text-xs font-semibold text-slate-400">
            {isAr ? 'تواصل معنا عبر واتساب للتفعيل الفوري:' : 'Contact us on WhatsApp for instant activation:'}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {whatsappNumbers.map((w, idx) => (
              <div
                key={`${w.wa}-${idx}`}
                className="flex items-center justify-between gap-2 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30"
              >
                <a
                  href={buildWaLink(w.wa)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 flex flex-col text-emerald-300 hover:text-emerald-200 no-underline"
                >
                  <span className="text-xs font-bold">{isAr ? w.label : w.label_en}</span>
                  <span className="text-sm font-mono font-extrabold text-white mt-0.5">{w.phone}</span>
                  <span className="text-[11px] text-emerald-400 mt-0.5">
                    {isAr ? 'اضغط للمراسلة على واتساب ↗' : 'Open WhatsApp chat ↗'}
                  </span>
                </a>
                <button
                  type="button"
                  onClick={() => handleCopy(w.phone)}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200"
                >
                  {isAr ? 'نسخ' : 'Copy'}
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}
