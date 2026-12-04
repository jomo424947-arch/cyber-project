import { z } from 'zod';

export const loginSchema = z.object({
  email: z.string().email('Valid email required'),
  password: z.string().min(1, 'Password required'),
  rememberMe: z.boolean().optional().default(false),
});

export const signupSchema = z.object({
  email: z.string().trim().email('Please enter a valid email address / يرجى إدخال بريد إلكتروني صحيح'),
  password: z.string().min(8, 'Password must be at least 8 characters / كلمة المرور يجب أن تكون 8 أحرف على الأقل').max(128),
  fullName: z.string().trim().min(2, 'Full name is required / الاسم الكامل مطلوب').max(120),
  cafeName: z.string().trim().min(2, 'Café name is required / اسم المكان مطلوب').max(120),
  phone: z.string().trim().min(1, 'Mobile number is required / رقم الموبايل مطلوب').max(30),
  deviceId: z.string().trim().max(128).optional(),
});

export const verifySignupOtpSchema = z.object({
  email: z.string().trim().email('Valid email required'),
  code: z.string().trim().regex(/^\d{6}$/, 'Verification code must be 6 digits / كود التفعيل يجب أن يتكون من 6 أرقام'),
  password: z.string().min(1).max(128).optional(), // Optional: used only by desktop offline cache after cloud verification
  deviceId: z.string().trim().max(128).optional(),
});

export const resendSignupOtpSchema = z.object({
  email: z.string().trim().email('Valid email required'),
});

export const forgotPasswordSchema = z.object({
  email: z.string().email('Valid email required'),
});

export const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Token required'),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
});

export const verifyEmailSchema = z.object({
  token: z.string().min(1, 'Token required'),
});

export const createDeviceSchema = z.object({
  name: z.string().min(1, 'Name required').max(60),
  type: z.enum(['pc', 'console', 'vr', 'table']).default('pc'),
  hourly_rate: z.number().nonnegative().default(0),
  hourly_rate_multi: z.number().nonnegative().optional(),
  specs: z.record(z.unknown()).optional().nullable(),
});

export const updateDeviceSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  type: z.enum(['pc', 'console', 'vr', 'table']).optional(),
  status: z.enum(['available', 'in_use', 'reserved', 'offline']).optional(),
  hourly_rate: z.number().nonnegative().optional(),
  hourly_rate_multi: z.number().nonnegative().optional(),
  specs: z.record(z.unknown()).optional().nullable(),
});

export const startSessionSchema = z.object({
  device_id: z.string().uuid('Valid device_id required'),
  customer_id: z.string().uuid().optional().nullable(),
  customer_username: z.string().regex(/^[a-zA-Z0-9_]+$/, 'Username must be alphanumeric and underscores only, no spaces').min(1).max(60).optional().nullable(),
  customer_name: z.string().max(120).optional().nullable(),
  customer_phone: z.string().max(40).optional(),
  session_type: z.enum(['open', 'fixed']).default('open'),
  play_mode: z.enum(['single', 'multiplayer']).default('single'),
  started_at: z.string().optional(),
  scheduled_end: z.string().optional(),
  hourly_rate_override: z.number().nonnegative().optional().nullable(),
  grace_period_minutes: z.number().int().nonnegative().default(0),
});

export const transferSessionSchema = z.object({
  target_device_id: z.string().uuid('Valid target_device_id required'),
  play_mode: z.enum(['single', 'multiplayer']).optional(),
  hourly_rate_override: z.number().nonnegative().optional().nullable(),
  session_type: z.enum(['open', 'fixed']).optional(),
  scheduled_end: z.string().optional().nullable(),
  duration_minutes: z.number().int().positive().optional().nullable(),
});

export const endSessionSchema = z.object({
  payment_method: z.enum(['cash', 'card', 'transfer', 'wallet']).optional(),
  mark_paid: z.boolean().optional(),
  ended_at: z.string().optional(),
  discount_type: z.enum(['none', 'percentage', 'fixed']).optional().default('none'),
  discount_value: z.number().nonnegative().optional().default(0),
  service_fee: z.number().nonnegative().optional().default(0),
  service_rate: z.number().nonnegative().optional().default(0),
  rounding_mode: z.enum(['none', 'down', 'up']).optional().default('none'),
  rounding_delta: z.number().min(-5, 'Rounding cannot exceed -5').max(5, 'Rounding cannot exceed +5').optional().default(0),
  notes: z.string().max(500).optional().nullable(),
});

export const extendSessionSchema = z.object({
  additional_minutes: z.number().int().positive('Must extend by at least 1 minute'),
});

export const updateSessionSchema = z.object({
  started_at: z.string().optional(),
  scheduled_end: z.string().optional().nullable(),
  hourly_rate_override: z.number().nonnegative().optional().nullable(),
  grace_period_minutes: z.number().int().nonnegative().optional(),
});

export const payInvoiceSchema = z.object({
  payment_method: z.enum(['cash', 'card', 'transfer', 'wallet']).optional(),
});

export const createReservationSchema = z.object({
  device_id: z.string().uuid('Valid device_id required'),
  customer_id: z.string().uuid().optional().nullable(),
  customer_name: z.string().min(1).max(120).optional(),
  reserved_from: z.string(),
  reserved_until: z.string(),
  notes: z.string().max(500).optional(),
});

export const updateReservationSchema = z.object({
  status: z.enum(['pending', 'active', 'cancelled', 'completed']).optional(),
  notes: z.string().max(500).optional(),
  reserved_from: z.string().optional(),
  reserved_until: z.string().optional(),
});

export const createProductSchema = z.object({
  name: z.string().min(1, 'Name required').max(100),
  price: z.number().nonnegative('Price must be a positive number'),
  cost_price: z.number().nonnegative('Cost price must be non-negative').optional().nullable(),
  stock: z.number().int().nonnegative('Stock must be a non-negative integer').optional().default(0),
  category_id: z.string().uuid().optional().nullable(),
  is_available: z.boolean().optional().default(true),
});

export const updateProductSchema = z.object({
  name: z.string().min(1, 'Name required').max(100).optional(),
  price: z.number().nonnegative('Price must be a positive number').optional(),
  cost_price: z.number().nonnegative('Cost price must be non-negative').optional().nullable(),
  stock: z.number().int().nonnegative('Stock must be a non-negative integer').optional(),
  category_id: z.string().uuid().optional().nullable(),
  is_available: z.boolean().optional(),
});

export const createProductCategorySchema = z.object({
  name: z.string().trim().min(1, 'Category name required').max(40, 'Category name max 40 chars'),
  icon: z.string().trim().min(1).max(60).optional().default('restaurant'),
  color: z.string().trim().max(30).optional().default('#00C2FF'),
  sort_order: z.number().int().optional(),
  is_active: z.boolean().optional().default(true),
});

export const updateProductCategorySchema = z.object({
  name: z.string().trim().min(1).max(40).optional(),
  icon: z.string().trim().min(1).max(60).optional(),
  color: z.string().trim().max(30).optional().nullable(),
  sort_order: z.number().int().optional(),
  is_active: z.boolean().optional(),
});

export const reorderProductCategoriesSchema = z.object({
  order: z.array(
    z.object({
      id: z.string().uuid(),
      sort_order: z.number().int(),
    })
  ).min(1).max(100),
});

export const createKitchenOrderSchema = z.object({
  session_id: z.string().uuid('Valid session_id required'),
  items: z.array(
    z.object({
      product_id: z.string().uuid('Valid product_id required'),
      quantity: z.number().int().min(1, 'Quantity must be at least 1').max(99, 'Max quantity 99'),
      notes: z.string().trim().max(200).optional().nullable(),
    })
  ).min(1, 'At least one item is required').max(30, 'Maximum 30 items per order'),
  notes: z.string().trim().max(200).optional().nullable(),
  client_request_id: z.string().uuid().optional().nullable(),
});

export const cancelKitchenOrderSchema = z.object({
  reason: z.string().trim().max(200).optional().nullable(),
});

export const adjustStockSchema = z.object({
  delta: z.number().int('Delta must be an integer'),
  reason: z.string().max(200).optional(),
  category: z.enum(['restock', 'manual_adjustment', 'shrinkage']).optional().default('restock'),
});

export const createStandaloneSaleSchema = z.object({
  product_id: z.string().uuid('Valid product_id required'),
  quantity: z.number().int().positive('Quantity must be at least 1'),
  payment_method: z.enum(['cash', 'card', 'transfer', 'wallet']).optional().default('cash'),
});

export const addSessionOrderSchema = z.object({
  product_id: z.string().uuid('Valid product_id required'),
  quantity: z.number().int().positive('Quantity must be at least 1'),
});

export const pauseSessionSchema = z.object({
  reason: z.string().max(200).optional(),
});

export const createRoomSchema = z.object({
  name: z.string().min(1, 'Name required').max(100),
  icon: z.string().max(60).optional().default('sports_esports'),
  device_id: z.string().uuid().optional().nullable(),
  type: z.enum(['pc', 'console', 'vr', 'table']).optional().default('console'),
  hourly_rate: z.number().nonnegative().optional().default(20),
  hourly_rate_multi: z.number().nonnegative().optional().default(30),
});

export const updateRoomSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  icon: z.string().max(60).optional(),
  device_id: z.string().uuid().optional().nullable(),
  hourly_rate: z.number().nonnegative().optional(),
  hourly_rate_multi: z.number().nonnegative().optional(),
});

export const startShiftSchema = z.object({
  opening_cash: z.number().nonnegative('Opening cash must be non-negative').optional().default(0),
  notes: z.string().max(500).optional(),
});

export const closeShiftSchema = z.object({
  closing_cash: z.number().nonnegative('Closing cash must be non-negative').optional().nullable(),
  notes: z.string().max(500).optional(),
});

export const createExpenseSchema = z.object({
  amount: z.number().positive('Amount must be positive'),
  category: z.string().max(100).optional().default(''),
  description: z.string().min(1, 'Description required').max(300),
});

export const createCafeTableSchema = z.object({
  table_number: z.string().min(1, 'Table number required').max(50),
  name: z.string().min(1, 'Table name required').max(100),
  capacity: z.number().int().positive().optional().default(4),
  device_id: z.string().uuid().optional().nullable(),
});

export const updateCafeTableSchema = z.object({
  table_number: z.string().min(1).max(50).optional(),
  name: z.string().min(1).max(100).optional(),
  capacity: z.number().int().positive().optional(),
});

export const closeMonthSchema = z.object({
  closing_notes: z.string().max(1000).optional(),
  closing_balance: z.number().nonnegative().optional().default(0),
});

export const reopenMonthSchema = z.object({
  reason: z.string().max(500).optional(),
});

export const createEmployeeSchema = z.object({
  email: z.string().email('Valid email required'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  full_name: z.string().max(120).optional(),
  role: z.enum(['admin', 'staff', 'waiter', 'kitchen']),
});

export const updateEmployeeSchema = z.object({
  full_name: z.string().max(120).optional(),
  role: z.enum(['admin', 'staff', 'waiter', 'kitchen']).optional(),
  password: z.string().min(6, 'Password must be at least 6 characters').optional().or(z.literal('')),
});

export const updateTenantSettingsSchema = z.object({
  staff_can_adjust_invoice: z.boolean().optional(),
  staff_can_round_invoice: z.boolean().optional(),
}).refine(
  (d) => d.staff_can_adjust_invoice !== undefined || d.staff_can_round_invoice !== undefined,
  { message: 'At least one setting field must be provided' }
);




