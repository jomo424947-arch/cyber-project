export type KitchenRealtimeEventType =
  | 'order.created'
  | 'order.status_changed'
  | 'order.cancelled'
  | 'session.updated';

export interface KitchenRealtimeEvent {
  type: KitchenRealtimeEventType;
  tenant_id: string;
  timestamp: string;
  payload: Record<string, unknown>;
}

type TenantListener = (event: KitchenRealtimeEvent) => void;

const tenantListeners = new Map<string, Set<TenantListener>>();

/** Subscribe to realtime events for a specific tenant. Returns an unsubscribe fn. */
export function subscribeTenantEvents(tenantId: string, listener: TenantListener): () => void {
  let set = tenantListeners.get(tenantId);
  if (!set) {
    set = new Set();
    tenantListeners.set(tenantId, set);
  }
  set.add(listener);

  return () => {
    const current = tenantListeners.get(tenantId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) {
      tenantListeners.delete(tenantId);
    }
  };
}

/** Broadcast a realtime event to every connected client in the same tenant. */
export function emitTenantEvent(
  tenantId: string | null | undefined,
  type: KitchenRealtimeEventType,
  payload: Record<string, unknown> = {}
): void {
  if (!tenantId) return;
  const set = tenantListeners.get(tenantId);
  if (!set || set.size === 0) return;

  const event: KitchenRealtimeEvent = {
    type,
    tenant_id: tenantId,
    timestamp: new Date().toISOString(),
    payload,
  };

  for (const listener of Array.from(set)) {
    try {
      listener(event);
    } catch (err) {
      console.warn('[realtime] Listener error:', err);
    }
  }
}

/** Testing / diagnostics helper. */
export function getTenantListenerCount(tenantId: string): number {
  return tenantListeners.get(tenantId)?.size ?? 0;
}
