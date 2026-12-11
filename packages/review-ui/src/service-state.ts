// Errors indicating that the shared service or its contract cannot safely serve
// the workspace. Domain errors (conflicts, invalid input, missing documents)
// stay local to the operation and do not block unrelated work.
const FATAL = new Set([
  'INTERNAL_ERROR',
  'REQUEST_FAILED',
  'UNAVAILABLE',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'HOST_OUTDATED',
  'METHOD_NOT_FOUND',
  'SERVICE_ALREADY_RUNNING',
  'SERVICE_STOPPING',
  'UNSUPPORTED_SCHEMA',
  // A profile whose stored layout predates the aggregate state cannot serve
  // any request; the surface must gate and offer its repair action.
  'DATA_LAYOUT_MIGRATION_REQUIRED',
  'DATA_LAYOUT_MISMATCH',
  'DATA_MIGRATION_INVALID',
  'IO_ERROR',
  'PERMISSION_DENIED',
  'STORAGE_FULL',
]);
type ServiceError = { name?: string; code?: string } | null | undefined;
export const isFatalServiceError = (error: unknown): boolean => {
  const candidate = error as ServiceError;
  return (
    candidate?.name !== 'AbortError' &&
    (typeof candidate?.code !== 'string' || FATAL.has(candidate.code))
  );
};

// Only a successful explicit probe can unlock the surface. In-flight requests
// from before a failure cannot accidentally clear it.
export function createServiceState(
  request: (...args: unknown[]) => Promise<unknown>,
  probe: (request: (...args: unknown[]) => Promise<unknown>) => Promise<unknown>,
  notify: (state: { phase: 'loading' | 'ready' | 'checking' | 'failed'; error: unknown }) => void,
) {
  let phase: 'loading' | 'ready' | 'checking' | 'failed' = 'loading';
  let error: unknown = null;
  let revision = 0,
    disposed = false;
  const publish = () => {
    if (!disposed) notify({ phase, error });
  };
  const run = async (...args: unknown[]) => {
    if (phase !== 'ready')
      throw Object.assign(new Error('Service is not ready'), { code: 'SERVICE_STOPPING' });
    try {
      return await request(...args);
    } catch (failure: unknown) {
      if (isFatalServiceError(failure)) {
        revision++;
        phase = 'failed';
        error = failure;
        publish();
      }
      throw failure;
    }
  };
  const retry = async () => {
    if (disposed || phase === 'checking') return false;
    const started = revision;
    phase = 'checking';
    publish();
    try {
      await probe(request);
      if (!disposed && revision === started) {
        phase = 'ready';
        error = null;
        publish();
        return true;
      }
    } catch (failure: unknown) {
      if (!disposed) {
        revision++;
        phase = 'failed';
        error = failure;
        publish();
      }
    }
    return false;
  };
  return {
    run,
    retry,
    dispose() {
      disposed = true;
    },
  };
}
