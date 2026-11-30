import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import {
  listProductCategories,
  createProductCategory,
  updateProductCategory,
  reorderProductCategories,
  deleteProductCategory,
} from '../controllers/product-categories.controller';
import {
  createProductCategorySchema,
  updateProductCategorySchema,
  reorderProductCategoriesSchema,
} from '../controllers/schemas';
import { validate } from '../middleware/validate';
import { verifyJWT, requireRole } from '../middleware/auth';

const router = Router();

router.use(verifyJWT);

// All authenticated roles (admin, staff, waiter, kitchen) can read categories
router.get('/', asyncHandler(listProductCategories));

// Only admins can create, update, reorder, or delete categories
router.post('/', requireRole('admin'), validate(createProductCategorySchema), asyncHandler(createProductCategory));
router.patch('/reorder', requireRole('admin'), validate(reorderProductCategoriesSchema), asyncHandler(reorderProductCategories));
router.patch('/:id', requireRole('admin'), validate(updateProductCategorySchema), asyncHandler(updateProductCategory));
router.delete('/:id', requireRole('admin'), asyncHandler(deleteProductCategory));

export default router;
