import { useEffect, useState } from 'react';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { useLanguage } from '../context/LanguageContext';
import { setApiBaseUrl } from '../services/http';

export interface DiscoveredLanHost {
  machineId: string;
  hostname: string;
  ips: string[];
  port: number;
  url: string;
  offlineEdition?: boolean;
  lastSeen: number;
}

interface LanRoleSetupModalProps {
  open: boolean;
  initialMode?: 'host' | 'client';
  initialHostUrl?: string;
  allowClose?: boolean;
  onClose?: () => void;
  onCompleted?: () => void;
}

/**
 * Interactive Zero-Config LAN Role Setup modal for Electron Desktop:
 * - Host PC (Main Cashier Server with local SQLite + UDP Broadcaster)
 * - Client PC (Secondary PC / Partner / Kitchen with automatic UDP Host Discovery)
 */
export function LanRoleSetupModal({
  open,
  initialMode = 'host',
  initialHostUrl = '',
  allowClose = false,
  onClose,
  onCompleted,
}: LanRoleSetupModalProps) {
  const { language } = useLanguage();
  const isAr = language === 'ar';
  const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;

  const [selectedMode, setSelectedMode] = useState<'host' | 'client'>(initialMode);
  const [discovered, setDiscovered] = useState<DiscoveredLanHost[]>([]);
  const [manualUrl, setManualUrl] = useState(initialHostUrl);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probeResult, setProbeResult] = useState<{
    ok: boolean;
    message: string;
    host?: { url: string; hostname?: string; machineId?: string; tenantName?: string | null };
  } | null>(null);

  useEffect(() => {
    setSelectedMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    if (initialHostUrl) setManualUrl(initialHostUrl);
  }, [initialHostUrl]);

  // Poll UDP auto-discovered hosts every 2 seconds while modal is open on Client tab
  useEffect(() => {
    if (!open || !electronApi?.discoverLanHosts) return;
    let cancelled = false;

    const scan = async () => {
      try {
        const list = await electronApi.discoverLanHosts();
        if (!cancelled && Array.isArray(list)) {
          setDiscovered(list);
        }
      } catch {
        // ignore
      }
    };

    void scan();
    const id = window.setInterval(scan, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [open, electronApi]);

  if (!open || !electronApi) return null;

  const normalizeCandidateUrl = (raw: string): string => {
    let val = raw.trim().replace(/\/+$/, '');
    if (!val) return '';
    if (!/^https?:\/\//i.test(val)) {
      val = `http://${val}`;
    }
    try {
      const parsed = new URL(val);
      if (!parsed.port) {
        parsed.port = '5000';
      }
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      return val;
    }
  };

  const handleTestManual = async () => {
    const candidate = normalizeCandidateUrl(manualUrl);
    if (!candidate) {
      setProbeResult({
        ok: false,
        message: isAr ? 'أدخل عنوان الجهاز الرئيسي أولاً (مثال: 192.168.1.5)' : 'Enter host IP or URL first (e.g. 192.168.1.5)',
      });
      return;
    }
    setManualUrl(candidate);
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await electronApi.probeLanHost(candidate);
      if (res?.ok) {
        setProbeResult({
          ok: true,
          message: isAr
            ? `تم الاتصال بنجاح بالجهاز الرئيسي: ${res.tenantName || res.hostname} (${candidate})`
            : `Connected to Host PC: ${res.tenantName || res.hostname} (${candidate})`,
          host: {
            url: candidate,
            hostname: res.hostname,
            machineId: res.machineId,
            tenantName: res.tenantName,
          },
        });
      } else {
        setProbeResult({
          ok: false,
          message: isAr
            ? `تعذر الوصول إلى ${candidate}. تأكد أن الجهاز الرئيسي مفتوح وعلى نفس الراوتر.`
            : `Could not reach ${candidate}. Ensure the Host PC is running on the same network.`,
        });
      }
    } catch {
      setProbeResult({
        ok: false,
        message: isAr ? 'فشل فحص الاتصال.' : 'Connection test failed.',
      });
    } finally {
      setProbing(false);
    }
  };

  const handleSaveHostMode = async () => {
    setSaving(true);
    try {
      const res = await electronApi.updateNetworkConfig(
        {
          mode: 'host',
          lanEnabled: true,
          hostUrl: '',
          setupCompleted: true,
        },
        { relaunch: undefined }
      );
      if (!res?.relaunching) {
        setApiBaseUrl(res?.effectiveServerUrl || 'http://localhost:5000');
        onCompleted?.();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleConnectToHost = async (target: { url: string; hostname?: string; machineId?: string }) => {
    setSaving(true);
    setProbeResult(null);
    try {
      const cleanUrl = normalizeCandidateUrl(target.url);
      const verified = await electronApi.probeLanHost(cleanUrl);
      if (!verified?.ok) {
        setProbeResult({
          ok: false,
          message: isAr
            ? `لم يتمكن الجهاز من الوصول إلى ${cleanUrl}. تأكد من تشغيل البرنامج على الجهاز الرئيسي.`
            : `Could not connect to ${cleanUrl}. Make sure CCMS is running on the Host PC.`,
        });
        setSaving(false);
        return;
      }

      const res = await electronApi.updateNetworkConfig(
        {
          mode: 'client',
          lanEnabled: true,
          hostUrl: cleanUrl,
          hostMachineId: verified.machineId || target.machineId || '',
          hostName: verified.hostname || target.hostname || cleanUrl,
          setupCompleted: true,
        },
        { relaunch: undefined }
      );

      if (!res?.relaunching) {
        setApiBaseUrl(cleanUrl);
        onCompleted?.();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(5, 8, 16, 0.88)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
        direction: isAr ? 'rtl' : 'ltr',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: '640px',
          maxHeight: '92vh',
          overflowY: 'auto',
          background: 'var(--bg-surface, #111622)',
          border: '1px solid var(--border-default, rgba(255,255,255,0.12))',
          borderRadius: '20px',
          padding: '28px',
          boxShadow: '0 24px 80px rgba(0,0,0,0.55)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '12px',
                background: 'rgba(0, 194, 255, 0.14)',
                border: '1px solid rgba(0, 194, 255, 0.35)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#00C2FF',
              }}
            >
              <span className="material-symbols-outlined" style={{ fontSize: '24px' }}>lan</span>
            </div>
            <div>
              <h2 style={{ margin: 0, fontSize: '20px', fontWeight: 700, color: 'var(--text-primary, #fff)' }}>
                {isAr ? 'إعداد وضع الشبكة المحلية (أوفلاين)' : 'Offline LAN Network Setup'}
              </h2>
              <p style={{ margin: '2px 0 0', fontSize: '13px', color: 'var(--text-secondary, #94a3b8)' }}>
                {isAr
                  ? 'اختر دور هذا الجهاز داخل الشبكة الداخلية للمكان (بدون إنترنت)'
                  : 'Choose this computer’s role inside your local café network'}
              </p>
            </div>
          </div>
          {allowClose && onClose && (
            <button
              type="button"
              onClick={onClose}
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--text-secondary, #94a3b8)',
                cursor: 'pointer',
                padding: '6px',
              }}
            >
              <span className="material-symbols-outlined">close</span>
            </button>
          )}
        </div>

        {/* Two role cards */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px', marginBottom: '20px' }}>
          <button
            type="button"
            onClick={() => setSelectedMode('host')}
            style={{
              textAlign: isAr ? 'right' : 'left',
              padding: '16px',
              borderRadius: '14px',
              cursor: 'pointer',
              background: selectedMode === 'host' ? 'rgba(0, 194, 255, 0.12)' : 'rgba(255,255,255,0.03)',
              border: selectedMode === 'host' ? '2px solid #00C2FF' : '1px solid var(--border-default, rgba(255,255,255,0.1))',
              color: 'var(--text-primary, #fff)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
              <span className="material-symbols-outlined" style={{ color: '#00C2FF' }}>dns</span>
              <strong style={{ fontSize: '15px' }}>
                {isAr ? 'الجهاز الرئيسي (السيرفر)' : 'Main Host PC (Server)'}
              </strong>
            </div>
            <p style={{ margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--text-secondary, #94a3b8)' }}>
              {isAr
                ? 'جهاز الكاشير الأساسي الذي يحفظ قاعدة البيانات محلياً وتَربط عليه باقي الأجهزة (المطبخ والويتر والشريك).'
                : 'Primary cashier PC storing the local database and serving all other LAN devices.'}
            </p>
          </button>

          <button
            type="button"
            onClick={() => setSelectedMode('client')}
            style={{
              textAlign: isAr ? 'right' : 'left',
              padding: '16px',
              borderRadius: '14px',
              cursor: 'pointer',
              background: selectedMode === 'client' ? 'rgba(34, 197, 94, 0.12)' : 'rgba(255,255,255,0.03)',
              border: selectedMode === 'client' ? '2px solid #22c55e' : '1px solid var(--border-default, rgba(255,255,255,0.1))',
              color: 'var(--text-primary, #fff)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
              <span className="material-symbols-outlined" style={{ color: '#22c55e' }}>devices</span>
              <strong style={{ fontSize: '15px' }}>
                {isAr ? 'جهاز فرعي (ربط بالرئيسي)' : 'Secondary PC (Client)'}
              </strong>
            </div>
            <p style={{ margin: 0, fontSize: '12.5px', lineHeight: 1.55, color: 'var(--text-secondary, #94a3b8)' }}>
              {isAr
                ? 'جهاز الشريك أو المطبخ أو كاشير إضافي — يكتشف الجهاز الرئيسي تلقائياً على الراوتر بدون تفعيل منفصل.'
                : 'Partner, kitchen, or extra cashier PC — auto-discovers the Host PC on LAN.'}
            </p>
          </button>
        </div>

        {/* Host Mode Action */}
        {selectedMode === 'host' && (
          <div
            style={{
              padding: '16px',
              borderRadius: '14px',
              background: 'rgba(0, 194, 255, 0.06)',
              border: '1px solid rgba(0, 194, 255, 0.2)',
            }}
          >
            <p style={{ margin: '0 0 14px', fontSize: '13px', lineHeight: 1.6, color: 'var(--text-secondary, #cbd5e1)' }}>
              {isAr
                ? 'سيعمل هذا الجهاز كـ سيرفر محلي على الشبكة الداخلية (بورت 5000)، وستتمكن باقي الأجهزة من اكتشافه تلقائياً أو مسح QR Code من الإعدادات.'
                : 'This computer will run as the local LAN server (port 5000) and broadcast its presence so secondary PCs connect automatically.'}
            </p>
            <Button onClick={handleSaveHostMode} disabled={saving} style={{ width: '100%' }}>
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span>
              {saving
                ? (isAr ? 'جاري التجهيز...' : 'Configuring...')
                : (isAr ? 'اعتماد هذا الجهاز كـ جهاز رئيسي (سيرفر المكان)' : 'Start as Main Host PC')}
            </Button>
          </div>
        )}

        {/* Client Mode Auto-Discovery + Manual Fallback */}
        {selectedMode === 'client' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'rgba(34, 197, 94, 0.06)',
                border: '1px solid rgba(34, 197, 94, 0.22)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
                <strong style={{ fontSize: '14px', color: 'var(--text-primary, #fff)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px', color: '#22c55e' }}>radar</span>
                  {isAr ? 'الأجهزة الرئيسية المكتشفة تلقائياً على الشبكة' : 'Auto-Discovered Host PCs on LAN'}
                </strong>
                <span style={{ fontSize: '11.5px', color: '#22c55e' }}>
                  {isAr ? 'بحث تلقائي نشط...' : 'Scanning LAN...'}
                </span>
              </div>

              {discovered.length === 0 ? (
                <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--text-secondary, #94a3b8)', lineHeight: 1.6 }}>
                  {isAr
                    ? 'جاري البحث عن الجهاز الرئيسي على نفس الراوتر/السويتش... تأكد أن برنامج CCMS مفتوح على الجهاز الرئيسي.'
                    : 'Searching for a running Host PC on the same router/switch... Make sure CCMS is open on the Host PC.'}
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {discovered.map((host) => (
                    <div
                      key={host.machineId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        padding: '12px',
                        borderRadius: '10px',
                        background: 'rgba(0,0,0,0.28)',
                        border: '1px solid rgba(34, 197, 94, 0.35)',
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '14px', color: '#fff' }}>{host.hostname}</div>
                        <div style={{ fontSize: '12px', color: '#94a3b8', fontFamily: 'JetBrains Mono, monospace', direction: 'ltr' }}>
                          {host.url}
                        </div>
                      </div>
                      <Button
                        onClick={() => handleConnectToHost(host)}
                        disabled={saving}
                        style={{ padding: '8px 16px', fontSize: '13px' }}
                      >
                        {saving ? (isAr ? 'جاري الربط...' : 'Connecting...') : (isAr ? 'ربط الآن' : 'Connect')}
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Manual IP fallback */}
            <div
              style={{
                padding: '16px',
                borderRadius: '14px',
                background: 'rgba(255,255,255,0.03)',
                border: '1px solid var(--border-default, rgba(255,255,255,0.1))',
              }}
            >
              <label style={{ display: 'block', fontSize: '13px', fontWeight: 600, marginBottom: '8px', color: 'var(--text-primary, #fff)' }}>
                {isAr ? 'أو أدخل عنوان الجهاز الرئيسي يدوياً (اختياري):' : 'Or enter Host PC IP manually (optional):'}
              </label>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ flex: '1 1 220px' }}>
                  <Input
                    dir="ltr"
                    placeholder="http://192.168.1.10:5000"
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                  />
                </div>
                <Button variant="ghost" onClick={handleTestManual} disabled={probing || saving}>
                  {probing ? (isAr ? 'جاري الفحص...' : 'Testing...') : (isAr ? 'فحص الاتصال' : 'Test')}
                </Button>
                <Button
                  onClick={() => handleConnectToHost({ url: manualUrl, ...(probeResult?.host || {}) })}
                  disabled={!manualUrl.trim() || saving}
                >
                  {isAr ? 'حفظ وربط' : 'Connect'}
                </Button>
              </div>
              {probeResult && (
                <div
                  style={{
                    marginTop: '10px',
                    padding: '10px 12px',
                    borderRadius: '8px',
                    fontSize: '12.5px',
                    background: probeResult.ok ? 'rgba(34, 197, 94, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                    color: probeResult.ok ? '#4ade80' : '#fca5a5',
                    border: `1px solid ${probeResult.ok ? 'rgba(34, 197, 94, 0.35)' : 'rgba(239, 68, 68, 0.35)'}`,
                  }}
                >
                  {probeResult.message}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
