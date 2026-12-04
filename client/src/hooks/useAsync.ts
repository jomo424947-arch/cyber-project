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
  const pendingRefetchRef = useRef(false);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const run = useCallback(async () => {
    if (!isMountedRef.current) return;
    // Coalesce overlapping background polls/SSE refreshes instead of piling up stacked API calls
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    const reqId = ++requestIdRef.current;
    // Only show full loading state if we don't have data yet
    if (dataRef.current === null) {
      setLoading(true);
    } else {
      setIsRefetching(true);
    }
    setError(null);
    try {
      const result = await fnRef.current();
      if (!isMountedRef.current || reqId !== requestIdRef.current) return;
      dataRef.current = result;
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
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current && reqId === requestIdRef.current) {
        setLoading(false);
        setIsRefetching(false);
      }
      if (isMountedRef.current && pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        void run();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    run();
  }, [run]);

  return { data, loading, isRefetching, error, refetch: run };
}

