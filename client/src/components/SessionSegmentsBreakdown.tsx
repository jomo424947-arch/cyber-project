import type { CSSProperties } from 'react';
import { useLanguage } from '../context/LanguageContext';
import { formatCurrency } from '../utils/format';
import { summarizeSegmentsByMode } from '../utils/billing';
import type { SessionModeSummary, SessionTimeSegment } from '../types';

const mono: CSSProperties = { fontFamily: 'JetBrains Mono, monospace' };

export function PlayModeBadge({
  mode,
  language,
  compact = false,
}: {
  mode: 'single' | 'multiplayer';
  language: string;
  compact?: boolean;
}) {
  const isAr = language === 'ar';
  const isMulti = mode === 'multiplayer';
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
        padding: compact ? '1px 6px' : '2px 8px',
        borderRadius: '999px',
        fontSize: compact ? '10.5px' : '11px',
        fontWeight: 700,
        whiteSpace: 'nowrap',
        background: isMulti ? 'rgba(168, 85, 247, 0.16)' : 'rgba(0, 194, 255, 0.14)',
        color: isMulti ? '#c084fc' : 'var(--accent-cyan)',
        border: `1px solid ${isMulti ? 'rgba(168, 85, 247, 0.35)' : 'rgba(0, 194, 255, 0.3)'}`,
      }}
    >
      <span className="material-symbols-outlined" style={{ fontSize: compact ? '12px' : '13px' }}>
        {isMulti ? 'groups' : 'person'}
      </span>
      {isMulti ? (isAr ? 'جماعي' : 'Multi') : isAr ? 'فردي' : 'Single'}
    </span>
  );
}

function formatMinutesVerbose(minutes: number, isAr: boolean): string {
  const m = Math.max(0, Math.round(minutes));
  if (isAr) {
    if (m < 60) return `${m} دقيقة`;
    const h = Math.floor(m / 60);
    const rem = m % 60;
    const hm = rem === 0 ? `${h} س` : `${h} س ${rem} د`;
    return `${m} دقيقة (${hm})`;
  }
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  const hm = rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  return `${m}m (${hm})`;
}

interface SessionSegmentsBreakdownProps {
  segments: SessionTimeSegment[];
  modeSummary?: SessionModeSummary;
  totalMinutes?: number;
  totalCost?: number;
  title?: string;
}

/**
 * Displays an exact chronological breakdown of every play segment (device, play mode,
 * duration, hourly rate, and cost) plus an aggregated Single vs Multiplayer summary.
 */
export function SessionSegmentsBreakdown({
  segments,
  modeSummary,
  totalMinutes,
  totalCost,
  title,
}: SessionSegmentsBreakdownProps) {
  const { language, isRtl } = useLanguage();
  const isAr = language === 'ar';

  if (!segments || segments.length === 0) return null;

  const summary = modeSummary ?? summarizeSegmentsByMode(segments);
  const computedTotalMinutes =
    totalMinutes !== undefined
      ? totalMinutes
      : summary.single.minutes + summary.multiplayer.minutes;
  const computedTotalCost =
    totalCost !== undefined
      ? totalCost
      : Math.round((summary.single.cost + summary.multiplayer.cost) * 100) / 100;

  const hasSingle = summary.single.segments_count > 0;
  const hasMulti = summary.multiplayer.segments_count > 0;
  const hasBothModes = hasSingle && hasMulti;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        textAlign: isRtl ? 'right' : 'left',
      }}
    >
      {/* Header */}
      <div
        style={{
          fontSize: '11.5px',
          fontWeight: 700,
          color: '#c084fc',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '6px',
          flexWrap: 'wrap',
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
          <span className="material-symbols-outlined" style={{ fontSize: '15px' }}>
            swap_horiz
          </span>
          {title ||
            (hasBothModes
              ? isAr
                ? 'تفاصيل مراحل اللعب (فردي / جماعي):'
                : 'Play Segments Breakdown (Single / Multi):'
              : isAr
                ? 'تفاصيل مراحل اللعب والتحويلات:'
                : 'Play Segments & Transfers Breakdown:')}
        </span>
        <span style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 600 }}>
          {isAr ? `${segments.length} مراحل` : `${segments.length} segments`}
        </span>
      </div>

      {/* Ordered Segments Table */}
      <div
        style={{
          overflowX: 'auto',
          borderRadius: '8px',
          border: '1px solid var(--border-default)',
          background: 'rgba(0, 0, 0, 0.2)',
        }}
      >
        <table
          style={{
            width: '100%',
            borderCollapse: 'collapse',
            fontSize: '11.5px',
          }}
        >
          <thead>
            <tr
              style={{
                background: 'rgba(255, 255, 255, 0.04)',
                borderBottom: '1px solid var(--border-default)',
                color: 'var(--text-secondary)',
              }}
            >
              <th style={{ padding: '6px 8px', textAlign: 'center', fontWeight: 700 }}>#</th>
              <th style={{ padding: '6px 8px', textAlign: isRtl ? 'right' : 'left', fontWeight: 700 }}>
                {isAr ? 'الجهاز' : 'Device'}
              </th>
              <th style={{ padding: '6px 8px', textAlign: 'center', fontWeight: 700 }}>
                {isAr ? 'النمط' : 'Mode'}
              </th>
              <th style={{ padding: '6px 8px', textAlign: isRtl ? 'right' : 'left', fontWeight: 700 }}>
                {isAr ? 'المدة' : 'Duration'}
              </th>
              <th style={{ padding: '6px 8px', textAlign: isRtl ? 'left' : 'right', fontWeight: 700 }}>
                {isAr ? 'سعر الساعة' : 'Rate/hr'}
              </th>
              <th style={{ padding: '6px 8px', textAlign: isRtl ? 'left' : 'right', fontWeight: 700 }}>
                {isAr ? 'التكلفة' : 'Cost'}
              </th>
            </tr>
          </thead>
          <tbody>
            {segments.map((seg, idx) => {
              const isLast = idx === segments.length - 1;
              return (
                <tr
                  key={`${seg.device_name}-${seg.play_mode}-${idx}`}
                  style={{
                    borderBottom: isLast ? 'none' : '1px solid rgba(255, 255, 255, 0.06)',
                    background: isLast ? 'rgba(0, 194, 255, 0.04)' : 'transparent',
                  }}
                >
                  <td
                    style={{
                      padding: '6px 8px',
                      textAlign: 'center',
                      color: 'var(--text-muted)',
                      ...mono,
                    }}
                  >
                    {idx + 1}
                  </td>
                  <td
                    style={{
                      padding: '6px 8px',
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {seg.device_name}
                  </td>
                  <td style={{ padding: '6px 8px', textAlign: 'center' }}>
                    <PlayModeBadge mode={seg.play_mode} language={language} compact />
                  </td>
                  <td
                    style={{
                      padding: '6px 8px',
                      color: 'var(--text-secondary)',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {formatMinutesVerbose(seg.minutes, isAr)}
                  </td>
                  <td
                    style={{
                      padding: '6px 8px',
                      textAlign: isRtl ? 'left' : 'right',
                      color: 'var(--text-secondary)',
                      whiteSpace: 'nowrap',
                      ...mono,
                    }}
                  >
                    {formatCurrency(seg.hourly_rate)}/{isAr ? 'س' : 'h'}
                  </td>
                  <td
                    style={{
                      padding: '6px 8px',
                      textAlign: isRtl ? 'left' : 'right',
                      fontWeight: 700,
                      color: seg.play_mode === 'multiplayer' ? '#c084fc' : 'var(--accent-cyan)',
                      whiteSpace: 'nowrap',
                      ...mono,
                    }}
                  >
                    {formatCurrency(seg.cost)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mode Summary Box (Single vs Multiplayer totals) */}
      <div
        style={{
          padding: '9px 11px',
          borderRadius: '8px',
          background: 'rgba(168, 85, 247, 0.06)',
          border: '1px solid rgba(168, 85, 247, 0.25)',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          fontSize: '12px',
        }}
      >
        <div
          style={{
            fontSize: '11px',
            fontWeight: 700,
            color: 'var(--text-secondary)',
            marginBottom: '2px',
          }}
        >
          {isAr ? 'ملخص اللعب حسب النمط:' : 'Summary by Play Mode:'}
        </div>

        {hasSingle && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <PlayModeBadge mode="single" language={language} compact />
              <span style={{ color: 'var(--text-secondary)', fontSize: '11.5px' }}>
                {formatMinutesVerbose(summary.single.minutes, isAr)}
              </span>
            </div>
            <span style={{ ...mono, fontWeight: 700, color: 'var(--accent-cyan)' }}>
              {formatCurrency(summary.single.cost)}
            </span>
          </div>
        )}

        {hasMulti && (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <PlayModeBadge mode="multiplayer" language={language} compact />
              <span style={{ color: 'var(--text-secondary)', fontSize: '11.5px' }}>
                {formatMinutesVerbose(summary.multiplayer.minutes, isAr)}
              </span>
            </div>
            <span style={{ ...mono, fontWeight: 700, color: '#c084fc' }}>
              {formatCurrency(summary.multiplayer.cost)}
            </span>
          </div>
        )}

        <div
          style={{
            borderTop: '1px dashed rgba(255, 255, 255, 0.14)',
            paddingTop: '6px',
            marginTop: '2px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <span style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
            {isAr
              ? `إجمالي وقت اللعب (${formatMinutesVerbose(computedTotalMinutes, true)})`
              : `Total Play Time (${formatMinutesVerbose(computedTotalMinutes, false)})`}
          </span>
          <span style={{ ...mono, fontWeight: 800, color: '#FFFFFF' }}>
            {formatCurrency(computedTotalCost)}
          </span>
        </div>
      </div>
    </div>
  );
}
