import { loadServerEnv, isLicenseEnforcementV2Enabled } from './lib/env';
loadServerEnv();

import path from 'path';
import jwt from 'jsonwebtoken';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import fs from 'fs';

import cookieParser from 'cookie-parser';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import authRoutes from './routes/auth.routes';
import deviceRoutes from './routes/devices.routes';
import sessionRoutes from './routes/sessions.routes';
import billingRoutes from './routes/billing.routes';
import reservationRoutes from './routes/reservations.routes';
import reportRoutes from './routes/reports.routes';
import customerRoutes from './routes/customers.routes';
import productRoutes from './routes/products.routes';
import productCategoryRoutes from './routes/product-categories.routes';
import waiterRoutes from './routes/waiter.routes';
import kitchenOrderRoutes from './routes/kitchen-orders.routes';
import pricingRoutes from './routes/pricing.routes';
import employeeRoutes from './routes/employees.routes';
import roomRoutes from './routes/rooms.routes';
import cafeTableRoutes from './routes/cafe-tables.routes';
import shiftRoutes from './routes/shifts.routes';
import monthlyClosingsRoutes from './routes/monthly-closings.routes';
import superAdminRoutes from './routes/super-admin.routes';
import networkRoutes from './routes/network.routes';
import tenantSettingsRoutes from './routes/tenant-settings.routes';
import { errorHandler, notFoundHandler } from './middleware/error';
import { supabase } from './lib/supabase';
import { csrfProtection } from './middleware/csrf';
import { cloudSupabase } from './lib/cloud-supabase';
import { initDatabase, startAutoSave, stopAutoSave, getDbPath } from './lib/database';
import { startSyncEngine, stopSyncEngine, isCloudSyncDisabled } from './lib/sync-engine';
import { licenseCheck } from './middleware/license';
import { cleanupStaleUnverifiedSignups } from './lib/signup-otp';

const app = express();
app.set('trust proxy', 1);
const PORT = Number(process.env.PORT) || 5000;
const isOfflineMode = process.env.OFFLINE_MODE === 'true' || !cloudSupabase;
const HOST = process.env.HOST || (isOfflineMode ? '127.0.0.1' : '0.0.0.0');
const origin = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const extraOrigins = (process.env.EXTRA_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const allowedOrigins = new Set([
  origin,
  'https://www.ccms-cafe.online',
  'https://ccms-cafe.online',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3000',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
  'capacitor://localhost',
  'https://localhost',
  'file://',
  'null',
  ...extraOrigins,
]);

// General API Rate Limiting to prevent DOS/brute-force.
// When LICENSE_ENFORCEMENT_V2=true, key by IP + tenant/email with generous limits
// so many staff devices sharing one café NAT IP never hit each other's quotas.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: () => (isLicenseEnforcementV2Enabled() ? 3000 : 2000),
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(req.ip || 'unknown');
    if (!isLicenseEnforcementV2Enabled()) return ip;
    try {
      const token =
        (req.headers.authorization?.toLowerCase().startsWith('bearer ')
          ? req.headers.authorization.slice(7).trim()
          : null) || req.cookies?.['sb-access-token'];
      if (token) {
        const decoded = jwt.decode(token) as { tenant_id?: string; id?: string } | null;
        if (decoded?.tenant_id) return `${ip}:t:${decoded.tenant_id}:${decoded.id || ''}`;
      }
    } catch { }
    return ip;
  },
  skip: (req) => req.path === '/api/kitchen-orders/events',
  message: {
    error: {
      message: 'Too many requests from this IP, please try again later.',
      code: 'TOO_MANY_REQUESTS'
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: () => (isLicenseEnforcementV2Enabled() ? 40 : 30),
  skipSuccessfulRequests: isLicenseEnforcementV2Enabled(),
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(req.ip || 'unknown');
    if (!isLicenseEnforcementV2Enabled()) return ip;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return email ? `${ip}:e:${email}` : ip;
  },
  message: {
    error: {
      message: 'Too many authentication attempts, please try again later.',
      code: 'TOO_MANY_LOGIN_REQUESTS'
    }
  },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(helmet({
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false, // Prevents untrustworthy origin errors on HTTP/IP deployments
  originAgentCluster: false, // Prevents origin-keyed agent cluster errors on IP deployments
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: false, // Disable HSTS for HTTP / direct IP deployments
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "blob:"],
      connectSrc: ["'self'", "http:", "https:", "ws:", "wss:", "*"],
      upgradeInsecureRequests: null,
    },
  },
}));
app.use(cors({
  origin: (requestOrigin, callback) => {
    // Allow non-browser / same-origin / Electron file:// requests with no Origin header
    if (!requestOrigin) {
      callback(null, true);
      return;
    }
    if (allowedOrigins.has(requestOrigin)) {
      callback(null, true);
      return;
    }
    // In offline desktop/LAN mode, also permit all RFC1918 private network origins & local hostnames
    if (
      isOfflineMode &&
      /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+(\.local)?)(:\d+)?$/i.test(
        requestOrigin
      )
    ) {
      callback(null, true);
      return;
    }
    callback(new Error(`CORS origin not allowed: ${requestOrigin}`));
  },
  credentials: true,
}));
app.use(cookieParser());
app.use(csrfProtection);
app.use(express.json());
app.use('/api/auth/login', authLimiter);
app.use(apiLimiter);
app.use(morgan(process.env.NODE_ENV === 'production' ? 'combined' : 'dev'));
app.use(licenseCheck);

// Health check.
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'ccms-api' }));

// Prevent Chromium/Electron HTTP disk caching of live operational API responses
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

// API route groups.
app.use('/api/auth', authRoutes);
app.use('/api/devices', deviceRoutes);
app.use('/api/sessions', sessionRoutes);
app.use('/api/invoices', billingRoutes);
app.use('/api/reservations', reservationRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/customers', customerRoutes);
app.use('/api/products', productRoutes);
app.use('/api/product-categories', productCategoryRoutes);
app.use('/api/waiter', waiterRoutes);
app.use('/api/kitchen-orders', kitchenOrderRoutes);
app.use('/api/pricing', pricingRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/rooms', roomRoutes);
app.use('/api/cafe-tables', cafeTableRoutes);
app.use('/api/shifts', shiftRoutes);
app.use('/api/financial-closings', monthlyClosingsRoutes);
app.use('/api/super-admin', superAdminRoutes);
app.use('/api/network', networkRoutes);
app.use('/api/tenant-settings', tenantSettingsRoutes);

// Serve Static Frontend if compiled client/dist exists
const possibleDistPaths = [
  path.resolve(__dirname, '../../client/dist'),
  path.resolve(__dirname, '../../dist'),
  path.resolve(__dirname, '../dist'),
  path.resolve(__dirname, '../../../dist'),
  path.resolve(__dirname, '../../../client/dist'),
];
const clientDistPath = possibleDistPaths.find((p) => fs.existsSync(p));

if (clientDistPath) {
  console.log(`[server] Serving static client files from: ${clientDistPath}`);
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (!req.path.startsWith('/api')) {
      res.sendFile(path.join(clientDistPath, 'index.html'));
    } else {
      next();
    }
  });
}

app.use(notFoundHandler);
app.use(errorHandler);

async function startServer() {
  // Only initialize local SQLite + background sync engine in Offline / Desktop mode
  if (isOfflineMode) {
    await initDatabase();
    startAutoSave(5000); // Save to disk every 5 seconds + daily rotating backups
    if (!isCloudSyncDisabled()) {
      startSyncEngine(60000); // Run background Sync Engine every 60 seconds (1 minute)
    } else {
      console.log('  ⬡ Local-Only / Offline LAN Edition: Cloud sync disabled (zero external traffic).');
    }
  } else if (cloudSupabase) {
    // Periodically clean up unverified pending signups older than 24 hours
    setInterval(() => {
      void cleanupStaleUnverifiedSignups();
    }, 60 * 60 * 1000).unref();
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`\n  ⬡ CCMS ${isOfflineMode ? 'Offline' : 'Cloud'} API running → http://${HOST}:${PORT}`);
    console.log(`  CORS origin → ${origin}\n`);
    try {
      (process as any).parentPort?.postMessage({ type: 'server-ready', port: PORT });
    } catch { }
  });

  // Clean shutdown hook when hosted inside Electron's isolated utilityProcess
  if ((process as any).parentPort) {
    (process as any).parentPort.on('message', (e: any) => {
      if (e?.data === 'shutdown' || e?.data?.type === 'shutdown') {
        try { stopSyncEngine(); } catch { }
        try { stopAutoSave(); } catch { }
        try {
          const lockPath = `${getDbPath()}.lock`;
          if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
        } catch { }
        try {
          server.close(() => process.exit(0));
          setTimeout(() => process.exit(0), 600).unref();
        } catch {
          process.exit(0);
        }
      }
    });
  }

  server.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.warn(`[server] Port ${PORT} already in use. Retaining existing service.`);
    } else {
      console.error('[server] HTTP server error:', err);
    }
  });
}

startServer().catch((err) => {
  const errorDetails = err?.stack || err?.message || (typeof err === 'object' ? JSON.stringify(err) : String(err));
  console.error('[server] Failed to start:', errorDetails);
  if (!process.versions || !process.versions.electron) {
    process.exit(1);
  }
});

