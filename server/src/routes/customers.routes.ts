import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { listCustomers, getLeaderboard, getCustomerProfile } from '../controllers/customers.controller';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);
router.use(requireRole('admin', 'staff'));

router.get('/', asyncHandler(listCustomers));
router.get('/leaderboard', asyncHandler(getLeaderboard));
router.get('/:id/profile', asyncHandler(getCustomerProfile));

export default router;
