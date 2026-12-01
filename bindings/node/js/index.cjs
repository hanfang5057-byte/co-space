'use strict';

// Host-neutral Node-API wrapper. The caller supplies the native module and
// owns clock/UUID generation and host authorization.
function openCore(native, home, { now, uuid, locale = Intl.Collator().resolvedOptions().locale }) {
  const handle = native.open(home);
  const collator = new Intl.Collator(locale);
  let closed = false;
  return {
    invoke(method, input = {}) {
      if (closed) throw new Error('CoSpace core is closed');
      const request = method === 'completeProcessing' || method === 'completeCommentProcessing'
        ? {
          ...input,
          __cospaceLocale: locale,
          __cospaceCommentOrder: Array.isArray(input.results)
            ? input.results.map(result => String(result.commentId)).sort(collator.compare)
            : undefined,
        }
        : input;
      const result = JSON.parse(native.invoke(handle, method, JSON.stringify(request), now(), uuid()));
      if (result.error) {
        const error = new Error(result.error.message);
        error.code = result.error.code;
        if (Object.hasOwn(result.error, 'details')) error.details = result.error.details;
        throw error;
      }
      return result.value;
    },
    close() {
      if (!closed) { native.close(handle); closed = true; }
    },
  };
}
module.exports = { openCore };
