import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import {
  createKitchenOrder,
  listKitchenOrders,
  getKitchenOrder,
  startKitchenOrder,
  markKitchenOrderReady,
  deliverKitchenOrder,
  cancelKitchenOrder,
  streamKitchenEvents,
} from '../controllers/kitchen-orders.controller';
import { createKitchenOrderSchema, cancelKitchenOrderSchema } from '../controllers/schemas';
import { validate } from '../middleware/validate';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);

// SSE realtime stream (must be defined BEFORE /:id)
router.get('/events', requireRole('admin', 'staff', 'waiter', 'kitchen'), streamKitchenEvents);

// Read orders (role-filtered inside controller)
router.get('/', requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(listKitchenOrders));
router.get('/:id', requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(getKitchenOrder));

// Create order (waiter, staff, admin)
router.post('/', requireRole('admin', 'staff', 'waiter'), validate(createKitchenOrderSchema), asyncHandler(createKitchenOrder));

// Kitchen workflow transitions
router.post('/:id/start', requireRole('admin', 'kitchen'), asyncHandler(startKitchenOrder));
router.post('/:id/ready', requireRole('admin', 'kitchen'), asyncHandler(markKitchenOrderReady));

// Delivery (waiter, staff, admin) -> inserts into session_orders
router.post('/:id/deliver', requireRole('admin', 'staff', 'waiter'), asyncHandler(deliverKitchenOrder));

// Cancel (granular status/ownership rules enforced inside controller)
router.post('/:id/cancel', requireRole('admin', 'staff', 'waiter', 'kitchen'), validate(cancelKitchenOrderSchema), asyncHandler(cancelKitchenOrder));

export default router;
