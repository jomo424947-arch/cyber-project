import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { getTenantSettings, updateTenantSettings } from '../controllers/tenant-settings.controller';
import { updateTenantSettingsSchema } from '../controllers/schemas';
import { validate } from '../middleware/validate';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);

// Any authenticated member of the tenant can read the settings (e.g. staff checking checkout permissions)
router.get('/', requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(getTenantSettings));

// Only admins can update tenant permissions
router.put('/', requireRole('admin'), validate(updateTenantSettingsSchema), asyncHandler(updateTenantSettings));

export default router;
