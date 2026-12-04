/** Custom HTTP error with status code + optional machine code & payload. */
export class ApiError extends Error {
  status: number;
  code?: string;
  details?: unknown;
  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

export const badRequest = (msg: string, code = 'BAD_REQUEST', details?: unknown) => new ApiError(400, msg, code, details);
export const unauthorized = (msg = 'Unauthorized') => new ApiError(401, msg, 'UNAUTHORIZED');
export const forbidden = (msg = 'Forbidden', code = 'FORBIDDEN') => new ApiError(403, msg, code);
export const notFound = (msg = 'Not found') => new ApiError(404, msg, 'NOT_FOUND');
export const conflict = (msg: string, code = 'CONFLICT', details?: unknown) => new ApiError(409, msg, code, details);
