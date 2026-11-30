import axios, { AxiosInstance, InternalAxiosRequestConfig, AxiosError } from 'axios';
import {
  getOrCreateClientDeviceId,
  getCachedClientDeviceIdSync,
  getClientAppVersion,
  getCachedAppVersionSync,
} from '../utils/licenseToken';

// Warm device ID and app version caches asynchronously on startup
void getOrCreateClientDeviceId();
void getClientAppVersion();

/**
 * Pre-configured Axios instance for the CCMS backend.
 *
 * Security features:
 * • withCredentials: true   — sends HttpOnly auth cookies automatically.
 * • Bearer token header     — attaches JWT Authorization header for Desktop/Electron contexts.
 * • CSRF header injection   — reads the 'csrf-token' cookie set by the
 *                             backend and attaches it as X-CSRF-Token on
 *                             every mutating request (POST/PATCH/PUT/DELETE).
 * • Silent token refresh    — on a 401, automatically calls /api/auth/refresh
 *                             and retries the original request once.
 */

function isElectronDesktop(): boolean {
  return typeof window !== 'undefined' && (!!(window as any).electronAPI || window.location.protocol === 'file:');
}

function resolveBaseUrl(): string {
  const envUrl = import.meta.env.VITE_API_URL;
  if (typeof window !== 'undefined') {
    const { hostname, port, protocol } = window.location;

    // 1. Desktop Electron application (always uses local embedded Express server)
    if (isElectronDesktop()) {
      return 'http://localhost:5000';
    }

    // 2. If explicit backend URL is provided via Vite env (e.g. Railway URL)
    if (envUrl && envUrl.trim() && !envUrl.includes('localhost')) {
      return envUrl.trim().replace(/\/+$/, '');
    }

    // 3. If running in browser or mobile on a remote host / LAN IP without explicit env
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1') {
      // If served directly or via Vercel proxy rewrite, relative '' works seamlessly
      if (port === '5000' || !port || port === '80' || port === '443') {
        return '';
      }
      return `${protocol}//${hostname}:5000`;
    }
  }
  return envUrl || 'http://localhost:5000';
}

const baseURL = resolveBaseUrl();

export function getApiBaseUrl(): string {
  return baseURL;
}

export const http: AxiosInstance = axios.create({
  baseURL,
  headers: { 'Content-Type': 'application/json' },
  withCredentials: true, // Send cookies on every request
  timeout: 15000, // Balanced timeout for standard API requests
});

// ─── CSRF & Auth Token Storage ─────────────────────────────────────────────

const AUTH_TOKEN_KEY = 'ccms_auth_token';
const REFRESH_TOKEN_KEY = 'ccms_refresh_token';

let authTokenInMemory = '';
let refreshTokenInMemory = '';
let csrfTokenInMemory = '';

/** Read a cookie by name from document.cookie. */
function getCookie(name: string): string | null {
  try {
    const match = document.cookie
      .split('; ')
      .find((row) => row.startsWith(`${name}=`));
    return match ? decodeURIComponent(match.split('=')[1]) : null;
  } catch {
    return null;
  }
}

export function getStoredAuthToken(): string | null {
  if (authTokenInMemory) return authTokenInMemory;
  // Persist to localStorage ONLY in Electron file:// mode where SameSite cookies are unavailable;
  // Web browsers rely on HttpOnly cookies + in-memory access token only (XSS protection).
  if (isElectronDesktop() && typeof localStorage !== 'undefined') {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  }
  return null;
}

export function setStoredAuthToken(token: string | null) {
  authTokenInMemory = token || '';
  try {
    if (typeof localStorage !== 'undefined') {
      if (isElectronDesktop() && token) {
        localStorage.setItem(AUTH_TOKEN_KEY, token);
      } else {
        localStorage.removeItem(AUTH_TOKEN_KEY);
      }
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function getStoredRefreshToken(): string | null {
  if (refreshTokenInMemory) return refreshTokenInMemory;
  if (isElectronDesktop() && typeof localStorage !== 'undefined') {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  }
  return null;
}

export function setStoredRefreshToken(token: string | null) {
  refreshTokenInMemory = token || '';
  try {
    if (typeof localStorage !== 'undefined') {
      if (isElectronDesktop() && token) {
        localStorage.setItem(REFRESH_TOKEN_KEY, token);
      } else {
        localStorage.removeItem(REFRESH_TOKEN_KEY);
      }
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function clearStoredTokens() {
  setStoredAuthToken(null);
  setStoredRefreshToken(null);
}

export function getStoredCsrfToken(): string | null {
  return (
    csrfTokenInMemory ||
    getCookie('csrf-token') ||
    (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('csrf_token') : null)
  );
}

export function setStoredCsrfToken(token: string) {
  if (token) {
    csrfTokenInMemory = token;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('csrf_token', token);
      }
    } catch {
      // Ignore storage errors in restricted contexts
    }
  }
}

// ─── Request Interceptor ───────────────────────────────────────────────────

http.interceptors.request.use((config: InternalAxiosRequestConfig) => {
  // 1. Attach CSRF token on every request
  const csrfToken = getStoredCsrfToken();
  if (csrfToken) {
    config.headers['X-CSRF-Token'] = csrfToken;
  }

  // 2. Attach Authorization Bearer token (critical for Electron & cross-origin desktop apps)
  const authToken = getStoredAuthToken();
  if (authToken && !config.headers['Authorization']) {
    config.headers['Authorization'] = `Bearer ${authToken}`;
  }

  // 3. Attach lightweight telemetry headers (app version + non-PII device ID)
  const appVersion = getCachedAppVersionSync();
  if (appVersion && !config.headers['X-App-Version']) {
    config.headers['X-App-Version'] = appVersion;
  }
  const deviceId = getCachedClientDeviceIdSync();
  if (deviceId && !config.headers['X-Device-Id']) {
    config.headers['X-Device-Id'] = deviceId;
  }

  return config;
});

// ─── Response Interceptor & Silent Refresh ─────────────────────────────────

let isRefreshing = false;
let refreshSubscribers: Array<(ok: boolean) => void> = [];

function onRefreshComplete(ok: boolean) {
  refreshSubscribers.forEach((cb) => cb(ok));
  refreshSubscribers = [];
}

http.interceptors.response.use(
  (res) => {
    // 1. Extract CSRF token
    const csrf = res.headers['x-csrf-token'] || res.headers['X-CSRF-Token'];
    if (csrf) {
      setStoredCsrfToken(csrf);
    }

    // 2. Extract Auth Access Token from header or response body
    const token =
      res.headers['x-access-token'] ||
      res.headers['X-Access-Token'] ||
      (res.data && typeof res.data === 'object' && 'token' in res.data ? (res.data as any).token : null);

    if (token && typeof token === 'string') {
      setStoredAuthToken(token);
    }

    // 3. Extract Refresh Token from header or response body
    const refreshToken =
      res.headers['x-refresh-token'] ||
      res.headers['X-Refresh-Token'] ||
      (res.data && typeof res.data === 'object' && 'refreshToken' in res.data ? (res.data as any).refreshToken : null);

    if (refreshToken && typeof refreshToken === 'string') {
      setStoredRefreshToken(refreshToken);
    }

    return res;
  },
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };

    // Only attempt refresh on 401 from protected endpoints, and only once.
    // Skip auth entry endpoints — AuthContext handles their 401s directly.
    if (
      error.response?.status === 401 &&
      !originalRequest._retry &&
      !originalRequest.url?.includes('/api/auth/refresh') &&
      !originalRequest.url?.includes('/api/auth/login') &&
      !originalRequest.url?.includes('/api/auth/status')
    ) {
      originalRequest._retry = true;

      if (!isRefreshing) {
        isRefreshing = true;
        try {
          const storedRefreshToken = getStoredRefreshToken();
          const refreshRes = await http.post('/api/auth/refresh', {
            refreshToken: storedRefreshToken,
          });

          if (refreshRes.data?.token) {
            setStoredAuthToken(refreshRes.data.token);
          }
          if (refreshRes.data?.refreshToken) {
            setStoredRefreshToken(refreshRes.data.refreshToken);
          }

          isRefreshing = false;
          onRefreshComplete(true);
        } catch {
          isRefreshing = false;
          clearStoredTokens();
          onRefreshComplete(false);
          return Promise.reject(error);
        }
      }

      // Queue concurrent requests until refresh completes.
      return new Promise((resolve, reject) => {
        refreshSubscribers.push((ok: boolean) => {
          if (ok) {
            const freshToken = getStoredAuthToken();
            if (freshToken) {
              originalRequest.headers['Authorization'] = `Bearer ${freshToken}`;
            }
            resolve(http(originalRequest));
          } else {
            reject(error);
          }
        });
      });
    }

    // Dispatch global license-required event on V2 402 read-only/expired errors
    if (error.response?.status === 402 && typeof window !== 'undefined') {
      const errBody = (error.response.data as any)?.error;
      const errCode = errBody?.code;
      if (
        errCode === 'LICENSE_EXPIRED' ||
        errCode === 'SYNC_REQUIRED' ||
        errCode === 'CLOCK_TAMPERED' ||
        errCode === 'LICENSE_SIGNATURE_INVALID'
      ) {
        window.dispatchEvent(
          new CustomEvent('ccms:license-required', {
            detail: {
              code: errCode,
              message: errBody?.message,
              readOnly: Boolean(errBody?.readOnly),
              licenseStatus: errBody?.licenseStatus,
            },
          })
        );
      }
    }

    return Promise.reject(error);
  }
);

// ─── Error Message Utility ────────────────────────────────────────────────

/** Normalizes an axios error into a human-readable message. */
export function apiErrorMessage(err: unknown, fallback = 'Something went wrong'): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyErr = err as any;
  return (
    anyErr?.response?.data?.error?.message ||
    anyErr?.response?.data?.message ||
    anyErr?.message ||
    fallback
  );
}
