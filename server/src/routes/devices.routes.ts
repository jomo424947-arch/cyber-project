import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import {
  listDevices,
  createDevice,
  updateDevice,
  deleteDevice,
} from '../controllers/devices.controller';
import { createDeviceSchema, updateDeviceSchema } from '../controllers/schemas';
import { validate } from '../middleware/validate';
import { requireRole, verifyJWT } from '../middleware/auth';

const router = Router();

// All routes require staff/admin auth.
router.use(verifyJWT);
router.use(requireRole('admin', 'staff'));

router.get('/', asyncHandler(listDevices));
router.post('/', validate(createDeviceSchema), asyncHandler(createDevice));
router.patch('/:id', validate(updateDeviceSchema), asyncHandler(updateDevice));
router.delete('/:id', asyncHandler(deleteDevice));

export default router;
