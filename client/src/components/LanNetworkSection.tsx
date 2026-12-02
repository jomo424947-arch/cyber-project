import { useCallback, useEffect, useRef, useState } from 'react';
import { Card } from './ui/Card';
import { Button } from './ui/Button';
import { QrCodeSvg } from './QrCodeSvg';
import { LanRoleSetupModal } from './LanRoleSetupModal';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import { dataService } from '../services';
import { apiErrorMessage, getStoredAuthToken, isLocalNetworkHost } from '../services/http';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function LanNetworkSection() {
  const { language } = useLanguage();
  const isAr = language === 'ar';
  const { toast } = useToast();
  const { offlineEdition, cloudSyncDisabled, tenant, licenseInfo, upgradeOffline } = useAuth();

  const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;
  const isLocalContext = Boolean(electronApi) || (typeof window !== 'undefined' && isLocalNetworkHost(window.location.hostname));

  const [netInfo, setNetInfo] = useState<any>(null);
  const [electronCfg, setElectronCfg] = useState<any>(null);
  const [mirrorList, setMirrorList] = useState<Array<{ filename: string; sizeBytes: number; modifiedAt: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [roleModalOpen, setRoleModalOpen] = useState(false);
  const [selectedUrlIdx, setSelectedUrlIdx] = useState(0);
  const [upgradeKeyInput, setUpgradeKeyInput] = useState('');
  const [upgradingKey, setUpgradingKey] = useState(false);
  const restoreInputRef = useRef<HTMLInputElement>(null);

  const loadAll = useCallback(async () => {
    if (!isLocalContext) {
      setLoading(false);
      return;
    }
    try {
      const [serverInfo, eCfg, mirrors] = await Promise.all([
        dataService.getNetworkInfo().catch(() => null),
        electronApi?.getNetworkConfig ? electronApi.getNetworkConfig().catch(() => null) : Promise.resolve(null),
        electronApi?.listMirrorBackups ? electronApi.listMirrorBackups().catch(() => []) : Promise.resolve([]),
      ]);
      if (serverInfo) setNetInfo(serverInfo);
      if (eCfg) setElectronCfg(eCfg);
      if (Array.isArray(mirrors)) setMirrorList(mirrors);
    } finally {
      setLoading(false);
    }
  }, [isLocalContext, electronApi]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Hide on remote cloud web deployments where LAN host settings don't apply
  if (!isLocalContext) return null;
  if (!loading && !netInfo?.offlineMode && !electronApi) return null;

  const isClientMode = electronCfg?.mode === 'client';
  const isOfflineOnly = Boolean(offlineEdition || electronCfg?.offlineEdition || netInfo?.offlineEdition);
  const isLanEnabled = Boolean(electronCfg ? electronCfg.lanEnabled : netInfo?.lanEnabled);
  const isCloudDisabled = Boolean(cloudSyncDisabled || netInfo?.cloudSyncDisabled || electronCfg?.cloudSyncEnabled === false);

  const availableUrls: string[] = Array.isArray(netInfo?.urls) && netInfo.urls.length > 0
    ? netInfo.urls
    : (Array.isArray(electronCfg?.lanIps) ? electronCfg.lanIps.map((ip: string) => `http://${ip}:${electronCfg.port || 5000}`) : []);
  const activeQrUrl = availableUrls[selectedUrlIdx] || netInfo?.primaryUrl || '';

  const copyText = async (text: string, labelAr: string, labelEn: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(isAr ? `تم نسخ ${labelAr}` : `Copied ${labelEn}`, 'success');
    } catch {
      toast(text, 'info');
    }
  };

  const handleToggleLan = async () => {
    if (!electronApi?.updateNetworkConfig) return;
    setBusy(true);
    try {
      await electronApi.updateNetworkConfig({ lanEnabled: !isLanEnabled }, { relaunch: true });
      toast(
        isAr ? 'جاري إعادة تشغيل البرنامج لتطبيق إعداد الشبكة المحلية...' : 'Restarting app to apply LAN setting...',
        'info'
      );
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to update LAN config'), 'error');
      setBusy(false);
    }
  };

  const handleToggleCloudSync = async () => {
    if (!electronApi?.updateNetworkConfig || isOfflineOnly) return;
    setBusy(true);
    try {
      const nextCloudEnabled = isCloudDisabled; // flip
      await electronApi.updateNetworkConfig({ cloudSyncEnabled: nextCloudEnabled }, { relaunch: true });
      toast(
        isAr ? 'جاري إعادة تشغيل البرنامج لتطبيق إعداد المزامنة...' : 'Restarting app to apply sync mode...',
        'info'
      );
    } catch (err) {
      toast(apiErrorMessage(err, 'Failed to update sync setting'), 'error');
      setBusy(false);
    }
  };

  const handleDownloadBackup = async () => {
    setBusy(true);
    try {
      const blob = await dataService.downloadDatabaseBackup();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ccms-backup-${new Date().toISOString().slice(0, 10)}.db`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast(isAr ? 'تم تنزيل النسخة الاحتياطية بنجاح' : 'Database backup downloaded', 'success');
    } catch (err) {
      toast(apiErrorMessage(err, isAr ? 'فشل تنزيل النسخة الاحتياطية' : 'Backup download failed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.name.endsWith('.db')) {
      toast(isAr ? 'يرجى اختيار ملف بامتداد .db فقط' : 'Please select a .db SQLite backup file', 'error');
      return;
    }
    const ok = window.confirm(
      isAr
        ? 'سيتم استبدال قاعدة البيانات الحالية بالنسخة المختارة (مع حفظ نسخة أمان تلقائية للبيانات الحالية). هل تريد المتابعة؟'
        : 'Current database will be replaced by the selected backup (a safety snapshot will be saved first). Continue?'
    );
    if (!ok) return;

    setBusy(true);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });
      await dataService.restoreDatabaseBackup(base64);
      toast(isAr ? 'تمت استعادة النسخة الاحتياطية بنجاح — جاري تحديث الصفحة' : 'Backup restored successfully — reloading', 'success');
      window.setTimeout(() => window.location.reload(), 900);
    } catch (err) {
      toast(apiErrorMessage(err, isAr ? 'فشلت استعادة النسخة الاحتياطية' : 'Restore failed'), 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncMirrorNow = async () => {
    if (!electronApi?.syncMirrorBackup) return;
    const token = getStoredAuthToken();
    if (!token) {
      toast(isAr ? 'يرجى تسجيل الدخول بحساب الأدمن أولاً' : 'Please sign in as Admin first', 'error');
      return;
    }
    setBusy(true);
    try {
      const res = await electronApi.syncMirrorBackup(token);
      if (res?.ok) {
        toast(isAr ? `تم حفظ نسخة احتياطية محلية (${res.filename})` : `Local mirror saved (${res.filename})`, 'success');
        await loadAll();
      } else {
        toast(res?.error || (isAr ? 'فشل سحب النسخة الاحتياطية' : 'Mirror backup failed'), 'error');
      }
    } finally {
      setBusy(false);
    }
  };

  const handlePromoteMirrorToHost = async () => {
    if (!electronApi?.promoteMirrorToHost) return;
    const confirmed = window.confirm(
      isAr
        ? 'وضع الطوارئ: سيتم تحويل هذا الجهاز إلى الجهاز الرئيسي (السيرفر) واستعادة أحدث نسخة احتياطية محفوظة عليه ثم إعادة التشغيل. هل تريد المتابعة؟'
        : 'Disaster Recovery: Promote this PC to Main Host Server using the latest local mirror backup and restart?'
    );
    if (!confirmed) return;

    setBusy(true);
    try {
      const res = await electronApi.promoteMirrorToHost();
      if (res?.ok) {
        toast(isAr ? 'تمت الترقية بنجاح — جاري إعادة تشغيل البرنامج...' : 'Promoted to Host — restarting...', 'success');
      } else {
        toast(res?.error || (isAr ? 'فشلت الترقية' : 'Promotion failed'), 'error');
        setBusy(false);
      }
    } catch {
      setBusy(false);
    }
  };

  const handleApplyOfflineUpgrade = async () => {
    const trimmed = upgradeKeyInput.trim();
    if (!trimmed) {
      toast(isAr ? 'يرجى لصق كود الترخيص الجديد أولاً' : 'Please paste the new signed license key first', 'error');
      return;
    }
    setUpgradingKey(true);
    try {
      const res = await upgradeOffline(trimmed);
      setUpgradeKeyInput('');
      toast(
        res?.message || (isAr ? 'تمت ترقية الترخيص بنجاح مع الحفاظ على جميع البيانات!' : 'License upgraded with zero data loss!'),
        'success'
      );
      await loadAll();
    } catch (err) {
      toast(apiErrorMessage(err, isAr ? 'كود الترخيص غير صالح أو لا يطابق هذا الجهاز' : 'Invalid offline license key'), 'error');
    } finally {
      setUpgradingKey(false);
    }
  };

  return (
    <>
      <Card style={{ marginBottom: '24px', padding: '24px' }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            marginBottom: '18px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div
              style={{
                width: '42px',
                height: '42px',
                borderRadius: '12px',
                background: 'rgba(0, 194, 255, 0.14)',
                border: '1px solid rgba(0, 194, 255, 0.3)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#00C2FF',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '22px' }}>lan</span>
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 700, color: 'var(--text-primary)' }}>
                {isAr ? 'الشبكة المحلية والأجهزة المتعددة (Offline LAN)' : 'Local Network & Multi-Device (Offline LAN)'}
              </h2>
              <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                {isClientMode
                  ? (isAr ? 'هذا الجهاز يعمل كـ جهاز فرعي متصل بالجهاز الرئيسي داخل الشبكة الداخلية' : 'Running as Secondary Client PC connected to your LAN Host')
                  : (isAr ? 'ربط الكاشير والمطبخ والويتر والشريك على نفس الراوتر بدون إنترنت بسرعة لحظية' : 'Connect cashier, kitchen, waiter & partner devices over your router with zero internet')}
              </p>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {isCloudDisabled && (
              <span
                style={{
                  padding: '5px 10px',
                  borderRadius: '999px',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  background: 'rgba(34, 197, 94, 0.15)',
                  color: '#4ade80',
                  border: '1px solid rgba(34, 197, 94, 0.35)',
                }}
              >
                {isAr ? 'أوفلاين محلي 100% (بدون سحابة)' : '100% Local Offline'}
              </span>
            )}
            {netInfo && (
              <span
                style={{
                  padding: '5px 10px',
                  borderRadius: '999px',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  background: 'rgba(0, 194, 255, 0.12)',
                  color: '#38bdf8',
                  border: '1px solid rgba(0, 194, 255, 0.25)',
                }}
              >
                {isAr
                  ? `الأجهزة المتصلة لحظياً: ${netInfo.connectedRealtimeClients ?? 0}`
                  : `Live connected devices: ${netInfo.connectedRealtimeClients ?? 0}`}
              </span>
            )}
            {electronApi && (
              <Button variant="ghost" onClick={() => setRoleModalOpen(true)} style={{ padding: '6px 12px', fontSize: '12px' }}>
                <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>swap_horiz</span>
                {isAr ? 'تغيير وضع الجهاز' : 'Switch Device Role'}
              </Button>
            )}
          </div>
        </div>

        {/* ─── CLIENT MODE PANEL (Secondary PC + Auto Mirror Backup) ─── */}
        {isClientMode ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'rgba(34, 197, 94, 0.06)',
                border: '1px solid rgba(34, 197, 94, 0.22)',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '8px', color: 'var(--text-primary)' }}>
                {isAr ? 'الاتصال بالجهاز الرئيسي' : 'Connected Host Server'}
              </div>
              <div style={{ fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '4px' }}>
                {isAr ? 'اسم الجهاز:' : 'Hostname:'} <strong style={{ color: 'var(--text-primary)' }}>{electronCfg?.hostName || '-'}</strong>
              </div>
              <div style={{ fontSize: '12.5px', fontFamily: 'JetBrains Mono, monospace', color: '#38bdf8', direction: 'ltr', marginBottom: '12px' }}>
                {electronCfg?.hostUrl || '-'}
              </div>
              <div style={{ fontSize: '12px', color: '#4ade80', marginBottom: '12px' }}>
                {isAr
                  ? '✓ التتبع التلقائي للـ IP مفعّل (يعيد الربط تلقائياً حتى لو الراوتر رستر وغيّر الـ IP)'
                  : '✓ Auto-Follow IP active (reconnects automatically if router reassigns Host IP)'}
              </div>
              <Button variant="ghost" onClick={() => setRoleModalOpen(true)} style={{ fontSize: '12.5px' }}>
                {isAr ? 'تغيير الجهاز الرئيسي / إعادة البحث' : 'Change Host / Scan Again'}
              </Button>
            </div>

            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'rgba(0, 194, 255, 0.05)',
                border: '1px solid rgba(0, 194, 255, 0.2)',
              }}
            >
              <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px', color: 'var(--text-primary)' }}>
                {isAr ? 'النسخ الاحتياطي التلقائي على هذا الجهاز (Auto Mirror)' : 'Auto LAN Mirror Backup'}
              </div>
              <p style={{ margin: '0 0 10px', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                {isAr
                  ? 'يقوم هذا الجهاز تلقائياً كل 15 دقيقة بحفظ نسخة احتياطية من قاعدة بيانات الجهاز الرئيسي (آخر 5 نسخ) للحماية الكاملة لو تعطل الجهاز الرئيسي.'
                  : 'Automatically saves a verified snapshot of the Host database every 15 minutes (last 5 copies) for instant disaster recovery.'}
              </p>
              <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginBottom: '12px' }}>
                {mirrorList.length > 0
                  ? (isAr
                      ? `النسخ المحفوظة: ${mirrorList.length} — آخر نسخة: ${new Date(mirrorList[0].modifiedAt).toLocaleString('ar-EG')} (${formatBytes(mirrorList[0].sizeBytes)})`
                      : `Stored copies: ${mirrorList.length} — Latest: ${new Date(mirrorList[0].modifiedAt).toLocaleString()} (${formatBytes(mirrorList[0].sizeBytes)})`)
                  : (isAr ? 'لم يتم سحب نسخة بعد — اضغط "نسخ الآن"' : 'No mirror saved yet — click Sync Now')}
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <Button onClick={handleSyncMirrorNow} disabled={busy} style={{ fontSize: '12px', padding: '7px 14px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>backup</span>
                  {isAr ? 'سحب نسخة الآن' : 'Sync Mirror Now'}
                </Button>
                {electronApi?.openBackupsFolder && (
                  <Button variant="ghost" onClick={() => electronApi.openBackupsFolder()} style={{ fontSize: '12px', padding: '7px 12px' }}>
                    {isAr ? 'فتح المجلد' : 'Open Folder'}
                  </Button>
                )}
                {mirrorList.length > 0 && (
                  <Button variant="danger" onClick={handlePromoteMirrorToHost} disabled={busy} style={{ fontSize: '12px', padding: '7px 12px' }}>
                    {isAr ? 'ترقية لجهاز رئيسي (طوارئ)' : 'Promote to Host'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* ─── HOST MODE PANEL (QR Code + LAN URLs + Backups) ─── */
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '20px', alignItems: 'start' }}>
            {/* Left column: URLs, toggles & backup actions */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {electronApi && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    padding: '12px 14px',
                    borderRadius: '12px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {isAr ? 'مشاركة الشبكة المحلية (LAN Server)' : 'Enable LAN Multi-Device Sharing'}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                      {isLanEnabled
                        ? (isAr ? 'مفعّل — باقي الأجهزة على نفس الراوتر يمكنها الاتصال الآن' : 'Active — other devices on the same router can connect')
                        : (isAr ? 'متوقف — يعمل على هذا الجهاز فقط (127.0.0.1)' : 'Disabled — local PC only (127.0.0.1)')}
                    </div>
                  </div>
                  <Button
                    variant={isLanEnabled ? 'ghost' : 'primary'}
                    onClick={handleToggleLan}
                    disabled={busy}
                    style={{ fontSize: '12px', padding: '7px 14px' }}
                  >
                    {isLanEnabled ? (isAr ? 'إيقاف' : 'Disable') : (isAr ? 'تفعيل الآن' : 'Enable Now')}
                  </Button>
                </div>
              )}

              {electronApi && !isOfflineOnly && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    padding: '12px 14px',
                    borderRadius: '12px',
                    background: 'rgba(255,255,255,0.03)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <div>
                    <div style={{ fontSize: '13.5px', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {isAr ? 'وضع محلي بالكامل (إيقاف السحابة)' : 'Local-Only Mode (Disable Cloud Sync)'}
                    </div>
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                      {isCloudDisabled
                        ? (isAr ? 'المزامنة السحابية والتحديث التلقائي متوقفان تماماً' : 'Cloud sync & auto-updates disabled')
                        : (isAr ? 'المزامنة السحابية مفعّلة مع تطبيق الموبايل/الويب' : 'Cloud sync is currently enabled')}
                    </div>
                  </div>
                  <Button variant="ghost" onClick={handleToggleCloudSync} disabled={busy} style={{ fontSize: '12px', padding: '7px 14px' }}>
                    {isCloudDisabled ? (isAr ? 'تفعيل السحابة' : 'Enable Cloud') : (isAr ? 'تفعيل الأوفلاين فقط' : 'Switch to Local-Only')}
                  </Button>
                </div>
              )}

              {/* Connection URLs */}
              {isLanEnabled && (
                <div
                  style={{
                    padding: '14px',
                    borderRadius: '12px',
                    background: 'rgba(0, 194, 255, 0.06)',
                    border: '1px solid rgba(0, 194, 255, 0.2)',
                  }}
                >
                  <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '10px' }}>
                    {isAr ? 'روابط الربط للمطبخ والويتر والأجهزة الأخرى:' : 'Connection URLs for Kitchen, Waiter & Other Devices:'}
                  </div>

                  {availableUrls.length === 0 ? (
                    <div style={{ fontSize: '12.5px', color: '#fbbf24' }}>
                      {isAr ? 'تأكد أن هذا الجهاز متصل بالراوتر أو السويتش (Wi-Fi / كابل).' : 'Connect this PC to your router or switch.'}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {availableUrls.map((u, idx) => (
                        <div
                          key={u}
                          onClick={() => setSelectedUrlIdx(idx)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            padding: '8px 12px',
                            borderRadius: '8px',
                            cursor: 'pointer',
                            background: selectedUrlIdx === idx ? 'rgba(0, 194, 255, 0.16)' : 'rgba(0,0,0,0.2)',
                            border: selectedUrlIdx === idx ? '1px solid rgba(0, 194, 255, 0.45)' : '1px solid rgba(255,255,255,0.08)',
                          }}
                        >
                          <span style={{ fontFamily: 'JetBrains Mono, monospace', fontSize: '13px', color: '#38bdf8', direction: 'ltr' }}>
                            {u}
                          </span>
                          <Button
                            variant="ghost"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void copyText(u, 'رابط الشبكة', 'LAN URL');
                            }}
                            style={{ padding: '4px 10px', fontSize: '11.5px', minHeight: '28px' }}
                          >
                            {isAr ? 'نسخ' : 'Copy'}
                          </Button>
                        </div>
                      ))}

                      {netInfo?.hostnameUrl && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            padding: '8px 12px',
                            borderRadius: '8px',
                            background: 'rgba(0,0,0,0.16)',
                            border: '1px solid rgba(255,255,255,0.08)',
                          }}
                        >
                          <div style={{ direction: 'ltr', fontFamily: 'JetBrains Mono, monospace', fontSize: '12.5px', color: 'var(--text-secondary)' }}>
                            {netInfo.hostnameUrl}
                          </div>
                          <Button
                            variant="ghost"
                            onClick={() => void copyText(netInfo.hostnameUrl, 'رابط اسم الجهاز', 'Hostname URL')}
                            style={{ padding: '4px 10px', fontSize: '11.5px', minHeight: '28px' }}
                          >
                            {isAr ? 'نسخ' : 'Copy'}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {netInfo?.machineId && (
                    <div
                      style={{
                        marginTop: '10px',
                        paddingTop: '10px',
                        borderTop: '1px solid rgba(255,255,255,0.08)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        fontSize: '12px',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span>{isAr ? 'بصمة الجهاز (Machine ID):' : 'Hardware Machine ID:'}</span>
                      <span
                        onClick={() => void copyText(netInfo.machineId, 'بصمة الجهاز', 'Machine ID')}
                        style={{ fontFamily: 'JetBrains Mono, monospace', color: 'var(--text-primary)', cursor: 'pointer', direction: 'ltr' }}
                        title={isAr ? 'اضغط للنسخ' : 'Click to copy'}
                      >
                        {netInfo.machineId}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Local Backups & Restore */}
              <div
                style={{
                  padding: '14px',
                  borderRadius: '12px',
                  background: 'rgba(255,255,255,0.025)',
                  border: '1px solid var(--border-default)',
                }}
              >
                <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '6px' }}>
                  {isAr ? 'النسخ الاحتياطي المحلي لقاعدة البيانات' : 'Local Database Backup & Restore'}
                </div>
                <p style={{ margin: '0 0 10px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                  {isAr
                    ? `يتم حفظ نسخة احتياطية يومية تلقائياً (آخر 7 أيام). النسخ المتوفرة حالياً: ${netInfo?.backups?.length ?? 0}`
                    : `Automatic rotating daily backups enabled (last 7 days). Current snapshots: ${netInfo?.backups?.length ?? 0}`}
                </p>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <Button onClick={handleDownloadBackup} disabled={busy} style={{ fontSize: '12px', padding: '7px 14px' }}>
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>download</span>
                    {isAr ? 'تحميل نسخة احتياطية' : 'Download Backup'}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => restoreInputRef.current?.click()}
                    disabled={busy}
                    style={{ fontSize: '12px', padding: '7px 14px' }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>upload</span>
                    {isAr ? 'استعادة نسخة (.db)' : 'Restore (.db)'}
                  </Button>
                  {electronApi?.openBackupsFolder && (
                    <Button variant="ghost" onClick={() => electronApi.openBackupsFolder()} style={{ fontSize: '12px', padding: '7px 12px' }}>
                      {isAr ? 'مجلد النسخ' : 'Open Folder'}
                    </Button>
                  )}
                  <input
                    ref={restoreInputRef}
                    type="file"
                    accept=".db"
                    onChange={handleRestoreFile}
                    style={{ display: 'none' }}
                  />
                </div>
              </div>

              {/* Offline License Upgrade / Renewal Card (Zero Data Loss) */}
              <div
                style={{
                  padding: '14px',
                  borderRadius: '12px',
                  background: 'rgba(34, 197, 94, 0.05)',
                  border: '1px solid rgba(34, 197, 94, 0.22)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', marginBottom: '6px' }}>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {isAr ? 'تحديث / ترقية كود الترخيص الأوفلاين' : 'Upgrade / Renew Offline License Key'}
                  </div>
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 700,
                      padding: '3px 9px',
                      borderRadius: '999px',
                      background: (licenseInfo?.plan || tenant?.plan) === 'permanent' ? 'rgba(168, 85, 247, 0.16)' : 'rgba(245, 158, 11, 0.16)',
                      color: (licenseInfo?.plan || tenant?.plan) === 'permanent' ? '#c084fc' : '#fbbf24',
                      border: `1px solid ${(licenseInfo?.plan || tenant?.plan) === 'permanent' ? 'rgba(168, 85, 247, 0.35)' : 'rgba(245, 158, 11, 0.35)'}`,
                    }}
                  >
                    {(licenseInfo?.plan || tenant?.plan) === 'permanent'
                      ? (isAr ? 'ترخيص دائم (Lifetime)' : 'Lifetime License')
                      : licenseInfo?.days_remaining != null
                        ? (isAr ? `مؤقت — متبقي ${licenseInfo.days_remaining} يوم` : `Temporary — ${licenseInfo.days_remaining}d left`)
                        : (licenseInfo?.plan || tenant?.plan || (isAr ? 'مفعل' : 'Active'))}
                  </span>
                </div>
                <p style={{ margin: '0 0 10px', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.55 }}>
                  {isAr
                    ? 'عند الترقية من كود تجريبي مؤقت إلى كود Lifetime دائم، الصق الكود الجديد هنا ليتم التحديث فوراً بدون مسح أي فواتير أو بيانات.'
                    : 'Upgrade from a temporary key to a Lifetime key anytime without losing any invoices or data.'}
                </p>
                <textarea
                  dir="ltr"
                  rows={2}
                  value={upgradeKeyInput}
                  onChange={(e) => setUpgradeKeyInput(e.target.value)}
                  placeholder="CCMS2-..."
                  style={{
                    width: '100%',
                    padding: '9px 10px',
                    borderRadius: '8px',
                    border: '1px solid var(--border-default)',
                    background: 'rgba(0,0,0,0.28)',
                    color: 'var(--text-primary)',
                    fontFamily: 'JetBrains Mono, monospace',
                    fontSize: '11.5px',
                    marginBottom: '8px',
                    resize: 'vertical',
                  }}
                />
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                  <Button
                    onClick={handleApplyOfflineUpgrade}
                    disabled={upgradingKey || !upgradeKeyInput.trim()}
                    style={{ fontSize: '12px', padding: '7px 14px' }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>vpn_key</span>
                    {upgradingKey
                      ? (isAr ? 'جاري التفعيل...' : 'Activating...')
                      : (isAr ? 'تفعيل / ترقية الكود الآن' : 'Apply New Key')}
                  </Button>
                  {tenant?.tenant_id && (
                    <Button
                      variant="ghost"
                      onClick={() => void copyText(tenant.tenant_id, 'معرّف المكان (Tenant ID)', 'Tenant ID')}
                      style={{ fontSize: '11.5px', padding: '6px 10px' }}
                    >
                      {isAr ? 'نسخ Tenant ID' : 'Copy Tenant ID'}
                    </Button>
                  )}
                </div>
              </div>
            </div>

            {/* Right column: Offline QR Code card */}
            {isLanEnabled && activeQrUrl && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  textAlign: 'center',
                  padding: '20px',
                  borderRadius: '16px',
                  background: 'rgba(255,255,255,0.03)',
                  border: '1px solid var(--border-default)',
                }}
              >
                <div style={{ padding: '10px', background: '#fff', borderRadius: '14px', marginBottom: '12px' }}>
                  <QrCodeSvg value={activeQrUrl} size={172} />
                </div>
                <strong style={{ fontSize: '14px', color: 'var(--text-primary)', marginBottom: '4px' }}>
                  {isAr ? 'امسح الكود لفتح شاشة المطبخ أو الويتر' : 'Scan to Open Kitchen or Waiter Screen'}
                </strong>
                <p style={{ margin: '0 0 8px', fontSize: '12px', color: 'var(--text-secondary)', lineHeight: 1.55, maxWidth: '260px' }}>
                  {isAr
                    ? 'وجّه كاميرا أي موبايل أو تابلت متصل بنفس الواي فاي لفتح النظام فوراً بدون إنترنت وبدون تثبيت.'
                    : 'Scan with any phone or tablet on the same Wi-Fi to open instantly with zero internet.'}
                </p>
                <code style={{ fontSize: '12px', color: '#38bdf8', fontFamily: 'JetBrains Mono, monospace', direction: 'ltr' }}>
                  {activeQrUrl}
                </code>
              </div>
            )}
          </div>
        )}
      </Card>

      <LanRoleSetupModal
        open={roleModalOpen}
        initialMode={isClientMode ? 'client' : 'host'}
        initialHostUrl={electronCfg?.hostUrl || ''}
        allowClose
        onClose={() => setRoleModalOpen(false)}
        onCompleted={() => {
          setRoleModalOpen(false);
          void loadAll();
        }}
      />
    </>
  );
}
