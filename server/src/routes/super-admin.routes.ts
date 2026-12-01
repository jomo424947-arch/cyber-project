import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { requireSuperAdmin, superAdminLimiter } from '../middleware/super-admin';
import {
  getSuperAdminOverview,
  listSuperAdminTenants,
  getSuperAdminTenantDetail,
  activateTenantPlan,
  extendTenantTrial,
  blockTenantAccount,
  unblockTenantAccount,
  addTenantAdminNote,
  getSuperAdminSettings,
  updateSuperAdminSettings,
} from '../controllers/super-admin.controller';

const router = Router();

router.use(superAdminLimiter);
router.use(requireSuperAdmin);

router.get('/overview', asyncHandler(getSuperAdminOverview));
router.get('/tenants', asyncHandler(listSuperAdminTenants));
router.get('/tenants/:id', asyncHandler(getSuperAdminTenantDetail));
router.post('/tenants/:id/activate-plan', asyncHandler(activateTenantPlan));
router.post('/tenants/:id/extend-trial', asyncHandler(extendTenantTrial));
router.post('/tenants/:id/block', asyncHandler(blockTenantAccount));
router.post('/tenants/:id/unblock', asyncHandler(unblockTenantAccount));
router.post('/tenants/:id/notes', asyncHandler(addTenantAdminNote));
router.get('/settings', asyncHandler(getSuperAdminSettings));
router.put('/settings', asyncHandler(updateSuperAdminSettings));

export default router;
