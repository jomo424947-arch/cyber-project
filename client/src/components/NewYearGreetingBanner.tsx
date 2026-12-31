import { useEffect, useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { useLanguage } from '../context/LanguageContext';
import { useIsMobile } from '../hooks/useIsMobile';

const DISMISS_STORAGE_KEY = 'ccms_ny_2027_dismissed';

// Exact 24-hour window for 2027-01-01 in Egypt (Africa/Cairo, UTC+2)
const NEW_YEAR_START_MS = Date.parse('2026-12-31T22:00:00.000Z');
const NEW_YEAR_END_MS = Date.parse('2027-01-01T22:00:00.000Z');

function isNewYearDay2027Cairo(nowMs: number): boolean {
  try {
    const cairoYmd = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
    return cairoYmd === '2027-01-01';
  } catch {
    return nowMs >= NEW_YEAR_START_MS && nowMs < NEW_YEAR_END_MS;
  }
}

function isAlreadyDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISS_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Slim, non-intrusive New Year 2027 greeting banner shown to Admin & Staff on the Dashboard
 * exclusively during 2027-01-01 (Africa/Cairo, 24 hours). Dismissible with one click.
 */
export function NewYearGreetingBanner() {
  const { user } = useAuth();
  const { language, isRtl } = useLanguage();
  const isMobile = useIsMobile();

  const [dismissed, setDismissed] = useState<boolean>(() => isAlreadyDismissed());
  const [visibleToday, setVisibleToday] = useState<boolean>(() => isNewYearDay2027Cairo(Date.now()));

  useEffect(() => {
    if (dismissed) return;
    const checkWindow = () => setVisibleToday(isNewYearDay2027Cairo(Date.now()));
    checkWindow();
    const id = window.setInterval(checkWindow, 60_000);
    return () => window.clearInterval(id);
  }, [dismissed]);

  const isAllowedRole = user?.role === 'admin' || user?.role === 'staff';
  if (!isAllowedRole || dismissed || !visibleToday) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    try {
      localStorage.setItem(DISMISS_STORAGE_KEY, '1');
    } catch {
      // ignore storage errors
    }
  };

  return (
    <div
      className="no-print"
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: isMobile ? '10px' : '14px',
        padding: isMobile ? '10px 12px' : '12px 16px',
        marginBottom: '16px',
        borderRadius: '12px',
        background:
          'linear-gradient(135deg, rgba(0, 194, 255, 0.10) 0%, rgba(0, 102, 255, 0.05) 55%, var(--bg-surface) 100%)',
        border: '1px solid var(--border-glow)',
        boxShadow: 'var(--shadow-glow)',
        textAlign: isRtl ? 'right' : 'left',
        fontFamily: isRtl ? 'Cairo, sans-serif' : 'inherit',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0, flex: 1 }}>
        <div
          aria-hidden="true"
          style={{
            width: isMobile ? '34px' : '38px',
            height: isMobile ? '34px' : '38px',
            borderRadius: '10px',
            background: 'var(--accent-cyan-dim)',
            border: '1px solid var(--border-glow)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
            color: 'var(--accent-cyan)',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: isMobile ? '19px' : '21px' }}>
            celebration
          </span>
        </div>

        <div style={{ minWidth: 0, flex: 1 }}>
          <div
            style={{
              fontSize: isMobile ? '13px' : '14px',
              fontWeight: 700,
              color: 'var(--text-primary)',
              lineHeight: 1.35,
            }}
          >
            {language === 'ar'
              ? 'كل عام وأنتم بخير بمناسبة العام الجديد 2027'
              : 'Happy New Year 2027!'}
          </div>
          <div
            style={{
              fontSize: isMobile ? '12px' : '12.5px',
              color: 'var(--text-secondary)',
              marginTop: '2px',
              lineHeight: 1.45,
            }}
          >
            {language === 'ar'
              ? 'نتمنى لكم عاماً سعيداً مليئاً بالنجاح والتوفيق — فريق CCMS'
              : 'Wishing you a joyful and successful year ahead — CCMS Team'}
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={handleDismiss}
        title={language === 'ar' ? 'إغلاق' : 'Dismiss'}
        aria-label={language === 'ar' ? 'إغلاق التهنئة' : 'Dismiss greeting'}
        style={{
          width: '30px',
          height: '30px',
          borderRadius: '8px',
          border: '1px solid transparent',
          background: 'transparent',
          color: 'var(--text-secondary)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          cursor: 'pointer',
          flexShrink: 0,
          transition: 'background 0.15s ease, color 0.15s ease',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)';
          e.currentTarget.style.color = 'var(--text-primary)';
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = 'transparent';
          e.currentTarget.style.color = 'var(--text-secondary)';
        }}
      >
        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
          close
        </span>
      </button>
    </div>
  );
}
