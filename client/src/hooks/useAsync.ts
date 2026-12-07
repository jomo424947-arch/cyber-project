import { useState, useEffect, useCallback, useRef } from 'react';

/**
 * Generic async-data loader. Returns { data, loading, isRefetching, error, refetch }.
 * Prevents full-screen teardown and spinner flash on background updates/refetches.
 */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [isRefetching, setIsRefetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dataRef = useRef<T | null>(null);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const isMountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const inFlightRef = useRef(false);
  const inFlightStartedAtRef = useRef(0);
  const pendingRefetchRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttemptsRef = useRef(0);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      inFlightRef.current = false;
      inFlightStartedAtRef.current = 0;
      pendingRefetchRef.current = false;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  const run = useCallback(async () => {
    if (!isMountedRef.current) return;
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    // Coalesce overlapping background polls/SSE refreshes instead of piling up stacked API calls.
    // Safety watchdog: if an earlier request somehow stalled > 35s, supersede it so UI can never freeze.
    if (inFlightRef.current && Date.now() - inFlightStartedAtRef.current < 35_000) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    inFlightStartedAtRef.current = Date.now();
    const reqId = ++requestIdRef.current;
    // Only show full loading state if we don't have data yet
    if (dataRef.current === null) {
      setLoading(true);
    } else {
      setIsRefetching(true);
    }
    setError(null);
    let shouldScheduleRetry = false;
    try {
      const result = await fnRef.current();
      if (!isMountedRef.current || reqId !== requestIdRef.current) return;
      dataRef.current = result;
      retryAttemptsRef.current = 0;
      setData(result);
    } catch (err) {
      if (!isMountedRef.current || reqId !== requestIdRef.current) return;
      const msg =
        err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Failed to load data';
      setError(msg);
      // If a background refetch fails while existing data is displayed, auto-retry up to 2 times
      // with short backoff so the UI never stays silently stuck on stale data after a mutation.
      if (dataRef.current !== null && retryAttemptsRef.current < 2) {
        retryAttemptsRef.current += 1;
        shouldScheduleRetry = true;
      }
    } finally {
      if (reqId === requestIdRef.current) {
        inFlightRef.current = false;
        inFlightStartedAtRef.current = 0;
      }
      if (isMountedRef.current && reqId === requestIdRef.current) {
        setLoading(false);
        setIsRefetching(false);
      }
      if (isMountedRef.current && reqId === requestIdRef.current && pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        void run();
      } else if (isMountedRef.current && reqId === requestIdRef.current && shouldScheduleRetry) {
        const delayMs = retryAttemptsRef.current * 1500;
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (isMountedRef.current) {
            void run();
          }
        }, delayMs);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    run();
  }, [run]);

  return { data, loading, isRefetching, error, refetch: run };
}

