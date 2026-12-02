import { useEffect, useRef, useState } from 'react';
import { getApiBaseUrl, getStoredAuthToken, isLocalNetworkHost } from '../services/http';

function isLocalApiTarget(baseUrl: string): boolean {
  if (!baseUrl) {
    return typeof window !== 'undefined' && isLocalNetworkHost(window.location.hostname);
  }
  try {
    const parsed = new URL(baseUrl);
    return isLocalNetworkHost(parsed.hostname);
  } catch {
    return false;
  }
}

export type ConnectionState = 'live' | 'polling' | 'offline';

export interface KitchenStreamEvent {
  type: 'order.created' | 'order.status_changed' | 'order.cancelled' | 'session.updated' | string;
  tenant_id?: string;
  timestamp?: string;
  payload: Record<string, any>;
}

interface UseKitchenEventsOptions {
  enabled?: boolean;
  /** Called whenever a relevant realtime event arrives. */
  onEvent?: (event: KitchenStreamEvent) => void;
  /** Called to reload REST data on events, reconnects, or fallback polling ticks. */
  onRefresh: () => void;
  /** Fallback polling interval in ms when SSE is disconnected. Default 8000ms. */
  fallbackPollMs?: number;
  /** Set false when caller already runs usePolling() to avoid duplicate timers. Default true. */
  enableFallbackPolling?: boolean;
  /** Set false when caller already handles visibilitychange refreshes. Default true. */
  enableVisibilityRefresh?: boolean;
  /** Trailing debounce (ms) to coalesce bursts of SSE events into a single refresh. Default 350ms. */
  debounceMs?: number;
}

/**
 * Streams real-time kitchen & session events via fetch-based SSE (supports both
 * HttpOnly cookies on Web and Bearer tokens on Electron/Capacitor), with
 * automatic exponential backoff reconnect, event coalescing, and REST polling fallback.
 */
export function useKitchenEvents({
  enabled = true,
  onEvent,
  onRefresh,
  fallbackPollMs = 8000,
  enableFallbackPolling = true,
  enableVisibilityRefresh = true,
  debounceMs = 350,
}: UseKitchenEventsOptions): { connectionState: ConnectionState } {
  const [connectionState, setConnectionState] = useState<ConnectionState>('polling');
  const onEventRef = useRef(onEvent);
  const onRefreshRef = useRef(onRefresh);
  const debounceTimerRef = useRef<number | null>(null);

  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);

  useEffect(() => {
    if (!enabled) return;

    let cancelled = false;
    let controller: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let backoffMs = 1500;
    let hasConnectedOnce = false;

    const scheduleRefresh = () => {
      if (cancelled) return;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        if (!cancelled) {
          onRefreshRef.current();
        }
      }, debounceMs);
    };

    const connect = async () => {
      if (cancelled) return;
      const apiBase = getApiBaseUrl();
      const localLanTarget = isLocalApiTarget(apiBase);

      // On local LAN routers without WAN internet, browsers may report navigator.onLine === false
      // even though the local café server is 100% reachable — only short-circuit for remote cloud hosts.
      if (!localLanTarget && typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionState('offline');
        reconnectTimer = window.setTimeout(connect, 4000);
        return;
      }

      controller = new AbortController();
      const url = `${apiBase}/api/kitchen-orders/events`;
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      const token = getStoredAuthToken();
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }

      try {
        const res = await fetch(url, {
          method: 'GET',
          headers,
          credentials: 'include',
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          throw new Error(`SSE HTTP ${res.status}`);
        }

        if (cancelled) return;
        setConnectionState('live');
        backoffMs = 1500;
        // Reconcile state cleanly upon reconnects (skip redundant burst on very first mount since page already loaded)
        if (hasConnectedOnce) {
          scheduleRefresh();
        }
        hasConnectedOnce = true;

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';

          for (const frame of frames) {
            if (!frame.trim() || frame.trim().startsWith(':')) continue;
            let eventType = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                eventType = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (eventType === 'connected' || dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join('\n'));
              const evt: KitchenStreamEvent = {
                type: parsed.type || eventType,
                tenant_id: parsed.tenant_id,
                timestamp: parsed.timestamp,
                payload: parsed.payload ?? parsed,
              };
              onEventRef.current?.(evt);
              scheduleRefresh();
            } catch {
              // ignore malformed event payload
            }
          }
        }
      } catch {
        if (cancelled) return;
        const localLanTarget = isLocalApiTarget(getApiBaseUrl());
        setConnectionState(!localLanTarget && typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'polling');
      }

      if (!cancelled) {
        const delay = backoffMs;
        backoffMs = Math.min(15000, Math.round(backoffMs * 1.7));
        reconnectTimer = window.setTimeout(connect, delay);
      }
    };

    connect();

    const handleOnline = () => {
      backoffMs = 1000;
      controller?.abort();
      scheduleRefresh();
    };
    const handleOffline = () => {
      if (!isLocalApiTarget(getApiBaseUrl())) {
        setConnectionState('offline');
      }
    };
    const handleServerUrlChanged = () => {
      backoffMs = 500;
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      controller?.abort();
      void connect();
    };
    const handleVisibility = () => {
      if (enableVisibilityRefresh && document.visibilityState === 'visible') {
        scheduleRefresh();
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('ccms:server-url-changed', handleServerUrlChanged);
    if (enableVisibilityRefresh) {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      cancelled = true;
      controller?.abort();
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('ccms:server-url-changed', handleServerUrlChanged);
      if (enableVisibilityRefresh) {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [enabled, enableVisibilityRefresh, debounceMs]);

  // Fallback polling when SSE is not live, plus light 45s safety reconciliation when live
  useEffect(() => {
    if (!enabled || !enableFallbackPolling) return;
    const ms = connectionState === 'live' ? 45000 : fallbackPollMs;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        onRefreshRef.current();
      }
    }, ms);
    return () => window.clearInterval(id);
  }, [enabled, enableFallbackPolling, connectionState, fallbackPollMs]);

  return { connectionState };
}
