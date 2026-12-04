import { useLanguage } from '../context/LanguageContext';
import { formatCurrency } from '../utils/format';
import { calculateNearestFiveRounding } from '../utils/billing';
import type { RoundingMode } from '../types';

interface RoundingControlBoxProps {
  beforeRounding: number;
  roundingMode: RoundingMode;
  onChangeMode: (next: RoundingMode) => void;
  allowed: boolean;
}

/**
 * Reusable Nearest-5 Rounding section for checkout modals (EndSessionModal & CafeTablesPage).
 * Displays two quick buttons: Round Down (تقريب لأسفل) and Round Up (تقريب لأعلى) to the nearest
 * multiple of 5, or a clear lock notice when disabled by the admin.
 */
export function RoundingControlBox({
  beforeRounding,
  roundingMode,
  onChangeMode,
  allowed,
}: RoundingControlBoxProps) {
  const { language } = useLanguage();
  const isAr = language === 'ar';

  const downPreview = calculateNearestFiveRounding(beforeRounding, 'down');
  const upPreview = calculateNearestFiveRounding(beforeRounding, 'up');
  const activePreview = calculateNearestFiveRounding(beforeRounding, roundingMode);
  const alreadyRounded = downPreview.isAlreadyMultipleOfFive || beforeRounding <= 0;

  return (
    <div
      style={{
        padding: '12px 14px',
        background: 'var(--bg-surface)',
        borderRadius: '8px',
        border:
          allowed && roundingMode !== 'none' && activePreview.roundingDelta !== 0
            ? '1.5px solid rgba(56, 189, 248, 0.5)'
            : '1px solid var(--border-default)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        opacity: allowed ? 1 : 0.72,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <span
          style={{
            fontSize: '12px',
            fontWeight: 700,
            color: allowed ? '#38bdf8' : 'var(--text-muted)',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
            {allowed ? 'exposure' : 'lock'}
          </span>
          {isAr ? 'تقريب الفاتورة لأقرب 5 جنيه (بدون فكة)' : 'Round to Nearest 5 (No Change)'}
        </span>

        {!allowed ? (
          <span
            style={{
              fontSize: '11px',
              fontWeight: 700,
              color: 'var(--accent-red)',
              background: 'rgba(239, 68, 68, 0.12)',
              border: '1px solid rgba(239, 68, 68, 0.3)',
              padding: '2px 8px',
              borderRadius: '999px',
            }}
          >
            {isAr ? 'مغلق — تواصل مع المدير' : 'Locked — Contact Admin'}
          </span>
        ) : roundingMode !== 'none' && activePreview.roundingDelta !== 0 ? (
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <span
              style={{
                fontSize: '12px',
                fontWeight: 700,
                fontFamily: 'JetBrains Mono, monospace',
                color: activePreview.roundingDelta < 0 ? 'var(--accent-green)' : '#38bdf8',
              }}
            >
              {activePreview.roundingDelta < 0
                ? `- ${formatCurrency(Math.abs(activePreview.roundingDelta))}`
                : `+ ${formatCurrency(activePreview.roundingDelta)}`}
            </span>
            <button
              type="button"
              onClick={() => onChangeMode('none')}
              style={{
                border: '1px solid var(--border-default)',
                background: 'var(--bg-input)',
                color: 'var(--text-secondary)',
                borderRadius: '6px',
                padding: '2px 7px',
                fontSize: '10.5px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {isAr ? 'إلغاء' : 'Reset'}
            </button>
          </div>
        ) : alreadyRounded && beforeRounding > 0 ? (
          <span style={{ fontSize: '11px', color: 'var(--accent-green)', fontWeight: 600 }}>
            {isAr ? 'مضبوط بالفعل لأقرب 5' : 'Already multiple of 5'}
          </span>
        ) : null}
      </div>

      {allowed ? (
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
          {/* Button 1: Round Down */}
          <button
            type="button"
            disabled={alreadyRounded}
            onClick={() => onChangeMode(roundingMode === 'down' ? 'none' : 'down')}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '3px',
              padding: '10px 8px',
              borderRadius: '8px',
              cursor: alreadyRounded ? 'not-allowed' : 'pointer',
              opacity: alreadyRounded ? 0.45 : 1,
              background:
                roundingMode === 'down' && !alreadyRounded
                  ? 'rgba(34, 197, 94, 0.16)'
                  : 'var(--bg-input)',
              border:
                roundingMode === 'down' && !alreadyRounded
                  ? '1.5px solid var(--accent-green)'
                  : '1px solid var(--border-default)',
              color:
                roundingMode === 'down' && !alreadyRounded
                  ? 'var(--accent-green)'
                  : 'var(--text-primary)',
              transition: 'all 0.15s ease',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12.5px', fontWeight: 700 }}>
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
                arrow_downward
              </span>
              {isAr ? 'تقريب للأقل' : 'Round Down'}
            </span>
            {!alreadyRounded && (
              <span
                style={{
                  fontSize: '11px',
                  fontFamily: 'JetBrains Mono, monospace',
                  color: roundingMode === 'down' ? 'var(--accent-green)' : 'var(--text-secondary)',
                  fontWeight: 600,
                }}
              >
                {formatCurrency(downPreview.roundedAmount)} ({downPreview.roundingDelta.toFixed(2)})
              </span>
            )}
          </button>

          {/* Button 2: Round Up */}
          <button
            type="button"
            disabled={alreadyRounded}
            onClick={() => onChangeMode(roundingMode === 'up' ? 'none' : 'up')}
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '3px',
              padding: '10px 8px',
              borderRadius: '8px',
              cursor: alreadyRounded ? 'not-allowed' : 'pointer',
              opacity: alreadyRounded ? 0.45 : 1,
              background:
                roundingMode === 'up' && !alreadyRounded
                  ? 'rgba(56, 189, 248, 0.16)'
                  : 'var(--bg-input)',
              border:
                roundingMode === 'up' && !alreadyRounded
                  ? '1.5px solid #38bdf8'
                  : '1px solid var(--border-default)',
              color:
                roundingMode === 'up' && !alreadyRounded
                  ? '#38bdf8'
                  : 'var(--text-primary)',
              transition: 'all 0.15s ease',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '12.5px', fontWeight: 700 }}>
              <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>
                arrow_upward
              </span>
              {isAr ? 'تقريب للأعلى' : 'Round Up'}
            </span>
            {!alreadyRounded && (
              <span
                style={{
                  fontSize: '11px',
                  fontFamily: 'JetBrains Mono, monospace',
                  color: roundingMode === 'up' ? '#38bdf8' : 'var(--text-secondary)',
                  fontWeight: 600,
                }}
              >
                {formatCurrency(upPreview.roundedAmount)} (+{upPreview.roundingDelta.toFixed(2)})
              </span>
            )}
          </button>
        </div>
      ) : (
        <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
          {isAr
            ? 'تم إيقاف صلاحية التقريب للموظفين من إعدادات النظام.'
            : 'Invoice rounding is currently disabled for staff by the administrator.'}
        </div>
      )}
    </div>
  );
}
