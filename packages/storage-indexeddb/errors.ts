/**
 * Throw a storage error with a stable code and optional structured details.
 *
 * The explicit function type is what lets TypeScript treat a `fail(...)` call as
 * terminating, so callers can guard and then keep using the narrowed value.
 */
export const fail: (code: string, message: string, details?: Record<string, unknown>) => never = (
  code,
  message,
  details,
): never => {
  throw Object.assign(new Error(message), {
    code,
    faultDomain: 'core',
    ...(details === undefined ? {} : { details }),
  });
};
