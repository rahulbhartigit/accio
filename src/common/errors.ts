export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'UNAUTHORIZED'
  | 'INVALID_WEBHOOK_SIGNATURE'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'PAYMENT_REQUIRED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'OFFER_EXPIRED'
  | 'OFFER_NOT_ACTIVE'
  | 'ORDER_CANCELLED'
  | 'DUPLICATE_EMAIL'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function errorResponse(
  code: string,
  message: string,
  requestId: string,
  details?: unknown,
): { error: { code: string; message: string; details?: unknown; request_id: string } } {
  const error: { code: string; message: string; details?: unknown; request_id: string } = {
    code,
    message,
    request_id: requestId,
  };
  if (details !== undefined) error.details = details;
  return { error };
}
