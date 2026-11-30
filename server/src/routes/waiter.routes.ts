import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { listWaiterActiveSessions, getWaiterMenu } from '../controllers/kitchen-orders.controller';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);
router.use(requireRole('admin', 'staff', 'waiter'));

router.get('/active-sessions', asyncHandler(listWaiterActiveSessions));
router.get('/menu', asyncHandler(getWaiterMenu));

export default router;
