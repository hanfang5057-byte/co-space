// Errors indicating that the shared service or its contract cannot safely serve
// the workspace. Domain errors (conflicts, invalid input, missing documents)
// stay local to the operation and do not block unrelated work.
const FATAL = new Set([
  'INTERNAL_ERROR', 'REQUEST_FAILED', 'UNAVAILABLE', 'UNAUTHORIZED', 'FORBIDDEN',
  'HOST_OUTDATED', 'METHOD_NOT_FOUND', 'SERVICE_ALREADY_RUNNING', 'SERVICE_STOPPING',
  'UNSUPPORTED_SCHEMA', 'IO_ERROR', 'PERMISSION_DENIED', 'STORAGE_FULL',
]);
export const isFatalServiceError = error => error?.name !== 'AbortError' && (typeof error?.code !== 'string' || FATAL.has(error.code));

// Only a successful explicit probe can unlock the surface. In-flight requests
// from before a failure cannot accidentally clear it.
export function createServiceState(request, probe, notify) {
  let phase = 'loading', error = null, revision = 0, disposed = false;
  const publish = () => { if (!disposed) notify({ phase, error }); };
  const run = async (...args) => {
    if (phase !== 'ready') throw Object.assign(new Error('Service is not ready'), { code: 'SERVICE_STOPPING' });
    try { return await request(...args); }
    catch (failure) {
      if (isFatalServiceError(failure)) { revision++; phase = 'failed'; error = failure; publish(); }
      throw failure;
    }
  };
  const retry = async () => {
    if (disposed || phase === 'checking') return false;
    const started = revision;
    phase = 'checking'; publish();
    try {
      await probe(request);
      if (!disposed && revision === started) { phase = 'ready'; error = null; publish(); return true; }
    } catch (failure) {
      if (!disposed) { revision++; phase = 'failed'; error = failure; publish(); }
    }
    return false;
  };
  return { run, retry, dispose() { disposed = true; } };
}
