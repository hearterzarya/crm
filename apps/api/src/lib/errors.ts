export type ErrorCode =
  | 'bad_request'
  | 'validation_failed'
  | 'unauthenticated'
  | 'mfa_required'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'version_conflict'
  | 'not_eligible'
  | 'transition_blocked'
  | 'rate_limited'
  | 'integration_error'
  | 'unavailable'
  | 'internal';

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthenticated: 401,
  mfa_required: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  version_conflict: 409,
  not_eligible: 422,
  transition_blocked: 422,
  rate_limited: 429,
  integration_error: 502,
  unavailable: 503,
  internal: 500,
};

/** An error whose message is safe to show the user. Anything else is reported as a generic internal error. */
export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const notFound = (what: string) => new AppError('not_found', `${what} not found`);
export const forbidden = (message = 'You do not have permission to do this') => new AppError('forbidden', message);
export const versionConflict = () =>
  new AppError('version_conflict', 'This record was changed by someone else. Reload it and try again.');
