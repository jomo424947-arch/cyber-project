import { useNow } from '../hooks/useNow';
import { formatElapsed } from '../utils/format';
import type { Session } from '../types';

interface LiveSessionTimerProps {
  session: Session;
  language: 'en' | 'ar';
  mode?: 'elapsed' | 'detailed' | 'room-countdown';
}

/**
 * Isolated 1-second timer component so parent pages (Dashboard, Sessions, Rooms)
 * do not re-render their entire DOM trees and tables every second.
 */
export function LiveSessionTimer({ session, language, mode = 'elapsed' }: LiveSessionTimerProps) {
  const now = useNow(1000);

  if (session.is_paused) {
    return (
      <span style={{ color: 'var(--accent-yellow)', fontWeight: 'bold', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
        <span className="material-symbols-outlined" style={{ fontSize: '13px' }}>pause</span>
        <span>{language === 'ar' ? 'معلّقة' : 'Paused'}</span>
      </span>
    );
  }

  if (mode === 'room-countdown') {
    if (session.session_type === 'fixed' && session.scheduled_end) {
      const endTime = new Date(session.scheduled_end).getTime();
      const remaining = Math.max(0, Math.floor((endTime - now) / 1000));
      const hrs = Math.floor(remaining / 3600);
      const mins = Math.floor((remaining % 3600) / 60);
      const secs = remaining % 60;
      return <>{`${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`}</>;
    }
    return <>{formatElapsed(session.started_at, now, session.total_paused_minutes)}</>;
  }

  if (mode === 'detailed' && session.session_type === 'fixed' && session.scheduled_end) {
    const endTime = new Date(session.scheduled_end).getTime();
    const graceMins = session.grace_period_minutes || 0;
    const graceTime = endTime + graceMins * 60000;
    const isGrace = now >= endTime && now < graceTime;
    const isOvertime = now >= graceTime;

    if (isGrace) {
      const remainingGrace = Math.max(0, Math.floor((graceTime - now) / 1000));
      const mins = Math.floor(remainingGrace / 60);
      const secs = remainingGrace % 60;
      return (
        <span style={{ color: 'var(--accent-yellow)', fontWeight: 'bold', fontFamily: 'JetBrains Mono, monospace' }}>
          {language === 'ar' ? 'فترة سماح' : 'Grace'} {mins}:{secs.toString().padStart(2, '0')}
        </span>
      );
    }

    if (isOvertime) {
      const overtimeElapsed = Math.floor((now - endTime) / 1000);
      const hrs = Math.floor(overtimeElapsed / 3600);
      const mins = Math.floor((overtimeElapsed % 3600) / 60);
      const secs = overtimeElapsed % 60;
      return (
        <span style={{ color: 'var(--accent-red)', fontWeight: 'bold', fontFamily: 'JetBrains Mono, monospace' }}>
          {language === 'ar' ? 'وقت إضافي +' : 'Overtime +'}{hrs > 0 ? `${hrs}:` : ''}{mins.toString().padStart(2, '0')}:{secs.toString().padStart(2, '0')}
        </span>
      );
    }

    const remainingSeconds = Math.max(0, Math.floor((endTime - now) / 1000));
    const hrs = Math.floor(remainingSeconds / 3600);
    const mins = Math.floor((remainingSeconds % 3600) / 60);
    const secs = remainingSeconds % 60;
    return (
      <span style={{ color: 'var(--accent-cyan)', fontFamily: 'JetBrains Mono, monospace', fontWeight: 600 }}>
        {hrs > 0 ? `${hrs}:` : ''}{mins.toString().padStart(2, '0')}:{secs.toString().padStart(2, '0')}
      </span>
    );
  }

  return (
    <span
      style={{
        fontFamily: 'JetBrains Mono, monospace',
        color: mode === 'detailed' ? 'var(--accent-green)' : 'var(--accent-cyan)',
        fontWeight: 600,
      }}
    >
      {formatElapsed(session.started_at, now, session.total_paused_minutes)}
    </span>
  );
}
