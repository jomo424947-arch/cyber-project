import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  ReactNode,
} from 'react';
import { dataService } from '../services';
import { apiErrorMessage, getStoredAuthToken, isOfflineEditionApp } from '../services/http';
import { verifyClientLicenseToken } from '../utils/licenseToken';
import type { Role, User } from '../types';

export function getRoleHomePath(role?: Role | null): string {
  if (role === 'waiter') return '/waiter';
  if (role === 'kitchen') return '/kitchen';
  return '/dashboard';
}

export interface ActiveTenantInfo {
  tenant_id: string;
  name: string;
  owner_email: string;
  phone?: string | null;
  status?: string;
  plan?: string;
  expires_at?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  plan_ends_at?: string | null;
  is_grandfathered?: boolean;
}

export interface CommercialConfig {
  currency: string;
  currency_ar: string;
  trial_days: number;
  whatsapp_numbers: Array<{ label: string; label_en: string; phone: string; wa: string }>;
  plans: Array<{
    id: string;
    name_ar: string;
    name_en: string;
    price: number;
    duration_days: number | null;
    is_popular?: boolean;
    is_best_value?: boolean;
    is_permanent?: boolean;
  }>;
}

export interface PublicConfigState {
  commercial: CommercialConfig;
  publicKeys?: Record<string, string>;
  licenseEnforcementV2: boolean;
  serverTime?: string;
}

const DEFAULT_PUBLIC_CONFIG: PublicConfigState = {
  licenseEnforcementV2: false,
  commercial: {
    currency: 'EGP',
    currency_ar: 'ج.م',
    trial_days: 2,
    whatsapp_numbers: [
      { label: 'المبيعات والدعم 1', label_en: 'Sales & Support 1', phone: '01032778056', wa: '201032778056' },
      { label: 'المبيعات والدعم 2', label_en: 'Sales & Support 2', phone: '01098213323', wa: '201098213323' },
    ],
    plans: [
      { id: 'monthly', name_ar: 'الباقة الشهرية', name_en: 'Monthly Plan', price: 299, duration_days: 30, is_popular: true },
      { id: 'quarterly', name_ar: 'باقة 3 شهور', name_en: '3 Months Plan', price: 799, duration_days: 90 },
      { id: 'yearly', name_ar: 'الباقة السنوية', name_en: 'Yearly Plan', price: 2299, duration_days: 365, is_best_value: true },
      { id: 'permanent', name_ar: 'ترخيص دائم', name_en: 'Permanent License', price: 4500, duration_days: null, is_permanent: true },
    ],
  },
};

interface AuthContextValue {
  user: User | null;
  tenant: ActiveTenantInfo | null;
  licenseInfo: any | null;
  publicConfig: PublicConfigState;
  licenseEnforcementV2: boolean;
  isReadOnly: boolean;
  isBlocked: boolean;
  showSubscribeModal: boolean;
  openSubscribeModal: () => void;
  closeSubscribeModal: () => void;
  refreshLicenseNow: () => Promise<any>;
  loading: boolean;
  serverOffline: boolean;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isStaff: boolean;
  isWaiter: boolean;
  isKitchen: boolean;
  isStaffOrAdmin: boolean;
  homePath: string;
  isActivated: boolean;
  activationStatus: string;
  offlineEdition: boolean;
  cloudSyncDisabled: boolean;
  machineId: string | null;
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
  activate: (email: string, password: string) => Promise<void>;
  activateOffline: (payload: {
    licenseKey: string;
    adminEmail: string;
    adminPassword: string;
    adminName?: string;
    cafeName?: string;
  }) => Promise<void>;
  upgradeOffline: (licenseKey: string) => Promise<{ success: boolean; message?: string; tenant?: any }>;
  retryConnection: () => void;
  refreshActivationStatus: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

/**
 * AuthProvider — cookie-based session management + dynamic commercial settings
 * + license state (read-only on expiry when LICENSE_ENFORCEMENT_V2 is ON).
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [tenant, setTenant] = useState<ActiveTenantInfo | null>(null);
  const [licenseInfo, setLicenseInfo] = useState<any | null>(null);
  const [publicConfig, setPublicConfig] = useState<PublicConfigState>(DEFAULT_PUBLIC_CONFIG);
  const [showSubscribeModal, setShowSubscribeModal] = useState(false);

  const [isActivated, setIsActivated] = useState<boolean>(true);
  const [activationStatus, setActivationStatus] = useState<string>('active');
  const [offlineEdition, setOfflineEdition] = useState<boolean>(() => isOfflineEditionApp());
  const [cloudSyncDisabled, setCloudSyncDisabled] = useState<boolean>(() => isOfflineEditionApp());
  const [machineId, setMachineId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [serverOffline, setServerOffline] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const loadPublicConfig = useCallback(async () => {
    try {
      const cfg = await dataService.getPublicConfig();
      if (cfg?.commercial) {
        setPublicConfig(cfg);
      }
    } catch {
      // Fallback defaults stay active when offline before first fetch
    }
  }, []);

  const loadMyLicense = useCallback(async () => {
    try {
      const res = await dataService.getMyLicense();
      if (res?.commercial) {
        setPublicConfig((prev) => ({
          ...prev,
          commercial: res.commercial,
          publicKeys: res.publicKeys || prev.publicKeys,
          licenseEnforcementV2: Boolean(res.licenseEnforcementV2),
          serverTime: res.serverTime,
        }));
      }
      if (res?.license) {
        let nextLic = { ...res.license };
        // Client-side Ed25519 multi-key verification when signed token is present
        if (res.signedLicenseToken && res.licenseEnforcementV2) {
          const v = await verifyClientLicenseToken(res.signedLicenseToken, res.publicKeys || {});
          if (!v.valid && v.reason === 'invalid_signature') {
            nextLic = { ...nextLic, effective_status: 'signature_invalid', read_only: true };
          }
        }
        setLicenseInfo(nextLic);
        if (nextLic.tenant_id) {
          setTenant((prev) => ({
            tenant_id: nextLic.tenant_id,
            name: nextLic.tenant_name || prev?.name || '',
            owner_email: nextLic.owner_email || prev?.owner_email || '',
            phone: nextLic.phone ?? prev?.phone ?? null,
            status: nextLic.effective_status || nextLic.status,
            plan: nextLic.plan,
            expires_at: nextLic.effective_ends_at ?? nextLic.plan_ends_at ?? nextLic.trial_ends_at ?? null,
            trial_started_at: nextLic.trial_started_at ?? null,
            trial_ends_at: nextLic.trial_ends_at ?? null,
            plan_ends_at: nextLic.plan_ends_at ?? null,
            is_grandfathered: Boolean(nextLic.is_grandfathered),
          }));
        }
        return nextLic;
      }
    } catch {
      // ignore when unauthenticated or endpoint unavailable
    }
    return null;
  }, []);

  const refreshActivationStatus = useCallback(async () => {
    try {
      const statusRes: any = await dataService.getActivationStatus();
      setActivationStatus(statusRes.status);
      if (typeof statusRes.offlineEdition === 'boolean') setOfflineEdition(statusRes.offlineEdition || isOfflineEditionApp());
      if (typeof statusRes.cloudSyncDisabled === 'boolean') setCloudSyncDisabled(statusRes.cloudSyncDisabled);
      if (statusRes.machineId) setMachineId(statusRes.machineId);
      const v2 = Boolean(statusRes.licenseEnforcementV2);
      const allowedInApp =
        statusRes.status === 'active' ||
        statusRes.status === 'trial' ||
        (v2 && (statusRes.status === 'expired' || statusRes.status === 'sync_required' || statusRes.status === 'clock_tampered'));
      setIsActivated(allowedInApp);
      if (statusRes.tenant) {
        setTenant(statusRes.tenant);
      }
      if (user) {
        await loadMyLicense();
      }
    } catch {
      // ignore
    }
  }, [user, loadMyLicense]);

  const refreshLicenseNow = useCallback(async () => {
    try {
      if (dataService.syncCloud) {
        await dataService.syncCloud().catch(() => { });
      }
    } catch { }
    await refreshActivationStatus();
    return loadMyLicense();
  }, [refreshActivationStatus, loadMyLicense]);

  const logout = useCallback(async () => {
    try {
      await dataService.logout();
    } catch {
      // Ignore — cookies will be cleared by the backend.
    }
    setUser(null);
    setLicenseInfo(null);
    setShowSubscribeModal(false);
  }, []);

  const activate = useCallback(async (email: string, password: string) => {
    const res = await dataService.activateTenant(email, password);
    if (res.success) {
      setIsActivated(true);
      setActivationStatus(res.tenant?.status || 'active');
      await refreshActivationStatus();
      try {
        const loginRes = await dataService.login(email, password);
        setUser(loginRes.user);
      } catch {
        // If login fails, user just goes to login screen
      }
    }
  }, [refreshActivationStatus]);

  const activateOffline = useCallback(async (payload: {
    licenseKey: string;
    adminEmail: string;
    adminPassword: string;
    adminName?: string;
    cafeName?: string;
  }) => {
    const res = await dataService.activateOfflineLicense(payload);
    if (res.success) {
      setIsActivated(true);
      setActivationStatus(res.tenant?.status || 'active');
      await refreshActivationStatus();
      try {
        const loginRes = await dataService.login(payload.adminEmail, payload.adminPassword, true);
        setUser(loginRes.user);
      } catch {
        // User can sign in on the login screen
      }
    }
  }, [refreshActivationStatus]);

  const upgradeOffline = useCallback(async (licenseKey: string) => {
    const res = await dataService.upgradeOfflineLicense(licenseKey);
    if (res.success) {
      setIsActivated(true);
      setActivationStatus(res.tenant?.status || 'active');
      setShowSubscribeModal(false);
      await refreshActivationStatus();
      await loadMyLicense();
    }
    return res;
  }, [refreshActivationStatus, loadMyLicense]);

  const retryConnection = useCallback(() => {
    setLoading(true);
    setServerOffline(false);
    setRetryCount((c) => c + 1);
  }, []);

  // Load license details whenever authenticated user changes
  useEffect(() => {
    if (user) {
      void loadMyLicense();
    }
  }, [user, loadMyLicense]);

  // Listen to global 402 license-required events and LAN Host auto-reconnections
  useEffect(() => {
    const onLicenseRequired = () => {
      setShowSubscribeModal(true);
      void loadMyLicense();
    };
    const onServerUrlChanged = () => {
      setServerOffline(false);
      setRetryCount((c) => c + 1);
    };
    window.addEventListener('ccms:license-required', onLicenseRequired);
    window.addEventListener('ccms:server-url-changed', onServerUrlChanged);
    return () => {
      window.removeEventListener('ccms:license-required', onLicenseRequired);
      window.removeEventListener('ccms:server-url-changed', onServerUrlChanged);
    };
  }, [loadMyLicense]);

  // Auto LAN Mirror Backup on secondary Client PCs (pulls DB snapshot from Host every 15 min when Admin is logged in)
  useEffect(() => {
    if (!user || user.role !== 'admin') return;
    const electronApi = typeof window !== 'undefined' ? (window as any).electronAPI : null;
    if (!electronApi?.getNetworkConfig || !electronApi?.syncMirrorBackup) return;

    let cancelled = false;
    let intervalId: number | null = null;
    let initialTimer: number | null = null;

    const runMirror = async () => {
      if (cancelled) return;
      try {
        const cfg = await electronApi.getNetworkConfig();
        if (cfg?.mode !== 'client' || cfg?.mirrorBackupEnabled === false) return;
        const token = getStoredAuthToken();
        if (!token) return;
        await electronApi.syncMirrorBackup(token);
      } catch {
        // non-fatal background mirror
      }
    };

    initialTimer = window.setTimeout(() => {
      void runMirror();
      intervalId = window.setInterval(() => {
        void runMirror();
      }, 15 * 60 * 1000);
    }, 15000);

    return () => {
      cancelled = true;
      if (initialTimer) window.clearTimeout(initialTimer);
      if (intervalId) window.clearInterval(intervalId);
    };
  }, [user]);

  useEffect(() => {
    let cancelled = false;

    function isNetworkError(err: unknown): boolean {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = err as any;
      if (a?.code === 'ERR_NETWORK' || a?.code === 'ECONNABORTED') return true;
      if (a?.message && !a?.response) return true;
      return false;
    }

    async function initSession() {
      try {
        void loadPublicConfig();

        let statusRes: any = null;
        let lastErr: any = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            statusRes = await dataService.getActivationStatus();
            break;
          } catch (probeErr) {
            lastErr = probeErr;
            if (isNetworkError(probeErr) && attempt < 4) {
              await new Promise((r) => setTimeout(r, 700));
            } else {
              break;
            }
          }
        }

        if (!statusRes) {
          throw lastErr;
        }

        const v2 = Boolean(statusRes.licenseEnforcementV2);
        const canEnterApp =
          statusRes.status === 'active' ||
          statusRes.status === 'trial' ||
          (v2 && (statusRes.status === 'expired' || statusRes.status === 'sync_required' || statusRes.status === 'clock_tampered'));

        if (!cancelled) {
          setServerOffline(false);
          setActivationStatus(statusRes.status);
          if (typeof statusRes.offlineEdition === 'boolean') setOfflineEdition(statusRes.offlineEdition || isOfflineEditionApp());
          if (typeof statusRes.cloudSyncDisabled === 'boolean') setCloudSyncDisabled(statusRes.cloudSyncDisabled);
          if (statusRes.machineId) setMachineId(statusRes.machineId);
          setIsActivated(canEnterApp);
          if (statusRes.tenant) {
            setTenant(statusRes.tenant);
          }
        }

        if (!canEnterApp) {
          if (!cancelled) setLoading(false);
          return;
        }

        const u = await dataService.getMe();
        if (!cancelled) setUser(u);
      } catch (err) {
        if (isNetworkError(err)) {
          if (!cancelled) {
            setServerOffline(true);
            setUser(null);
          }
        } else {
          try {
            const { user: refreshedUser } = await dataService.refresh();
            if (!cancelled) setUser(refreshedUser);
          } catch (refreshErr) {
            if (isNetworkError(refreshErr)) {
              if (!cancelled) setServerOffline(true);
            }
            if (!cancelled) setUser(null);
          }
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    initSession();
    return () => { cancelled = true; };
  }, [retryCount, loadPublicConfig]);

  const licenseEnforcementV2 = Boolean(publicConfig.licenseEnforcementV2);
  const effStatus = licenseInfo?.effective_status || licenseInfo?.status || activationStatus;
  const isReadOnly =
    licenseEnforcementV2 &&
    (Boolean(licenseInfo?.read_only) ||
      effStatus === 'expired' ||
      effStatus === 'sync_required' ||
      effStatus === 'clock_tampered' ||
      effStatus === 'signature_invalid');
  const isBlocked = licenseEnforcementV2 && (Boolean(licenseInfo?.blocked_all) || effStatus === 'blocked');

  return (
    <AuthContext.Provider
      value={{
        user,
        tenant,
        licenseInfo,
        publicConfig,
        licenseEnforcementV2,
        isReadOnly,
        isBlocked,
        showSubscribeModal,
        openSubscribeModal: () => setShowSubscribeModal(true),
        closeSubscribeModal: () => setShowSubscribeModal(false),
        refreshLicenseNow,
        loading,
        serverOffline,
        isAuthenticated: !!user,
        isAdmin: user?.role === 'admin',
        isStaff: user?.role === 'staff',
        isWaiter: user?.role === 'waiter',
        isKitchen: user?.role === 'kitchen',
        isStaffOrAdmin: user?.role === 'admin' || user?.role === 'staff',
        homePath: getRoleHomePath(user?.role),
        isActivated,
        activationStatus,
        offlineEdition,
        cloudSyncDisabled,
        machineId,
        setUser,
        logout,
        activate,
        activateOffline,
        upgradeOffline,
        retryConnection,
        refreshActivationStatus,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within an AuthProvider');
  return ctx;
}

export { apiErrorMessage };
