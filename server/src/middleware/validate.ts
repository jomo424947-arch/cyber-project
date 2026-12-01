import { Request, Response, NextFunction } from 'express';
import { ZodSchema } from 'zod';

const SENSITIVE_KEYS = new Set([
  'password',
  'newpassword',
  'confirmpassword',
  'ownerpassword',
  'secretkey',
  'token',
  'refreshtoken',
  'synctoken',
  'access_token',
  'refresh_token',
  'code',
  'otp',
]);

/** Recursively redacts sensitive fields before logging validation errors. */
export function redactSensitiveBody(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactSensitiveBody);
  const clean: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      clean[key] = '[REDACTED]';
    } else if (val && typeof val === 'object') {
      clean[key] = redactSensitiveBody(val);
    } else {
      clean[key] = val;
    }
  }
  return clean;
}

/** Validates req.body against a Zod schema, replacing req.body with the parsed result. */
export function validate(schema: ZodSchema) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      console.error(
        '[validation] failed parsing body:',
        JSON.stringify(redactSensitiveBody(req.body)),
        'Issues:',
        result.error.issues
      );
      return next(result.error);
    }
    req.body = result.data;
    next();
  };
}
