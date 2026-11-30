import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import { revenueReport, usageReport } from '../controllers/reports.controller';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);
router.use(requireRole('admin'));

router.get('/revenue', asyncHandler(revenueReport));
router.get('/usage', asyncHandler(usageReport));

export default router;
